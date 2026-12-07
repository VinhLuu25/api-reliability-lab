package faultproxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// upstream is a fake API that records what reached it.
type upstream struct {
	server *httptest.Server
	calls  atomic.Int32

	mu       sync.Mutex
	requests []*http.Request
	bodies   []string
}

func newUpstream(t *testing.T, handler http.HandlerFunc) *upstream {
	t.Helper()
	u := &upstream{}
	u.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		u.mu.Lock()
		u.requests = append(u.requests, r)
		u.bodies = append(u.bodies, string(body))
		u.mu.Unlock()
		u.calls.Add(1)
		handler(w, r)
	}))
	t.Cleanup(u.server.Close)
	return u
}

func (u *upstream) lastRequest(t *testing.T) (*http.Request, string) {
	t.Helper()
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.requests) == 0 {
		t.Fatal("upstream received no request")
	}
	return u.requests[len(u.requests)-1], u.bodies[len(u.bodies)-1]
}

func createdOrder(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Idempotency-Replayed", "false")
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, `{"data":{"id":"order-1"}}`)
}

// syncBuffer is a log sink that is safe to read while the proxy writes.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) lines() []map[string]any {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []map[string]any
	scanner := bufio.NewScanner(bytes.NewReader(b.buf.Bytes()))
	for scanner.Scan() {
		var line map[string]any
		if json.Unmarshal(scanner.Bytes(), &line) == nil {
			out = append(out, line)
		}
	}
	return out
}

// requestLogs waits until the proxy has written n request lines.
func (b *syncBuffer) requestLogs(t *testing.T, n int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		var requests []map[string]any
		for _, line := range b.lines() {
			if line["msg"] == "request" {
				requests = append(requests, line)
			}
		}
		if len(requests) >= n || time.Now().After(deadline) {
			if len(requests) != n {
				t.Fatalf("got %d request log lines, want %d", len(requests), n)
			}
			return requests
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func newProxy(t *testing.T, target string) (*httptest.Server, *syncBuffer) {
	t.Helper()
	upstreamURL, err := url.Parse(target)
	if err != nil {
		t.Fatal(err)
	}
	logs := &syncBuffer{}
	server := httptest.NewServer(New(upstreamURL, slog.New(slog.NewJSONHandler(logs, nil))))
	t.Cleanup(server.Close)
	return server, logs
}

// client opens a fresh connection per request, so a reset on one request
// cannot leak into the next and net/http never retries on our behalf.
func client() *http.Client {
	return &http.Client{
		Transport: &http.Transport{DisableKeepAlives: true},
		Timeout:   5 * time.Second,
	}
}

func postOrder(t *testing.T, ctx context.Context, proxyURL string, headers map[string]string) (*http.Response, error) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, proxyURL+"/api/orders?source=test",
		strings.NewReader(`{"productCode":"BOOK-01","quantity":2}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	return client().Do(req)
}

func decodeError(t *testing.T, resp *http.Response) errorDetail {
	t.Helper()
	defer resp.Body.Close()
	var body errorBody
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	return body.Error
}

func TestNoFaultForwardsRequestAndResponse(t *testing.T) {
	for _, headers := range []map[string]string{nil, {"X-Lab-Fault": "none"}} {
		up := newUpstream(t, createdOrder)
		proxy, _ := newProxy(t, up.server.URL)

		resp, err := postOrder(t, t.Context(), proxy.URL, headers)
		if err != nil {
			t.Fatalf("request failed: %v", err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode != http.StatusCreated {
			t.Errorf("status = %d, want 201", resp.StatusCode)
		}
		if string(body) != `{"data":{"id":"order-1"}}` {
			t.Errorf("body = %q", body)
		}
		if resp.Header.Get("Idempotency-Replayed") != "false" {
			t.Errorf("response header not forwarded: %v", resp.Header)
		}

		got, gotBody := up.lastRequest(t)
		if got.Method != http.MethodPost || got.URL.Path != "/api/orders" || got.URL.RawQuery != "source=test" {
			t.Errorf("upstream saw %s %s?%s", got.Method, got.URL.Path, got.URL.RawQuery)
		}
		if gotBody != `{"productCode":"BOOK-01","quantity":2}` {
			t.Errorf("upstream body = %q", gotBody)
		}
		if got.Header.Get("X-Forwarded-For") == "" {
			t.Error("X-Forwarded-For not set")
		}
	}
}

func TestFaultHeadersNeverReachUpstream(t *testing.T) {
	cases := []map[string]string{
		{"X-Lab-Fault": "none"},
		{"X-Lab-Fault": "delay_response_after_commit", "X-Lab-Fault-Delay-Ms": "1"},
		{"X-Lab-Fault": "drop_response_after_commit"},
	}
	for _, headers := range cases {
		up := newUpstream(t, createdOrder)
		proxy, _ := newProxy(t, up.server.URL)

		resp, err := postOrder(t, t.Context(), proxy.URL, mergeHeaders(headers, map[string]string{"Idempotency-Key": "run-abc"}))
		if err == nil {
			resp.Body.Close()
		}

		got, _ := up.lastRequest(t)
		for key := range got.Header {
			if strings.HasPrefix(strings.ToLower(key), "x-lab-fault") {
				t.Errorf("%s: header %s reached upstream", headers["X-Lab-Fault"], key)
			}
		}
		if got.Header.Get("Idempotency-Key") != "run-abc" {
			t.Errorf("%s: Idempotency-Key not forwarded", headers["X-Lab-Fault"])
		}
	}
}

func TestDropResponseAfterCommit(t *testing.T) {
	var completed atomic.Bool
	// A streamed, multi-chunk response: the proxy must wait for all of it.
	up := newUpstream(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		for range 3 {
			_, _ = io.WriteString(w, `{"chunk":true}`)
			http.NewResponseController(w).Flush()
			time.Sleep(30 * time.Millisecond)
		}
		completed.Store(true)
	})
	proxy, logs := newProxy(t, up.server.URL)

	resp, err := postOrder(t, t.Context(), proxy.URL, map[string]string{"X-Lab-Fault": "drop_response_after_commit"})
	if err == nil {
		resp.Body.Close()
		t.Fatalf("got status %d, want a connection error", resp.StatusCode)
	}

	if !completed.Load() {
		t.Error("client saw the drop before the upstream handler finished")
	}
	if n := up.calls.Load(); n != 1 {
		t.Errorf("upstream calls = %d, want 1", n)
	}

	line := logs.requestLogs(t, 1)[0]
	if line["outcome"] != outcomeReset || line["upstream_status"] != float64(http.StatusCreated) {
		t.Errorf("log line = %v", line)
	}
}

func TestDropResponseSendsTCPReset(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, _ := newProxy(t, up.server.URL)

	err := rawRequestError(t, proxy.Listener.Addr().String(), "drop_response_after_commit")
	if !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("read error = %v, want connection reset", err)
	}
	if n := up.calls.Load(); n != 1 {
		t.Errorf("upstream calls = %d, want 1", n)
	}
}

func TestResetBeforeForward(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, logs := newProxy(t, up.server.URL)

	resp, err := postOrder(t, t.Context(), proxy.URL, map[string]string{"X-Lab-Fault": "reset_before_forward"})
	if err == nil {
		resp.Body.Close()
		t.Fatalf("got status %d, want a connection error", resp.StatusCode)
	}

	rawErr := rawRequestError(t, proxy.Listener.Addr().String(), "reset_before_forward")
	if !errors.Is(rawErr, syscall.ECONNRESET) {
		t.Errorf("read error = %v, want connection reset", rawErr)
	}
	if n := up.calls.Load(); n != 0 {
		t.Errorf("upstream calls = %d, want 0", n)
	}

	line := logs.requestLogs(t, 2)[0]
	if line["outcome"] != outcomeReset || line["upstream_status"] != float64(0) {
		t.Errorf("log line = %v", line)
	}
}

func TestDelayResponseAfterCommit(t *testing.T) {
	const delay = 300 * time.Millisecond
	var upstreamDone atomic.Int64
	up := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		createdOrder(w, r)
		upstreamDone.Store(time.Now().UnixNano())
	})
	proxy, _ := newProxy(t, up.server.URL)

	start := time.Now()
	resp, err := postOrder(t, t.Context(), proxy.URL, map[string]string{
		"X-Lab-Fault":          "delay_response_after_commit",
		"X-Lab-Fault-Delay-Ms": fmt.Sprint(delay.Milliseconds()),
	})
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	received := time.Now()

	if elapsed := received.Sub(start); elapsed < delay {
		t.Errorf("response after %v, want at least %v", elapsed, delay)
	}
	if held := received.Sub(time.Unix(0, upstreamDone.Load())); held < delay {
		t.Errorf("response held %v after the upstream finished, want at least %v", held, delay)
	}
	if resp.StatusCode != http.StatusCreated || string(body) != `{"data":{"id":"order-1"}}` {
		t.Errorf("got %d %q", resp.StatusCode, body)
	}
	if resp.ContentLength != int64(len(body)) {
		t.Errorf("Content-Length = %d, want %d", resp.ContentLength, len(body))
	}
}

func TestDelayStopsWhenClientDisconnects(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, logs := newProxy(t, up.server.URL)

	ctx, cancel := context.WithTimeout(t.Context(), 150*time.Millisecond)
	defer cancel()
	start := time.Now()
	resp, err := postOrder(t, ctx, proxy.URL, map[string]string{
		"X-Lab-Fault":          "delay_response_after_commit",
		"X-Lab-Fault-Delay-Ms": "10000",
	})
	if err == nil {
		resp.Body.Close()
		t.Fatal("request succeeded, want a client timeout")
	}

	line := logs.requestLogs(t, 1)[0]
	if line["outcome"] != outcomeClientGone {
		t.Errorf("log line = %v", line)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("proxy kept the request for %v after the client left", elapsed)
	}
	if n := up.calls.Load(); n != 1 {
		t.Errorf("upstream calls = %d, want 1", n)
	}
}

func TestTemporaryUnavailable(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, _ := newProxy(t, up.server.URL)

	resp, err := postOrder(t, t.Context(), proxy.URL, map[string]string{"X-Lab-Fault": "temporary_unavailable"})
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") != "1" {
		t.Errorf("Retry-After = %q, want 1", resp.Header.Get("Retry-After"))
	}
	got := decodeError(t, resp)
	if got != (errorDetail{Code: "TEMPORARILY_UNAVAILABLE", Message: "Injected by fault proxy."}) {
		t.Errorf("error = %+v", got)
	}
	if n := up.calls.Load(); n != 0 {
		t.Errorf("upstream calls = %d, want 0", n)
	}
}

func TestInvalidFaultIsRejectedWithoutForwarding(t *testing.T) {
	cases := []map[string]string{
		{"X-Lab-Fault": "explode"},
		{"X-Lab-Fault": "delay_response_after_commit"},
		{"X-Lab-Fault": "delay_response_after_commit", "X-Lab-Fault-Delay-Ms": "0"},
		{"X-Lab-Fault": "delay_response_after_commit", "X-Lab-Fault-Delay-Ms": "10001"},
		{"X-Lab-Fault": "none", "X-Lab-Fault-Delay-Ms": "5"},
	}
	up := newUpstream(t, createdOrder)
	proxy, logs := newProxy(t, up.server.URL)

	for _, headers := range cases {
		resp, err := postOrder(t, t.Context(), proxy.URL, headers)
		if err != nil {
			t.Fatalf("%v: request failed: %v", headers, err)
		}
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("%v: status = %d, want 400", headers, resp.StatusCode)
		}
		if got := decodeError(t, resp); got.Code != "INVALID_FAULT" || got.Message == "" {
			t.Errorf("%v: error = %+v", headers, got)
		}
	}

	if n := up.calls.Load(); n != 0 {
		t.Errorf("upstream calls = %d, want 0", n)
	}
	for _, line := range logs.requestLogs(t, len(cases)) {
		if line["fault"] != "invalid" || line["status"] != float64(http.StatusBadRequest) {
			t.Errorf("log line = %v", line)
		}
	}
}

func TestHealthzIsAnsweredByProxy(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, _ := newProxy(t, up.server.URL)

	resp, err := client().Get(proxy.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != `{"status":"ok"}` {
		t.Errorf("got %d %q", resp.StatusCode, body)
	}

	resp, err = client().Post(proxy.URL+"/healthz", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /healthz status = %d, want 405", resp.StatusCode)
	}

	if n := up.calls.Load(); n != 0 {
		t.Errorf("upstream calls = %d, want 0", n)
	}
}

func TestUnreachableUpstreamReturns502(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	proxy, logs := newProxy(t, closed.URL)

	resp, err := postOrder(t, t.Context(), proxy.URL, nil)
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	if resp.StatusCode != http.StatusBadGateway {
		t.Errorf("status = %d, want 502", resp.StatusCode)
	}
	if got := decodeError(t, resp); got.Code != "UPSTREAM_UNAVAILABLE" {
		t.Errorf("error = %+v", got)
	}
	if line := logs.requestLogs(t, 1)[0]; line["outcome"] != outcomeUpstreamFailed {
		t.Errorf("log line = %v", line)
	}
}

func TestRequestLogLine(t *testing.T) {
	up := newUpstream(t, createdOrder)
	proxy, logs := newProxy(t, up.server.URL)

	resp, err := postOrder(t, t.Context(), proxy.URL, map[string]string{"X-Lab-Fault": "none"})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	line := logs.requestLogs(t, 1)[0]
	want := map[string]any{
		"level":           "INFO",
		"method":          http.MethodPost,
		"path":            "/api/orders",
		"fault":           "none",
		"upstream_status": float64(http.StatusCreated),
		"status":          float64(http.StatusCreated),
		"outcome":         outcomeResponded,
	}
	for key, value := range want {
		if line[key] != value {
			t.Errorf("%s = %v, want %v", key, line[key], value)
		}
	}
	if d, ok := line["duration_ms"].(float64); !ok || d < 0 {
		t.Errorf("duration_ms = %v", line["duration_ms"])
	}
}

// rawRequestError sends one request over a bare TCP connection and returns
// the error from reading the reply, which exposes how the proxy closed it.
func rawRequestError(t *testing.T, addr, mode string) error {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	body := `{"productCode":"BOOK-01","quantity":1}`
	fmt.Fprintf(conn, "POST /api/orders HTTP/1.1\r\nHost: lab\r\nX-Lab-Fault: %s\r\n"+
		"Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", mode, len(body), body)

	reply, err := io.ReadAll(conn)
	if len(reply) > 0 {
		t.Errorf("got %d bytes of reply, want none: %q", len(reply), reply)
	}
	return err
}

func mergeHeaders(maps ...map[string]string) map[string]string {
	out := map[string]string{}
	for _, m := range maps {
		for key, value := range m {
			out[key] = value
		}
	}
	return out
}

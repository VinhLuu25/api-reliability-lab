// Package faultproxy implements an HTTP reverse proxy that injects one
// fault per request, chosen by the client through request headers.
package faultproxy

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"time"

	"github.com/VinhLuu25/api-reliability-lab/proxy/internal/fault"
)

// maxBufferedBody bounds the upstream response read into memory for the
// after-commit faults. Order API responses are a few hundred bytes.
const maxBufferedBody = 10 << 20

// upstreamIdleTimeout is kept below Node's default keep-alive timeout (5 s)
// so the proxy never reuses a connection the API is about to close.
const upstreamIdleTimeout = 4 * time.Second

// Outcome values for the request log.
const (
	outcomeResponded      = "responded"
	outcomeReset          = "reset"
	outcomeClientGone     = "client_disconnected"
	outcomeUpstreamFailed = "upstream_error"
)

// errDropResponse tells the error handler to reset the client connection
// instead of sending the upstream response.
var errDropResponse = errors.New("response dropped by fault injection")

// Proxy forwards requests to one upstream and applies the fault each request
// asks for. It also answers GET /healthz itself.
type Proxy struct {
	reverse *httputil.ReverseProxy
	logger  *slog.Logger
}

// New returns a proxy to upstream that writes one log line per request.
func New(upstream *url.URL, logger *slog.Logger) *Proxy {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConnsPerHost = 128
	transport.IdleConnTimeout = upstreamIdleTimeout

	p := &Proxy{logger: logger}
	p.reverse = &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstream)
			pr.SetXForwarded()
			fault.Strip(pr.Out.Header)
		},
		Transport:      transport,
		ModifyResponse: p.modifyResponse,
		ErrorHandler:   p.handleError,
		ErrorLog:       slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
	return p
}

// requestState carries what one request needs across the reverse proxy
// callbacks, and what its log line reports.
type requestState struct {
	spec           fault.Spec
	upstreamStatus int
	outcome        string
}

type stateKey struct{}

func stateFrom(ctx context.Context) *requestState {
	state, _ := ctx.Value(stateKey{}).(*requestState)
	return state
}

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" {
		serveHealth(w, r)
		return
	}

	start := time.Now()
	state := &requestState{outcome: outcomeResponded}
	recorder := &statusRecorder{ResponseWriter: w}
	// Deferred so the line is written even when the handler aborts.
	defer func() { p.logRequest(r, state, recorder.status, time.Since(start)) }()

	spec, err := fault.Parse(r.Header)
	if err != nil {
		writeError(recorder, http.StatusBadRequest, "INVALID_FAULT", err.Error())
		return
	}
	state.spec = spec

	switch spec.Mode {
	case fault.TemporaryUnavailable:
		recorder.Header().Set("Retry-After", "1")
		writeError(recorder, http.StatusServiceUnavailable, "TEMPORARILY_UNAVAILABLE", "Injected by fault proxy.")
	case fault.ResetBeforeForward:
		state.outcome = outcomeReset
		resetConnection(recorder)
	default:
		ctx := context.WithValue(r.Context(), stateKey{}, state)
		p.reverse.ServeHTTP(recorder, r.WithContext(ctx))
	}
}

// modifyResponse runs once the upstream has answered. For the after-commit
// faults it reads the whole body first: only then has the API finished the
// request, so the fault cannot interrupt the work itself.
func (p *Proxy) modifyResponse(res *http.Response) error {
	state := stateFrom(res.Request.Context())
	state.upstreamStatus = res.StatusCode
	if !state.spec.AfterCommit() {
		return nil
	}

	body, err := io.ReadAll(io.LimitReader(res.Body, maxBufferedBody+1))
	if err != nil {
		return fmt.Errorf("read upstream response: %w", err)
	}
	if len(body) > maxBufferedBody {
		return fmt.Errorf("upstream response exceeds %d bytes", maxBufferedBody)
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	res.ContentLength = int64(len(body))
	res.Header.Del("Content-Length")

	switch state.spec.Mode {
	case fault.DropResponseAfterCommit:
		return errDropResponse
	case fault.DelayResponseAfterCommit:
		timer := time.NewTimer(state.spec.Delay)
		defer timer.Stop()
		select {
		case <-timer.C:
			return nil
		case <-res.Request.Context().Done():
			return res.Request.Context().Err()
		}
	}
	return nil
}

// handleError receives transport failures and errors from modifyResponse,
// including the deliberate errDropResponse.
func (p *Proxy) handleError(w http.ResponseWriter, r *http.Request, err error) {
	state := stateFrom(r.Context())
	switch {
	case errors.Is(err, errDropResponse):
		state.outcome = outcomeReset
		resetConnection(w)
	case r.Context().Err() != nil:
		// The client went away; there is nobody to answer.
		state.outcome = outcomeClientGone
	default:
		state.outcome = outcomeUpstreamFailed
		p.logger.Warn("upstream request failed", "path", r.URL.Path, "error", err)
		writeError(w, http.StatusBadGateway, "UPSTREAM_UNAVAILABLE", "The fault proxy could not get a response from the API.")
	}
}

// resetConnection closes the client connection with a TCP RST and sends no
// HTTP response. SO_LINGER with a zero timeout makes close() discard unsent
// data and send RST instead of the normal FIN handshake.
func resetConnection(w http.ResponseWriter) {
	conn, _, err := http.NewResponseController(w).Hijack()
	if err != nil {
		// Not hijackable (for example HTTP/2): abort the response instead,
		// which also leaves the client without one.
		panic(http.ErrAbortHandler)
	}
	if tcp, ok := conn.(*net.TCPConn); ok {
		_ = tcp.SetLinger(0)
	}
	_ = conn.Close()
}

func (p *Proxy) logRequest(r *http.Request, state *requestState, status int, elapsed time.Duration) {
	mode := string(state.spec.Mode)
	if mode == "" {
		mode = "invalid"
	}
	p.logger.LogAttrs(r.Context(), slog.LevelInfo, "request",
		slog.String("method", r.Method),
		slog.String("path", r.URL.Path),
		slog.String("fault", mode),
		slog.Int("upstream_status", state.upstreamStatus),
		slog.Int("status", status),
		slog.String("outcome", state.outcome),
		slog.Float64("duration_ms", float64(elapsed.Microseconds())/1000),
	)
}

func serveHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for /healthz.")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, `{"status":"ok"}`)
}

// statusRecorder remembers the status code sent to the client. Unwrap lets
// http.ResponseController reach the underlying writer to hijack and flush.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (s *statusRecorder) WriteHeader(code int) {
	// 1xx responses are informational; the final status comes later.
	if s.status == 0 && code >= 200 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	return s.ResponseWriter.Write(b)
}

func (s *statusRecorder) Unwrap() http.ResponseWriter {
	return s.ResponseWriter
}

package main

import (
	"context"
	"io"
	"net/http"
	"testing"
	"time"
)

func envOf(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func TestLoadConfigDefaults(t *testing.T) {
	cfg, err := loadConfig(envOf(nil))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.listenAddr != defaultListenAddr || cfg.upstream.String() != defaultUpstreamURL {
		t.Errorf("got %s -> %s", cfg.listenAddr, cfg.upstream)
	}
}

func TestLoadConfigFromEnvironment(t *testing.T) {
	cfg, err := loadConfig(envOf(map[string]string{
		"LISTEN_ADDR":  "0.0.0.0:8080",
		"UPSTREAM_URL": "http://api:3001",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.listenAddr != "0.0.0.0:8080" || cfg.upstream.String() != "http://api:3001" {
		t.Errorf("got %s -> %s", cfg.listenAddr, cfg.upstream)
	}
}

func TestLoadConfigRejectsInvalidValues(t *testing.T) {
	cases := []map[string]string{
		{"LISTEN_ADDR": "8080"},
		{"UPSTREAM_URL": "api:3001"},
		{"UPSTREAM_URL": "ftp://api:3001"},
		{"UPSTREAM_URL": "http://"},
		{"UPSTREAM_URL": "http://api:3001/?x=1"},
		{"UPSTREAM_URL": "http://api:3001/#top"},
	}
	for _, env := range cases {
		if _, err := loadConfig(envOf(env)); err == nil {
			t.Errorf("%v: want an error", env)
		}
	}
}

func TestRunServesHealthAndShutsDownGracefully(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	ready := make(chan string, 1)
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, envOf(map[string]string{"LISTEN_ADDR": "127.0.0.1:0"}), io.Discard, ready)
	}()

	var addr string
	select {
	case addr = <-ready:
	case err := <-done:
		t.Fatalf("run exited early: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("proxy did not start")
	}

	resp, err := http.Get("http://" + addr + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("healthz status = %d", resp.StatusCode)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("run returned %v, want nil", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("proxy did not shut down")
	}
}

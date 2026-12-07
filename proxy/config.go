package main

import (
	"fmt"
	"net"
	"net/url"
)

const (
	defaultListenAddr  = "127.0.0.1:8080"
	defaultUpstreamURL = "http://127.0.0.1:3001"
)

type config struct {
	listenAddr string
	upstream   *url.URL
}

// loadConfig reads LISTEN_ADDR and UPSTREAM_URL, applying local defaults.
func loadConfig(getenv func(string) string) (config, error) {
	listenAddr := valueOr(getenv("LISTEN_ADDR"), defaultListenAddr)
	if _, _, err := net.SplitHostPort(listenAddr); err != nil {
		return config{}, fmt.Errorf("LISTEN_ADDR %q must be host:port: %w", listenAddr, err)
	}

	rawUpstream := valueOr(getenv("UPSTREAM_URL"), defaultUpstreamURL)
	upstream, err := url.Parse(rawUpstream)
	if err != nil {
		return config{}, fmt.Errorf("UPSTREAM_URL: %w", err)
	}
	if (upstream.Scheme != "http" && upstream.Scheme != "https") || upstream.Host == "" {
		return config{}, fmt.Errorf("UPSTREAM_URL %q must be an absolute http or https URL", rawUpstream)
	}
	if upstream.RawQuery != "" || upstream.Fragment != "" {
		return config{}, fmt.Errorf("UPSTREAM_URL %q must not have a query or fragment", rawUpstream)
	}

	return config{listenAddr: listenAddr, upstream: upstream}, nil
}

func valueOr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

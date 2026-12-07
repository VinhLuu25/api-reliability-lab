package fault

import (
	"net/http"
	"testing"
	"time"
)

func TestParseValidHeaders(t *testing.T) {
	tests := []struct {
		name    string
		headers map[string][]string
		want    Spec
	}{
		{"absent header means none", nil, Spec{Mode: None}},
		{"explicit none", map[string][]string{HeaderMode: {"none"}}, Spec{Mode: None}},
		{"drop", map[string][]string{HeaderMode: {"drop_response_after_commit"}}, Spec{Mode: DropResponseAfterCommit}},
		{"unavailable", map[string][]string{HeaderMode: {"temporary_unavailable"}}, Spec{Mode: TemporaryUnavailable}},
		{"reset", map[string][]string{HeaderMode: {"reset_before_forward"}}, Spec{Mode: ResetBeforeForward}},
		{"surrounding spaces are ignored", map[string][]string{HeaderMode: {" none "}}, Spec{Mode: None}},
		{
			"delay with milliseconds",
			map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"250"}},
			Spec{Mode: DelayResponseAfterCommit, Delay: 250 * time.Millisecond},
		},
		{
			"delay at lower bound",
			map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"1"}},
			Spec{Mode: DelayResponseAfterCommit, Delay: time.Millisecond},
		},
		{
			"delay at upper bound",
			map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"10000"}},
			Spec{Mode: DelayResponseAfterCommit, Delay: 10 * time.Second},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Parse(headerOf(tt.headers))
			if err != nil {
				t.Fatalf("Parse() error = %v", err)
			}
			if got != tt.want {
				t.Fatalf("Parse() = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestParseRejectsInvalidHeaders(t *testing.T) {
	tests := []struct {
		name    string
		headers map[string][]string
	}{
		{"unknown mode", map[string][]string{HeaderMode: {"explode"}}},
		{"empty mode", map[string][]string{HeaderMode: {""}}},
		{"mode in wrong case", map[string][]string{HeaderMode: {"NONE"}}},
		{"mode sent twice", map[string][]string{HeaderMode: {"none", "none"}}},
		{"delay without value", map[string][]string{HeaderMode: {"delay_response_after_commit"}}},
		{"delay not a number", map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"soon"}}},
		{"delay below range", map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"0"}}},
		{"delay above range", map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"10001"}}},
		{"delay fractional", map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"1.5"}}},
		{"delay sent twice", map[string][]string{HeaderMode: {"delay_response_after_commit"}, HeaderDelayMs: {"5", "5"}}},
		{"delay with another mode", map[string][]string{HeaderMode: {"none"}, HeaderDelayMs: {"5"}}},
		{"delay without mode", map[string][]string{HeaderDelayMs: {"5"}}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got, err := Parse(headerOf(tt.headers)); err == nil {
				t.Fatalf("Parse() = %+v, want an error", got)
			}
		})
	}
}

func TestSpecPredicates(t *testing.T) {
	tests := []struct {
		mode        Mode
		forwards    bool
		afterCommit bool
	}{
		{None, true, false},
		{DropResponseAfterCommit, true, true},
		{DelayResponseAfterCommit, true, true},
		{TemporaryUnavailable, false, false},
		{ResetBeforeForward, false, false},
	}

	for _, tt := range tests {
		spec := Spec{Mode: tt.mode}
		if spec.Forwards() != tt.forwards {
			t.Errorf("%s: Forwards() = %v, want %v", tt.mode, spec.Forwards(), tt.forwards)
		}
		if spec.AfterCommit() != tt.afterCommit {
			t.Errorf("%s: AfterCommit() = %v, want %v", tt.mode, spec.AfterCommit(), tt.afterCommit)
		}
	}
}

func TestStripRemovesOnlyFaultHeaders(t *testing.T) {
	h := http.Header{}
	h.Set(HeaderMode, "none")
	h.Set(HeaderDelayMs, "5")
	h.Set("Idempotency-Key", "run-1")

	Strip(h)

	if h.Get(HeaderMode) != "" || h.Get(HeaderDelayMs) != "" {
		t.Fatalf("fault headers survived Strip: %v", h)
	}
	if h.Get("Idempotency-Key") != "run-1" {
		t.Fatalf("Strip removed an unrelated header: %v", h)
	}
}

// headerOf canonicalises keys the way net/http does for incoming requests.
func headerOf(values map[string][]string) http.Header {
	h := http.Header{}
	for key, vs := range values {
		for _, v := range vs {
			h.Add(key, v)
		}
	}
	return h
}

// Package fault parses the fault-injection headers a client sends to the
// proxy and describes the fault to apply to that single request.
package fault

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Request headers that control fault injection. The proxy removes both
// before forwarding, so the API never sees them.
const (
	HeaderMode    = "X-Lab-Fault"
	HeaderDelayMs = "X-Lab-Fault-Delay-Ms"
)

// Mode names one fault behaviour.
type Mode string

const (
	// None forwards the request unchanged.
	None Mode = "none"
	// DropResponseAfterCommit forwards the request, waits for the complete
	// upstream response, then resets the client connection without
	// replying. The API has done the work; the client cannot know that.
	DropResponseAfterCommit Mode = "drop_response_after_commit"
	// DelayResponseAfterCommit forwards the request, waits for the complete
	// upstream response, then holds it back for a fixed delay.
	DelayResponseAfterCommit Mode = "delay_response_after_commit"
	// TemporaryUnavailable answers 503 without forwarding.
	TemporaryUnavailable Mode = "temporary_unavailable"
	// ResetBeforeForward resets the client connection without forwarding:
	// the request is lost before the API sees it.
	ResetBeforeForward Mode = "reset_before_forward"
)

// Delay bounds for DelayResponseAfterCommit, in milliseconds.
const (
	MinDelayMs = 1
	MaxDelayMs = 10_000
)

// Spec is the fault to apply to one request.
type Spec struct {
	Mode Mode
	// Delay is set only for DelayResponseAfterCommit.
	Delay time.Duration
}

// Forwards reports whether the request reaches the upstream at all.
func (s Spec) Forwards() bool {
	return s.Mode != TemporaryUnavailable && s.Mode != ResetBeforeForward
}

// AfterCommit reports whether the fault acts on a complete upstream
// response, which therefore has to be read in full first.
func (s Spec) AfterCommit() bool {
	return s.Mode == DropResponseAfterCommit || s.Mode == DelayResponseAfterCommit
}

// Parse reads the fault headers. A missing X-Lab-Fault header means None.
// The returned error message is safe to show to the client.
func Parse(h http.Header) (Spec, error) {
	values := h.Values(HeaderMode)
	delayValues := h.Values(HeaderDelayMs)

	if len(values) > 1 {
		return Spec{}, fmt.Errorf("%s must be sent once", HeaderMode)
	}
	if len(delayValues) > 1 {
		return Spec{}, fmt.Errorf("%s must be sent once", HeaderDelayMs)
	}

	mode := None
	if len(values) == 1 {
		mode = Mode(strings.TrimSpace(values[0]))
	}

	switch mode {
	case None, DropResponseAfterCommit, TemporaryUnavailable, ResetBeforeForward:
		if len(delayValues) > 0 {
			return Spec{}, fmt.Errorf("%s is only allowed with %s", HeaderDelayMs, DelayResponseAfterCommit)
		}
		return Spec{Mode: mode}, nil
	case DelayResponseAfterCommit:
		if len(delayValues) == 0 {
			return Spec{}, fmt.Errorf("%s requires %s", DelayResponseAfterCommit, HeaderDelayMs)
		}
		ms, err := strconv.Atoi(strings.TrimSpace(delayValues[0]))
		if err != nil || ms < MinDelayMs || ms > MaxDelayMs {
			return Spec{}, fmt.Errorf("%s must be an integer from %d to %d", HeaderDelayMs, MinDelayMs, MaxDelayMs)
		}
		return Spec{Mode: mode, Delay: time.Duration(ms) * time.Millisecond}, nil
	default:
		return Spec{}, fmt.Errorf("unknown %s value %q", HeaderMode, mode)
	}
}

// Strip removes the fault headers so they are not forwarded.
func Strip(h http.Header) {
	h.Del(HeaderMode)
	h.Del(HeaderDelayMs)
}

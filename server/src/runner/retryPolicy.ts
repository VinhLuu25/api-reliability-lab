export type RetryPolicy = {
  baseDelayMs: number;
  maxDelayMs: number;
};

// What a single attempt looked like from the client's side.
export type AttemptOutcome =
  | { kind: "response"; status: number }
  // The client stopped waiting. The server may still have done the work.
  | { kind: "timeout" }
  // The connection failed (refused, reset, closed). Before or after the
  // server did the work cannot be known from here.
  | { kind: "network_error"; code: string };

const retryableStatuses = new Set([408, 429, 500, 502, 503, 504]);

export function isSuccess(outcome: AttemptOutcome): boolean {
  return (
    outcome.kind === "response" && outcome.status >= 200 && outcome.status < 300
  );
}

// Client errors such as 400 or 409 will fail again unchanged, so they are
// final. Transport failures and overload responses are worth another try.
export function isRetryable(outcome: AttemptOutcome): boolean {
  if (outcome.kind === "response") return retryableStatuses.has(outcome.status);
  return true;
}

// Exponential backoff with "full jitter": wait a random time between 0 and
// the exponential cap, so clients that failed together do not retry together.
// `failedAttempt` is 1 for the first failure.
export function fullJitterDelay(
  failedAttempt: number,
  policy: RetryPolicy,
  random: () => number,
): number {
  const cap = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * 2 ** (failedAttempt - 1),
  );
  return Math.floor(random() * cap);
}

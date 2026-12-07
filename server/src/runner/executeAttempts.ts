import type { Clock } from "./clock.js";
import { systemClock } from "./clock.js";
import type { AttemptOutcome, RetryPolicy } from "./retryPolicy.js";
import { fullJitterDelay, isRetryable, isSuccess } from "./retryPolicy.js";

// Performs one attempt. It must stop work when `signal` aborts.
export type SendAttempt = (
  attempt: number,
  signal: AbortSignal,
) => Promise<AttemptOutcome>;

export type AttemptRecord = {
  attempt: number;
  startedAt: number;
  endedAt: number;
  outcome: AttemptOutcome;
  // Set when another attempt follows.
  backoffMs?: number;
};

export type StopReason =
  | "succeeded"
  | "non_retryable"
  | "attempts_exhausted"
  | "deadline_exceeded"
  | "cancelled";

export type ExecutionResult = {
  attempts: AttemptRecord[];
  stopReason: StopReason;
};

export type ExecuteOptions = {
  send: SendAttempt;
  maxAttempts: number;
  attemptTimeoutMs: number;
  // Budget for the whole operation, including backoff waits.
  deadlineMs: number;
  retry: RetryPolicy;
  clock?: Clock;
  random?: () => number;
  // Cancels the whole operation, for example on shutdown.
  signal?: AbortSignal;
  // Called once per attempt when its record is final (backoff included),
  // before any wait. A rejection aborts the operation.
  onAttempt?: (record: AttemptRecord) => void | Promise<void>;
};

const timedOut = Symbol("timedOut");

export async function executeAttempts(
  options: ExecuteOptions,
): Promise<ExecutionResult> {
  const clock = options.clock ?? systemClock;
  const random = options.random ?? Math.random;
  const deadline = clock.now() + options.deadlineMs;
  const attempts: AttemptRecord[] = [];

  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    if (options.signal?.aborted) return { attempts, stopReason: "cancelled" };

    const remaining = deadline - clock.now();
    if (remaining <= 0) return { attempts, stopReason: "deadline_exceeded" };

    const startedAt = clock.now();
    const outcome = await runAttempt(
      options.send,
      attempt,
      Math.min(options.attemptTimeoutMs, remaining),
      clock,
      options.signal,
    );
    const record: AttemptRecord = {
      attempt,
      startedAt,
      endedAt: clock.now(),
      outcome,
    };
    attempts.push(record);

    let stopReason = stopAfter(outcome, attempt, options);
    if (stopReason === undefined) {
      const backoffMs = fullJitterDelay(attempt, options.retry, random);
      // Do not sleep into a deadline that no attempt could meet anyway.
      if (clock.now() + backoffMs >= deadline) {
        stopReason = "deadline_exceeded";
      } else {
        record.backoffMs = backoffMs;
      }
    }

    await options.onAttempt?.(record);
    if (stopReason !== undefined) return { attempts, stopReason };

    if (!(await clock.sleep(record.backoffMs!, options.signal))) {
      return { attempts, stopReason: "cancelled" };
    }
  }

  // Only reached when maxAttempts < 1; otherwise the last attempt stops above.
  return { attempts, stopReason: "attempts_exhausted" };
}

function stopAfter(
  outcome: AttemptOutcome,
  attempt: number,
  options: ExecuteOptions,
): StopReason | undefined {
  if (options.signal?.aborted) return "cancelled";
  if (isSuccess(outcome)) return "succeeded";
  if (!isRetryable(outcome)) return "non_retryable";
  if (attempt >= options.maxAttempts) return "attempts_exhausted";
  return undefined;
}

async function runAttempt(
  send: SendAttempt,
  attempt: number,
  timeoutMs: number,
  clock: Clock,
  outerSignal: AbortSignal | undefined,
): Promise<AttemptOutcome> {
  // One controller per attempt: aborting it cancels only this attempt.
  const attemptController = new AbortController();
  const timerController = new AbortController();
  const signal = outerSignal
    ? AbortSignal.any([attemptController.signal, outerSignal])
    : attemptController.signal;

  const sending = send(attempt, signal).catch(
    (error: unknown): AttemptOutcome => ({
      kind: "network_error",
      code: errorCode(error),
    }),
  );
  // A cancelled timer never settles, so it can only win by elapsing.
  const timer = clock
    .sleep(timeoutMs, timerController.signal)
    .then((elapsed) =>
      elapsed ? timedOut : new Promise<never>(() => undefined),
    );

  const winner = await Promise.race([sending, timer]);
  if (winner === timedOut) {
    attemptController.abort();
    return { kind: "timeout" };
  }
  timerController.abort();
  return winner;
}

// fetch() wraps socket errors: the useful code (ECONNRESET, ECONNREFUSED…)
// is on `error.cause`.
export function errorCode(error: unknown): string {
  for (const candidate of [
    (error as { cause?: unknown } | undefined)?.cause,
    error,
  ]) {
    const code = (candidate as { code?: unknown } | undefined)?.code;
    if (typeof code === "string") return code;
  }
  return "UNKNOWN";
}

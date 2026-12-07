import assert from "node:assert/strict";
import { test } from "node:test";
import { errorCode, executeAttempts } from "../src/runner/executeAttempts.js";
import type { SendAttempt } from "../src/runner/executeAttempts.js";
import type { AttemptOutcome } from "../src/runner/retryPolicy.js";
import { fullJitterDelay, isRetryable } from "../src/runner/retryPolicy.js";
import { systemClock } from "../src/runner/clock.js";
import { FakeClock } from "./support/fakeClock.js";

const retry = { baseDelayMs: 200, maxDelayMs: 1_000 };

function respond(status: number): AttemptOutcome {
  return { kind: "response", status };
}

// Each attempt takes `latencyMs` of virtual time, then returns the next
// scripted outcome. A thrown Error simulates a broken connection.
function scripted(
  clock: FakeClock,
  outcomes: (AttemptOutcome | Error)[],
  latencyMs = 50,
): SendAttempt {
  return async (attempt, signal) => {
    await clock.sleep(latencyMs, signal);
    if (signal.aborted) throw new Error("aborted");
    const next = outcomes[Math.min(attempt, outcomes.length) - 1]!;
    if (next instanceof Error) throw next;
    return next;
  };
}

test("full jitter stays between zero and the capped exponential delay", () => {
  assert.equal(
    fullJitterDelay(1, retry, () => 0),
    0,
  );
  assert.equal(
    fullJitterDelay(1, retry, () => 0.999),
    199,
  );
  assert.equal(
    fullJitterDelay(2, retry, () => 0.5),
    200,
  );
  assert.equal(
    fullJitterDelay(3, retry, () => 0.5),
    400,
  );
  // 200 * 2^4 = 3200, capped at maxDelayMs.
  assert.equal(
    fullJitterDelay(5, retry, () => 0.5),
    500,
  );
});

test("only transport failures and overload statuses are retryable", () => {
  assert.equal(isRetryable({ kind: "timeout" }), true);
  assert.equal(
    isRetryable({ kind: "network_error", code: "ECONNRESET" }),
    true,
  );
  for (const status of [408, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryable(respond(status)), true, String(status));
  }
  for (const status of [400, 404, 409, 422]) {
    assert.equal(isRetryable(respond(status)), false, String(status));
  }
});

test("a first-attempt success needs no retry", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(201)]),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
  });
  assert.equal(result.stopReason, "succeeded");
  assert.deepEqual(result.attempts, [
    { attempt: 1, startedAt: 0, endedAt: 50, outcome: respond(201) },
  ]);
});

test("a 503 is retried after a jittered backoff", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(503), respond(201)]),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0.5,
  });
  assert.equal(result.stopReason, "succeeded");
  assert.deepEqual(
    result.attempts.map(({ startedAt, endedAt, backoffMs }) => ({
      startedAt,
      endedAt,
      backoffMs,
    })),
    [
      { startedAt: 0, endedAt: 50, backoffMs: 100 },
      { startedAt: 150, endedAt: 200, backoffMs: undefined },
    ],
  );
});

test("a slow attempt times out and its request is aborted", async () => {
  const clock = new FakeClock();
  const signals: AbortSignal[] = [];
  const result = await executeAttempts({
    send: async (attempt, signal) => {
      signals.push(signal);
      if (attempt === 1) {
        await clock.sleep(5_000, signal);
        throw new Error("aborted");
      }
      return respond(200);
    },
    maxAttempts: 2,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0,
  });
  assert.equal(result.stopReason, "succeeded");
  assert.deepEqual(result.attempts[0], {
    attempt: 1,
    startedAt: 0,
    endedAt: 1_000,
    outcome: { kind: "timeout" },
    backoffMs: 0,
  });
  assert.equal(signals[0]!.aborted, true);
  assert.equal(signals[1]!.aborted, false);
});

test("a client error is final and is not retried", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(409), respond(201)]),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
  });
  assert.equal(result.stopReason, "non_retryable");
  assert.equal(result.attempts.length, 1);
});

test("retries stop at maxAttempts with growing backoff caps", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(503)]),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0.999,
  });
  assert.equal(result.stopReason, "attempts_exhausted");
  assert.deepEqual(
    result.attempts.map((record) => record.backoffMs),
    [199, 399, undefined],
  );
});

test("broken connections are recorded with their error code and retried", async () => {
  const clock = new FakeClock();
  const reset = new TypeError("fetch failed", {
    cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
  });
  const result = await executeAttempts({
    send: scripted(clock, [reset, respond(200)]),
    maxAttempts: 2,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0,
  });
  assert.equal(result.stopReason, "succeeded");
  assert.deepEqual(result.attempts[0]!.outcome, {
    kind: "network_error",
    code: "ECONNRESET",
  });
});

test("the deadline bounds the whole operation, including the last attempt", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(200)], 5_000),
    maxAttempts: 5,
    attemptTimeoutMs: 1_000,
    deadlineMs: 1_500,
    retry,
    clock,
    random: () => 0,
  });
  assert.equal(result.stopReason, "deadline_exceeded");
  // The second attempt only gets the 500 ms left before the deadline.
  assert.deepEqual(
    result.attempts.map(({ startedAt, endedAt }) => [startedAt, endedAt]),
    [
      [0, 1_000],
      [1_000, 1_500],
    ],
  );
});

test("no backoff is started when it would end past the deadline", async () => {
  const clock = new FakeClock();
  const result = await executeAttempts({
    send: scripted(clock, [respond(503)], 900),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 1_000,
    retry,
    clock,
    random: () => 0.999,
  });
  assert.equal(result.stopReason, "deadline_exceeded");
  assert.equal(result.attempts.length, 1);
  assert.equal(clock.now(), 900);
});

test("cancelling during a backoff stops without another attempt", async () => {
  const clock = new FakeClock();
  const controller = new AbortController();
  const result = await executeAttempts({
    send: async (attempt, signal) => {
      await clock.sleep(50, signal);
      if (attempt === 1) {
        // Cancel shortly after this failure, while the runner waits to retry.
        void clock.sleep(10).then(() => controller.abort());
      }
      return respond(503);
    },
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0.999,
    signal: controller.signal,
  });
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.attempts.length, 1);
});

test("errorCode prefers the socket code that fetch puts on the cause", () => {
  assert.equal(
    errorCode(
      new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }),
    ),
    "ECONNREFUSED",
  );
  assert.equal(
    errorCode(Object.assign(new Error(), { code: "EPIPE" })),
    "EPIPE",
  );
  assert.equal(errorCode("boom"), "UNKNOWN");
});

test("the system clock stops sleeping as soon as it is aborted", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  const started = Date.now();
  assert.equal(await systemClock.sleep(5_000, controller.signal), false);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(await systemClock.sleep(1), true);
});

test("onAttempt sees each final record before the backoff wait", async () => {
  const clock = new FakeClock();
  const seen: { attempt: number; backoffMs?: number; at: number }[] = [];
  const result = await executeAttempts({
    send: scripted(clock, [respond(503), respond(201)]),
    maxAttempts: 3,
    attemptTimeoutMs: 1_000,
    deadlineMs: 10_000,
    retry,
    clock,
    random: () => 0.5,
    onAttempt(record) {
      seen.push({
        attempt: record.attempt,
        backoffMs: record.backoffMs,
        at: clock.now(),
      });
    },
  });
  assert.equal(result.stopReason, "succeeded");
  assert.deepEqual(seen, [
    { attempt: 1, backoffMs: 100, at: 50 },
    { attempt: 2, backoffMs: undefined, at: 200 },
  ]);
});

test("a failing onAttempt aborts the operation", async () => {
  const clock = new FakeClock();
  let sent = 0;
  await assert.rejects(
    executeAttempts({
      send: async () => {
        sent++;
        return respond(503);
      },
      maxAttempts: 3,
      attemptTimeoutMs: 1_000,
      deadlineMs: 10_000,
      retry,
      clock,
      onAttempt() {
        throw new Error("Storage unavailable");
      },
    }),
    { message: "Storage unavailable" },
  );
  assert.equal(sent, 1);
});

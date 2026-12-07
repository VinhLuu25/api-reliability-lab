import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOrderSender,
  faultForAttempt,
} from "../src/runner/orderSender.js";
import type { OrderSenderOptions } from "../src/runner/orderSender.js";
import { errorCode } from "../src/runner/executeAttempts.js";

type Captured = { url: string; init: RequestInit };

function capture(status = 201) {
  const requests: Captured[] = [];
  const fakeFetch = (async (url: URL, init: RequestInit) => {
    requests.push({ url: url.toString(), init });
    return new Response(JSON.stringify({ data: {} }), { status });
  }) as typeof fetch;
  return { requests, fakeFetch };
}

const runId = "6f1c1d4e-5d0b-4f43-9a51-6f4f6c0d9b11";

function options(overrides: Partial<OrderSenderOptions>): OrderSenderOptions {
  return {
    targetUrl: "http://proxy.test:8080",
    runId,
    order: { productCode: "BOOK-01", quantity: 2 },
    idempotencyKey: null,
    fault: { kind: "none" },
    ...overrides,
  };
}

test("the fault applies only to the first attempts", () => {
  const fault = {
    kind: "drop_response_after_commit",
    firstAttempts: 2,
  } as const;
  assert.deepEqual(faultForAttempt(fault, 1), fault);
  assert.deepEqual(faultForAttempt(fault, 2), fault);
  assert.deepEqual(faultForAttempt(fault, 3), { kind: "none" });
  assert.deepEqual(faultForAttempt({ kind: "none" }, 1), { kind: "none" });
});

test("sends the order with the run id, key and per-attempt fault headers", async () => {
  const { requests, fakeFetch } = capture();
  const send = createOrderSender(
    options({
      idempotencyKey: "run-" + runId,
      fault: {
        kind: "delay_response_after_commit",
        firstAttempts: 1,
        delayMs: 1500,
      },
      fetch: fakeFetch,
    }),
  );
  const signal = new AbortController().signal;

  assert.deepEqual(await send(1, signal), { kind: "response", status: 201 });
  await send(2, signal);

  assert.equal(requests[0]!.url, "http://proxy.test:8080/api/orders");
  assert.equal(requests[0]!.init.method, "POST");
  assert.equal(requests[0]!.init.signal, signal);
  assert.deepEqual(JSON.parse(requests[0]!.init.body as string), {
    productCode: "BOOK-01",
    quantity: 2,
  });
  assert.deepEqual(requests[0]!.init.headers, {
    "Content-Type": "application/json",
    "X-Lab-Run-Id": runId,
    "X-Lab-Fault": "delay_response_after_commit",
    "X-Lab-Fault-Delay-Ms": "1500",
    "Idempotency-Key": "run-" + runId,
  });
  // Same key on the retry; the fault is switched off.
  assert.deepEqual(requests[1]!.init.headers, {
    "Content-Type": "application/json",
    "X-Lab-Run-Id": runId,
    "X-Lab-Fault": "none",
    "Idempotency-Key": "run-" + runId,
  });
});

test("unkeyed mode sends no Idempotency-Key", async () => {
  const { requests, fakeFetch } = capture();
  const send = createOrderSender(options({ fetch: fakeFetch }));
  await send(1, new AbortController().signal);
  const headers = requests[0]!.init.headers as Record<string, string>;
  assert.equal("Idempotency-Key" in headers, false);
});

test("any HTTP status is reported as a response outcome", async () => {
  const { fakeFetch } = capture(503);
  const send = createOrderSender(options({ fetch: fakeFetch }));
  assert.deepEqual(await send(1, new AbortController().signal), {
    kind: "response",
    status: 503,
  });
});

test("a connection failure rejects so the executor records a network error", async () => {
  const failing = (async () => {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("socket hang up"), {
        code: "ECONNRESET",
      }),
    });
  }) as typeof fetch;
  const send = createOrderSender(options({ fetch: failing }));
  await assert.rejects(
    send(1, new AbortController().signal),
    (error: Error) => errorCode(error) === "ECONNRESET",
  );
});

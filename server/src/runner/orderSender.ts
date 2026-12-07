import type { CreateOrderInput } from "../order.js";
import type { ScenarioFault } from "../scenarioExecution.js";
import type { SendAttempt } from "./executeAttempts.js";

export type OrderSenderOptions = {
  // The API itself, or the fault proxy in front of it.
  targetUrl: string;
  runId: string;
  order: CreateOrderInput;
  // The same key on every attempt of a run; null sends no key.
  idempotencyKey: string | null;
  fault: ScenarioFault;
  fetch?: typeof fetch;
};

// The scenario's fault applies to attempts 1..firstAttempts; later attempts
// go through cleanly so a retry has a chance to succeed.
export function faultForAttempt(
  fault: ScenarioFault,
  attempt: number,
): ScenarioFault {
  if (fault.kind === "none" || attempt > fault.firstAttempts) {
    return { kind: "none" };
  }
  return fault;
}

// Headers read (and removed) by the fault proxy.
function faultHeaders(fault: ScenarioFault): Record<string, string> {
  if (fault.kind === "delay_response_after_commit") {
    return {
      "X-Lab-Fault": fault.kind,
      "X-Lab-Fault-Delay-Ms": String(fault.delayMs),
    };
  }
  return { "X-Lab-Fault": fault.kind };
}

export function createOrderSender(options: OrderSenderOptions): SendAttempt {
  const fetchImpl = options.fetch ?? fetch;
  const url = new URL("/api/orders", options.targetUrl);
  const body = JSON.stringify(options.order);

  return async (attempt, signal) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Lab-Run-Id": options.runId,
      ...faultHeaders(faultForAttempt(options.fault, attempt)),
    };
    if (options.idempotencyKey !== null) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal,
    });
    // Read the whole body: a connection cut mid-body is a network error,
    // and reading it lets the connection be reused.
    await response.arrayBuffer();
    return { kind: "response", status: response.status };
  };
}

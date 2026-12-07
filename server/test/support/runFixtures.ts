import { setImmediate } from "node:timers/promises";
import { faultForAttempt } from "../../src/runner/orderSender.js";
import type { Run } from "../../src/runs/run.js";
import type { SenderFactory } from "../../src/runs/runService.js";
import type { CreateScenarioInput } from "../../src/scenario.js";
import { createDefaultExecution } from "../../src/scenarioExecution.js";
import type { ScenarioExecution } from "../../src/scenarioExecution.js";
import type { FakeClock } from "./fakeClock.js";
import type { InMemoryRunRepository } from "./inMemoryRunRepository.js";

export function scenarioInput(
  execution: Partial<ScenarioExecution>,
  overrides: Partial<CreateScenarioInput> = {},
): CreateScenarioInput {
  return {
    title: "Lost response",
    attemptTimeoutMs: 1_000,
    maxAttempts: 3,
    execution: { ...createDefaultExecution(), ...execution },
    ...overrides,
  };
}

function connectionReset(): Error {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error("other side closed"), {
      code: "ECONNRESET",
    }),
  });
}

// An in-memory order API behind a fault proxy, on virtual time. It follows
// the proxy contract: drop/delay faults happen after the order is saved.
export function fakeOrderApi(
  clock: FakeClock,
  runs: InMemoryRunRepository,
  latencyMs = 20,
): SenderFactory {
  const usedKeys = new Set<string>();

  return (request) => async (attempt, signal) => {
    await clock.sleep(latencyMs, signal);
    if (signal.aborted) throw new Error("aborted");

    const fault = faultForAttempt(request.fault, attempt);
    if (fault.kind === "temporary_unavailable") {
      return { kind: "response", status: 503 };
    }
    if (fault.kind === "reset_before_forward") throw connectionReset();

    const replay =
      request.idempotencyKey !== null && usedKeys.has(request.idempotencyKey);
    if (!replay) {
      if (request.idempotencyKey !== null) usedKeys.add(request.idempotencyKey);
      runs.orderCounts.set(
        request.runId,
        (runs.orderCounts.get(request.runId) ?? 0) + 1,
      );
    }

    if (fault.kind === "drop_response_after_commit") throw connectionReset();
    if (fault.kind === "delay_response_after_commit") {
      await clock.sleep(fault.delayMs, signal);
      if (signal.aborted) throw new Error("aborted");
    }
    return { kind: "response", status: replay ? 200 : 201 };
  };
}

// Lets background work (on virtual time) progress until the run finishes.
export async function waitForFinish(
  runs: InMemoryRunRepository,
  id: string,
): Promise<Run> {
  for (let tick = 0; tick < 10_000; tick++) {
    const run = await runs.findById(id);
    if (run?.status === "completed" || run?.status === "failed") return run;
    await setImmediate();
  }
  throw new Error("Run " + id + " did not finish.");
}

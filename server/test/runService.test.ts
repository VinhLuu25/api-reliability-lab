import assert from "node:assert/strict";
import { test } from "node:test";
import type { SendAttempt } from "../src/runner/executeAttempts.js";
import { judge } from "../src/runs/run.js";
import { leaseMarginMs, RunService } from "../src/runs/runService.js";
import type { SenderFactory } from "../src/runs/runService.js";
import { InMemoryScenarioRepository } from "../src/scenarioRepository.js";
import type { CreateScenarioInput } from "../src/scenario.js";
import type { ScenarioExecution } from "../src/scenarioExecution.js";
import { ScenarioService } from "../src/scenarioService.js";
import { FakeClock } from "./support/fakeClock.js";
import { InMemoryRunRepository } from "./support/inMemoryRunRepository.js";
import {
  fakeOrderApi,
  scenarioInput,
  waitForFinish,
} from "./support/runFixtures.js";

const at = (ms: number) => new Date(ms).toISOString();

type SetupOptions = {
  createSender?: (
    clock: FakeClock,
    runs: InMemoryRunRepository,
  ) => SenderFactory;
  scenario?: Partial<CreateScenarioInput>;
};

async function setup(
  execution: Partial<ScenarioExecution>,
  { createSender, scenario: overrides }: SetupOptions = {},
) {
  const clock = new FakeClock();
  const runs = new InMemoryRunRepository();
  const scenarios = new InMemoryScenarioRepository();
  const scenario = await new ScenarioService(scenarios).create(
    scenarioInput(execution, overrides),
  );
  const service = new RunService({
    runs,
    scenarios,
    createSender: (createSender ?? fakeOrderApi)(clock, runs),
    clock,
    random: () => 0.5,
  });
  return { clock, runs, scenario, service };
}

const dropFirst = {
  fault: { kind: "drop_response_after_commit", firstAttempts: 1 },
} as const;

test("judge passes only when the order count matches", () => {
  assert.deepEqual(judge(1, 1), {
    verdict: "passed",
    verdictReason: "Expected 1 order, found 1.",
  });
  assert.deepEqual(judge(1, 2), {
    verdict: "failed",
    verdictReason: "Expected 1 order, found 2.",
  });
  assert.deepEqual(judge(2, 0).verdictReason, "Expected 2 orders, found 0.");
});

test("an unkeyed retry after a lost response creates a duplicate", async () => {
  const { runs, scenario, service } = await setup({
    ...dropFirst,
    idempotencyMode: "unkeyed",
  });

  const queued = await service.start(scenario.id);
  assert.ok(queued);
  const run = await waitForFinish(runs, queued.id);

  assert.deepEqual(run, {
    id: queued.id,
    scenarioId: scenario.id,
    status: "completed",
    idempotencyKey: null,
    stopReason: "succeeded",
    attempts: [
      {
        attempt: 1,
        startedAt: at(0),
        endedAt: at(20),
        fault: "drop_response_after_commit",
        outcome: { kind: "network_error", code: "ECONNRESET" },
        backoffMs: 100,
      },
      {
        attempt: 2,
        startedAt: at(120),
        endedAt: at(140),
        fault: "none",
        outcome: { kind: "response", status: 201 },
        backoffMs: null,
      },
    ],
    expectedOrderCount: 1,
    actualOrderCount: 2,
    verdict: "failed",
    verdictReason: "Expected 1 order, found 2.",
    createdAt: at(0),
    startedAt: at(0),
    finishedAt: at(140),
  });
});

test("a keyed retry after a lost response replays the original order", async () => {
  const { runs, scenario, service } = await setup(dropFirst);

  const queued = await service.start(scenario.id);
  assert.equal(queued!.idempotencyKey, "run-" + queued!.id);
  const run = await waitForFinish(runs, queued!.id);

  assert.equal(run.status, "completed");
  assert.deepEqual(
    run.attempts.map((attempt) => attempt.outcome),
    [
      { kind: "network_error", code: "ECONNRESET" },
      { kind: "response", status: 200 },
    ],
  );
  assert.equal(run.actualOrderCount, 1);
  assert.equal(run.verdict, "passed");
});

test("faults that stop the request before the API never duplicate", async () => {
  for (const kind of ["temporary_unavailable", "reset_before_forward"]) {
    const { runs, scenario, service } = await setup({
      idempotencyMode: "unkeyed",
      fault: { kind, firstAttempts: 2 } as ScenarioExecution["fault"],
    });
    const run = await waitForFinish(
      runs,
      (await service.start(scenario.id))!.id,
    );
    assert.deepEqual(
      run.attempts.map((attempt) => attempt.fault),
      [kind, kind, "none"],
      kind,
    );
    assert.equal(run.actualOrderCount, 1, kind);
    assert.equal(run.verdict, "passed", kind);
  }
});

test("start returns the queued run and leaves execution to the background", async () => {
  const { runs, scenario, service } = await setup({});

  const queued = await service.start(scenario.id);

  assert.equal(queued!.status, "queued");
  assert.deepEqual(queued!.attempts, []);
  assert.equal(queued!.startedAt, null);
  const stored = runs.stored.get(queued!.id)!;
  assert.equal(
    stored.leaseExpiresAt,
    at(scenario.execution.deadlineMs + leaseMarginMs),
  );
  await waitForFinish(runs, queued!.id);
});

test("an unknown scenario starts nothing", async () => {
  const { runs, service } = await setup({});
  assert.equal(await service.start("missing"), undefined);
  assert.equal(await service.listForScenario("missing"), undefined);
  assert.equal(runs.stored.size, 0);
});

test("a non-retryable response completes the run without retrying", async () => {
  const { runs, scenario, service } = await setup(
    {},
    {
      createSender: () => () => async () => ({
        kind: "response",
        status: 400,
      }),
    },
  );

  const run = await waitForFinish(runs, (await service.start(scenario.id))!.id);

  assert.equal(run.status, "completed");
  assert.equal(run.stopReason, "non_retryable");
  assert.equal(run.attempts.length, 1);
  assert.equal(run.verdictReason, "Expected 1 order, found 0.");
});

test("a storage failure during the run marks it failed, not stuck", async () => {
  const { runs, scenario, service } = await setup({});
  runs.addAttempt = async () => {
    throw new Error("Storage unavailable");
  };
  const errors: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const run = await waitForFinish(
      runs,
      (await service.start(scenario.id))!.id,
    );
    assert.equal(run.status, "failed");
    assert.equal(run.stopReason, null);
    assert.equal(run.verdict, null);
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
  }
});

test("shutdown cancels in-flight runs and records them as failed", async () => {
  const { runs, scenario, service } = await setup({
    fault: {
      kind: "delay_response_after_commit",
      firstAttempts: 1,
      delayMs: 5_000,
    },
  });
  const queued = await service.start(scenario.id);
  // Let the first attempt begin.
  while ((await runs.findById(queued!.id))!.status !== "running") {
    await new Promise((resolve) => setImmediate(resolve));
  }

  await service.shutdown(1_000);

  const run = await runs.findById(queued!.id);
  assert.equal(run!.status, "failed");
  assert.equal(run!.stopReason, "cancelled");
  assert.equal(run!.actualOrderCount, null);

  // Runs accepted after shutdown began are cancelled before any attempt.
  const late = await service.start(scenario.id);
  const lateRun = await waitForFinish(runs, late!.id);
  assert.equal(lateRun.status, "failed");
  assert.deepEqual(lateRun.attempts, []);
});

test("shutdown stops waiting after the grace period", async () => {
  // An attempt that ignores cancellation and never settles.
  const stuck: SendAttempt = () => new Promise(() => undefined);
  const { clock, runs, scenario, service } = await setup(
    {},
    {
      createSender: () => () => stuck,
      scenario: { attemptTimeoutMs: 5_000 },
    },
  );
  const queued = await service.start(scenario.id);

  await service.shutdown(1_000);

  assert.equal(clock.now(), 1_000);
  assert.equal((await runs.findById(queued!.id))!.status, "running");
});

test("abandoned runs are failed once their lease has expired", async () => {
  const { runs, scenario, service } = await setup({});
  const live = await service.start(scenario.id);
  await runs.create(
    { ...live!, id: "abandoned", status: "running", startedAt: at(-10) },
    at(-1),
  );

  assert.equal(await service.failAbandonedRuns(), 1);
  assert.equal((await runs.findById("abandoned"))!.status, "failed");
  assert.notEqual((await runs.findById(live!.id))!.status, "failed");
});

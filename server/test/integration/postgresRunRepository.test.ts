import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import type { TestContext } from "node:test";
import { createDatabasePool, requireDatabaseUrl } from "../../src/database.js";
import { PostgresScenarioRepository } from "../../src/postgresScenarioRepository.js";
import { PostgresRunRepository } from "../../src/runs/postgresRunRepository.js";
import type { Run } from "../../src/runs/run.js";
import { ScenarioService } from "../../src/scenarioService.js";
import { scenarioInput } from "../support/runFixtures.js";

const url = requireDatabaseUrl();
if (new URL(url).pathname !== "/reliability_lab_test") {
  throw new Error("Run tests require reliability_lab_test.");
}

const pool = createDatabasePool(url);
after(async () => {
  await pool.end();
});

const repository = new PostgresRunRepository(pool);
const future = "2999-01-01T00:00:00.000Z";

// Each test gets its own scenario; deleting it cascades to its runs.
async function scenarioFor(t: TestContext) {
  const scenario = await new ScenarioService(
    new PostgresScenarioRepository(pool),
  ).create(scenarioInput({}));
  t.after(async () => {
    await pool.query("DELETE FROM scenarios WHERE id = $1", [scenario.id]);
  });
  return scenario;
}

function queuedRun(scenarioId: string, createdAt: string): Run {
  return {
    id: randomUUID(),
    scenarioId,
    status: "queued",
    idempotencyKey: null,
    stopReason: null,
    attempts: [],
    expectedOrderCount: 1,
    actualOrderCount: null,
    verdict: null,
    verdictReason: null,
    createdAt,
    startedAt: null,
    finishedAt: null,
  };
}

test("runs: a completed run reads back with its attempts through another pool", async (t) => {
  const scenario = await scenarioFor(t);
  const run = {
    ...queuedRun(scenario.id, "2026-12-01T10:00:00.000Z"),
    idempotencyKey: "run-key-1",
  };
  await repository.create(run, future);
  assert.equal(
    await repository.markRunning(run.id, "2026-12-01T10:00:00.010Z", future),
    true,
  );
  const attempts = [
    {
      attempt: 1,
      startedAt: "2026-12-01T10:00:00.010Z",
      endedAt: "2026-12-01T10:00:00.050Z",
      fault: "drop_response_after_commit",
      outcome: { kind: "network_error", code: "ECONNRESET" },
      backoffMs: 120,
    },
    {
      attempt: 2,
      startedAt: "2026-12-01T10:00:00.170Z",
      endedAt: "2026-12-01T10:00:00.200Z",
      fault: "none",
      outcome: { kind: "timeout" },
      backoffMs: 80,
    },
    {
      attempt: 3,
      startedAt: "2026-12-01T10:00:00.280Z",
      endedAt: "2026-12-01T10:00:00.300Z",
      fault: "none",
      outcome: { kind: "response", status: 200 },
      backoffMs: null,
    },
  ] as const;
  // Inserted out of order: reads must sort by attempt number.
  for (const attempt of [attempts[2], attempts[0], attempts[1]]) {
    await repository.addAttempt(run.id, structuredClone(attempt));
  }
  await repository.finish(run.id, {
    status: "completed",
    stopReason: "succeeded",
    actualOrderCount: 1,
    verdict: "passed",
    verdictReason: "Expected 1 order, found 1.",
    finishedAt: "2026-12-01T10:00:00.310Z",
  });

  const otherPool = createDatabasePool(url);
  try {
    const found = await new PostgresRunRepository(otherPool).findById(run.id);
    assert.deepEqual(found, {
      ...run,
      status: "completed",
      stopReason: "succeeded",
      attempts,
      actualOrderCount: 1,
      verdict: "passed",
      verdictReason: "Expected 1 order, found 1.",
      startedAt: "2026-12-01T10:00:00.010Z",
      finishedAt: "2026-12-01T10:00:00.310Z",
    });
  } finally {
    await otherPool.end();
  }
});

test("runs: a finished run is never moved back or overwritten", async (t) => {
  const scenario = await scenarioFor(t);
  const run = queuedRun(scenario.id, new Date().toISOString());
  await repository.create(run, future);
  await repository.finish(run.id, {
    status: "failed",
    stopReason: "cancelled",
    finishedAt: new Date().toISOString(),
  });

  assert.equal(
    await repository.markRunning(run.id, new Date().toISOString(), future),
    false,
  );
  await repository.finish(run.id, {
    status: "completed",
    stopReason: "succeeded",
    actualOrderCount: 1,
    verdict: "passed",
    verdictReason: "Expected 1 order, found 1.",
    finishedAt: new Date().toISOString(),
  });
  const found = await repository.findById(run.id);
  assert.equal(found!.status, "failed");
  assert.equal(found!.stopReason, "cancelled");
});

test("runs: history is newest first and limited", async (t) => {
  const scenario = await scenarioFor(t);
  const otherScenario = await scenarioFor(t);
  const created: Run[] = [];
  for (let i = 0; i < 4; i++) {
    const run = queuedRun(scenario.id, `2026-12-0${i + 1}T00:00:00.000Z`);
    await repository.create(run, future);
    created.push(run);
  }
  await repository.create(
    queuedRun(otherScenario.id, "2026-12-09T00:00:00.000Z"),
    future,
  );

  const listed = await repository.listByScenario(scenario.id, 3);
  assert.deepEqual(
    listed.map((run) => run.id),
    [created[3]!.id, created[2]!.id, created[1]!.id],
  );
  assert.deepEqual(await repository.listByScenario("not-a-uuid", 3), []);
  assert.equal(await repository.findById("not-a-uuid"), undefined);
});

test("runs: counts only the orders tagged with the run id", async (t) => {
  const runId = randomUUID();
  const productCode = "test_" + randomUUID();
  t.after(async () => {
    await pool.query("DELETE FROM orders WHERE product_code = $1", [
      productCode,
    ]);
  });
  for (const tag of [runId, runId, randomUUID(), null]) {
    await pool.query(
      "INSERT INTO orders (id, product_code, quantity, created_at, run_id) " +
        "VALUES ($1, $2, 1, now(), $3)",
      [randomUUID(), productCode, tag],
    );
  }
  assert.equal(await repository.countOrders(runId), 2);
  assert.equal(await repository.countOrders(randomUUID()), 0);
});

test("runs: only unfinished runs with an expired lease are failed", async (t) => {
  const scenario = await scenarioFor(t);
  const now = new Date();
  const past = new Date(now.getTime() - 1_000).toISOString();
  const expiredRunning = queuedRun(scenario.id, past);
  const expiredQueued = queuedRun(scenario.id, past);
  const live = queuedRun(scenario.id, past);
  const finished = queuedRun(scenario.id, past);
  await repository.create(expiredRunning, past);
  await repository.markRunning(expiredRunning.id, past, past);
  await repository.create(expiredQueued, past);
  await repository.create(live, future);
  await repository.create(finished, past);
  await repository.finish(finished.id, {
    status: "failed",
    stopReason: null,
    finishedAt: past,
  });

  // A concurrently starting API may sweep our runs first, so the count
  // and the finish time are not asserted, only each run's final state.
  await repository.failExpired(now.toISOString());

  const status = async (run: Run) => (await repository.findById(run.id))!;
  assert.equal((await status(expiredRunning)).status, "failed");
  assert.notEqual((await status(expiredRunning)).finishedAt, null);
  assert.equal((await status(expiredQueued)).status, "failed");
  assert.equal((await status(live)).status, "queued");
  assert.equal((await status(finished)).finishedAt, past);
});

test("runs: PostgreSQL rejects inconsistent rows", async (t) => {
  const scenario = await scenarioFor(t);
  const run = queuedRun(scenario.id, new Date().toISOString());
  await repository.create(run, future);
  // A response outcome must carry a status code.
  await assert.rejects(
    pool.query(
      "INSERT INTO run_attempts (run_id, attempt, started_at, ended_at, " +
        "fault, outcome_kind) VALUES ($1, 1, now(), now(), 'none', 'response')",
      [run.id],
    ),
    { code: "23514" },
  );
  // A verdict without a completed status.
  await assert.rejects(
    pool.query("UPDATE runs SET verdict = 'passed' WHERE id = $1", [run.id]),
    { code: "23514" },
  );
  // A run for a scenario that does not exist.
  await assert.rejects(
    repository.create(queuedRun(randomUUID(), run.createdAt), future),
    { code: "23503" },
  );
});

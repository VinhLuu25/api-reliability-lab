import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startApi } from "../../src/api.js";
import type { RunningApi } from "../../src/api.js";
import type { Config } from "../../src/config.js";
import { createDatabasePool, requireDatabaseUrl } from "../../src/database.js";
import type { Run } from "../../src/runs/run.js";
import type { ScenarioExecution } from "../../src/scenarioExecution.js";
import { FaultProxy } from "../support/faultProxy.js";
import { scenarioInput } from "../support/runFixtures.js";

// The real API (same wiring as index.ts) runs experiments through a fault
// proxy over real HTTP and PostgreSQL:
//   test -> API (runs) -> proxy -> API (orders) -> PostgreSQL

const databaseUrl = requireDatabaseUrl();
if (new URL(databaseUrl).pathname !== "/reliability_lab_test") {
  throw new Error("End-to-end tests require reliability_lab_test.");
}

const pool = createDatabasePool(databaseUrl);

async function startLab() {
  const proxy = await FaultProxy.start();
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    databaseUrl,
    runnerTargetUrl: proxy.url,
    corsAllowedOrigins: [],
  };
  // No jitter: every backoff is 0 ms, so runs are fast and repeatable.
  const api = await startApi(config, { random: () => 0 });
  proxy.upstreamUrl = api.url;
  return { api, proxy };
}

let lab: { api: RunningApi; proxy: FaultProxy };
before(async () => {
  lab = await startLab();
});
after(async () => {
  await lab.api.close();
  await lab.proxy.close();
  await pool.end();
});

async function createScenario(
  t: TestContext,
  api: RunningApi,
  execution: Partial<ScenarioExecution>,
  attemptTimeoutMs = 2_000,
): Promise<string> {
  const productCode = "test_" + randomUUID();
  const response = await fetch(api.url + "/api/scenarios", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      scenarioInput(
        { ...execution, order: { productCode, quantity: 1 } },
        { attemptTimeoutMs },
      ),
    ),
  });
  assert.equal(response.status, 201);
  const { data } = (await response.json()) as { data: { id: string } };
  t.after(async () => {
    await pool.query("DELETE FROM orders WHERE product_code = $1", [
      productCode,
    ]);
    // Cascades to the scenario's runs and attempts.
    await pool.query("DELETE FROM scenarios WHERE id = $1", [data.id]);
  });
  return data.id;
}

async function startRun(api: RunningApi, scenarioId: string) {
  const response = await fetch(
    api.url + "/api/scenarios/" + scenarioId + "/runs",
    { method: "POST" },
  );
  assert.equal(response.status, 202);
  const location = response.headers.get("location")!;
  const { data } = (await response.json()) as { data: Run };
  assert.equal(location, "/api/runs/" + data.id);
  return { location, run: data };
}

async function getRun(api: RunningApi, location: string): Promise<Run> {
  const response = await fetch(api.url + location);
  assert.equal(response.status, 200);
  return ((await response.json()) as { data: Run }).data;
}

async function waitFor(
  api: RunningApi,
  location: string,
  done: (run: Run) => boolean,
): Promise<Run> {
  const giveUpAt = Date.now() + 10_000;
  for (;;) {
    const run = await getRun(api, location);
    if (done(run)) return run;
    if (Date.now() > giveUpAt) throw new Error("Run did not progress.");
    await delay(25);
  }
}

const finished = (run: Run) =>
  run.status === "completed" || run.status === "failed";

async function ordersTaggedWith(runId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT count(*) FROM orders WHERE run_id = $1",
    [runId],
  );
  return Number(result.rows[0]!.count);
}

const dropFirstResponse = {
  fault: { kind: "drop_response_after_commit", firstAttempts: 1 },
} as const;

test("e2e: an unkeyed retry after a dropped response creates a duplicate", async (t) => {
  const { api } = lab;
  const scenarioId = await createScenario(t, api, {
    ...dropFirstResponse,
    idempotencyMode: "unkeyed",
  });

  const { location, run: queued } = await startRun(api, scenarioId);
  assert.equal(queued.status, "queued");
  const run = await waitFor(api, location, finished);

  assert.equal(run.status, "completed");
  assert.equal(run.idempotencyKey, null);
  assert.equal(run.stopReason, "succeeded");
  assert.deepEqual(
    run.attempts.map((attempt) => [attempt.fault, attempt.outcome.kind]),
    [
      ["drop_response_after_commit", "network_error"],
      ["none", "response"],
    ],
  );
  assert.deepEqual(run.attempts[1]!.outcome, { kind: "response", status: 201 });
  assert.equal(run.actualOrderCount, 2);
  assert.equal(await ordersTaggedWith(run.id), 2);
  assert.equal(run.verdict, "failed");
  assert.equal(run.verdictReason, "Expected 1 order, found 2.");
});

test("e2e: a keyed retry after a dropped response replays the order", async (t) => {
  const { api } = lab;
  const scenarioId = await createScenario(t, api, dropFirstResponse);

  const { location } = await startRun(api, scenarioId);
  const run = await waitFor(api, location, finished);

  assert.equal(run.status, "completed");
  assert.equal(run.idempotencyKey, "run-" + run.id);
  assert.equal(run.attempts[0]!.outcome.kind, "network_error");
  assert.deepEqual(run.attempts[1]!.outcome, { kind: "response", status: 200 });
  assert.equal(run.actualOrderCount, 1);
  assert.equal(await ordersTaggedWith(run.id), 1);
  assert.equal(run.verdict, "passed");
});

test("e2e: a 503 before forwarding is retried and creates one order", async (t) => {
  const { api } = lab;
  const scenarioId = await createScenario(t, api, {
    idempotencyMode: "unkeyed",
    fault: { kind: "temporary_unavailable", firstAttempts: 1 },
  });

  const { location } = await startRun(api, scenarioId);
  const run = await waitFor(api, location, finished);

  assert.deepEqual(
    run.attempts.map((attempt) => attempt.outcome),
    [
      { kind: "response", status: 503 },
      { kind: "response", status: 201 },
    ],
  );
  assert.equal(run.actualOrderCount, 1);
  assert.equal(run.verdict, "passed");
  // A run is listed in its scenario's history.
  const listed = await fetch(
    api.url + "/api/scenarios/" + scenarioId + "/runs",
  );
  const history = ((await listed.json()) as { data: Run[] }).data;
  assert.deepEqual(
    history.map((item) => item.id),
    [run.id],
  );
});

test("e2e: a run cut by shutdown ends failed, not stuck running", async (t) => {
  // A separate API instance, because this test shuts it down.
  const { api, proxy } = await startLab();
  t.after(() => proxy.close());
  const scenarioId = await createScenario(
    t,
    api,
    {
      fault: {
        kind: "delay_response_after_commit",
        firstAttempts: 1,
        delayMs: 10_000,
      },
    },
    10_000,
  );
  const { location, run } = await startRun(api, scenarioId);
  // The order is saved while the proxy holds the response back.
  await waitFor(api, location, (current) => current.status === "running");
  for (let i = 0; (await ordersTaggedWith(run.id)) === 0; i++) {
    assert.ok(i < 400, "The order was never saved.");
    await delay(25);
  }

  await api.close();

  const stored = await pool.query<{ status: string; stop_reason: string }>(
    "SELECT status, stop_reason FROM runs WHERE id = $1",
    [run.id],
  );
  assert.deepEqual(stored.rows[0], {
    status: "failed",
    stop_reason: "cancelled",
  });
});

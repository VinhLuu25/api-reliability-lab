import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { runHistoryLimit, RunService } from "../src/runs/runService.js";
import { InMemoryScenarioRepository } from "../src/scenarioRepository.js";
import { ScenarioService } from "../src/scenarioService.js";
import { FakeClock } from "./support/fakeClock.js";
import { InMemoryRunRepository } from "./support/inMemoryRunRepository.js";
import {
  fakeOrderApi,
  scenarioInput,
  waitForFinish,
} from "./support/runFixtures.js";

async function setup() {
  const clock = new FakeClock();
  const runs = new InMemoryRunRepository();
  const scenarios = new InMemoryScenarioRepository();
  const scenarioService = new ScenarioService(scenarios);
  const runService = new RunService({
    runs,
    scenarios,
    createSender: fakeOrderApi(clock, runs),
    clock,
    random: () => 0,
  });
  const scenario = await scenarioService.create(scenarioInput({}));
  return {
    app: createApp({ scenarioService, runService }),
    runs,
    scenario,
  };
}

test("POST /api/scenarios/:id/runs accepts a run and GET returns its result", async () => {
  const { app, runs, scenario } = await setup();

  const accepted = await request(app)
    .post(`/api/scenarios/${scenario.id}/runs`)
    .expect(202);
  const run = accepted.body.data;
  assert.equal(run.status, "queued");
  assert.equal(run.scenarioId, scenario.id);
  assert.equal(accepted.headers.location, "/api/runs/" + run.id);

  await waitForFinish(runs, run.id);
  const found = await request(app).get(accepted.headers.location).expect(200);
  assert.equal(found.body.data.status, "completed");
  assert.equal(found.body.data.verdict, "passed");
  assert.equal(found.body.data.attempts.length, 1);
});

test("runs for an unknown scenario return 404", async () => {
  const { app } = await setup();
  for (const id of [randomUUID(), "missing"]) {
    const started = await request(app)
      .post(`/api/scenarios/${id}/runs`)
      .expect(404);
    assert.equal(started.body.error.code, "SCENARIO_NOT_FOUND");
    const listed = await request(app)
      .get(`/api/scenarios/${id}/runs`)
      .expect(404);
    assert.equal(listed.body.error.code, "SCENARIO_NOT_FOUND");
  }
});

test("an unknown run returns 404", async () => {
  const { app } = await setup();
  for (const id of [randomUUID(), "missing"]) {
    const response = await request(app)
      .get("/api/runs/" + id)
      .expect(404);
    assert.equal(response.body.error.code, "RUN_NOT_FOUND");
  }
});

test("GET /api/scenarios/:id/runs lists newest first, at most 50", async () => {
  const { app, runs, scenario } = await setup();
  // Each run advances the virtual clock, so creation times differ.
  for (let i = 0; i < runHistoryLimit + 1; i++) {
    const { body } = await request(app)
      .post(`/api/scenarios/${scenario.id}/runs`)
      .expect(202);
    await waitForFinish(runs, body.data.id);
  }

  const listed = await request(app)
    .get(`/api/scenarios/${scenario.id}/runs`)
    .expect(200);

  const runsListed: { createdAt: string }[] = listed.body.data;
  assert.equal(runsListed.length, runHistoryLimit);
  const times = runsListed.map((run) => run.createdAt);
  assert.deepEqual(times, [...times].sort().reverse());
});

import assert from "node:assert/strict";
import { test } from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { InMemoryScenarioRepository } from "../src/scenarioRepository.js";
import { ScenarioService } from "../src/scenarioService.js";

const uiOrigin = "https://lab.example.com";

function createTestApp() {
  return createApp({
    scenarioService: new ScenarioService(new InMemoryScenarioRepository()),
    corsAllowedOrigins: [uiOrigin],
  });
}

test("an allowed origin may read responses and their Location", async () => {
  const response = await request(createTestApp())
    .get("/api/health")
    .set("Origin", uiOrigin)
    .expect(200);
  assert.equal(response.headers["access-control-allow-origin"], uiOrigin);
  assert.match(response.headers["access-control-expose-headers"]!, /Location/);
  assert.match(response.headers.vary!, /Origin/);
});

test("a preflight from an allowed origin is answered without a body", async () => {
  const response = await request(createTestApp())
    .options("/api/orders")
    .set("Origin", uiOrigin)
    .set("Access-Control-Request-Method", "POST")
    .set("Access-Control-Request-Headers", "content-type, idempotency-key")
    .expect(204);
  assert.equal(response.headers["access-control-allow-origin"], uiOrigin);
  assert.equal(response.headers["access-control-allow-methods"], "GET, POST");
  assert.match(
    response.headers["access-control-allow-headers"]!,
    /Idempotency-Key/,
  );
});

test("other origins get no CORS headers", async () => {
  const app = createTestApp();
  const simple = await request(app)
    .get("/api/health")
    .set("Origin", "https://evil.example")
    .expect(200);
  assert.equal(simple.headers["access-control-allow-origin"], undefined);
  const preflight = await request(app)
    .options("/api/orders")
    .set("Origin", "https://evil.example")
    .set("Access-Control-Request-Method", "POST");
  assert.equal(preflight.headers["access-control-allow-origin"], undefined);
});

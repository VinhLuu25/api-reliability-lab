import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";

const databaseUrl = "postgresql://lab:secret@127.0.0.1:55432/reliability_lab";

test("defaults to loopback, port 3001 and running orders against itself", () => {
  assert.deepEqual(loadConfig({ DATABASE_URL: databaseUrl }), {
    port: 3001,
    host: "127.0.0.1",
    databaseUrl,
    runnerTargetUrl: "http://127.0.0.1:3001",
    corsAllowedOrigins: [],
  });
});

test("reads the proxy target and a comma-separated origin list", () => {
  const config = loadConfig({
    DATABASE_URL: databaseUrl,
    PORT: "4000",
    HOST: "0.0.0.0",
    RUNNER_TARGET_URL: "http://proxy:8080",
    CORS_ALLOWED_ORIGINS: " https://a.example.com , http://localhost:5173,",
  });
  assert.equal(config.port, 4000);
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.runnerTargetUrl, "http://proxy:8080");
  assert.deepEqual(config.corsAllowedOrigins, [
    "https://a.example.com",
    "http://localhost:5173",
  ]);
});

test("rejects invalid settings with the variable name", () => {
  const cases: [NodeJS.ProcessEnv, RegExp][] = [
    [{}, /DATABASE_URL/],
    [{ DATABASE_URL: databaseUrl, PORT: "70000" }, /PORT/],
    [{ DATABASE_URL: databaseUrl, RUNNER_TARGET_URL: "proxy" }, /RUNNER_/],
    [
      {
        DATABASE_URL: databaseUrl,
        CORS_ALLOWED_ORIGINS: "https://a.example.com/app",
      },
      /CORS_ALLOWED_ORIGINS/,
    ],
  ];
  for (const [env, message] of cases) {
    assert.throws(() => loadConfig(env), message);
  }
});

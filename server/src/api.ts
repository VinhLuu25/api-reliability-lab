import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import { createDatabasePool } from "./database.js";
import { OrderService } from "./orderService.js";
import { PostgresOrderRepository } from "./postgresOrderRepository.js";
import { PostgresScenarioRepository } from "./postgresScenarioRepository.js";
import type { Clock } from "./runner/clock.js";
import { createOrderSender } from "./runner/orderSender.js";
import { PostgresRunRepository } from "./runs/postgresRunRepository.js";
import { RunService } from "./runs/runService.js";
import { ScenarioService } from "./scenarioService.js";

export type ApiOptions = {
  clock?: Clock;
  random?: () => number;
};

export type RunningApi = {
  url: string;
  close(): Promise<void>;
};

// How long shutdown waits for cancelled runs to record their failure.
const runShutdownGraceMs = 3_000;
const abandonedRunSweepMs = 15_000;

// Wires the API to PostgreSQL and starts listening. Used by index.ts and by
// end-to-end tests, so both exercise the same composition.
export async function startApi(
  config: Config,
  options: ApiOptions = {},
): Promise<RunningApi> {
  const pool = createDatabasePool(config.databaseUrl);
  const scenarioRepository = new PostgresScenarioRepository(pool);
  const runService = new RunService({
    runs: new PostgresRunRepository(pool),
    scenarios: scenarioRepository,
    createSender: (request) =>
      createOrderSender({ ...request, targetUrl: config.runnerTargetUrl }),
    clock: options.clock,
    random: options.random,
  });
  const app = createApp({
    scenarioService: new ScenarioService(scenarioRepository),
    orderService: new OrderService(new PostgresOrderRepository(pool)),
    runService,
    corsAllowedOrigins: config.corsAllowedOrigins,
  });
  const server = createServer(app);

  try {
    // Fail startup clearly if PostgreSQL is unavailable or not migrated.
    await pool.query("SELECT id, execution FROM scenarios LIMIT 0");
    await pool.query("SELECT id, run_id FROM orders LIMIT 0");
    await pool.query("SELECT id, lease_expires_at FROM runs LIMIT 0");
    await pool.query("SELECT run_id FROM run_attempts LIMIT 0");
    await runService.failAbandonedRuns();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.port, config.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  // Runs abandoned by another instance that died are failed once their
  // lease expires, without waiting for a restart.
  const sweeper = setInterval(() => {
    runService.failAbandonedRuns().catch((error: unknown) => {
      console.error("Abandoned-run sweep failed:", error);
    });
  }, abandonedRunSweepMs);
  sweeper.unref();

  const { port } = server.address() as AddressInfo;

  return {
    url: "http://" + config.host + ":" + port,
    async close() {
      clearInterval(sweeper);
      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      // Runs need the pool to record their cancellation, so they settle
      // before the pool closes.
      await runService.shutdown(runShutdownGraceMs);
      await serverClosed;
      await pool.end();
    },
  };
}

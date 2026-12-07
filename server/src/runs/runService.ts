import { randomUUID } from "node:crypto";
import type { Clock } from "../runner/clock.js";
import { systemClock } from "../runner/clock.js";
import { executeAttempts } from "../runner/executeAttempts.js";
import type { AttemptRecord, SendAttempt } from "../runner/executeAttempts.js";
import { faultForAttempt } from "../runner/orderSender.js";
import type { OrderSenderOptions } from "../runner/orderSender.js";
import type { Scenario } from "../scenario.js";
import type { ScenarioRepository } from "../scenarioRepository.js";
import type { Run, RunAttempt } from "./run.js";
import { judge } from "./run.js";
import type { RunRepository } from "./runRepository.js";

export type SenderFactory = (
  request: Omit<OrderSenderOptions, "targetUrl" | "fetch">,
) => SendAttempt;

export type RunServiceOptions = {
  runs: RunRepository;
  scenarios: Pick<ScenarioRepository, "findById">;
  createSender: SenderFactory;
  clock?: Clock;
  random?: () => number;
};

// Extra lease time on top of the scenario deadline, for storage writes.
// A run is always finished well within deadline + margin unless its runner
// died, so an expired lease safely identifies an abandoned run.
export const leaseMarginMs = 30_000;

export const runHistoryLimit = 50;

type InFlight = { controller: AbortController; done: Promise<void> };

export class RunService {
  private readonly runs: RunRepository;
  private readonly scenarios: Pick<ScenarioRepository, "findById">;
  private readonly createSender: SenderFactory;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly inFlight = new Map<string, InFlight>();
  private closing = false;

  constructor(options: RunServiceOptions) {
    this.runs = options.runs;
    this.scenarios = options.scenarios;
    this.createSender = options.createSender;
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
  }

  // Saves a queued run and executes it in the background. Returns
  // undefined when the scenario does not exist.
  async start(scenarioId: string): Promise<Run | undefined> {
    const scenario = await this.scenarios.findById(scenarioId);
    if (!scenario) return undefined;

    const id = randomUUID();
    const createdAt = this.timestamp();
    const run: Run = {
      id,
      scenarioId: scenario.id,
      status: "queued",
      idempotencyKey:
        scenario.execution.idempotencyMode === "keyed" ? "run-" + id : null,
      stopReason: null,
      attempts: [],
      expectedOrderCount: scenario.execution.expectedOrderCount,
      actualOrderCount: null,
      verdict: null,
      verdictReason: null,
      createdAt,
      startedAt: null,
      finishedAt: null,
    };
    await this.runs.create(run, this.leaseFrom(createdAt, scenario));

    const controller = new AbortController();
    // A run accepted during shutdown is cancelled at once and ends failed.
    if (this.closing) controller.abort();
    const done = this.execute(run, scenario, controller.signal).finally(() => {
      this.inFlight.delete(id);
    });
    this.inFlight.set(id, { controller, done });

    return structuredClone(run);
  }

  async get(id: string): Promise<Run | undefined> {
    return await this.runs.findById(id);
  }

  // Undefined when the scenario does not exist.
  async listForScenario(scenarioId: string): Promise<Run[] | undefined> {
    if (!(await this.scenarios.findById(scenarioId))) return undefined;
    return await this.runs.listByScenario(scenarioId, runHistoryLimit);
  }

  // Fails runs abandoned by a crashed or killed process.
  async failAbandonedRuns(): Promise<number> {
    return await this.runs.failExpired(this.timestamp());
  }

  // Cancels in-flight runs and waits up to `graceMs` for them to record
  // their failure. Runs still unfinished after that are left to the lease.
  async shutdown(graceMs: number): Promise<void> {
    this.closing = true;
    const pending = [...this.inFlight.values()];
    for (const run of pending) run.controller.abort();
    if (pending.length === 0) return;

    const timer = new AbortController();
    await Promise.race([
      Promise.allSettled(pending.map((run) => run.done)),
      this.clock.sleep(graceMs, timer.signal),
    ]);
    timer.abort();
  }

  private async execute(run: Run, scenario: Scenario, signal: AbortSignal) {
    const { execution } = scenario;
    try {
      const startedAt = this.timestamp();
      const started = await this.runs.markRunning(
        run.id,
        startedAt,
        this.leaseFrom(startedAt, scenario),
      );
      if (!started) return;

      const result = await executeAttempts({
        send: this.createSender({
          runId: run.id,
          order: execution.order,
          idempotencyKey: run.idempotencyKey,
          fault: execution.fault,
        }),
        maxAttempts: scenario.maxAttempts,
        attemptTimeoutMs: scenario.attemptTimeoutMs,
        deadlineMs: execution.deadlineMs,
        retry: execution.retry,
        clock: this.clock,
        random: this.random,
        signal,
        onAttempt: (record) =>
          this.runs.addAttempt(run.id, this.toRunAttempt(record, scenario)),
      });

      if (result.stopReason === "cancelled") {
        await this.runs.finish(run.id, {
          status: "failed",
          stopReason: "cancelled",
          finishedAt: this.timestamp(),
        });
        return;
      }

      const actualOrderCount = await this.runs.countOrders(run.id);
      await this.runs.finish(run.id, {
        status: "completed",
        stopReason: result.stopReason,
        actualOrderCount,
        ...judge(run.expectedOrderCount, actualOrderCount),
        finishedAt: this.timestamp(),
      });
    } catch (error) {
      console.error("Run " + run.id + " failed:", error);
      await this.runs
        .finish(run.id, {
          status: "failed",
          stopReason: null,
          finishedAt: this.timestamp(),
        })
        .catch((finishError: unknown) => {
          // The lease sweep will mark it failed later.
          console.error(
            "Could not record failure of run " + run.id + ":",
            finishError,
          );
        });
    }
  }

  private toRunAttempt(record: AttemptRecord, scenario: Scenario): RunAttempt {
    return {
      attempt: record.attempt,
      startedAt: new Date(record.startedAt).toISOString(),
      endedAt: new Date(record.endedAt).toISOString(),
      fault: faultForAttempt(scenario.execution.fault, record.attempt).kind,
      outcome: record.outcome,
      backoffMs: record.backoffMs ?? null,
    };
  }

  private leaseFrom(start: string, scenario: Scenario): string {
    const ms =
      Date.parse(start) + scenario.execution.deadlineMs + leaseMarginMs;
    return new Date(ms).toISOString();
  }

  private timestamp(): string {
    return new Date(this.clock.now()).toISOString();
  }
}

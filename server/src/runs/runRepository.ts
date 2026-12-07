import type { Run, RunAttempt, RunResult } from "./run.js";

export interface RunRepository {
  // `leaseExpiresAt`: after this time an unfinished run counts as abandoned.
  create(run: Run, leaseExpiresAt: string): Promise<void>;
  // Moves a queued run to running; returns false if it was not queued.
  markRunning(
    id: string,
    startedAt: string,
    leaseExpiresAt: string,
  ): Promise<boolean>;
  addAttempt(runId: string, attempt: RunAttempt): Promise<void>;
  // Records the outcome of an unfinished run; a finished run is left as is.
  finish(id: string, result: RunResult): Promise<void>;
  findById(id: string): Promise<Run | undefined>;
  // Newest first.
  listByScenario(scenarioId: string, limit: number): Promise<Run[]>;
  countOrders(runId: string): Promise<number>;
  // Marks unfinished runs whose lease expired before `now` as failed.
  failExpired(now: string): Promise<number>;
}

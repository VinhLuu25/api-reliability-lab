import type { Pool } from "pg";
import { z } from "zod";
import type { StopReason } from "../runner/executeAttempts.js";
import type { AttemptOutcome } from "../runner/retryPolicy.js";
import type { Run, RunAttempt, RunResult, RunStatus, Verdict } from "./run.js";
import type { RunRepository } from "./runRepository.js";

type RunRow = {
  id: string;
  scenario_id: string;
  status: RunStatus;
  idempotency_key: string | null;
  stop_reason: StopReason | null;
  expected_order_count: number;
  actual_order_count: number | null;
  verdict: Verdict | null;
  verdict_reason: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

type AttemptRow = {
  run_id: string;
  attempt: number;
  started_at: Date;
  ended_at: Date;
  fault: string;
  outcome_kind: AttemptOutcome["kind"];
  response_status: number | null;
  error_code: string | null;
  backoff_ms: number | null;
};

const runColumns =
  "id, scenario_id, status, idempotency_key, stop_reason, " +
  "expected_order_count, actual_order_count, verdict, verdict_reason, " +
  "created_at, started_at, finished_at";
const attemptColumns =
  "run_id, attempt, started_at, ended_at, fault, outcome_kind, " +
  "response_status, error_code, backoff_ms";
const uuidSchema = z.uuid();

function toOutcome(row: AttemptRow): AttemptOutcome {
  switch (row.outcome_kind) {
    case "response":
      return { kind: "response", status: row.response_status! };
    case "network_error":
      return { kind: "network_error", code: row.error_code! };
    case "timeout":
      return { kind: "timeout" };
  }
}

function toAttempt(row: AttemptRow): RunAttempt {
  return {
    attempt: row.attempt,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at.toISOString(),
    fault: row.fault,
    outcome: toOutcome(row),
    backoffMs: row.backoff_ms,
  };
}

function toRun(row: RunRow, attempts: RunAttempt[]): Run {
  return {
    id: row.id,
    scenarioId: row.scenario_id,
    status: row.status,
    idempotencyKey: row.idempotency_key,
    stopReason: row.stop_reason,
    attempts,
    expectedOrderCount: row.expected_order_count,
    actualOrderCount: row.actual_order_count,
    verdict: row.verdict,
    verdictReason: row.verdict_reason,
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
  };
}

export class PostgresRunRepository implements RunRepository {
  constructor(private readonly pool: Pool) {}

  async create(run: Run, leaseExpiresAt: string): Promise<void> {
    await this.pool.query(
      "INSERT INTO runs (id, scenario_id, status, idempotency_key, " +
        "expected_order_count, created_at, lease_expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        run.id,
        run.scenarioId,
        run.status,
        run.idempotencyKey,
        run.expectedOrderCount,
        run.createdAt,
        leaseExpiresAt,
      ],
    );
  }

  async markRunning(
    id: string,
    startedAt: string,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    const result = await this.pool.query(
      "UPDATE runs SET status = 'running', started_at = $2, " +
        "lease_expires_at = $3 WHERE id = $1 AND status = 'queued'",
      [id, startedAt, leaseExpiresAt],
    );
    return result.rowCount === 1;
  }

  async addAttempt(runId: string, attempt: RunAttempt): Promise<void> {
    const { outcome } = attempt;
    await this.pool.query(
      "INSERT INTO run_attempts (" +
        attemptColumns +
        ") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [
        runId,
        attempt.attempt,
        attempt.startedAt,
        attempt.endedAt,
        attempt.fault,
        outcome.kind,
        outcome.kind === "response" ? outcome.status : null,
        outcome.kind === "network_error" ? outcome.code : null,
        attempt.backoffMs,
      ],
    );
  }

  async finish(id: string, result: RunResult): Promise<void> {
    const completed = result.status === "completed" ? result : undefined;
    await this.pool.query(
      "UPDATE runs SET status = $2, stop_reason = $3, " +
        "actual_order_count = $4, verdict = $5, verdict_reason = $6, " +
        "finished_at = $7 " +
        "WHERE id = $1 AND status IN ('queued', 'running')",
      [
        id,
        result.status,
        result.stopReason,
        completed?.actualOrderCount ?? null,
        completed?.verdict ?? null,
        completed?.verdictReason ?? null,
        result.finishedAt,
      ],
    );
  }

  async findById(id: string): Promise<Run | undefined> {
    if (!uuidSchema.safeParse(id).success) return undefined;
    const result = await this.pool.query<RunRow>(
      "SELECT " + runColumns + " FROM runs WHERE id = $1",
      [id],
    );
    return (await this.withAttempts(result.rows))[0];
  }

  async listByScenario(scenarioId: string, limit: number): Promise<Run[]> {
    if (!uuidSchema.safeParse(scenarioId).success) return [];
    const result = await this.pool.query<RunRow>(
      "SELECT " +
        runColumns +
        " FROM runs WHERE scenario_id = $1 " +
        "ORDER BY created_at DESC, id DESC LIMIT $2",
      [scenarioId, limit],
    );
    return await this.withAttempts(result.rows);
  }

  async countOrders(runId: string): Promise<number> {
    // count(*) is a bigint, which pg returns as a string.
    const result = await this.pool.query<{ count: string }>(
      "SELECT count(*) FROM orders WHERE run_id = $1",
      [runId],
    );
    return Number(result.rows[0]!.count);
  }

  async failExpired(now: string): Promise<number> {
    const result = await this.pool.query(
      "UPDATE runs SET status = 'failed', finished_at = $1 " +
        "WHERE status IN ('queued', 'running') AND lease_expires_at < $1",
      [now],
    );
    return result.rowCount ?? 0;
  }

  // One query for the attempts of all listed runs, not one per run.
  private async withAttempts(rows: RunRow[]): Promise<Run[]> {
    if (rows.length === 0) return [];
    const result = await this.pool.query<AttemptRow>(
      "SELECT " +
        attemptColumns +
        " FROM run_attempts WHERE run_id = ANY($1::uuid[]) " +
        "ORDER BY run_id, attempt",
      [rows.map((row) => row.id)],
    );
    const byRun = new Map<string, RunAttempt[]>();
    for (const row of result.rows) {
      const attempts = byRun.get(row.run_id) ?? [];
      attempts.push(toAttempt(row));
      byRun.set(row.run_id, attempts);
    }
    return rows.map((row) => toRun(row, byRun.get(row.id) ?? []));
  }
}

import type { Run, RunAttempt, RunResult } from "../../src/runs/run.js";
import type { RunRepository } from "../../src/runs/runRepository.js";

type Stored = { run: Run; leaseExpiresAt: string };

export class InMemoryRunRepository implements RunRepository {
  readonly stored = new Map<string, Stored>();
  // Orders per run id, written by the fake order API.
  readonly orderCounts = new Map<string, number>();

  async create(run: Run, leaseExpiresAt: string): Promise<void> {
    this.stored.set(run.id, { run: structuredClone(run), leaseExpiresAt });
  }

  async markRunning(
    id: string,
    startedAt: string,
    leaseExpiresAt: string,
  ): Promise<boolean> {
    const entry = this.stored.get(id);
    if (entry?.run.status !== "queued") return false;
    entry.run.status = "running";
    entry.run.startedAt = startedAt;
    entry.leaseExpiresAt = leaseExpiresAt;
    return true;
  }

  async addAttempt(runId: string, attempt: RunAttempt): Promise<void> {
    this.stored.get(runId)!.run.attempts.push(structuredClone(attempt));
  }

  async finish(id: string, result: RunResult): Promise<void> {
    const run = this.stored.get(id)?.run;
    if (!run || run.status === "completed" || run.status === "failed") return;
    Object.assign(run, {
      actualOrderCount: null,
      verdict: null,
      verdictReason: null,
      ...result,
    });
  }

  async findById(id: string): Promise<Run | undefined> {
    const entry = this.stored.get(id);
    return entry ? structuredClone(entry.run) : undefined;
  }

  async listByScenario(scenarioId: string, limit: number): Promise<Run[]> {
    return [...this.stored.values()]
      .map((entry) => entry.run)
      .filter((run) => run.scenarioId === scenarioId)
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }

  async countOrders(runId: string): Promise<number> {
    return this.orderCounts.get(runId) ?? 0;
  }

  async failExpired(now: string): Promise<number> {
    let count = 0;
    for (const { run, leaseExpiresAt } of this.stored.values()) {
      const unfinished = run.status === "queued" || run.status === "running";
      if (unfinished && leaseExpiresAt < now) {
        run.status = "failed";
        run.finishedAt = now;
        count++;
      }
    }
    return count;
  }
}

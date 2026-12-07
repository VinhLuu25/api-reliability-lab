import type { StopReason } from "../runner/executeAttempts.js";
import type { AttemptOutcome } from "../runner/retryPolicy.js";

// "failed" means the runner itself could not finish (crash, shutdown,
// storage error). A run that finished but found duplicates is "completed"
// with verdict "failed".
export type RunStatus = "queued" | "running" | "completed" | "failed";

export type Verdict = "passed" | "failed";

export type RunAttempt = {
  attempt: number;
  startedAt: string;
  endedAt: string;
  // The X-Lab-Fault value sent with this attempt.
  fault: string;
  outcome: AttemptOutcome;
  backoffMs: number | null;
};

export type Run = {
  id: string;
  scenarioId: string;
  status: RunStatus;
  idempotencyKey: string | null;
  stopReason: StopReason | null;
  attempts: RunAttempt[];
  expectedOrderCount: number;
  // Orders carrying this run's id, counted after the last attempt.
  actualOrderCount: number | null;
  verdict: Verdict | null;
  verdictReason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type RunResult =
  | {
      status: "completed";
      stopReason: StopReason;
      actualOrderCount: number;
      verdict: Verdict;
      verdictReason: string;
      finishedAt: string;
    }
  | {
      status: "failed";
      stopReason: StopReason | null;
      finishedAt: string;
    };

export function judge(
  expected: number,
  actual: number,
): { verdict: Verdict; verdictReason: string } {
  const orders = (count: number) =>
    count + (count === 1 ? " order" : " orders");
  return {
    verdict: actual === expected ? "passed" : "failed",
    verdictReason: `Expected ${orders(expected)}, found ${actual}.`,
  };
}

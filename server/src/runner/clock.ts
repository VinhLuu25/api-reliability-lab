import { setTimeout as delay } from "node:timers/promises";

// Time is injected so retry timing can be tested without real waiting.
export interface Clock {
  now(): number;
  // Resolves true after `ms`, or false as soon as `signal` aborts.
  sleep(ms: number, signal?: AbortSignal): Promise<boolean>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    if (signal?.aborted) return false;
    try {
      await delay(ms, undefined, { signal });
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      throw error;
    }
  },
};

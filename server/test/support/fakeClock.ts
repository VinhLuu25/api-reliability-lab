import type { Clock } from "../../src/runner/clock.js";

type Timer = {
  wakeAt: number;
  order: number;
  resolve: (elapsed: boolean) => void;
};

// Virtual time: sleeping never waits for real. Once every pending promise has
// settled, the clock jumps to the earliest timer and fires it, so a test runs
// in milliseconds yet sees exact, repeatable timestamps.
export class FakeClock implements Clock {
  private current = 0;
  private sequence = 0;
  private timers: Timer[] = [];
  private advanceScheduled = false;

  now(): number {
    return this.current;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer: Timer = {
        wakeAt: this.current + ms,
        order: this.sequence++,
        resolve,
      };
      this.timers.push(timer);
      signal?.addEventListener(
        "abort",
        () => {
          this.timers = this.timers.filter((other) => other !== timer);
          resolve(false);
        },
        { once: true },
      );
      this.scheduleAdvance();
    });
  }

  private scheduleAdvance() {
    if (this.advanceScheduled) return;
    this.advanceScheduled = true;
    // setImmediate runs after the current promise callbacks have settled.
    setImmediate(() => {
      this.advanceScheduled = false;
      this.timers.sort((a, b) => a.wakeAt - b.wakeAt || a.order - b.order);
      const next = this.timers.shift();
      if (!next) return;
      this.current = Math.max(this.current, next.wakeAt);
      next.resolve(true);
      if (this.timers.length > 0) this.scheduleAdvance();
    });
  }
}

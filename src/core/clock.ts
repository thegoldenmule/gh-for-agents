// The only module that touches real time (01 §3.6). Everything time-dependent takes a Clock, so tests
// drive a "10-minute" wait in milliseconds with test/helpers/fake-clock.ts. architecture.test.ts bans
// setTimeout/setInterval/Date.now/performance.now/timers/promises everywhere else in src/.
import { setTimeout as sleepTimer } from 'node:timers/promises';

export interface Clock {
  /** Epoch milliseconds, for timestamps. */
  now(): number;
  /** Monotonic milliseconds, for deadlines and intervals. */
  monotonic(): number;
  /** Resolves after `ms`; rejects with `signal.reason` if the signal aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * Mark `work` as real (wall-clock) I/O that takes no time on this clock: a test's fake clock does not
   * advance while it is in flight, so a fake-time budget cannot expire before real I/O it races. The real
   * clock leaves this out; call it through holdIo().
   */
  hold?<T>(work: Promise<T>): Promise<T>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  async sleep(ms, signal) {
    if (signal?.aborted) throw signal.reason;
    if (ms <= 0) return;
    try {
      await sleepTimer(ms, undefined, signal ? { signal } : {});
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      throw e;
    }
  },
};

/** `clock.hold(work)` when the clock has it, else `work` unchanged (the real clock). */
export function holdIo<T>(clock: Clock | undefined, work: Promise<T>): Promise<T> {
  return clock?.hold?.(work) ?? work;
}

/** ISO-8601 timestamp of `clock.now()`. */
export function isoNow(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}

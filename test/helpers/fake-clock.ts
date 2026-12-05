// FakeClock (01 §3.6): time moves only when a test advances it, so a 45-minute wait runs in milliseconds.
// Real I/O that src/ marks with hold() (log strips, header splits) takes no fake time: advance() waits in
// real time until none is in flight before it fires each timer, so a fake-clock budget cannot expire on
// work that is only slow because the machine is loaded. That wait is not a heuristic: only a generous cap
// (HOLD_CAP_MS of real time) ends it, by throwing from advance(), so a hold that never settles, or held
// work that waits on fake time (a deadlock), fails the test with a message instead of hanging it.
import type { Clock } from '../../src/core/clock.ts';

interface Timer {
  id: number;
  at: number;
  resolve: () => void;
}

/** How long advance() waits, in real time, for held I/O before it reports a stuck hold. */
export const HOLD_CAP_MS = 60_000;

/** Let pending promise chains settle: microtasks plus a few macrotask turns. */
export async function flush(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

export class FakeClock implements Clock {
  #mono = 0;
  readonly #epoch: number;
  #timers: Timer[] = [];
  #nextId = 1;
  #held = 0;
  #idle: (() => void)[] = [];
  readonly #holdCapMs: number;

  /** `holdCapMs` (default HOLD_CAP_MS) bounds the real-time wait for held I/O; tests of the cap shorten it. */
  constructor(startEpochMs = Date.UTC(2026, 9, 22, 12, 0, 0), o: { holdCapMs?: number } = {}) {
    this.#epoch = startEpochMs;
    this.#holdCapMs = o.holdCapMs ?? HOLD_CAP_MS;
  }

  now(): number {
    return this.#epoch + this.#mono;
  }

  monotonic(): number {
    return this.#mono;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const id = this.#nextId++;
      const onAbort = (): void => {
        this.#timers = this.#timers.filter((t) => t.id !== id);
        reject(signal?.reason);
      };
      this.#timers.push({
        id,
        at: this.#mono + ms,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Count `work` as real I/O in flight until it settles; advance() does not fire timers meanwhile. */
  hold<T>(work: Promise<T>): Promise<T> {
    this.#held++;
    return work.finally(() => {
      if (--this.#held === 0) for (const wake of this.#idle.splice(0)) wake();
    });
  }

  /** Held work still in flight. */
  heldCount(): number {
    return this.#held;
  }

  /**
   * flush(), then wait in real time until no held work is in flight (and what follows it has run). Throws
   * if held work is still in flight after the hold cap: it will never settle, or it waits on fake time.
   */
  async #settle(): Promise<void> {
    await flush();
    while (this.#held > 0) {
      let wake = (): void => {};
      let cap: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<void>((r) => {
        wake = r;
        this.#idle.push(r);
      });
      const stuck = new Promise<never>((_, reject) => {
        // Unref'd: if nothing else keeps the process alive, the runner reports the pending test instead.
        cap = setTimeout(() => {
          reject(
            new Error(
              `FakeClock: ${this.#held} held I/O still in flight after ${this.#holdCapMs / 1000} s of real time ` +
                '(a hold that never settles, or held work waiting on fake time)',
            ),
          );
        }, this.#holdCapMs);
        cap.unref();
      });
      try {
        await Promise.race([idle, stuck]);
      } finally {
        clearTimeout(cap);
        this.#idle = this.#idle.filter((w) => w !== wake);
      }
      await flush();
    }
  }

  /** Move time forward by `ms`, firing due timers in order and letting their continuations run. */
  async advance(ms: number): Promise<void> {
    const target = this.#mono + ms;
    await this.#settle();
    for (;;) {
      const due = this.#timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t !== due);
      this.#mono = Math.max(this.#mono, due.at);
      due.resolve();
      await this.#settle();
    }
    this.#mono = target;
    await this.#settle();
  }

  /** Advance in `stepMs` steps until `pred()` holds; throws after `maxMs` of fake time. */
  async runUntil(pred: () => boolean, o: { stepMs?: number; maxMs?: number } = {}): Promise<void> {
    const step = o.stepMs ?? 1_000;
    const limit = this.#mono + (o.maxMs ?? 3_600_000);
    await this.#settle();
    while (!pred()) {
      if (this.#mono >= limit)
        throw new Error(`FakeClock.runUntil: condition not met within ${o.maxMs ?? 3_600_000} ms`);
      await this.advance(step);
    }
  }

  pendingTimers(): number {
    return this.#timers.length;
  }
}

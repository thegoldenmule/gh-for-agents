// FakeClock (01 §3.6): time moves only when a test advances it, so a 45-minute wait runs in milliseconds.
// Real I/O that src/ marks with hold() (log strips, header splits) takes no fake time: advance() waits in
// real time, with no threshold, until none is in flight before it fires each timer, so a fake-clock budget
// cannot expire on work that is only slow because the machine is loaded. A hold that never settles hangs
// the test (its own timeout reports it) rather than letting a budget expire.
import type { Clock } from '../../src/core/clock.ts';

interface Timer {
  id: number;
  at: number;
  resolve: () => void;
}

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

  constructor(startEpochMs = Date.UTC(2026, 9, 22, 12, 0, 0)) {
    this.#epoch = startEpochMs;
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

  /** flush(), then wait in real time until no held work is in flight (and what follows it has run). */
  async #settle(): Promise<void> {
    await flush();
    while (this.#held > 0) {
      await new Promise<void>((wake) => this.#idle.push(wake));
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

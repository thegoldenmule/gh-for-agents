// FakeClock (01 §3.6): time moves only when a test advances it, so a 45-minute wait runs in milliseconds.
//
// Real work takes no fake time. Code under test does real I/O between its fake-clock waits (job logs are
// streamed to disk and analysed, caches and state files are written), and its deadlines are fake-clock
// timers: the diagnosis budget, the main-comparison budget, the per-log cap. So before fake time moves, and
// before each due timer fires, `advance` waits in real time until nothing real is in flight: no pending fs
// request, child process, real timer or immediate (process.getActiveResourcesInfo). Whether a budget
// expires then depends only on the fake time the test advances, never on how loaded the machine is. Real
// I/O that never settles is an error, not a silent advance.
import type { Clock } from '../../src/core/clock.ts';

interface Timer {
  id: number;
  at: number;
  resolve: () => void;
}

export interface FakeClockOptions {
  /**
   * Wait for real work to settle before fake time moves (default true). Pass false only in a test that
   * advances fake time past live real work on purpose, such as a fake-clock timeout on a real child process.
   */
  awaitRealWork?: boolean;
}

/** Let pending promise chains settle: microtasks plus a few macrotask turns. */
export async function flush(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
}

/**
 * Handles that stay open while the process idles (stdio pipes, terminals, sockets, signal and fs watchers,
 * open file handles); work on them shows up as requests or timers, which do count.
 */
const IDLE_HANDLES = new Set([
  'PipeWrap',
  'TTYWrap',
  'TCPWrap',
  'TCPServerWrap',
  'UDPWrap',
  'SignalWrap',
  'FSEventWrap',
  'StatWatcher',
  'FileHandle',
  'MessagePort',
]);

/** The real work keeping the event loop busy: fs and dns requests, child processes, real timers. */
export function realWork(): string[] {
  return process.getActiveResourcesInfo().filter((r) => !IDLE_HANDLES.has(r));
}

/** How long real work may stay in flight before `advance` gives up (real ms). */
const REAL_WORK_LIMIT_MS = 60_000;

export class FakeClock implements Clock {
  #mono = 0;
  readonly #epoch: number;
  readonly #awaitRealWork: boolean;
  #timers: Timer[] = [];
  #nextId = 1;

  constructor(startEpochMs = Date.UTC(2026, 9, 22, 12, 0, 0), o: FakeClockOptions = {}) {
    this.#epoch = startEpochMs;
    this.#awaitRealWork = o.awaitRealWork ?? true;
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

  /**
   * Flush pending continuations, then wait in real time until no real work is in flight, seen idle on two
   * consecutive macrotask turns (a finished fs request's continuation may start the next one).
   */
  async settle(): Promise<void> {
    await flush();
    if (!this.#awaitRealWork) return;
    const giveUp = performance.now() + REAL_WORK_LIMIT_MS;
    for (let idle = 0; idle < 2; ) {
      const busy = realWork();
      if (busy.length === 0) {
        idle++;
        await flush(1);
        continue;
      }
      idle = 0;
      if (performance.now() > giveUp)
        throw new Error(
          `FakeClock: real work still in flight after ${REAL_WORK_LIMIT_MS / 1000} s (${busy.join(', ')}); ` +
            'pass { awaitRealWork: false } if the test advances fake time past it on purpose.',
        );
      await new Promise<void>((r) => setTimeout(r, 1));
    }
  }

  /**
   * Move time forward by `ms`, firing due timers in order. Before time moves and after each timer fires,
   * the continuations and the real work they start settle (see `settle`).
   */
  async advance(ms: number): Promise<void> {
    const target = this.#mono + ms;
    await this.settle();
    for (;;) {
      const due = this.#timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.#timers = this.#timers.filter((t) => t !== due);
      this.#mono = Math.max(this.#mono, due.at);
      due.resolve();
      await this.settle();
    }
    this.#mono = target;
    await this.settle();
  }

  /** Advance in `stepMs` steps until `pred()` holds; throws after `maxMs` of fake time. */
  async runUntil(pred: () => boolean, o: { stepMs?: number; maxMs?: number } = {}): Promise<void> {
    const step = o.stepMs ?? 1_000;
    const limit = this.#mono + (o.maxMs ?? 3_600_000);
    await this.settle();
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

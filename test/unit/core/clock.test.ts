import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdIo, isoNow, realClock } from '../../../src/core/clock.ts';
import { FakeClock } from '../../helpers/fake-clock.ts';

test('realClock.sleep rejects with the abort reason', async () => {
  const c = new AbortController();
  const p = realClock.sleep(10_000, c.signal);
  c.abort(new Error('stop'));
  await assert.rejects(p, /stop/);
  await assert.rejects(realClock.sleep(1, c.signal), /stop/);
});

test('FakeClock fires timers in order and only when advanced', async () => {
  const clock = new FakeClock(0);
  const fired: string[] = [];
  void clock.sleep(200).then(() => fired.push(`b@${clock.monotonic()}`));
  void clock.sleep(100).then(() => fired.push(`a@${clock.monotonic()}`));
  await clock.advance(50);
  assert.deepEqual(fired, []);
  assert.equal(clock.pendingTimers(), 2);
  await clock.advance(1_000);
  assert.deepEqual(fired, ['a@100', 'b@200']);
  assert.equal(clock.monotonic(), 1_050);
  assert.equal(clock.now(), 1_050);
});

test('FakeClock runs chained sleeps inside one advance', async () => {
  const clock = new FakeClock(0);
  let ticks = 0;
  void (async () => {
    for (let i = 0; i < 5; i++) {
      await clock.sleep(60_000);
      ticks++;
    }
  })();
  await clock.advance(10 * 60_000);
  assert.equal(ticks, 5);
});

test('FakeClock sleep rejects on abort and drops the timer', async () => {
  const clock = new FakeClock();
  const c = new AbortController();
  const p = clock.sleep(1_000, c.signal);
  c.abort(new Error('nope'));
  await assert.rejects(p, /nope/);
  assert.equal(clock.pendingTimers(), 0);
});

test('runUntil advances until the predicate holds, and gives up', async () => {
  const clock = new FakeClock(0);
  let done = false;
  void clock.sleep(45 * 60_000).then(() => {
    done = true;
  });
  await clock.runUntil(() => done, { stepMs: 60_000 });
  assert.equal(clock.monotonic(), 45 * 60_000);
  await assert.rejects(
    clock.runUntil(() => false, { maxMs: 5_000 }),
    /not met/,
  );
});

/** Real (wall-clock) time, as slow disk I/O on a loaded machine takes. */
const realDelay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test('FakeClock.advance does not fire timers while held real I/O is in flight', async () => {
  const clock = new FakeClock(0);
  const order: string[] = [];
  const budget = clock.sleep(60_000).then(() => order.push(`budget@${clock.monotonic()}`));
  // Two held steps back to back (a header split, then a log strip): the second starts after the first.
  const work = (async () => {
    await holdIo(clock, realDelay(150));
    await holdIo(clock, realDelay(150));
    order.push(`work@${clock.monotonic()}`);
  })();
  await clock.advance(120_000);
  await Promise.all([budget, work]);
  assert.deepEqual(order, ['work@0', 'budget@60000']);
  assert.equal(clock.heldCount(), 0);
});

test('FakeClock: a held promise that rejects holds timers until it settles, then keeps its rejection', async () => {
  const clock = new FakeClock(0);
  const order: string[] = [];
  const p = holdIo(
    clock,
    realDelay(50).then(() => Promise.reject(new Error('disk full'))),
  );
  const rejected = assert.rejects(p, /disk full/).then(() => order.push('rejected'));
  const expired = clock.sleep(1_000).then(() => order.push('expired'));
  await Promise.all([rejected, clock.advance(1_000), expired]);
  assert.deepEqual(order, ['rejected', 'expired']);
  assert.equal(clock.heldCount(), 0);
});

test('FakeClock.advance throws, not hangs, when a hold never settles', { timeout: 5_000 }, async () => {
  const clock = new FakeClock(0, { holdCapMs: 50 });
  void holdIo(clock, new Promise(() => {}));
  await assert.rejects(
    clock.advance(1_000),
    /FakeClock: 1 held I\/O still in flight after 0\.05 s of real time \(a hold that never settles/,
  );
  assert.equal(clock.monotonic(), 0, 'no timer fired');
});

test('FakeClock.advance throws, not deadlocks, when held work waits on fake time', { timeout: 5_000 }, async () => {
  const clock = new FakeClock(0, { holdCapMs: 50 });
  void holdIo(clock, clock.sleep(500));
  await assert.rejects(clock.advance(1_000), /held work waiting on fake time/);
});

test('FakeClock.runUntil waits on held work before stepping time', async () => {
  const clock = new FakeClock(0);
  let done = false;
  void holdIo(clock, realDelay(100)).then(() => {
    done = true;
  });
  await clock.runUntil(() => done, { stepMs: 5_000 });
  assert.equal(clock.monotonic(), 0);
});

test('holdIo leaves the work unchanged on the real clock (no hold) or with no clock', () => {
  const p = Promise.resolve(1);
  assert.equal(realClock.hold, undefined);
  assert.equal(holdIo(realClock, p), p);
  assert.equal(holdIo(undefined, p), p);
});

test('isoNow formats the clock epoch', () => {
  assert.equal(isoNow(new FakeClock(Date.UTC(2026, 9, 22, 9, 47))), '2026-10-22T09:47:00.000Z');
});

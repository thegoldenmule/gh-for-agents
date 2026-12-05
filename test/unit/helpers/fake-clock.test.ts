// FakeClock: real work takes no fake time, so a fake-clock budget racing real I/O expires only on the fake
// time a test advances, however loaded the machine is.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { FakeClock, realWork } from '../../helpers/fake-clock.ts';
import { scratchDir } from '../../helpers/harness.ts';

/** Race `work` against a fake-clock budget, as the diagnosis and the main comparison do. */
function race(clock: FakeClock, work: Promise<unknown>, budgetMs: number): Promise<'done' | 'expired'> {
  return Promise.race([work.then(() => 'done' as const), clock.sleep(budgetMs).then(() => 'expired' as const)]);
}

test('a timer due within the step does not fire while real I/O started before it is in flight', async () => {
  const clock = new FakeClock();
  const file = join(scratchDir(), 'fake-clock-io.txt');
  // A chain of real fs requests, each started by the last one's continuation, as a streamed log read is.
  const work = (async () => {
    for (let i = 0; i < 50; i++) {
      await writeFile(file, String(i));
      await readFile(file, 'utf8');
    }
  })();
  const r = race(clock, work, 1_000);
  await clock.advance(5_000);
  assert.equal(await r, 'done');
});

test('a real timer (a slow gh reply) holds fake time until it fires', async () => {
  const clock = new FakeClock();
  const work = new Promise((ok) => setTimeout(ok, 200));
  const r = race(clock, work, 1_000);
  await clock.advance(5_000);
  assert.equal(await r, 'done');
});

test('work parked on the fake clock is not real work: its budget expires on fake time', async () => {
  const clock = new FakeClock();
  const r = race(clock, clock.sleep(10_000), 1_000);
  await clock.advance(5_000);
  assert.equal(await r, 'expired');
  assert.equal(clock.monotonic(), 5_000);
});

test('settle returns once nothing real is in flight', async () => {
  const clock = new FakeClock();
  let landed = false;
  void readFile(import.meta.filename).then(() => {
    landed = true;
  });
  await clock.settle();
  assert.equal(landed, true);
  assert.deepEqual(realWork(), []);
});

test('awaitRealWork: false advances past live real work (a fake-clock timeout on a real child)', async () => {
  const clock = new FakeClock(undefined, { awaitRealWork: false });
  let fired = false;
  const t = setTimeout(() => {
    fired = true;
  }, 500);
  const r = race(clock, new Promise((ok) => setTimeout(ok, 500)), 1_000);
  await clock.advance(5_000);
  assert.equal(await r, 'expired');
  assert.equal(fired, false);
  clearTimeout(t);
});

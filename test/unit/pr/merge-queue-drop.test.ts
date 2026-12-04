// Issue #11, the merge group run lookup on a failed_checks drop, against waitForQueue directly: it is
// bounded by the wait's return (a drop confirmed too long after it reports without looking up runs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '../../../src/core/command.ts';
import { isGhxError } from '../../../src/core/errors.ts';
import { DROP_RUNS_LOOKUP_MS, QUEUE_POLL_MS, waitForQueue } from '../../../src/pr/merge/queue.ts';
import { ciEnv, ok } from '../ci/_helpers.ts';
import {
  HEAD,
  isQueueRead,
  isRemovalCommitRead,
  queueReadReply,
  REPO,
  removalCommitReply,
} from './snapshot-fixture.ts';

const MG = 'f'.repeat(40);
const REMOVED_AT = '2026-10-22T12:00:30Z';
const isRunsLookup = (argv: string[]) => argv.some((a) => a.includes('/actions/runs?') && a.includes('merge_group'));

/** A queue that dropped the PR for failed_checks; each queue read takes `readMs` of fake time. */
async function dropped(o: { readMs: number; returnAt: number }) {
  const env = ciEnv();
  env.fake.on(isQueueRead, {
    ...queueReadReply({ removed: { createdAt: REMOVED_AT, reason: 'failed_checks', actor: null } }),
    delayMs: o.readMs,
  });
  env.fake.on(isRemovalCommitRead, removalCommitReply({ createdAt: REMOVED_AT, beforeCommit: MG }));
  env.fake.on(
    isRunsLookup,
    ok({
      total_count: 1,
      workflow_runs: [
        {
          id: 802,
          head_sha: MG,
          event: 'merge_group',
          status: 'completed',
          conclusion: 'failure',
          workflow_id: 5,
          created_at: REMOVED_AT,
        },
      ],
    }),
  );
  const ctx = {
    gh: env.gh,
    clock: env.clock,
    signal: new AbortController().signal,
    warn: env.warn,
  } as unknown as Context;
  let settled = false;
  const p = waitForQueue({
    ctx,
    repo: REPO,
    number: 3301,
    ref: 'powerhouse-inc/powerhouse#3301',
    head: HEAD,
    returnAt: o.returnAt,
    entry: { state: 'AWAITING_CHECKS', position: 1, enqueuedAt: null },
  }).then(
    () => assert.fail('the drop must reject'),
    (e: unknown) => e,
  );
  void p.finally(() => {
    settled = true;
  });
  await env.clock.runUntil(() => settled, { stepMs: 1_000, maxMs: 600_000 });
  const e = await p;
  assert.ok(isGhxError(e, 'MERGE_QUEUE_DROPPED'), String(e));
  const count = (m: (argv: string[]) => boolean) => env.fake.calls.filter((c) => m(c.argv)).length;
  return { e, at: env.clock.monotonic(), commitReads: count(isRemovalCommitRead), lookups: count(isRunsLookup) };
}

test('a drop confirmed within the return: the merge group runs are looked up', async () => {
  const r = await dropped({ readMs: 1_000, returnAt: Number.POSITIVE_INFINITY });
  assert.equal(r.commitReads, 1);
  assert.equal(r.lookups, 1);
  assert.deepEqual((r.e.details as { runIds?: number[] }).runIds, [802]);
});

test('a drop confirmed more than DROP_RUNS_LOOKUP_MS past the return: no lookup, MERGE_QUEUE_DROPPED without runIds', async () => {
  // Read 1 ends at 25 s, the poll sleeps to 35 s (still before the return at 40 s), read 2 ends at 60 s:
  // past 40 s + DROP_RUNS_LOOKUP_MS.
  const readMs = 25_000;
  const returnAt = 2 * readMs + QUEUE_POLL_MS - DROP_RUNS_LOOKUP_MS - 5_000;
  const r = await dropped({ readMs, returnAt });
  assert.ok(r.at > returnAt + DROP_RUNS_LOOKUP_MS, `confirmed at ${r.at}`);
  assert.equal(r.commitReads, 0);
  assert.equal(r.lookups, 0);
  assert.equal((r.e.details as { runIds?: number[] }).runIds, undefined);
});

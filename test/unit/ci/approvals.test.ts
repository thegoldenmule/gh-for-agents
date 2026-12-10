import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ApprovalCache,
  fetchPendingDeployments,
  resolveApprovals,
  waitingGroups,
} from '../../../src/ci/approvals.ts';
import { PendingApproval } from '../../../src/schemas/ci.ts';
import { ciEnv, notFound, ok, repoOf } from './_helpers.ts';
import { at, check, MIN, T0 } from './wait/_data.ts';

const repo = { ...repoOf('acme/example'), host: 'git.example.org' };
const endpoint = (argv: string[]) => argv.some((a) => a.endsWith('/pending_deployments'));

test('waitingGroups groups considered waiting jobs by run, including run-only observations', () => {
  const waiting = check('apply', { status: 'waiting' });
  const second = { ...waiting, name: 'apply 2' };
  assert.deepEqual(
    [
      ...waitingGroups([waiting, second, check('running'), { ...waiting, runId: null }], {
        waitingRuns: [2],
        runStatus: { id: 3, status: 'waiting' },
      }),
    ],
    [
      [2, []],
      [3, []],
      [1, [waiting, second]],
    ],
  );
});

test('parsed deployments flatten by environment with capped jobs and reviewers, GHES links and approximate age', async () => {
  const { gh, fake } = ciEnv();
  const reviewers = [
    { type: 'Team', reviewer: { slug: 'ops', organization: { login: 'org' } } },
    ...Array.from({ length: 12 }, () => ({ type: 'User', reviewer: { login: 'octocat' } })),
  ];
  fake.on(
    endpoint,
    ok([
      { environment: { name: 'timer' }, wait_timer: 8, reviewers: [] },
      {
        environment: { name: 'prod', html_url: 'https://git.example.org/prod' },
        reviewers,
        wait_timer: 5,
        current_user_can_approve: false,
        unused: 'ignored',
      },
    ]),
  );
  const checks = Array.from({ length: 12 }, (_, i) =>
    check(`deploy${i}`, {
      jobId: i,
      status: 'waiting',
      required: i === 11,
      startedAt: i === 0 ? null : at(2),
    }),
  );
  const o = { gh, repo, groups: waitingGroups(checks), now: T0 + 3 * MIN, firstSeen: () => T0 };
  const { approvals, cache } = await resolveApprovals({ ...o, cache: {} });
  assert.deepEqual(
    approvals.map((a) => PendingApproval.parse(a).gate),
    ['reviewers', 'wait-timer'],
  );
  const a = approvals[0]!;
  assert.equal(a.environment, 'prod');
  assert.equal(a.url, 'https://git.example.org/acme/example/actions/runs/1');
  assert.equal(a.environmentUrl, 'https://git.example.org/prod');
  assert.equal(a.required, true);
  assert.equal(a.waitingSince, at(0));
  assert.equal(a.waitingSec, 180);
  assert.equal(a.currentUserCanApprove, false);
  assert.equal(a.jobs.length, 10);
  assert.equal(a.reviewers?.length, 10);
  assert.deepEqual(a.reviewers?.slice(0, 2), [
    { type: 'Team', name: 'org/ops' },
    { type: 'User', name: 'octocat' },
  ]);
  assert.equal(approvals[1]?.waitTimerMinutes, 8);
  assert.ok(!('unused' in cache[1]!.rows![1]!));
  const same = await resolveApprovals({ ...o, groups: waitingGroups([...checks].reverse()), cache });
  assert.equal(same.changed.size, 0);
  assert.equal(fake.calls.length, 1);
});

test('unknown needs two reads of the same waiting set and is cached until that set changes or clears', async () => {
  const { fake, gh } = ciEnv();
  fake.on(endpoint, ok([]));
  let cache: ApprovalCache = {};
  const read = async (jobs: number[]) => {
    const groups = waitingGroups(jobs.map((jobId) => check('deploy', { jobId, status: 'waiting' })));
    const r = await resolveApprovals({ gh, repo, cache, groups, now: T0 });
    cache = r.cache;
    return r.confirmed.map((a) => a.gate);
  };
  assert.deepEqual(await read([1]), []);
  assert.deepEqual(await read([2]), []);
  assert.deepEqual(await read([2]), ['unknown']);
  assert.deepEqual(await read([2]), ['unknown']);
  assert.equal(fake.calls.length, 3);
  assert.deepEqual(await read([]), []);
  assert.deepEqual(cache, {});
  assert.deepEqual(await read([2]), []);
  assert.equal(fake.calls.length, 4);
});

test('404 returns an unavailable result', async () => {
  const { fake, gh } = ciEnv();
  fake.on(endpoint, notFound());
  const r = await fetchPendingDeployments({ repo, gh, runId: 7 });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.reason);
});

test('transient deployment failures retry without confirming an unknown gate', async () => {
  const { fake, gh } = ciEnv();
  const serverError = { exitCode: 1, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
  const networkError = { exitCode: 1, stdout: '', stderr: 'connection reset by peer' };
  fake.on(endpoint, [serverError, networkError, ok([]), serverError, notFound()]);
  const groups = waitingGroups([check('deploy', { status: 'waiting' })]);
  let cache: ApprovalCache = {};
  for (const [minute, emptyReads] of [0, 0, 1, 1, 2].entries()) {
    const result = await resolveApprovals({ gh, repo, cache, groups, now: T0 + minute * MIN });
    cache = result.cache;
    assert.equal(cache[1]?.emptyReads ?? 0, emptyReads);
    assert.equal(result.confirmed.length, emptyReads === 2 ? 1 : 0);
  }
});

test('a confirmed unknown is refreshed after five minutes', async () => {
  const { fake, gh } = ciEnv();
  fake.on(endpoint, [notFound(), notFound(), ok([{ environment: { name: 'prod' }, wait_timer: 1 }])]);
  const groups = waitingGroups([check('deploy', { status: 'waiting' })]);
  let cache: ApprovalCache = {};
  for (const [minutes, gate] of [
    [0, undefined],
    [1, 'unknown'],
    [6, 'wait-timer'],
  ] as const) {
    const result = await resolveApprovals({ gh, repo, cache, groups, now: T0 + minutes * MIN });
    assert.equal(result.confirmed[0]?.gate, gate);
    cache = result.cache;
  }
});

test('a transient error on a changed waiting set retains the previous gate until the retry', async () => {
  const { fake, gh } = ciEnv();
  const row = { environment: { name: 'production' }, wait_timer: 1 };
  fake.on(endpoint, [ok([row]), { exitCode: 1, stdout: '', stderr: 'connection reset by peer' }, ok([row])]);
  const read = (jobId: number, minutes: number, cache: ApprovalCache) =>
    resolveApprovals({
      gh,
      repo,
      cache,
      groups: waitingGroups([check('deploy', { jobId, status: 'waiting' })]),
      now: T0 + minutes * MIN,
    });
  const first = await read(1, 0, {});
  const failed = await read(2, 1, first.cache);
  assert.equal(failed.approvals[0]?.environment, 'production');
  assert.equal(failed.changed.size, 0);
  const backoff = await read(3, 1.5, failed.cache);
  assert.equal(backoff.approvals[0]?.gate, 'wait-timer');
  assert.equal(fake.calls.length, 2);
  const recovered = await read(3, 2, backoff.cache);
  assert.deepEqual(recovered.cache[1]?.waitingJobs, [3]);
  assert.equal(recovered.changed.has(1), true);
});

test('five minutes of network failures start counting unavailable reads even on a slow poll', async () => {
  const { fake, gh } = ciEnv();
  fake.on(endpoint, { exitCode: 1, stdout: '', stderr: 'connection reset by peer' });
  const groups = waitingGroups([check('deploy', { status: 'waiting' })]);
  let cache: ApprovalCache = {};
  for (const [minutes, emptyReads] of [
    [0, 0],
    [5, 1],
    [6, 2],
  ] as const) {
    const result = await resolveApprovals({ gh, repo, groups, cache, now: T0 + minutes * MIN });
    cache = result.cache;
    assert.equal(cache[1]?.emptyReads, emptyReads);
    assert.equal(result.confirmed.length, emptyReads === 2 ? 1 : 0);
  }
});

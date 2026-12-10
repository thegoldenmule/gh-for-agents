// One wait per target (state.ts lease): a second ghx ci wait on the same target, repo and machine follows
// the one already polling instead of starting a second poller, and returns the same answer; it takes over
// when the leader is gone (exited, dead pid, or past the `until` it promised).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { DIAGNOSIS_BUDGET_MS } from '../../src/ci/diagnose.ts';
import { FOLLOW_POLL_MS } from '../../src/ci/wait/driver.ts';
import { createShutdown } from '../../src/core/signals.ts';
import { EXIT } from '../contract/exit-table.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { gitCheckout } from '../helpers/fake-git.ts';
import { scratchDir } from '../helpers/harness.ts';
import { GitHubSim, reviewerDeployment, type SimCall, type SimJob, sha, startWait, wait } from './ci-wait-world.ts';

const H = sha('a');
const MIN = 60_000;

function world() {
  const clock = new FakeClock();
  const a: SimJob = { id: 31, runId: 600, name: 'unit', status: 'in_progress', startedAt: 0 };
  const b: SimJob = { id: 32, runId: 600, name: 'e2e', status: 'in_progress', startedAt: 0 };
  const sim = new GitHubSim(clock, { pr: { state: 'open', head: H }, checks: { [H]: [a, b] } });
  return { clock, sim, a, b };
}

const greenAt = (sim: GitHubSim, a: SimJob, b: SimJob, at: number) =>
  sim.at(at, (s) => {
    s.checks[H] = [
      { ...a, status: 'completed', conclusion: 'success', completedAt: at },
      { ...b, status: 'completed', conclusion: 'success', completedAt: at },
    ];
    return s;
  });

const path = (c: SimCall) => c.argv.find((x) => x.startsWith('repos/'))?.split('?')[0] ?? c.argv[1] ?? '';
/** Every GitHub call but the config read each process makes for itself. */
const polls = (calls: readonly SimCall[]) => calls.filter((c) => !path(c).endsWith('/contents/.github/ghx.json'));
const codes = (r: { json: { warnings?: { code: string }[] } }) => (r.json.warnings ?? []).map((w) => w.code);
const leaseDir = (artifacts: string) => join(artifacts, 'github.com', 'o', 'r', 'ci-wait');

test('two concurrent waits on one PR make one set of API polls and return the same answer', async () => {
  const solo = world();
  greenAt(solo.sim, solo.a, solo.b, 12 * MIN);
  const alone = await wait(solo.sim, ['o/r#7']);
  assert.equal(alone.exitCode, EXIT.OK, alone.stdout);

  const { clock, sim, a, b } = world();
  greenAt(sim, a, b, 12 * MIN);
  const one = startWait(sim, ['o/r#7']);
  await clock.advance(30_000);
  const two = startWait(sim, ['o/r#7'], { artifacts: one.artifacts });
  await clock.runUntil(() => one.isDone() && two.isDone(), { stepMs: 5_000, maxMs: 30 * MIN });
  const [r1, r2] = [await one.p, await two.p];
  assert.equal(r1.exitCode, EXIT.OK, r1.stdout);
  assert.equal(r2.exitCode, EXIT.OK, r2.stdout);
  assert.deepEqual(
    polls(sim.calls).map((c) => [path(c), c.at]),
    polls(solo.sim.calls).map((c) => [path(c), c.at]),
    'the same calls at the same times as one wait alone',
  );
  assert.deepEqual(r2.json.results[0].headSha, r1.json.results[0].headSha);
  assert.equal(r2.json.results[0].outcome, 'green');
  assert.ok(codes(r2).includes('WAIT_ATTACHED'), r2.stdout);
  assert.ok(!codes(r1).includes('WAIT_ATTACHED'));
});

test('the follower takes over when the leader is interrupted, and polls only from then on', async () => {
  const { clock, sim, a, b } = world();
  greenAt(sim, a, b, 15 * MIN);
  const shutdown = createShutdown();
  const one = startWait(sim, ['o/r#7'], { shutdown });
  await clock.advance(30_000);
  const two = startWait(sim, ['o/r#7'], { artifacts: one.artifacts });
  await clock.advance(2 * MIN);
  shutdown.trigger('SIGTERM');
  await clock.runUntil(one.isDone, { stepMs: 1_000, maxMs: MIN });
  assert.equal((await one.p).json.outcome, 'interrupted');
  const before = polls(sim.calls).length;
  await clock.runUntil(two.isDone, { stepMs: 5_000, maxMs: 30 * MIN });
  const r2 = await two.p;
  assert.equal(r2.exitCode, EXIT.OK, r2.stdout);
  assert.equal(r2.json.resumed, true, 'it resumed the leader’s saved state');
  assert.ok(polls(sim.calls).length > before, 'the follower polls once it leads');
});

test('a lease whose pid is dead, or that is past its until, is broken: the new wait leads', async () => {
  for (const lease of [
    { pid: 999_999, at: 0, until: Number.MAX_SAFE_INTEGER, nonce: 'deadbeef' },
    { pid: process.pid, at: 0, until: 1, nonce: 'cafebabe' },
    'not json',
  ]) {
    const { sim, a, b } = world();
    greenAt(sim, a, b, 3 * MIN);
    const artifacts = mkdtempSync(join(scratchDir(), 'wait-'));
    mkdirSync(leaseDir(artifacts), { recursive: true });
    writeFileSync(join(leaseDir(artifacts), 'pr-7.lease'), typeof lease === 'string' ? lease : JSON.stringify(lease));
    const r = await wait(sim, ['o/r#7', '--until', 'settled'], { artifacts });
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.ok(codes(r).includes('WAIT_TAKEN_OVER'), `${JSON.stringify(lease)}: ${r.stdout}`);
    assert.ok(!codes(r).includes('WAIT_ATTACHED'));
  }
});

test('a follower with another question does not adopt the leader’s answer: it takes over and answers its own', async () => {
  const { clock, sim, a, b } = world();
  // unit fails at 2 min; e2e passes at 10 min. first-failure answers red at 2 min; settled waits to 10.
  sim.at(2 * MIN, (s) => {
    s.checks[H] = [{ ...a, status: 'completed', conclusion: 'failure', completedAt: 2 * MIN }, b];
    return s;
  });
  sim.at(10 * MIN, (s) => {
    s.checks[H] = [
      { ...a, status: 'completed', conclusion: 'failure', completedAt: 2 * MIN },
      { ...b, status: 'completed', conclusion: 'success', completedAt: 10 * MIN },
    ];
    return s;
  });
  const one = startWait(sim, ['o/r#7', '--no-diagnose']);
  await clock.advance(10_000);
  const two = startWait(sim, ['o/r#7', '--until', 'settled', '--no-diagnose'], { artifacts: one.artifacts });
  await clock.runUntil(() => one.isDone() && two.isDone(), { stepMs: 5_000, maxMs: 30 * MIN });
  const [r1, r2] = [await one.p, await two.p];
  assert.equal(r1.exitCode, EXIT.CI_RED, r1.stdout);
  assert.equal(r1.json.results[0].reason, 'first-failure');
  assert.equal(r2.exitCode, EXIT.CI_RED, r2.stdout);
  assert.equal(r2.json.results[0].reason, 'settled', 'its own question, answered after it took over');
  assert.ok(r2.json.results[0].elapsedSec >= 9 * 60);
});

test('a first-failure follower adopts a settled leader’s answer', async () => {
  const { clock, sim, a, b } = world();
  greenAt(sim, a, b, 6 * MIN);
  const one = startWait(sim, ['o/r#7', '--until', 'settled']);
  await clock.advance(10_000);
  const two = startWait(sim, ['o/r#7'], { artifacts: one.artifacts });
  await clock.runUntil(() => one.isDone() && two.isDone(), { stepMs: 5_000, maxMs: 30 * MIN });
  const r2 = await two.p;
  assert.equal(r2.exitCode, EXIT.OK, r2.stdout);
  assert.ok(codes(r2).includes('WAIT_ATTACHED'));
  assert.equal(r2.json.resumed, false, 'adopted, not resumed');
});

test('a follower still following at its self-return reports whom it follows', async () => {
  const { clock, sim } = world();
  const one = startWait(sim, ['o/r#7']);
  await clock.advance(10_000);
  const two = startWait(sim, ['o/r#7', '--foreground'], { artifacts: one.artifacts });
  await clock.runUntil(two.isDone, { stepMs: 5_000, maxMs: 15 * MIN });
  const r2 = await two.p;
  assert.equal(r2.exitCode, EXIT.CI_PENDING_RESUME, r2.stdout);
  assert.match(r2.json.results[0].reason, /^foreground-self-return; following pid \d+$/);
  assert.equal(one.isDone(), false, 'the leader keeps waiting');
});

test('a follower under another ci.expected does not adopt the leader’s answer: it takes over and re-derives', async () => {
  // The incident's setup: one checkout leads with one config, another follows with a newer one.
  const { clock, sim, a, b } = world();
  const base = { version: 1, components: { x: {} } };
  sim.o.config = { ...base, ci: { expected: [{ name: 'unit', workflow: 'CI' }] } };
  greenAt(sim, a, b, 4 * MIN);
  const one = startWait(sim, ['o/r#7']);
  await clock.advance(30_000);
  sim.o.config = {
    ...base,
    ci: {
      expected: [
        { name: 'unit', workflow: 'CI' },
        { name: 'packaging snapshot', workflow: 'CI' },
      ],
    },
  };
  const two = startWait(sim, ['o/r#7'], { artifacts: one.artifacts });
  await clock.runUntil(() => one.isDone() && two.isDone(), { stepMs: 5_000, maxMs: 60 * MIN });
  const [r1, r2] = [await one.p, await two.p];
  assert.equal(r1.exitCode, EXIT.OK, r1.stdout);
  assert.equal(r2.exitCode, EXIT.CI_STALLED, r2.stdout);
  assert.deepEqual(
    r2.json.results[0].stalled.map((s: { name: string }) => s.name),
    ['packaging snapshot'],
  );
  assert.ok(codes(r2).includes('WAIT_CONFIG_CHANGED'), r2.stdout);
});

test('through-approval follower takes over from a leader that returns on approval', async () => {
  const { clock, sim, a, b } = world();
  sim.at(2 * MIN, (s) => ({
    ...s,
    checks: { [H]: [{ ...a, status: 'waiting' }, b] },
    deployments: { 600: [reviewerDeployment] },
  }));
  greenAt(sim, a, b, 5 * MIN);
  const leader = startWait(sim, ['o/r#7']);
  await clock.advance(10_000);
  const follower = startWait(sim, ['o/r#7', '--through-approval'], { artifacts: leader.artifacts });
  await clock.runUntil(() => leader.isDone() && follower.isDone(), { stepMs: 5_000, maxMs: 15 * MIN });
  assert.equal((await leader.p).exitCode, EXIT.CI_AWAITING_APPROVAL);
  const r = await follower.p;
  assert.ok(codes(r).includes('WAIT_ATTACHED'));
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(sim.callsTo(/pending_deployments$/).length, 1);
});

test('a follower returns a confirmed approval while its through-approval leader keeps polling', async () => {
  const { clock, sim, a, b } = world();
  sim.at(2 * MIN, (s) => ({
    ...s,
    checks: { [H]: [{ ...a, status: 'waiting' }, b] },
    deployments: { 600: [reviewerDeployment] },
  }));
  greenAt(sim, a, b, 15 * MIN);
  const leader = startWait(sim, ['o/r#7', '--through-approval']);
  await clock.advance(10_000);
  const follower = startWait(sim, ['o/r#7', '--foreground'], { artifacts: leader.artifacts });
  await clock.runUntil(follower.isDone, { stepMs: 5_000, maxMs: 12 * MIN });
  const r = await follower.p;
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.equal(r.json.results[0].approvals[0].environment, 'production');
  assert.equal(leader.isDone(), false);
  assert.ok(codes(r).includes('WAIT_ATTACHED'));
  assert.deepEqual(r.json.results[0].next, ['ghx ci wait o/r#7 --foreground --through-approval']);
  assert.equal(sim.callsTo(/pending_deployments$/).length, 1);
  await clock.runUntil(leader.isDone, { stepMs: 5_000, maxMs: 20 * MIN });
  assert.equal((await leader.p).exitCode, EXIT.OK);
});

test('a follower can stop on a gate discovered on the through leader’s final poll', async () => {
  const { clock, sim, a, b } = world();
  sim.at(2 * MIN, (s) => ({
    ...s,
    checks: {
      [H]: [
        { ...a, status: 'waiting' },
        { ...b, startedAt: -360 * MIN },
      ],
    },
    deployments: { 600: [reviewerDeployment] },
  }));
  const leader = startWait(sim, ['o/r#7', '--through-approval']);
  await clock.advance(10_000);
  const follower = startWait(sim, ['o/r#7'], { artifacts: leader.artifacts });
  const local = sha('b');
  const otherHead = startWait(sim, ['7'], {
    artifacts: leader.artifacts,
    git: gitCheckout('o/r', { branch: 'feat/x', refs: { HEAD: local, '@{u}': local } }),
  });
  await clock.runUntil(() => leader.isDone() && follower.isDone() && otherHead.isDone(), {
    stepMs: 5_000,
    maxMs: 5 * MIN,
  });
  assert.equal((await leader.p).exitCode, EXIT.CI_STALLED);
  const r = await follower.p;
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.deepEqual(r.json.results[0].approvals[0].jobs, ['unit']);
  const other = await otherHead.p;
  assert.equal(other.exitCode, EXIT.CI_STALLED, other.stdout);
  assert.equal(other.json.resumed, false);
  assert.ok(codes(other).includes('WAIT_ATTACHED'));
});

// Start both processes and let them reach their poll sleeps before introducing the failure.
async function attach(t: TestContext, sim: GitHubSim, leaderArgs: string[], followerArgs: string[]) {
  const shutdown = createShutdown();
  const leader = startWait(sim, leaderArgs, { shutdown });
  await t.waitFor(() => assert.equal(sim.clock.pendingTimers(), 1), { timeout: 10_000 });
  const follower = startWait(sim, followerArgs, { artifacts: leader.artifacts });
  await t.waitFor(() => assert.equal(sim.clock.pendingTimers(), 2), { timeout: 10_000 });
  return { leader, follower, shutdown };
}

// Stop fake time at the gate read. Log I/O and main comparison can now take as many real turns
// as they need. Resume the follower only after the leader has published the observation.
async function publishedGate(t: TestContext, sim: GitHubSim, artifacts: string) {
  await sim.clock.runUntil(() => sim.callsTo(/pending_deployments$/).length > 0, { stepMs: 1_000, maxMs: 3 * MIN });
  return t.waitFor(
    () => {
      const state = JSON.parse(readFileSync(join(leaseDir(artifacts), `pr-7-${H}.json`), 'utf8'));
      assert.ok(state.liveApproval || state.terminal);
      return state;
    },
    { timeout: 10_000 },
  );
}

for (const leaderThrough of [true, false]) {
  test(`followers respect red and approval together when leader through-approval is ${leaderThrough}`, async (t) => {
    const { clock, sim, a, b } = world();
    sim.at(2 * MIN, (s) => ({
      ...s,
      checks: {
        [H]: [
          { ...a, status: 'waiting' },
          { ...b, status: 'completed', conclusion: 'failure', completedAt: 2 * MIN },
        ],
      },
      deployments: { 600: [reviewerDeployment] },
    }));
    const clearGate = () =>
      sim.at(clock.monotonic(), (s) => ({
        ...s,
        checks: {
          [H]: [
            { ...a, status: 'completed', conclusion: 'success', completedAt: clock.monotonic() },
            { ...b, status: 'completed', conclusion: 'failure', completedAt: 2 * MIN },
          ],
        },
      }));
    const args = ['o/r#7', '--until', 'settled', '--no-diagnose'];
    const through = [...args, '--through-approval'];
    const { leader, follower } = await attach(t, sim, leaderThrough ? through : args, leaderThrough ? args : through);
    await publishedGate(t, sim, leader.artifacts);
    if (!leaderThrough) clearGate();
    await clock.advance(FOLLOW_POLL_MS);
    const r = await follower.p;
    if (leaderThrough) {
      clearGate();
      await clock.advance(MIN);
    }
    const first = await leader.p;
    assert.equal(first.exitCode, EXIT.CI_RED);
    assert.equal(first.json.results[0].reason, leaderThrough ? 'settled' : 'red-while-gated');
    assert.ok(codes(r).includes('WAIT_ATTACHED'), r.stdout);
    assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
    assert.equal(r.json.results[0].reason, leaderThrough ? 'red-while-gated' : 'settled');
    if (leaderThrough) assert.deepEqual(r.json.results[0].next, ['ghx ci why o/r#7']);
  });
}

for (const scenario of [
  'new failure',
  'shared failure',
  'shared failure after a diagnosis timeout',
  'shared failure with --no-compare-main on the leader',
] as const) {
  test(`a first-failure follower handles a ${scenario} while the leader waits through approval`, async (t) => {
    const shared = scenario !== 'new failure';
    const { clock, sim, a, b } = world();
    const failed: SimJob = {
      ...b,
      status: 'completed',
      conclusion: 'failure',
      completedAt: 2 * MIN,
      tests: ['src/a.test.ts > adds'],
    };
    if (shared)
      sim.o.mainRuns = [
        { id: 950, jobs: [{ ...failed, id: 9501, runId: 950, startedAt: -60 * MIN, completedAt: -50 * MIN }] },
      ];
    sim.at(2 * MIN, (s) => ({
      ...s,
      checks: { [H]: [{ ...a, status: 'waiting' }, failed] },
      deployments: { 600: [reviewerDeployment] },
    }));
    const args = ['o/r#7', '--foreground'];
    const { leader, follower, shutdown } = await attach(
      t,
      sim,
      [
        'o/r#7',
        '--until',
        'settled',
        '--through-approval',
        ...(scenario.includes('--no-compare-main') ? ['--no-compare-main'] : []),
      ],
      args,
    );
    if (scenario === 'shared failure after a diagnosis timeout') {
      let hang = true;
      sim.override(
        (argv) => argv.some((arg) => arg.endsWith('/actions/jobs/32')),
        () => {
          if (!hang) return undefined;
          hang = false;
          return { status: 200, exitCode: 0, stderr: '', stdout: '', hang: true };
        },
      );
      await clock.runUntil(() => sim.callsTo(/actions\/jobs\/32$/).length > 0, { stepMs: 1000, maxMs: 3 * MIN });
      await clock.advance(DIAGNOSIS_BUDGET_MS);
    }
    const saved = await publishedGate(t, sim, leader.artifacts);
    assert.equal(saved.diagnosis.partial, scenario === 'shared failure after a diagnosis timeout');
    if (scenario.includes('timeout') || scenario.includes('--no-compare-main')) {
      assert.equal(saved.diagnoses['32'].sameOnMain.verdict, 'not-compared');
    }
    await clock.advance(FOLLOW_POLL_MS);
    const r = await follower.p;
    assert.equal(r.exitCode, shared ? EXIT.CI_AWAITING_APPROVAL : EXIT.CI_RED, r.stdout);
    const result = r.json.results[0];
    assert.equal(result.reason, shared ? 'deployment-approval' : 'first-failure');
    assert.equal(result.ci.failing[0].name, 'e2e');
    assert.equal(result.diagnosis.jobs[0].sameOnMain, shared ? 'same-tests' : 'no-main-run');
    assert.deepEqual(result.next, [
      shared ? 'ghx ci wait o/r#7 --foreground --through-approval' : 'ghx ci wait o/r#7 --foreground',
    ]);
    assert.ok(codes(r).includes('WAIT_ATTACHED'));
    assert.equal(leader.isDone(), false);
    if (!shared) {
      const again = await wait(sim, args, { artifacts: leader.artifacts });
      assert.equal(again.exitCode, EXIT.CI_AWAITING_APPROVAL, again.stdout);
    }
    shutdown.trigger('SIGTERM');
    assert.equal((await leader.p).exitCode, EXIT.SIGTERM);
  });
}

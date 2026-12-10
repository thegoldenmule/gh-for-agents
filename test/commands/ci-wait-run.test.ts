// ci wait run:<id> (02 §11, §11.5): one workflow run, without a PR. It reads the run and its latest jobs
// (both conditional) and waits for run completion unless --check selects specific jobs.
// Jobs with dependencies can appear later. ci.ignore does not apply to a named run (#16).
// Also: targets ci wait refuses before any call, and the no-checks of a PR that conflicts with its base.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ciConfigFingerprint } from '../../src/ci/wait/state.ts';
import { EXIT } from '../contract/exit-table.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { fakeGit } from '../helpers/fake-git.ts';
import { runInProcess, scratchDir } from '../helpers/harness.ts';
import { endpoint, GitHubSim, reviewerDeployment, type SimJob, type SimState, sha, wait } from './ci-wait-world.ts';
import { httpReply } from './ci-why-world.ts';

const H = sha('e');
const MIN = 60_000;
const RUN = 900;

const job = (id: number, name: string, o: Partial<SimJob> = {}): SimJob => ({
  id,
  runId: RUN,
  name,
  status: 'completed',
  conclusion: 'success',
  startedAt: 0,
  completedAt: 0,
  ...o,
});

/** No PR: the run's jobs live on commit H (the sim's PR points elsewhere and must never be read). */
const state = (jobs: SimJob[], o: Partial<SimState> = {}): SimState => ({
  pr: { state: 'open', head: sha('0') },
  checks: { [H]: jobs },
  ...o,
});

test('run:<id>: a completed red run is red (exit 10) with its diagnosis, read from the run alone', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'unit', { conclusion: 'failure' }), job(2, 'lint')]));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.target, `run:${RUN}`);
  assert.equal(t.headSha, H);
  assert.equal(t.ci.state, 'red');
  assert.deepEqual(
    t.ci.failing.map((f: { name: string; runId: number }) => [f.name, f.runId]),
    [['unit', RUN]],
  );
  assert.equal(t.diagnosis.jobs[0].job, 'unit');
  assert.equal(sim.callsTo(/\/pulls\//).length, 0, 'a run target never reads a PR');
  assert.equal(sim.callsTo(/\/check-runs$/).length, 0, 'nor the commit’s check runs');
  assert.equal(sim.callsTo(/\/branches\//).length, 0, 'nor required checks');
  assert.ok(sim.callsTo(`repos/o/r/actions/runs/${RUN}/jobs`).length > 0);
  assert.deepEqual(sim.mutations(), []);
});

test('run:<id>: a flaky failure suggests ci rerun run:<id> -R, not a PR', async () => {
  const flaky = job(1, 'unit', { conclusion: 'failure', logExtra: ['Error: read ECONNRESET'] });
  const sim = new GitHubSim(new FakeClock(), state([flaky]));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  assert.deepEqual(r.json.results[0].rerunCandidates, [1]);
  assert.ok(r.json.results[0].next.includes(`ghx ci rerun run:${RUN} -R o/r --flaky`), r.stdout);
});

test('run:<id>: a job cancelled before any runner picked it up is a no-runner rerun candidate, not LOGS_NOT_READY', async () => {
  const starved = job(1, 'pack-test (macos-latest)', { conclusion: 'cancelled', noRunner: true });
  const sim = new GitHubSim(new FakeClock(), state([starved, job(2, 'check')]));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  const t = r.json.results[0];
  assert.deepEqual(t.diagnosis.jobs[0], {
    job: 'pack-test (macos-latest)',
    workflow: 'CI',
    jobId: 1,
    step: null,
    tests: [],
    firstError: null,
    logPath: null,
    sameOnMain: 'not-compared',
    flake: 'high',
  });
  assert.deepEqual(t.rerunCandidates, [1]);
  assert.ok(t.next.includes(`ghx ci rerun run:${RUN} -R o/r --flaky`), r.stdout);
  assert.ok(!(r.json.warnings ?? []).some((w: { code: string }) => w.code === 'LOGS_NOT_READY'), r.stdout);
  assert.equal(sim.callsTo(/\/actions\/jobs\/1\/logs$/).length, 0, 'no log was ever written');
});

test('run:<id>: every listed job done while the run is still going is not settled; later jobs count', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'build')], { runs: { [RUN]: { status: 'in_progress' } } }));
  // A job that `needs` build appears at 3 min, completes green at 5 min; the run completes then.
  sim.at(3 * MIN, (s) => ({ ...s, checks: { [H]: [job(1, 'build'), job(2, 'deploy', { status: 'in_progress' })] } }));
  sim.at(5 * MIN, (s) => ({
    ...s,
    runs: {},
    checks: { [H]: [job(1, 'build'), job(2, 'deploy', { completedAt: 5 * MIN })] },
  }));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.ok(
    r.json.results[0].elapsedSec >= 5 * 60,
    `${r.json.results[0].elapsedSec} s: not green before the run ended`,
  );
  assert.equal(r.json.results[0].ci.counts.pass, 2);
});

test('run:<id> --check classify settles on the first poll while apply waits for approval', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'classify'), job(2, 'apply', { status: 'waiting' })]));
  const r = await wait(sim, [`run:${RUN}`, '--check', 'classify', '--foreground', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const { ci } = r.json.results[0];
  assert.equal(ci.phase, 'settled');
  assert.equal(ci.state, 'green');
  assert.equal(sim.callsTo(/pending_deployments$/).length, 0);
  assert.equal(ci.counts.pass, 1);
  assert.equal(ci.counts.pending, 0);
  assert.equal(sim.callsTo(`repos/o/r/actions/runs/${RUN}/jobs`).length, 1);
});

test('run:<id> --foreground reports running and pending when all listed jobs have passed on an open run', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'build')], { runs: { [RUN]: { status: 'in_progress' } } }));
  const r = await wait(sim, [`run:${RUN}`, '--foreground', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_PENDING_RESUME, r.stdout);
  const { ci } = r.json.results[0];
  assert.equal(ci.phase, 'running');
  assert.equal(ci.state, 'pending');
  assert.equal(ci.counts.pass, 1);
  assert.equal(ci.counts.pending, 0);
});

test('run:<id> with a matched glob and a later exact --check waits until the later job completes', async () => {
  const initial = [job(1, 'classify'), job(2, 'other', { status: 'queued' })];
  const sim = new GitHubSim(new FakeClock(), state(initial));
  sim.at(2 * MIN, (s) => ({ ...s, checks: { [H]: [...initial, job(3, 'apply', { status: 'in_progress' })] } }));
  sim.at(4 * MIN, (s) => ({ ...s, checks: { [H]: [...initial, job(3, 'apply', { completedAt: 4 * MIN })] } }));
  const r = await wait(sim, [`run:${RUN}`, '--check', 'class*', '--check', 'apply', '--foreground', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const t = r.json.results[0];
  assert.ok(t.elapsedSec >= 4 * 60);
  assert.equal(t.ci.phase, 'settled');
  assert.equal(t.ci.counts.pass, 2);
});

test('run:<id>: a queued run with no jobs yet keeps waiting past the grace (not no-checks)', async () => {
  const sim = new GitHubSim(new FakeClock(), state([], { runs: { [RUN]: { status: 'queued' } } }));
  sim.at(10 * MIN, (s) => ({ ...s, runs: {}, checks: { [H]: [job(1, 'build', { completedAt: 10 * MIN })] } }));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.results[0].outcome, 'green');
});

test('run:<id> after ci rerun: the new attempt is waited on, and the stored red no longer stands', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'unit', { conclusion: 'failure' }), job(2, 'lint')]));
  const first = await wait(sim, [`run:${RUN}`, '--until', 'settled', '-R', 'o/r']);
  assert.equal(first.exitCode, EXIT.CI_RED, first.stdout);
  // The rerun: attempt 2 queues the failed job again (a new job id) and completes green at +4 min.
  const now = sim.clock.monotonic();
  sim.at(now, (s) => ({
    ...s,
    runs: { [RUN]: { status: 'queued', attempt: 2 } },
    checks: { [H]: [job(3, 'unit', { status: 'queued', startedAt: now }), job(2, 'lint')] },
  }));
  sim.at(now + 4 * MIN, (s) => ({
    ...s,
    runs: { [RUN]: { status: 'completed', attempt: 2 } },
    checks: { [H]: [job(3, 'unit', { startedAt: now, completedAt: now + 4 * MIN }), job(2, 'lint')] },
  }));
  const second = await wait(sim, [`run:${RUN}`, '--until', 'settled', '-R', 'o/r'], { artifacts: first.artifacts });
  assert.equal(second.exitCode, EXIT.OK, second.stdout);
  assert.equal(second.json.results[0].outcome, 'green');
});

test('run:<id> --check unit --until settled waits for the rerun when latest jobs still list the old failure', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'unit', { attempt: 1, conclusion: 'failure' })]));
  const args = [`run:${RUN}`, '--check', 'unit', '--until', 'settled', '--foreground', '-R', 'o/r'];
  const first = await wait(sim, args);
  assert.equal(first.exitCode, EXIT.CI_RED, first.stdout);

  const now = sim.clock.monotonic();
  sim.at(now, (s) => ({ ...s, runs: { [RUN]: { status: 'queued', attempt: 2 } } }));
  sim.at(now + 2 * MIN, (s) => ({
    ...s,
    runs: { [RUN]: { status: 'in_progress', attempt: 2 } },
    checks: { [H]: [job(2, 'unit', { attempt: 2, completedAt: now + 2 * MIN })] },
  }));
  const rerun = await wait(sim, args, { artifacts: first.artifacts });
  assert.equal(rerun.exitCode, EXIT.OK, rerun.stdout);
  assert.equal(rerun.json.results[0].outcome, 'green');
  assert.ok(rerun.json.results[0].elapsedSec >= 2 * 60);
});

// --- ci.ignore and an explicitly named run (#16) ---

const ADVISORY = 'Advisory review';
const IGNORE = [{ name: '**', workflow: ADVISORY, reason: 'advisory, never gates merges' }];
const ignoreConfig = { config: { version: 1, components: { app: {} }, ci: { ignore: IGNORE } } };
const advisory = (id: number, name: string, o: Partial<SimJob> = {}) => job(id, name, { workflow: ADVISORY, ...o });

/** An advisory run whose three jobs are in progress until 4 min, then complete; `review` with `conclusion`. */
function advisoryRun(conclusion: string) {
  const going = { status: 'in_progress' as const, startedAt: 0 };
  const sim = new GitHubSim(
    new FakeClock(),
    state([advisory(1, 'prepare', going), advisory(2, 'review', going), advisory(3, 'record', going)]),
    ignoreConfig,
  );
  sim.at(4 * MIN, (s) => ({
    ...s,
    checks: {
      [H]: [
        advisory(1, 'prepare', { completedAt: 4 * MIN }),
        advisory(2, 'review', { conclusion, completedAt: 4 * MIN }),
        advisory(3, 'record', { completedAt: 4 * MIN }),
      ],
    },
  }));
  return sim;
}

test('run:<id> whose jobs match ci.ignore waits for them and reports green (exit 0), noting ignoredByConfig', async () => {
  const sim = advisoryRun('success');
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.outcome, 'green');
  assert.equal(t.ignoredByConfig, true);
  assert.equal(t.ci.counts.pass, 3);
  assert.equal(t.ci.counts.ignored, 0);
  assert.ok(t.elapsedSec >= 4 * 60, `${t.elapsedSec} s: waited for the run's jobs, not the no-checks grace`);
});

test('run:<id> --brief keeps ignoredByConfig', async () => {
  const r = await wait(advisoryRun('success'), [`run:${RUN}`, '--brief', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.results[0].ignoredByConfig, true, r.stdout);
});

test('run:<id> whose jobs match ci.ignore reports their failure: red (exit 10), not no-checks (exit 13)', async () => {
  const sim = advisoryRun('failure');
  const r = await wait(sim, [`run:${RUN}`, '--until', 'settled', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.outcome, 'red');
  assert.equal(t.ignoredByConfig, true);
  assert.deepEqual(
    t.ci.failing.map((f: { name: string; workflow: string }) => [f.name, f.workflow]),
    [['review', ADVISORY]],
  );
  assert.ok(t.elapsedSec >= 4 * 60, `${t.elapsedSec} s`);
});

test('run:<id> with ci.ignore matching none of its jobs carries no ignoredByConfig', async () => {
  const sim = new GitHubSim(new FakeClock(), state([job(1, 'unit'), job(2, 'lint')]), ignoreConfig);
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal('ignoredByConfig' in r.json.results[0], false, r.stdout);
});

test('run:<id> does not replay a no-checks saved while ci.ignore still applied to it (older ghx)', async () => {
  const sim = advisoryRun('success');
  const first = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(first.exitCode, EXIT.OK, first.stdout);
  // Rewrite the saved state as an older ghx left it: derived with the rules applied, answered no-checks.
  const file = join(first.artifacts, 'github.com', 'o', 'r', 'ci-wait', `run-${RUN}-${H}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.configFingerprint = ciConfigFingerprint({ ignore: IGNORE });
  saved.terminal.outcome = 'no-checks';
  saved.terminal.summary = { ...saved.terminal.summary, outcome: 'no-checks', reason: 'grace' };
  delete saved.terminal.summary.ignoredByConfig;
  writeFileSync(file, JSON.stringify(saved));
  const second = await wait(sim, [`run:${RUN}`, '-R', 'o/r'], { artifacts: first.artifacts });
  assert.equal(second.exitCode, EXIT.OK, second.stdout);
  assert.equal(second.json.results[0].outcome, 'green');
  assert.equal(second.json.results[0].ignoredByConfig, true);
  const changed = (second.json.warnings ?? []).filter((w: { code: string }) => w.code === 'WAIT_CONFIG_CHANGED');
  assert.equal(changed.length, 1, second.stdout);
});

/** The advisory run, completed, with `review` failing flakily (a connection reset in its log). */
function flakyAdvisoryRun() {
  return new GitHubSim(
    new FakeClock(),
    state([
      advisory(1, 'prepare'),
      advisory(2, 'review', { conclusion: 'failure', logExtra: ['Error: read ECONNRESET'] }),
      advisory(3, 'record'),
    ]),
    ignoreConfig,
  );
}

/** Run `ghx …argv` in-process against the sim (ci why, ci rerun), with its own artifact dir. */
function ghx(sim: GitHubSim, argv: string[]) {
  return runInProcess(argv, {
    proc: sim.runner(),
    git: fakeGit({}),
    clock: sim.clock,
    env: { GHX_ARTIFACT_DIR: mkdtempSync(join(scratchDir(), 'ghx-')), CLAUDE_CODE_SESSION_ATTENDED: '1' },
  });
}

/** 201 for every rerun POST. */
function acceptReruns(sim: GitHubSim): GitHubSim {
  return sim.override(
    (a) => a.includes('POST') && /\/rerun(-failed-jobs)?$/.test(endpoint(a) ?? ''),
    () => ({ status: 201, exitCode: 0, stdout: httpReply('HTTP/2.0 201 Created', '{}'), stderr: '' }),
  );
}

test('run:<id>: next suggests ci rerun run:<id> --flaky for an ignored flaky job', async () => {
  const w = await wait(flakyAdvisoryRun(), [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(w.exitCode, EXIT.CI_RED, w.stdout);
  assert.ok(w.json.results[0].next.includes(`ghx ci rerun run:${RUN} -R o/r --flaky`), w.stdout);
});

test('ci rerun run:<id> --flaky reruns an ignored flaky job (not NO_FAILED_RUNS)', async () => {
  const sim = acceptReruns(flakyAdvisoryRun());
  const r = await ghx(sim, ['ci', 'rerun', `run:${RUN}`, '-R', 'o/r', '--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(
    sim.mutations().map((a) => endpoint(a)),
    [`repos/o/r/actions/runs/${RUN}/rerun-failed-jobs`],
  );
});

test('ci why run:<id> diagnoses the run’s failing job even when ci.ignore matches it', async () => {
  const r = await ghx(flakyAdvisoryRun(), ['ci', 'why', `run:${RUN}`, '-R', 'o/r', '--no-compare-main']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ci.state, 'red', r.stdout);
  assert.deepEqual(r.json.ci.ignored, []);
  assert.deepEqual(
    r.json.ci.failing.map((f: { name: string; workflow: string }) => [f.name, f.workflow]),
    [['review', ADVISORY]],
  );
  assert.ok(
    (r.json.failing as { job: string }[]).some((j) => j.job === 'review'),
    `the ignored job is diagnosed: ${r.stdout}`,
  );
});

test('a PR-level wait with the same ci.ignore rule still ignores the advisory checks', async () => {
  const PR_HEAD = sha('f');
  const build = { ...job(10, 'build'), runId: 800 };
  const review = advisory(2, 'review', { conclusion: 'failure' });
  const sim = new GitHubSim(
    new FakeClock(),
    { pr: { state: 'open', head: PR_HEAD }, checks: { [PR_HEAD]: [build, review] } },
    ignoreConfig,
  );
  const r = await wait(sim, ['o/r#7', '--until', 'settled']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.outcome, 'green');
  assert.equal(t.ci.counts.ignored, 1);
  assert.equal(t.ci.counts.pass, 1);
  assert.equal('ignoredByConfig' in t, false);
});

test('a run that does not exist is RUN_NOT_FOUND (exit 5)', async () => {
  const sim = new GitHubSim(new FakeClock(), state([]));
  const r = await wait(sim, ['run:12345', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.NOT_FOUND, r.stdout);
  assert.equal(r.json.error.code, 'RUN_NOT_FOUND');
});

// --- refused before any gh call ---

test('--until mergeable with run:<id> is VALIDATION (exit 2): a run has no mergeable state', async () => {
  const sim = new GitHubSim(new FakeClock(), state([]));
  const r = await wait(sim, [`run:${RUN}`, '--until', 'mergeable', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.equal(r.json.error.code, 'VALIDATION');
  assert.match(r.json.error.hint, /--until settled for a branch or run target/);
  assert.equal(sim.calls.length, 0);
});

test('a bare branch name (ci wait main --until mergeable) is USAGE_BAD_SELECTOR naming branch:main', async () => {
  for (const argv of [['main', '--until', 'mergeable'], ['main']]) {
    const sim = new GitHubSim(new FakeClock(), state([]));
    const r = await wait(sim, [...argv, '-R', 'o/r']);
    assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
    assert.equal(r.json.error.code, 'USAGE_BAD_SELECTOR');
    assert.match(r.json.error.hint, /ci wait branch:main/);
    assert.match(r.json.error.hint, /--until mergeable takes a PR/);
    assert.equal(sim.calls.length, 0);
  }
});

// --- a PR with a merge conflict: GitHub runs no pull_request workflow on it ---

test('no-checks on a conflicting PR keeps exit 13 and says why: merge or rebase the base, then push', async () => {
  const sim = new GitHubSim(new FakeClock(), { pr: { state: 'open', head: H, mergeable: false }, checks: {} });
  const r = await wait(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.NO_CHECKS, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.outcome, 'no-checks');
  assert.equal(t.reason, 'merge-conflict');
  assert.deepEqual(t.next, ['git fetch origin main && git merge origin/main', 'ghx ci wait o/r#7']);
  const w = (r.json.warnings as { code: string; message: string }[]).find((x) => x.code === 'MERGE_CONFLICT');
  assert.match(w?.message ?? '', /o\/r#7 conflicts with main.*no pull_request workflows.*Merge or rebase main/);
});

test('no-checks on a PR without a conflict still suggests ci retrigger', async () => {
  const sim = new GitHubSim(new FakeClock(), { pr: { state: 'open', head: H, mergeable: true }, checks: {} });
  const r = await wait(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.NO_CHECKS, r.stdout);
  assert.equal(r.json.results[0].reason, 'grace');
  assert.deepEqual(r.json.results[0].next, ['ghx ci retrigger o/r#7', 'ghx ci wait o/r#7']);
});

test('waiting run returns 16 on the first read and reports the job creation time', async () => {
  const j: SimJob = { id: 12, runId: RUN, name: 'apply', status: 'waiting', createdAt: -2 * MIN };
  const sim = new GitHubSim(new FakeClock(), state([j], { deployments: { [RUN]: [reviewerDeployment] } }));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.reason, 'deployment-approval');
  assert.equal(t.approvals[0].waitingSec, 120);
  assert.deepEqual(t.approvals[0].jobs, ['apply']);
  assert.equal(t.approvals[0].currentUserCanApprove, false);
  assert.deepEqual(t.next, [`ghx ci wait run:${RUN} -R o/r --through-approval`]);
  assert.equal(sim.callsTo(/pending_deployments$/).length, 1);
  assert.deepEqual(sim.mutations(), []);
});

test('waiting run before any job registers confirms an unreadable gate on the next poll', async () => {
  const sim = new GitHubSim(
    new FakeClock(),
    state([], { runs: { [RUN]: { status: 'waiting' } }, deployments: { [RUN]: 'forbidden' } }),
  );
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  const t = r.json.results[0];
  assert.equal(t.reason, 'deployment-protection');
  assert.equal(t.approvals[0].reviewers, null);
  assert.equal(t.approvals[0].gate, 'unknown');
  assert.deepEqual(t.approvals[0].jobs, []);
  const calls = sim.callsTo(/pending_deployments$/);
  assert.equal(calls.length, 2);
  assert.ok(calls[1]!.at > calls[0]!.at);
  assert.equal(t.approvals[0].waitingSec, Math.floor((calls[1]!.at - calls[0]!.at) / 1000));
  assert.ok(r.json.warnings.some((w: { code: string }) => w.code === 'APPROVAL_DETAILS_UNAVAILABLE'));
});

for (const through of [true, false]) {
  test(
    through ? '--through-approval emits waiting and cleared and finishes green' : 'a timer alone waits to green',
    async () => {
      const j = job(1, 'apply', { status: 'waiting' });
      const deployment = through ? reviewerDeployment : { ...reviewerDeployment, reviewers: [], wait_timer: 2 };
      const sim = new GitHubSim(new FakeClock(), state([j], { deployments: { [RUN]: [deployment] } }));
      sim.at(4 * MIN, state([job(1, 'apply')]));
      const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r', ...(through ? ['--through-approval'] : [])]);
      assert.equal(r.exitCode, EXIT.OK, r.stdout);
      assert.equal(r.json.results[0].approvals, undefined);
      const events = readFileSync(r.json.eventsPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((e) => e.type === 'approval');
      assert.deepEqual(
        events.map((e) => [e.state, e.gate, e.action]),
        ['waiting', 'cleared'].map((s) => [s, through ? 'reviewers' : 'wait-timer', 'through']),
      );
      assert.equal(sim.callsTo(/pending_deployments$/).length, 1);
    },
  );
}

test('a job leaving its timer clears the gate while the run still says waiting', async () => {
  const apply = job(2, 'apply', { status: 'waiting' });
  const sim = new GitHubSim(
    new FakeClock(),
    state([apply], {
      deployments: { [RUN]: [{ ...reviewerDeployment, reviewers: [], wait_timer: 1 }] },
    }),
  );
  sim.at(
    MIN,
    state([{ ...apply, status: 'in_progress' }], {
      runs: { [RUN]: { status: 'waiting' } },
      deployments: { [RUN]: [] },
    }),
  );
  sim.at(3 * MIN, state([job(2, 'apply', { completedAt: 3 * MIN })]));
  const r = await wait(sim, [`run:${RUN}`, '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.results[0].approvals, undefined);
  assert.ok(sim.clock.monotonic() >= 3 * MIN);
  assert.equal(sim.callsTo(/pending_deployments$/).length, 1);
});

// ghx ci rerun <pr|run:<id>> (02 §13.1; 03 M5.1), in-process over the fake GitHub in ci-why-world.ts.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXIT } from '../contract/exit-table.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { FakeGh, type GhReply } from '../helpers/fake-gh.ts';
import { runInProcess, scratchDir } from '../helpers/harness.ts';
import {
  httpReply,
  install,
  jobRow,
  mainRun,
  noRunnerRow,
  okJson,
  prRun,
  serverError,
  sha,
  vitestLog,
  type WJob,
  type World,
} from './ci-why-world.ts';

const SLUG = 'o/r';
const H = sha('a');

const red = (id: number, name: string, o: Partial<WJob> = {}): WJob => ({
  id,
  runId: 500,
  name,
  conclusion: 'failure',
  log: { text: vitestLog([`src/${name}.test.ts > works`]) },
  ...o,
});

const config = (ci: Record<string, unknown>) => ({ version: 1, components: { app: {} }, ci });

const world = (jobs: WJob[], o: Partial<World> = {}): World => ({ slug: SLUG, number: 7, headSha: H, jobs, ...o });

const pathOf = (argv: readonly string[]): string | undefined => argv.find((a) => a.startsWith('repos/'))?.split('?')[0];
const isPost =
  (suffix: string) =>
  (argv: string[]): boolean =>
    argv.includes('POST') && (pathOf(argv) ?? '').endsWith(suffix);
const isGet = (suffix: string) => (argv: string[]) =>
  !argv.includes('POST') && pathOf(argv) === `repos/${SLUG}/${suffix}`;

const created: GhReply = { exitCode: 0, stdout: httpReply('HTTP/2.0 201 Created', '{}'), stderr: '' };

/** The fake world plus 201s for every rerun POST; `runs` overrides fields of actions/runs/{id}. */
function scene(w: World, runs: Record<number, Record<string, unknown>> = {}): FakeGh {
  const fake = install(new FakeGh(), w);
  for (const [id, patch] of Object.entries(runs)) {
    fake.on(isGet(`actions/runs/${id}`), okJson({ ...prRun(w, Number(id)), ...patch }));
  }
  fake.on((a) => a.includes('POST') && (pathOf(a) ?? '').endsWith('/rerun-failed-jobs'), created);
  fake.on((a) => a.includes('POST') && (pathOf(a) ?? '').endsWith('/rerun'), created);
  return fake;
}

async function rerun(fake: FakeGh, args: string[] = []) {
  const artifacts = mkdtempSync(join(scratchDir(), 'rerun-'));
  return runInProcess(['ci', 'rerun', `${SLUG}#7`, ...args], { gh: fake, env: { GHX_ARTIFACT_DIR: artifacts } });
}

const posts = (fake: FakeGh) => fake.calls.filter((c) => c.argv.includes('POST')).map((c) => pathOf(c.argv));

test('a failed completed run is rerun with rerun-failed-jobs, in one read-then-POST sequence', async () => {
  const w = world([red(101, 'test'), { id: 102, runId: 500, name: 'lint', conclusion: 'success' }]);
  const fake = scene(w);
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ref, 'o/r#7');
  assert.equal(r.json.headSha, H);
  assert.deepEqual(r.json.rerun, [
    {
      runId: 500,
      workflow: 'CI',
      method: 'failed-jobs',
      jobs: ['test'],
      previousAttempt: 1,
      url: 'https://github.com/o/r/actions/runs/500',
      flake: null,
    },
  ]);
  assert.deepEqual(r.json.skipped, []);
  assert.deepEqual(r.json.overrides, []);
  assert.deepEqual(r.json.next, ['ghx ci wait o/r#7']);
  fake.expectCalls(
    [
      isGet('contents/.github/ghx.json'),
      { prefix: ['api', 'graphql'] },
      isGet('actions/runs/500'),
      isGet('actions/runs/500/jobs'),
      isPost('actions/runs/500/rerun-failed-jobs'),
    ],
    { ordered: true, exhaustive: true },
  );
});

test('a run still in progress is skipped as RUN_IN_PROGRESS (exit 9) and nothing is posted', async () => {
  const fake = scene(world([red(101, 'test'), { id: 102, runId: 500, name: 'e2e', conclusion: null }]));
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'RUN_IN_PROGRESS');
  assert.deepEqual(r.json.error.details, { runs: [500] });
  assert.match(r.json.error.hint, /ghx ci wait o\/r#7 --until settled/);
  fake.expectNoMutations();
});

test('an in-progress run is skipped while a completed one is rerun', async () => {
  const fake = scene(world([red(101, 'test'), red(201, 'build', { runId: 600, workflowId: 6, workflow: 'Build' })]), {
    600: { status: 'in_progress', conclusion: null },
  });
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(
    r.json.rerun.map((x: { runId: number }) => x.runId),
    [500],
  );
  assert.deepEqual(r.json.skipped, [{ runId: 600, workflow: 'Build', reason: 'RUN_IN_PROGRESS', attempt: 1 }]);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
});

test('attempt 3 hits RERUN_LIMIT (exit 6); the override needs --reason and is then recorded', async () => {
  const w = world([red(101, 'test', { attempt: 3 })]);
  const limited = await rerun(scene(w, { 500: { run_attempt: 3 } }));
  assert.equal(limited.exitCode, EXIT.POLICY, limited.stdout);
  assert.equal(limited.json.error.code, 'RERUN_LIMIT');
  assert.equal(limited.json.error.message, 'Run 500 is on attempt 3 (limit 3).');
  assert.equal(limited.json.error.details.runId, 500);
  assert.equal(limited.json.error.details.attempt, 3);
  assert.match(limited.json.error.hint, /ghx ci why o\/r#7/);

  const noReason = scene(w, { 500: { run_attempt: 3 } });
  const bad = await rerun(noReason, ['--override', 'RERUN_LIMIT']);
  assert.equal(bad.exitCode, EXIT.USAGE, bad.stdout);
  assert.equal(bad.json.error.code, 'VALIDATION');
  assert.equal(noReason.calls.length, 0, 'the override is validated before any gh call');

  const wrongCode = await rerun(scene(w, { 500: { run_attempt: 3 } }), ['--override', 'CI_RED', '--reason', 'x']);
  assert.equal(wrongCode.json.error.code, 'VALIDATION');

  const fake = scene(w, { 500: { run_attempt: 3 } });
  const ok = await rerun(fake, ['--override', 'RERUN_LIMIT', '--reason', 'user asked in chat']);
  assert.equal(ok.exitCode, EXIT.OK, ok.stdout);
  assert.equal(ok.json.rerun[0].previousAttempt, 3);
  assert.deepEqual(ok.json.overrides, [{ code: 'RERUN_LIMIT', reason: 'user asked in chat' }]);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
});

test('ci.maxRerunAttempts raises the limit', async () => {
  const w = world([red(101, 'test', { attempt: 3 })], { config: config({ maxRerunAttempts: 5 }) });
  const r = await rerun(scene(w, { 500: { run_attempt: 3 } }));
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const capped = world([red(101, 'test')], { config: config({ maxRerunAttempts: 1 }) });
  const c = await rerun(scene(capped));
  assert.equal(c.json.error.code, 'RERUN_LIMIT');
  assert.equal(c.json.error.message, 'Run 500 is on attempt 1 (limit 1).');
});

test('--job posts to jobs/{id}/rerun for one matching job out of several', async () => {
  const fake = scene(world([red(101, 'Test Reactor (shard 1/3)'), red(102, 'lint')]));
  const r = await rerun(fake, ['--job', 'Test Reactor*']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.rerun[0].method, 'job');
  assert.deepEqual(r.json.rerun[0].jobs, ['Test Reactor (shard 1/3)']);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
});

test('--job selecting every red job of the run uses rerun-failed-jobs, with no warning', async () => {
  const fake = scene(world([red(101, 'test a'), red(102, 'test b'), red(103, 'lint', { runId: 600 })]));
  const r = await rerun(fake, ['--job', 'test*']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.equal(r.json.warnings, undefined);
});

test('--job selecting two of three red jobs in one run widens to rerun-failed-jobs and warns RERUN_WIDENED', async () => {
  const fake = scene(world([red(101, 'test a'), red(102, 'test b'), red(103, 'lint')]));
  const r = await rerun(fake, ['--job', 'test*']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['test a', 'test b', 'lint']);
  const w = r.json.warnings.find((x: { code: string }) => x.code === 'RERUN_WIDENED');
  assert.deepEqual(w.details, { runId: 500, selected: ['test a', 'test b'], extra: ['lint'], ignored: [] });
});

test('--job matching no failed job is NO_FAILED_RUNS listing the failing names', async () => {
  const fake = scene(world([red(101, 'test')]));
  const r = await rerun(fake, ['--job', 'e2e*']);
  assert.equal(r.exitCode, EXIT.STATE);
  assert.equal(r.json.error.code, 'NO_FAILED_RUNS');
  assert.deepEqual(r.json.error.details.failing, ['test']);
  fake.expectNoMutations();
});

test('green CI is NO_FAILED_RUNS (exit 9) with the CI state', async () => {
  const fake = scene(world([{ id: 101, runId: 500, name: 'test', conclusion: 'success' }]));
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.STATE);
  assert.equal(r.json.error.code, 'NO_FAILED_RUNS');
  assert.equal(r.json.error.message, `No failed Actions runs for head ${H.slice(0, 7)}.`);
  assert.deepEqual(r.json.error.details, { ciState: 'green' });
  assert.match(r.json.error.hint, /ghx ci retrigger/);
  fake.expectCalls([isGet('contents/.github/ghx.json'), { prefix: ['api', 'graphql'] }], {
    ordered: true,
    exhaustive: true,
  });
});

test('error precedence: an in-progress run outranks one at the limit', async () => {
  const fake = scene(world([red(101, 'test', { attempt: 3 }), red(201, 'build', { runId: 600, workflowId: 6 })]), {
    500: { run_attempt: 3 },
    600: { status: 'in_progress', conclusion: null },
  });
  const r = await rerun(fake);
  assert.equal(r.json.error.code, 'RUN_IN_PROGRESS');
  assert.deepEqual(r.json.error.details, { runs: [600] });
  fake.expectNoMutations();
});

test('--expect-head that is not the head is HEAD_MOVED (exit 9) before any run is read', async () => {
  const fake = scene(world([red(101, 'test')]));
  const r = await rerun(fake, ['--expect-head', 'bbbbbbb']);
  assert.equal(r.exitCode, EXIT.STATE);
  assert.equal(r.json.error.code, 'HEAD_MOVED');
  fake.expectNoCall(isGet('actions/runs/500'));
  const ok = await rerun(scene(world([red(101, 'test')])), ['--expect-head', H.slice(0, 7)]);
  assert.equal(ok.exitCode, EXIT.OK, ok.stdout);
});

test('--brief: target, head, what was rerun (run, workflow, jobs, method), skipped with reasons, next', async () => {
  const fake = scene(world([red(101, 'test'), red(201, 'build', { runId: 600, workflowId: 6, workflow: 'Build' })]), {
    600: { status: 'in_progress', conclusion: null },
  });
  const r = await rerun(fake, ['--brief']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(r.json, {
    target: 'o/r#7',
    headSha: H,
    rerun: [{ runId: 500, workflow: 'CI', jobs: ['test'], method: 'failed-jobs' }],
    skipped: [{ runId: 600, workflow: 'Build', reason: 'RUN_IN_PROGRESS' }],
    next: ['ghx ci wait o/r#7'],
  });
});

test('--dry-run halts before the POST with wouldRun and the plan as preview', async () => {
  const fake = scene(world([red(101, 'test')]));
  const r = await rerun(fake, ['--dry-run']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.dryRun, true);
  assert.ok(r.json.wouldRun[0].argv.includes(`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`));
  assert.equal(r.json.preview.rerun[0].runId, 500);
  fake.expectNoMutations();
});

test('the smoke scenario reaches the dry-run halt on the rerun POST', async () => {
  const fake = FakeGh.fromScenario('smoke/ci-rerun');
  const r = await runInProcess(['ci', 'rerun', 'powerhouse-inc/powerhouse#3301', '--flaky', '--dry-run'], {
    gh: fake,
    env: { GHX_ARTIFACT_DIR: mkdtempSync(join(scratchDir(), 'rerun-smoke-')) },
  });
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.dryRun, true);
  assert.ok(
    r.json.wouldRun[0].argv.includes('repos/powerhouse-inc/powerhouse/actions/runs/37948190914/rerun-failed-jobs'),
    JSON.stringify(r.json.wouldRun),
  );
  assert.equal(r.json.preview.rerun[0].flake[0].signals[0].kind, 'infra-error');
  fake.expectNoMutations();
});

// ── --flaky, one case per flake signal (02 §11.8) ──────────────────────────
const T = 'src/flaky.test.ts > sometimes';

interface FlakyCase {
  name: string;
  kind: string;
  score: 'high' | 'medium';
  /** The flaky job; the scene also has a real failure 'real' (id 102) in the same run. */
  job: WJob;
  world?: Partial<World>;
  extra?: (fake: FakeGh, w: World) => void;
}

const flakyCases: FlakyCase[] = [
  {
    name: 'infra-error: ECONNRESET in the log',
    kind: 'infra-error',
    score: 'high',
    job: red(101, 'e2e', { log: { text: vitestLog([], { extra: ['Error: read ECONNRESET'] }) } }),
  },
  {
    name: 'known-flaky: ci.knownFlaky lists the job',
    kind: 'known-flaky',
    score: 'medium',
    job: red(101, 'e2e'),
    world: { config: config({ knownFlaky: [{ job: 'e2e' }] }) },
  },
  {
    name: 'same-sha-passed: the job passed on attempt 1 of this run',
    kind: 'same-sha-passed',
    score: 'high',
    job: red(101, 'e2e', { attempt: 2 }),
    extra: (fake, w) => {
      const rows = [
        jobRow(w, { id: 91, runId: 500, name: 'e2e', conclusion: 'success', attempt: 1 }),
        jobRow(w, { id: 92, runId: 500, name: 'real', conclusion: 'failure', attempt: 1 }),
      ];
      fake.on(isGet('actions/runs/500/attempts/1/jobs'), okJson({ total_count: rows.length, jobs: rows }));
      fake.on(isGet('actions/runs/500'), okJson({ ...prRun(w, 500), run_attempt: 2 }));
    },
  },
  {
    name: 'main-intermittent: the test fails and passes alternately on main',
    kind: 'main-intermittent',
    score: 'medium',
    job: red(101, 'e2e', { log: { text: vitestLog([T]) } }),
    world: {
      mainRuns: { 5: [mainRun(903, 'failure'), mainRun(902, 'success'), mainRun(901, 'failure')] },
      otherJobs: [
        red(9031, 'e2e', { runId: 903, headSha: sha('d'), log: { text: vitestLog([T]) } }),
        red(9011, 'e2e', { runId: 901, headSha: sha('d'), log: { text: vitestLog([T]) } }),
      ],
    },
  },
  {
    name: 'no-runner: GitHub cancelled it before any runner picked it up (recorded row)',
    kind: 'no-runner',
    score: 'high',
    // No log: none was written, and a fetch would fail the test (no rule for it).
    job: {
      id: 101,
      runId: 500,
      name: 'e2e',
      conclusion: 'cancelled',
      row: { ...noRunnerRow(), id: 101, run_id: 500, name: 'e2e', head_sha: H },
    },
  },
];

for (const c of flakyCases) {
  test(`--flaky ${c.name}: reruns only that job, with the ${c.kind} evidence`, async () => {
    const real = red(102, 'real', { attempt: c.job.attempt ?? 1 });
    const w = world([c.job, real], c.world);
    const fake = scene(w);
    c.extra?.(fake, w);
    const r = await rerun(fake, ['--flaky']);
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
    const [entry] = r.json.rerun;
    assert.equal(entry.method, 'job');
    assert.deepEqual(entry.jobs, ['e2e']);
    assert.equal(entry.flake.length, 1);
    assert.equal(entry.flake[0].job, 'e2e');
    assert.equal(entry.flake[0].jobId, 101);
    assert.equal(entry.flake[0].score, c.score);
    assert.equal(entry.flake[0].candidate, true);
    assert.ok(
      entry.flake[0].signals.some((s: { kind: string }) => s.kind === c.kind),
      JSON.stringify(entry.flake[0].signals),
    );
  });
}

test('--flaky with no candidate is NO_FLAKY_CANDIDATES (exit 9) and nothing is posted', async () => {
  const fake = scene(world([red(101, 'Test Reactor (shard 1/3)')]));
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'NO_FLAKY_CANDIDATES');
  assert.deepEqual(r.json.error.details, { failing: ['Test Reactor (shard 1/3)'] });
  assert.match(r.json.error.hint, /ghx ci why o\/r#7/);
  fake.expectNoMutations();
});

test('--flaky skips a run without candidates as NOT_FLAKY while another run is rerun', async () => {
  const fake = scene(
    world([
      red(101, 'e2e', { log: { text: vitestLog([], { extra: ['No space left on device'] }) } }),
      red(201, 'unit', { runId: 600, workflowId: 6, workflow: 'Unit' }),
    ]),
  );
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.skipped, [{ runId: 600, workflow: 'Unit', reason: 'NOT_FLAKY', attempt: 1 }]);
});

test('--flaky never widens: 2 flaky jobs and 1 real failure in one run rerun one flaky job, defer the other', async () => {
  const flaky = (id: number, name: string) =>
    red(id, name, { log: { text: vitestLog([], { extra: ['Error: read ECONNRESET'] }) } });
  const fake = scene(world([flaky(101, 'e2e'), flaky(103, 'e2e-2'), red(102, 'real')]));
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  fake.expectNoCall(isPost('/rerun-failed-jobs'));
  assert.equal(r.json.rerun[0].method, 'job');
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
  assert.equal(
    r.json.warnings?.some((w: { code: string }) => w.code === 'RERUN_WIDENED'),
    undefined,
  );
  const [deferred] = r.json.skipped;
  assert.equal(r.json.skipped.length, 1);
  assert.deepEqual(
    { runId: deferred.runId, reason: deferred.reason, jobs: deferred.jobs },
    { runId: 500, reason: 'DEFERRED', jobs: ['e2e-2'] },
  );
  assert.match(deferred.message, /once run 500 completes/);
  assert.deepEqual(r.json.next, ['ghx ci wait o/r#7', 'ghx ci rerun o/r#7 --flaky (after run 500 completes)']);
});

test('--flaky with every red job of the run a candidate reruns the run with rerun-failed-jobs', async () => {
  const flaky = (id: number, name: string) =>
    red(id, name, { log: { text: vitestLog([], { extra: ['Error: read ECONNRESET'] }) } });
  const fake = scene(world([flaky(101, 'e2e'), flaky(103, 'e2e-2')]));
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.skipped, []);
});

test('a PR target keeps ci.ignore in ci why and ci rerun: an ignored advisory failure is neither red nor rerun (#16)', async () => {
  const ignore = [{ name: '**', workflow: 'Advisory review', reason: 'advisory' }];
  const w = world(
    [
      { id: 102, runId: 500, name: 'build', conclusion: 'success' },
      red(201, 'review', { runId: 600, workflow: 'Advisory review', workflowId: 6 }),
    ],
    { config: config({ ignore }) },
  );
  const why = await runInProcess(['ci', 'why', `${SLUG}#7`, '--no-compare-main'], {
    gh: scene(w),
    env: { GHX_ARTIFACT_DIR: mkdtempSync(join(scratchDir(), 'why-')) },
  });
  assert.equal(why.exitCode, EXIT.OK, why.stdout);
  assert.deepEqual(why.json.ci.ignored, ['review'], why.stdout);
  assert.deepEqual(why.json.ci.failing, []);
  assert.deepEqual(why.json.failing, []);
  const fake = scene(w);
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'NO_FAILED_RUNS');
  assert.deepEqual(posts(fake), []);
});

// ci.ignore hides `notify` from the candidates, but rerun-failed-jobs would rerun it: the planner sees it.
const ignoreNotify = { config: config({ ignore: ['notify'] }) };
const econnreset = { log: { text: vitestLog([], { extra: ['Error: read ECONNRESET'] }) } };

for (const args of [['--flaky'], ['--job', 'e2e'], []]) {
  test(`a PR with an ignored real failure in the run: ${args.join(' ') || 'no selection'} reruns only e2e by job, never rerun-failed-jobs, with no warning`, async () => {
    const fake = scene(world([red(101, 'e2e', econnreset), red(102, 'notify')], ignoreNotify));
    const r = await rerun(fake, args);
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
    fake.expectNoCall(isPost('/rerun-failed-jobs'));
    assert.equal(r.json.rerun.length, 1);
    assert.equal(r.json.rerun[0].method, 'job');
    assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
    assert.deepEqual(r.json.skipped, []);
    assert.equal(r.json.warnings, undefined, JSON.stringify(r.json.warnings));
  });
}

test('a PR with an ignored real failure: --flaky with two candidates reruns one and defers the other', async () => {
  const fake = scene(
    world([red(101, 'e2e', econnreset), red(103, 'e2e-2', econnreset), red(102, 'notify')], ignoreNotify),
  );
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
  assert.deepEqual(
    r.json.skipped.map((s: { reason: string; jobs?: string[] }) => [s.reason, s.jobs]),
    [['DEFERRED', ['e2e-2']]],
  );
});

test('a PR with an ignored real failure: the default with two considered failures reruns the run, one RERUN_WIDENED naming it', async () => {
  const fake = scene(world([red(101, 'e2e'), red(103, 'unit'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.equal(r.json.rerun[0].method, 'failed-jobs');
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit', 'notify']);
  assert.deepEqual(
    r.json.warnings.map((w: { code: string; details: unknown }) => [w.code, w.details]),
    [['RERUN_WIDENED', { runId: 500, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]],
  );
  // No filter narrowed anything: the run is rerun as a whole, and the PR one job at a time leaves notify red.
  const [w] = r.json.warnings;
  assert.match(
    w.message,
    /^Run 500: its failed jobs are rerun as a whole, so notify, which ci\.ignore ignores, is rerun too/,
  );
  assert.match(
    w.message,
    /ghx ci rerun o\/r#7 --job=e2e, then, once run 500 completes, ghx ci rerun o\/r#7 again, which reruns the one considered failure left alone/,
  );
  assert.doesNotMatch(w.message, /run:500/);
  assert.doesNotMatch(w.message, /one job per run at a time/);
});

test('a PR with an ignored failure in another run reruns its own run with rerun-failed-jobs, unchanged', async () => {
  const w = world(
    [red(101, 'e2e'), red(201, 'notify', { runId: 600, workflow: 'Notify', workflowId: 6 })],
    ignoreNotify,
  );
  const fake = scene(w);
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
  assert.equal(r.json.warnings, undefined);
});

test('ignore rules that match no job leave rerun-all and --flaky as they were', async () => {
  const unrelated = { config: config({ ignore: ['deploy-preview'] }) };
  const all = scene(world([red(101, 'e2e', econnreset), red(102, 'notify')], unrelated));
  const r = await rerun(all);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(all), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'notify']);
  assert.equal(r.json.rerun[0].method, 'failed-jobs');
  const flaky = scene(world([red(101, 'e2e', econnreset), red(102, 'notify')], unrelated));
  const f = await rerun(flaky, ['--flaky']);
  assert.equal(f.exitCode, EXIT.OK, f.stdout);
  assert.deepEqual(posts(flaky), [`repos/${SLUG}/actions/jobs/101/rerun`]);
});

// --- run:<id>: one workflow run, without a PR (main) ---

async function rerunRun(fake: FakeGh, target: string, args: string[] = []) {
  const artifacts = mkdtempSync(join(scratchDir(), 'rerun-'));
  return runInProcess(['ci', 'rerun', target, '-R', SLUG, ...args], { gh: fake, env: { GHX_ARTIFACT_DIR: artifacts } });
}

test('run:<id> reruns that run’s failed jobs from one read of the run and its jobs, with no PR', async () => {
  const w = world([red(101, 'test'), { id: 102, runId: 500, name: 'lint', conclusion: 'success' }]);
  const fake = scene(w);
  const r = await rerunRun(fake, 'run:500');
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ref, null);
  assert.equal(r.json.target, 'run:500');
  assert.equal(r.json.headSha, H);
  assert.deepEqual(
    r.json.rerun.map((x: { runId: number; method: string; jobs: string[] }) => [x.runId, x.method, x.jobs]),
    [[500, 'failed-jobs', ['test']]],
  );
  assert.deepEqual(r.json.next, ['ghx ci wait run:500 -R o/r']);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  fake.expectNoCall({ prefix: ['api', 'graphql'] });
  assert.equal(fake.calls.filter((c) => pathOf(c.argv) === `repos/${SLUG}/actions/runs/500`).length, 1);
});

test('run:<id> --job reruns one matching job through jobs/{id}/rerun', async () => {
  const fake = scene(world([red(101, 'test'), red(103, 'e2e')]));
  const r = await rerunRun(fake, 'run:500', ['--job', 'e2e']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/103/rerun`]);
});

test('run:<id> whose job list is cut at the page bound is never "every red job": --job e2e reruns that job alone', async () => {
  // Page 1 has the one red job read; pages 2 and 3 are empty but GitHub still links a next page (> 300 jobs).
  const w = world([flakyJob(101, 'e2e'), { id: 102, runId: 500, name: 'lint', conclusion: 'success' }]);
  const fake = scene(w);
  const next = `https://api.github.com/repos/${SLUG}/actions/runs/500/jobs?per_page=100&page=2`;
  const page = (jobs: unknown[]): GhReply => ({
    exitCode: 0,
    stdout: httpReply('HTTP/2.0 200 OK', JSON.stringify({ total_count: 400, jobs }), { Link: `<${next}>; rel="next"` }),
    stderr: '',
  });
  fake.on(isGet('actions/runs/500/jobs'), page(w.jobs.map((j) => jobRow(w, j))));
  fake.on((a) => a.includes(next), page([]));
  const r = await rerunRun(fake, 'run:500', ['--job', 'e2e']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  assert.equal(fake.calls.filter((c) => c.argv.includes(next)).length, 2, 'pages 2 and 3, then the bound');
});

test('run:<id> with a sibling job still running is RUN_IN_PROGRESS; the hint waits on the run in the background', async () => {
  const fake = scene(world([red(101, 'test'), { id: 102, runId: 500, name: 'e2e', conclusion: null }]));
  const r = await rerunRun(fake, 'run:500');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'RUN_IN_PROGRESS');
  assert.match(r.json.error.hint, /ghx ci wait run:500 -R o\/r --until settled with run_in_background: true/);
  assert.match(r.json.error.hint, /ghx ci rerun run:500 -R o\/r/);
  assert.deepEqual(posts(fake), []);
});

test('run:<id> --expect-head checks the run’s commit (HEAD_MOVED on another commit)', async () => {
  const fake = scene(world([red(101, 'test')]));
  const r = await rerunRun(fake, 'run:500', ['--expect-head', 'bbbbbbb']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'HEAD_MOVED');
  assert.match(r.json.error.message, /Run 500 is for commit aaaaaaa/);
  assert.deepEqual(posts(fake), []);
  const ok = await rerunRun(scene(world([red(101, 'test')])), 'run:500', ['--expect-head', 'aaaaaaa']);
  assert.equal(ok.exitCode, EXIT.OK, ok.stdout);
});

test('a run URL is a run target; a branch is not a ci rerun target', async () => {
  const fake = scene(world([red(101, 'test')]));
  const url = await rerunRun(fake, `https://github.com/${SLUG}/actions/runs/500`);
  assert.equal(url.exitCode, EXIT.OK, url.stdout);
  assert.equal(url.json.target, 'run:500');
  const branch = await rerunRun(scene(world([red(101, 'test')])), 'branch:main');
  assert.equal(branch.exitCode, EXIT.USAGE);
  assert.equal(branch.json.error.code, 'USAGE_BAD_SELECTOR');
  assert.match(branch.json.error.hint, /ci rerun does not take branch:.*it takes a PR .*run:<id>/);
  assert.match(branch.json.error.hint, /ghx ci why branch:main names the branch head's runs/);
});

// ── A run GitHub rejected before any job ran (invalid-runs.ts) ─────────────
const BAD = 900;
const BAD_URL = `https://github.com/${SLUG}/actions/runs/${BAD}`;
const FIX = `Fix .github/workflows/ci.yml: GitHub rejected it before any job ran. Read the error on ${BAD_URL}, then commit and push.`;
const rejectedWorld = (jobs: WJob[]) => world(jobs, { rejected: [{ id: BAD, path: '.github/workflows/ci.yml' }] });

test('a PR whose only red is a rejected run is WORKFLOW_INVALID (exit 9) naming the file and run page; nothing is posted', async () => {
  const fake = scene(rejectedWorld([{ id: 102, runId: 500, name: 'lint', conclusion: 'success' }]));
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'WORKFLOW_INVALID');
  assert.equal(
    r.json.error.message,
    `GitHub rejected .github/workflows/ci.yml (run ${BAD}: ${BAD_URL}) on aaaaaaa before any job ran. A rerun replays the same file, so nothing is rerun.`,
  );
  assert.match(r.json.error.hint, /fix the file, then commit and push/);
  assert.deepEqual(r.json.error.details, { runs: [{ runId: BAD, file: '.github/workflows/ci.yml', url: BAD_URL }] });
  fake.expectNoMutations();
});

test('run:<id> of a rejected run is WORKFLOW_INVALID, with --dry-run too (nothing to preview)', async () => {
  for (const args of [[], ['--dry-run']]) {
    const fake = scene(rejectedWorld([]));
    const r = await rerunRun(fake, `run:${BAD}`, args);
    assert.equal(r.exitCode, EXIT.STATE, r.stdout);
    assert.equal(r.json.error.code, 'WORKFLOW_INVALID');
    assert.deepEqual(posts(fake), []);
  }
});

test('a rejected run beside a rerunnable one is skipped as WORKFLOW_INVALID, and next leads with the fix', async () => {
  const fake = scene(rejectedWorld([red(101, 'test')]));
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(
    r.json.rerun.map((x: { runId: number }) => x.runId),
    [500],
  );
  assert.deepEqual(r.json.skipped, [
    {
      runId: BAD,
      workflow: '.github/workflows/ci.yml',
      reason: 'WORKFLOW_INVALID',
      attempt: null,
      message: FIX,
      url: BAD_URL,
    },
  ]);
  assert.deepEqual(r.json.next, [FIX, 'ghx ci wait o/r#7']);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);

  const dry = await rerun(scene(rejectedWorld([red(101, 'test')])), ['--dry-run']);
  assert.equal(dry.exitCode, EXIT.OK, dry.stdout);
  assert.equal(dry.json.preview.rerun[0].runId, 500);
  assert.deepEqual(
    dry.json.preview.skipped.map((s: { runId: number; reason: string }) => [s.runId, s.reason]),
    [[BAD, 'WORKFLOW_INVALID']],
  );
});

// ── ci.ignore on a PR target: an ignored red job in the same run still counts for targeting ──
// rerun-failed-jobs reruns every failed job of the run, ignored ones included, so the planner counts them.
const flakyJob = (id: number, name: string, o: Partial<WJob> = {}) =>
  red(id, name, { log: { text: vitestLog([], { extra: ['Error: read ECONNRESET'] }) }, ...o });
// ignoreNotify (above, from #27) ignores `notify` by name.
const codes = (r: { json: { warnings?: { code: string }[] } }) => (r.json.warnings ?? []).map((w) => w.code);

test('ignored notify in the run: --flaky with two flaky jobs reruns one and defers the other', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), flakyJob(103, 'e2e-2'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
  assert.equal(r.json.skipped.length, 1);
  const [deferred] = r.json.skipped;
  assert.deepEqual([deferred.runId, deferred.reason, deferred.jobs], [500, 'DEFERRED', ['e2e-2']]);
  assert.match(deferred.message, /another attempt of run 500 and counts against ci\.maxRerunAttempts/);
  assert.deepEqual(r.json.next, ['ghx ci wait o/r#7', 'ghx ci rerun o/r#7 --flaky (after run 500 completes)']);
});

test('ignored notify in the run: --job e2e --job unit widens with RERUN_WIDENED naming notify', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), red(103, 'unit'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake, ['--job', 'e2e', '--job', 'unit']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit', 'notify']);
  assert.deepEqual(
    r.json.warnings.map((w: { code: string; details: unknown }) => [w.code, w.details]),
    [['RERUN_WIDENED', { runId: 500, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]],
  );
  // --job narrowed the selection: the reason is GitHub's one-job-per-run limit, and notify is named as ignored.
  assert.equal(
    r.json.warnings[0].message,
    'Run 500: GitHub reruns one job per run at a time, so all its failed jobs are rerun (also notify). ' +
      'ci.ignore ignores notify, but it is rerun too.',
  );
});

test('ignored notify in the run: --flaky on attempt 2 still reruns only the flaky job', async () => {
  const w = world([flakyJob(101, 'e2e', { attempt: 2 }), red(102, 'notify', { attempt: 2 })], ignoreNotify);
  const fake = scene(w, { 500: { run_attempt: 2 } });
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  assert.equal(r.json.rerun[0].previousAttempt, 2);
});

test('an ignored notify alone in another run is not rerun; the run with considered failures is', async () => {
  const fake = scene(
    world(
      [flakyJob(101, 'e2e'), red(103, 'unit'), red(201, 'notify', { runId: 600, workflowId: 6, workflow: 'Notify' })],
      ignoreNotify,
    ),
  );
  const r = await rerun(fake);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit']);
  assert.deepEqual(codes(r), []);
  fake.expectNoCall(isGet('actions/runs/600'));
});

test('ignored notify in the run: --flaky --dry-run previews the one-job rerun', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake, ['--flaky', '--dry-run']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.dryRun, true);
  assert.ok(r.json.wouldRun[0].argv.includes(`repos/${SLUG}/actions/jobs/101/rerun`), JSON.stringify(r.json.wouldRun));
  assert.deepEqual(
    r.json.preview.rerun.map((a: { method: string; jobs: string[] }) => [a.method, a.jobs]),
    [['job', ['e2e']]],
  );
  fake.expectNoMutations();
});

test('--job naming an ignored job on a PR target is NO_FAILED_RUNS pointing at run:<id>', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake, ['--job', 'notify']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'NO_FAILED_RUNS');
  assert.match(r.json.error.hint, /ci\.ignore ignores notify/);
  assert.match(r.json.error.hint, /ghx ci rerun run:500 --job=notify -R o\/r/);
  fake.expectNoMutations();
});

test('--job matching a considered and an ignored job reruns the considered one and warns RERUN_IGNORED_NOT_SELECTED', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), red(103, 'unit'), red(102, 'notify')], ignoreNotify));
  const r = await rerun(fake, ['--job', 'e2e', '--job=notify']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
  const w = r.json.warnings?.find((x: { code: string }) => x.code === 'RERUN_IGNORED_NOT_SELECTED');
  assert.deepEqual(w?.details, { runId: 500, jobs: ['notify'], command: 'ghx ci rerun run:500 --job=notify -R o/r' });
});

test('--job matching an ignored job in a run that widens reruns it there: RERUN_WIDENED with it in `ignored`, no RERUN_IGNORED_NOT_SELECTED', async () => {
  for (const args of [
    ['--job', '*'],
    ['--job', 'e2e', '--job', 'unit', '--job', 'notify'],
  ]) {
    const fake = scene(world([flakyJob(101, 'e2e'), red(103, 'unit'), red(102, 'notify')], ignoreNotify));
    const r = await rerun(fake, args);
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`], args.join(' '));
    assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit', 'notify']);
    assert.deepEqual(codes(r), ['RERUN_WIDENED'], r.stdout);
    assert.deepEqual(r.json.warnings[0].details.ignored, ['notify']);
  }
});

test('a PR whose run job list is cut before the ignored notify: the rollup’s notify still counts, so nothing widens to it unwarned', async () => {
  // The rollup has e2e (and unit) and notify; the run's job list holds only the considered jobs, then links
  // a next page past the bound (> 300 jobs), so notify is not in the list read.
  for (const [considered, want] of [
    [['e2e'], 'job'],
    [['e2e', 'unit'], 'failed-jobs'],
  ] as const) {
    const jobs = [flakyJob(101, 'e2e'), red(103, 'unit'), red(102, 'notify')].filter(
      (j) => j.name === 'notify' || considered.includes(j.name as 'e2e'),
    );
    const w = world(jobs, ignoreNotify);
    const fake = scene(w);
    const next = `https://api.github.com/repos/${SLUG}/actions/runs/500/jobs?filter=latest&per_page=100&page=2`;
    const page = (rows: unknown[]): GhReply => ({
      exitCode: 0,
      stdout: httpReply('HTTP/2.0 200 OK', JSON.stringify({ total_count: 400, jobs: rows }), {
        Link: `<${next}>; rel="next"`,
      }),
      stderr: '',
    });
    const listed = w.jobs.filter((j) => j.name !== 'notify').map((j) => jobRow(w, j));
    fake.on(isGet('actions/runs/500/jobs'), page(listed));
    fake.on((a) => a.includes(next), page([]));
    const r = await rerun(fake);
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    const truncated = ['RUN_JOBS_TRUNCATED', { runId: 500 }];
    if (want === 'job') {
      // One considered job: rerun alone by id, as before the job-list read; notify stays red.
      assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/101/rerun`]);
      assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
      assert.deepEqual(
        r.json.warnings.map((x: { code: string; details: unknown }) => [x.code, x.details]),
        [truncated],
      );
    } else {
      assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
      assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit', 'notify']);
      assert.deepEqual(
        r.json.warnings.map((x: { code: string; details: unknown }) => [x.code, x.details]),
        [
          ['RERUN_WIDENED', { runId: 500, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }],
          truncated,
        ],
      );
    }
    assert.match(
      r.json.warnings.at(-1).message,
      /^Run 500 has more jobs than ghx reads \(300\): .* so jobs may be incomplete\.$/,
    );
  }
});

test('a PR whose run job list is cut before a considered unit: the rollup’s unit counts, for the default and --job unit', async () => {
  // e2e, unit and an ignored notify are red in the rollup; the run's job list holds e2e (and, in the second
  // pass, notify), then links a next page past the bound, so unit is not in the list read.
  for (const listedNames of [['e2e'], ['e2e', 'notify']]) {
    const w = world([flakyJob(101, 'e2e'), red(103, 'unit'), red(102, 'notify')], ignoreNotify);
    const cutScene = () => {
      const fake = scene(w);
      const next = `https://api.github.com/repos/${SLUG}/actions/runs/500/jobs?filter=latest&per_page=100&page=2`;
      const page = (rows: unknown[]): GhReply => ({
        exitCode: 0,
        stdout: httpReply('HTTP/2.0 200 OK', JSON.stringify({ total_count: 400, jobs: rows }), {
          Link: `<${next}>; rel="next"`,
        }),
        stderr: '',
      });
      const listed = w.jobs.filter((j) => listedNames.includes(j.name)).map((j) => jobRow(w, j));
      fake.on(isGet('actions/runs/500/jobs'), page(listed));
      fake.on((a) => a.includes(next), page([]));
      return fake;
    };
    // The default: e2e and unit are both considered failures, so the run's failed jobs, notify announced.
    const all = cutScene();
    const r = await rerun(all);
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.deepEqual(posts(all), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`], listedNames.join(','));
    assert.deepEqual(r.json.rerun[0].jobs, ['e2e', 'unit', 'notify']);
    assert.deepEqual(
      r.json.warnings.map((x: { code: string; details: unknown }) => [x.code, x.details]),
      [
        ['RERUN_WIDENED', { runId: 500, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }],
        ['RUN_JOBS_TRUNCATED', { runId: 500 }],
      ],
    );
    // --job unit: unit is rerun by its own id, not dropped as NO_FAILED_RUNS.
    const one = cutScene();
    const u = await rerun(one, ['--job', 'unit']);
    assert.equal(u.exitCode, EXIT.OK, u.stdout);
    assert.deepEqual(posts(one), [`repos/${SLUG}/actions/jobs/103/rerun`]);
    assert.deepEqual(u.json.rerun[0].jobs, ['unit']);
  }
});

// ── The rollup collapses same-named jobs (keyed on workflow and name): a run's red jobs come from its job list ──

test('two runs of one workflow: --flaky and --job e2e rerun run 500’s flaky e2e alone, not its real unit failure', async () => {
  // The rollup keeps run 500's e2e (801 > 701) and run 700's unit (702 > 102): run 500 looks like e2e alone.
  const jobs = [
    flakyJob(801, 'e2e'),
    red(102, 'unit'),
    { id: 701, runId: 700, name: 'e2e', conclusion: 'success' },
    red(702, 'unit', { runId: 700 }),
  ];
  for (const args of [['--flaky'], ['--job', 'e2e']]) {
    const fake = scene(world(jobs));
    const r = await rerun(fake, args);
    assert.equal(r.exitCode, EXIT.OK, `${args}: ${r.stdout}`);
    assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/801/rerun`], args.join(' '));
    assert.deepEqual(r.json.rerun[0].jobs, ['e2e']);
    const read = fake.calls.find((c) => pathOf(c.argv) === `repos/${SLUG}/actions/runs/500/jobs`);
    assert.ok(
      read?.argv.some((a) => a.includes('filter=latest')),
      JSON.stringify(read?.argv),
    );
  }
});

test('two jobs with one name in a run: --flaky reruns the flaky one by job id', async () => {
  const fake = scene(world([red(101, 'test'), flakyJob(102, 'test')]));
  const r = await rerun(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/jobs/102/rerun`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['test']);
  assert.deepEqual(
    r.json.rerun[0].flake.map((f: { jobId: number }) => f.jobId),
    [102],
  );
});

test('two jobs with one name in a run: --job test selects both, so rerun-failed-jobs reruns exactly them', async () => {
  const fake = scene(
    world([red(101, 'test'), flakyJob(102, 'test'), { id: 103, runId: 500, name: 'lint', conclusion: 'success' }]),
  );
  const r = await rerun(fake, ['--job', 'test']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(posts(fake), [`repos/${SLUG}/actions/runs/500/rerun-failed-jobs`]);
  assert.deepEqual(r.json.rerun[0].jobs, ['test', 'test']);
  assert.deepEqual(codes(r), []);
});

/** rerun with a FakeClock advanced until the command finishes (retry backoff, Retry-After). */
async function rerunClocked(fake: FakeGh, args: string[]) {
  const clock = new FakeClock();
  let done = false;
  const p = runInProcess(['ci', 'rerun', `${SLUG}#7`, ...args], {
    gh: fake,
    clock,
    env: { GHX_ARTIFACT_DIR: mkdtempSync(join(scratchDir(), 'rerun-')) },
  }).finally(() => {
    done = true;
  });
  await clock.runUntil(() => done, { stepMs: 250, maxMs: 600_000 });
  return p;
}

test('a 5xx on a run’s jobs read is retried, then refuses (GH_FAILED, exit 7) before any POST', async () => {
  const fake = scene(world([flakyJob(101, 'e2e'), red(102, 'notify')], ignoreNotify));
  fake.on(isGet('actions/runs/500/jobs'), serverError());
  const r = await rerunClocked(fake, ['--flaky']);
  assert.equal(r.exitCode, EXIT.GH_FAILED, r.stdout);
  assert.equal(r.json.error.code, 'GH_FAILED');
  assert.match(r.json.error.message, /^Could not read the jobs of run 500: .*\. Nothing was rerun\.$/);
  assert.equal(r.json.error.details.runId, 500);
  assert.equal(fake.calls.filter((c) => isGet('actions/runs/500/jobs')(c.argv)).length, 3);
  fake.expectNoMutations();
});

test('a failed jobs read keeps its own error code (RUN_NOT_FOUND, rate limit), with the run in details', async () => {
  const notFound = scene(world([flakyJob(101, 'e2e'), red(102, 'notify')], ignoreNotify));
  notFound.on(isGet('actions/runs/500/jobs'), {
    exitCode: 1,
    stdout: httpReply('HTTP/2.0 404 Not Found', '{"message":"Not Found"}'),
    stderr: 'gh: Not Found (HTTP 404)\n',
  });
  const r = await rerunClocked(notFound, ['--flaky']);
  assert.equal(r.json.error.code, 'RUN_NOT_FOUND', r.stdout);
  assert.equal(r.json.error.details.runId, 500);
  assert.match(r.json.error.message, /Nothing was rerun/);
  notFound.expectNoMutations();

  const limited = scene(world([flakyJob(101, 'e2e'), red(102, 'notify')], ignoreNotify));
  limited.on(isGet('actions/runs/500/jobs'), {
    exitCode: 1,
    stdout: httpReply('HTTP/2.0 403 Forbidden', '{"message":"API rate limit exceeded for user."}', {
      'X-Ratelimit-Remaining': '0',
      'X-Ratelimit-Reset': '1792690064',
      'Retry-After': '60',
    }),
    stderr: 'gh: API rate limit exceeded for user. (HTTP 403)\n',
  });
  const rl = await rerunClocked(limited, ['--flaky']);
  assert.equal(rl.json.error.code, 'GH_RATE_LIMITED', rl.stdout);
  assert.equal(rl.json.error.details.runId, 500);
  assert.equal(typeof rl.json.error.details.retryAfterMs, 'number', rl.stdout);
  limited.expectNoMutations();
});

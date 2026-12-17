// src/ci/rerun/plan.ts (02 §13.1; 03 M5.1): which runs ci rerun reruns, which it skips, the error when
// none is left (WORKFLOW_INVALID > NO_FAILED_RUNS > RUN_IN_PROGRESS > RERUN_LIMIT), and the per-run targeting.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionsRun } from '../../../../src/ci/github.ts';
import { parseCommandOverrides } from '../../../../src/ci/rerun/overrides.ts';
import {
  type ClassifyInput,
  classifyRuns,
  failingRunIds,
  nothingRerunnable,
  notRerun,
  type RunGroup,
  runJobGroups,
  selectJobs,
  type Widened,
  widenedMessage,
} from '../../../../src/ci/rerun/plan.ts';
import { GhxError } from '../../../../src/core/errors.ts';
import type { Check, Flake } from '../../../../src/schemas/ci.ts';

const H = 'a'.repeat(40);
const repo = { host: 'github.com', owner: 'o', name: 'r' };

function check(jobId: number, runId: number, bucket: Check['bucket'], name = `job${jobId}`): Check {
  return {
    name,
    workflow: `wf${runId}`,
    kind: 'actions',
    bucket,
    status: bucket === 'pending' ? 'in_progress' : 'completed',
    conclusion: bucket === 'fail' ? 'failure' : bucket === 'pass' ? 'success' : null,
    required: false,
    runId,
    jobId,
    attempt: 1,
    url: `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`,
    startedAt: null,
    completedAt: null,
  };
}

function row(id: number, o: Partial<ActionsRun> = {}): ActionsRun {
  return {
    id,
    head_sha: H,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'failure',
    workflow_id: 5,
    run_attempt: 1,
    created_at: '2026-10-22T10:00:00Z',
    ...o,
  };
}

const input = (checks: Check[], o: Partial<ClassifyInput> = {}): ClassifyInput => ({
  repo,
  ref: 'o/r#7',
  headSha: H,
  ciState: 'red',
  checks,
  ignoredChecks: [],
  jobPatterns: [],
  maxAttempts: 3,
  overrideLimit: false,
  ...o,
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof GhxError, String(e));
    return e.code;
  }
  return 'ok';
}

function codeAndError(fn: () => unknown): GhxError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof GhxError, String(e));
    return e;
  }
  assert.fail('expected a GhxError');
}

/** A run GitHub rejected before any job ran, as checks.ts normalises it (invalid-runs.ts): no job id. */
function rejected(runId: number): Check {
  return {
    ...check(0, runId, 'fail', '.github/workflows/ci.yml'),
    jobId: null,
    attempt: null,
    url: `https://github.com/o/r/actions/runs/${runId}`,
  };
}

/** Rows: [name, checks, run rows, expected outcome]. */
const PRECEDENCE: [string, Check[], ActionsRun[], string][] = [
  ['no red check', [check(1, 10, 'pass')], [], 'NO_FAILED_RUNS'],
  [
    'a red status context only',
    [{ ...check(1, 10, 'fail'), kind: 'status', runId: null, jobId: null }],
    [],
    'NO_FAILED_RUNS',
  ],
  [
    'the only red run is for another commit',
    [check(1, 10, 'fail')],
    [row(10, { head_sha: 'b'.repeat(40) })],
    'NO_FAILED_RUNS',
  ],
  ['in progress', [check(1, 10, 'fail')], [row(10, { status: 'in_progress' })], 'RUN_IN_PROGRESS'],
  ['queued', [check(1, 10, 'fail')], [row(10, { status: 'queued' })], 'RUN_IN_PROGRESS'],
  ['at the limit', [check(1, 10, 'fail')], [row(10, { run_attempt: 3 })], 'RERUN_LIMIT'],
  ['past the limit', [check(1, 10, 'fail')], [row(10, { run_attempt: 4 })], 'RERUN_LIMIT'],
  [
    'in progress and at the limit: RUN_IN_PROGRESS wins',
    [check(1, 10, 'fail'), check(2, 20, 'fail')],
    [row(10, { run_attempt: 3 }), row(20, { status: 'in_progress' })],
    'RUN_IN_PROGRESS',
  ],
  [
    'in progress plus one rerunnable: no error',
    [check(1, 10, 'fail'), check(2, 20, 'cancelled')],
    [row(10, { status: 'in_progress' }), row(20, { conclusion: 'cancelled' })],
    'ok',
  ],
  ['attempt 2 of 3', [check(1, 10, 'fail')], [row(10, { run_attempt: 2 })], 'ok'],
  ['only a rejected run', [rejected(30), check(1, 10, 'pass')], [], 'WORKFLOW_INVALID'],
  [
    'a rejected run and one in progress: WORKFLOW_INVALID wins',
    [rejected(30), check(1, 10, 'fail')],
    [row(10, { status: 'in_progress' })],
    'WORKFLOW_INVALID',
  ],
  [
    'a rejected run and one at the limit: WORKFLOW_INVALID wins',
    [rejected(30), check(1, 10, 'fail')],
    [row(10, { run_attempt: 3 })],
    'WORKFLOW_INVALID',
  ],
  ['a rejected run plus one rerunnable: no error', [rejected(30), check(1, 10, 'fail')], [row(10)], 'ok'],
];

for (const [name, checks, rows, want] of PRECEDENCE) {
  test(`precedence: ${name} → ${want}`, () => {
    const i = input(checks);
    const runs = new Map(rows.map((r) => [r.id, r]));
    assert.equal(
      codeOf(() => {
        failingRunIds(i);
        classifyRuns(i, runs);
      }),
      want,
    );
  });
}

test('a rejected run is skipped as WORKFLOW_INVALID with its file, run page and the fix', () => {
  const r = classifyRuns(input([rejected(30), check(1, 10, 'fail')]), new Map([[10, row(10)]]));
  assert.deepEqual(
    r.rerunnable.map((g) => g.runId),
    [10],
  );
  const url = 'https://github.com/o/r/actions/runs/30';
  assert.deepEqual(r.skipped, [
    {
      runId: 30,
      workflow: '.github/workflows/ci.yml',
      reason: 'WORKFLOW_INVALID',
      attempt: null,
      message: `Fix .github/workflows/ci.yml: GitHub rejected it before any job ran. Read the error on ${url}, then commit and push.`,
      url,
    },
  ]);
});

test('WORKFLOW_INVALID names each rejected file and run page; --job matching no red job stays NO_FAILED_RUNS', () => {
  const e = codeAndError(() => classifyRuns(input([rejected(30), rejected(31)]), new Map()));
  assert.equal(e.code, 'WORKFLOW_INVALID');
  assert.match(e.message, /\.github\/workflows\/ci\.yml \(run 30: https:\/\/github\.com\/o\/r\/actions\/runs\/30\)/);
  assert.match(e.message, /run 31: https:\/\/github\.com\/o\/r\/actions\/runs\/31/);
  assert.match(e.hint ?? '', /fix the file, then commit and push/);
  assert.deepEqual(
    ((e.details?.runs ?? []) as { runId: number }[]).map((x) => x.runId),
    [30, 31],
  );
  const byJob = input([rejected(30), check(1, 10, 'fail', 'test')], { jobPatterns: [/^e2e$/] });
  assert.equal(
    codeOf(() => failingRunIds(byJob)),
    'NO_FAILED_RUNS',
  );
});

test('the RERUN_LIMIT override lets a run at the limit through', () => {
  const r = classifyRuns(
    input([check(1, 10, 'fail')], { overrideLimit: true }),
    new Map([[10, row(10, { run_attempt: 5 })]]),
  );
  assert.equal(r.rerunnable[0]?.attempt, 5);
});

test('nothingRerunnable after the POSTs: a race (RUN_IN_PROGRESS) outranks a refusal, which is GH_FAILED', () => {
  const i = input([]);
  const refused = { runId: 10, workflow: 'CI', reason: 'REFUSED' as const, attempt: 1, message: 'nope' };
  const race = { runId: 20, workflow: 'CI', reason: 'RUN_IN_PROGRESS' as const, attempt: 1 };
  assert.equal(nothingRerunnable(i, [refused, race]).code, 'RUN_IN_PROGRESS');
  const e = nothingRerunnable(i, [refused]);
  assert.equal(e.code, 'GH_FAILED');
  assert.match(e.message, /nope/);
});

test('classifyRuns: runs only (their red jobs come from the job list); an ignored red job alone starts no run', () => {
  const [e2e, notify, other] = [check(1, 10, 'fail', 'e2e'), check(2, 10, 'fail', 'notify'), check(3, 20, 'fail')];
  const r = classifyRuns(input([e2e], { ignoredChecks: [notify, other] }), new Map([[10, row(10)]]));
  assert.deepEqual(r.rerunnable, [
    { runId: 10, workflow: 'wf10', attempt: 1, url: 'https://github.com/o/r/actions/runs/10' },
  ]);
  assert.equal(
    codeOf(() => failingRunIds(input([], { ignoredChecks: [notify] }))),
    'NO_FAILED_RUNS',
  );
});

function group(red: Check[], matched = red, ignored: Check[] = []): RunGroup {
  const r = [...red, ...ignored] as RunGroup['red'];
  return {
    runId: 10,
    workflow: 'CI',
    attempt: 1,
    url: 'u',
    red: r,
    ignored: ignored as RunGroup['ignored'],
    matched: matched as RunGroup['matched'],
    complete: true,
  };
}

const flake = (candidate: boolean): Flake =>
  candidate
    ? { candidate, score: 'high', signals: [{ kind: 'infra-error', detail: 'ECONNRESET' }] }
    : { candidate, score: 'none', signals: [] };

test('targeting: no selection reruns the failed jobs of the run', () => {
  const s = selectJobs([group([check(1, 10, 'fail'), check(2, 10, 'fail')])], {
    ref: 'o/r#7',
    headSha: H,
    byJob: false,
    flake: null,
  });
  assert.equal(s.actions[0]?.method, 'failed-jobs');
  assert.deepEqual(s.widened, []);
});

test('targeting: --flaky with one candidate of two posts that job; two of three never widens', () => {
  const [a, b, c] = [check(1, 10, 'fail'), check(2, 10, 'fail'), check(3, 10, 'fail')];
  const one = selectJobs([group([a, b] as Check[])], {
    ref: 'o/r#7',
    headSha: H,
    byJob: false,
    flake: new Map([
      [1, flake(true)],
      [2, flake(false)],
    ]),
  });
  assert.deepEqual([one.actions[0]?.method, one.actions[0]?.jobId], ['job', 1]);
  assert.deepEqual(
    one.actions[0]?.flake?.map((f) => f.job),
    ['job1'],
  );
  const two = selectJobs([group([a, b, c] as Check[])], {
    ref: 'o/r#7',
    headSha: H,
    byJob: false,
    flake: new Map([
      [1, flake(true)],
      [2, flake(true)],
    ]),
  });
  assert.deepEqual([two.actions[0]?.method, two.actions[0]?.jobId], ['job', 1]);
  assert.deepEqual(two.widened, []);
  assert.deepEqual(
    two.skipped.map((s) => [s.reason, s.jobs]),
    [['DEFERRED', ['job2']]],
  );
  const all = selectJobs([group([a, b] as Check[])], {
    ref: 'o/r#7',
    headSha: H,
    byJob: false,
    flake: new Map([
      [1, flake(true)],
      [2, flake(true)],
    ]),
  });
  assert.equal(all.actions[0]?.method, 'failed-jobs');
  assert.deepEqual([all.widened, all.skipped], [[], []]);
});

test('targeting: --job selecting two of three widens to the run (RERUN_WIDENED)', () => {
  const [a, b, c] = [check(1, 10, 'fail'), check(2, 10, 'fail'), check(3, 10, 'fail')];
  const s = selectJobs([group([a, b, c] as Check[], [a, b] as Check[])], {
    ref: 'o/r#7',
    headSha: H,
    byJob: true,
    flake: null,
  });
  assert.equal(s.actions[0]?.method, 'failed-jobs');
  assert.deepEqual(s.widened, [{ runId: 10, selected: ['job1', 'job2'], extra: ['job3'], ignored: [] }]);
});

test('targeting: --flaky with no candidate anywhere is NO_FLAKY_CANDIDATES; an unassessed job is no candidate', () => {
  const g = group([check(1, 10, 'fail', 'Test Reactor')]);
  assert.equal(
    codeOf(() => selectJobs([g], { ref: 'o/r#7', headSha: H, byJob: false, flake: new Map() })),
    'NO_FLAKY_CANDIDATES',
  );
});

// ── ci.ignore: a run's red jobs include its ignored ones; candidates never do ──
const sel = (byJob: boolean, flakes: [number, boolean][] | null) => ({
  ref: 'o/r#7',
  headSha: H,
  byJob,
  flake: flakes ? new Map(flakes.map(([id, c]) => [id, flake(c)])) : null,
});

test('red counts the run’s ignored red jobs; matched, failingRunIds and a run of ignored jobs alone do not', () => {
  const e2e = check(1, 10, 'fail', 'e2e');
  const notify = check(2, 10, 'fail', 'notify');
  const lone = check(3, 20, 'fail', 'notify');
  const passed = check(4, 10, 'pass', 'lint');
  const i = input([e2e], { ignoredChecks: [notify, lone, passed] });
  assert.deepEqual(failingRunIds(i), [10]);
  const { groups } = runJobGroups(
    { ...i, ignore: ['notify'] },
    classifyRuns(i, new Map([[10, row(10)]])).rerunnable,
    new Map([[10, { checks: [e2e, notify, passed], complete: true }]]),
  );
  const [g] = groups as [RunGroup];
  assert.deepEqual(
    [g.red.map((c) => c.name), g.ignored.map((c) => c.name), g.matched.map((c) => c.name)],
    [['e2e', 'notify'], ['notify'], ['e2e']],
  );
  // Ignored red jobs alone: nothing to rerun (#16).
  assert.equal(
    codeOf(() => failingRunIds(input([check(5, 10, 'pass')], { ignoredChecks: [lone] }))),
    'NO_FAILED_RUNS',
  );
});

test('classifyRuns: --job naming only an ignored job is NO_FAILED_RUNS pointing at run:<id>', () => {
  const i = input([check(1, 10, 'fail', 'e2e')], {
    ignoredChecks: [
      check(2, 10, 'fail', 'notify'),
      check(4, 10, 'fail', '-lint'),
      check(3, 20, 'fail', 'Notify (slack)'),
      check(5, 30, 'fail', 'shard*'),
    ],
    jobPatterns: [/^notify$/i, /^-lint$/, /^Notify \(slack\)$/, /^shard.*$/],
  });
  const e = codeAndError(() => failingRunIds(i));
  assert.equal(e.code, 'NO_FAILED_RUNS');
  assert.match(e.hint ?? '', /ci\.ignore ignores notify, -lint, Notify \(slack\), shard\*/);
  // One command per run (a second rerun of a run while the first is going is refused), --job=<name> so a
  // leading - stays a value, quoted when the shell needs it.
  assert.ok(
    (e.hint ?? '').includes(
      "ghx ci rerun run:10 --job=notify --job=-lint -R o/r; ghx ci rerun run:20 '--job=Notify (slack)' -R o/r; " +
        "ghx ci rerun run:30 '--job=shard*' -R o/r (--job is a glob: * and ? in a name also match other jobs).",
    ),
    e.hint,
  );
  assert.deepEqual(e.details?.ignored, [
    { name: 'notify', runId: 10 },
    { name: '-lint', runId: 10 },
    { name: 'Notify (slack)', runId: 20 },
    { name: 'shard*', runId: 30 },
  ]);
  // With no considered red job at all, the same hint.
  const none = codeAndError(() =>
    failingRunIds(input([], { ignoredChecks: [check(2, 10, 'fail', 'notify')], jobPatterns: [/^notify$/] })),
  );
  assert.match(none.hint ?? '', /ghx ci rerun run:10 --job=notify -R o\/r\.$/);
});

test('selectJobs, red ⊋ considered: --flaky and a single --job never fall back to rerun-failed-jobs', () => {
  const [e2e, e2e2, unit] = [check(1, 10, 'fail', 'e2e'), check(3, 10, 'fail', 'e2e-2'), check(4, 10, 'fail', 'unit')];
  const notify = check(2, 10, 'fail', 'notify');

  const flaky = selectJobs([group([e2e], [e2e], [notify])], sel(false, [[1, true]]));
  assert.deepEqual(
    flaky.actions.map((a) => [a.method, a.jobId, a.jobs]),
    [['job', 1, ['e2e']]],
  );
  assert.deepEqual([flaky.skipped, flaky.widened], [[], []]);

  const byJob = selectJobs([group([e2e], [e2e], [notify])], sel(true, null));
  assert.deepEqual(
    byJob.actions.map((a) => [a.method, a.jobId, a.jobs]),
    [['job', 1, ['e2e']]],
  );

  const two = selectJobs(
    [group([e2e, e2e2], [e2e, e2e2], [notify])],
    sel(false, [
      [1, true],
      [3, true],
    ]),
  );
  assert.deepEqual(
    two.actions.map((a) => [a.method, a.jobId]),
    [['job', 1]],
  );
  assert.deepEqual(
    two.skipped.map((s) => [s.reason, s.jobs]),
    [['DEFERRED', ['e2e-2']]],
  );
  assert.match(two.skipped[0]?.message ?? '', /another attempt of run 10 and counts against ci\.maxRerunAttempts/);

  const widened = selectJobs([group([e2e, unit], [e2e, unit], [notify])], sel(true, null));
  assert.deepEqual(
    widened.actions.map((a) => [a.method, a.jobs]),
    [['failed-jobs', ['e2e', 'unit', 'notify']]],
  );
  // One entry for the run: `ignored` (⊆ extra) names the ci.ignore'd jobs it takes along.
  assert.deepEqual(widened.widened, [{ runId: 10, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]);
  assert.equal(
    widenedMessage(widened.widened[0] as Widened, true, 'o/r#7'),
    'Run 10: GitHub reruns one job per run at a time, so all its failed jobs are rerun (also notify). ' +
      'ci.ignore ignores notify, but it is rerun too.',
  );
});

test('selectJobs, red ⊋ considered: the default reruns one considered job alone, two or more with the ignored ones', () => {
  const [e2e, unit, notify] = [
    check(1, 10, 'fail', 'e2e'),
    check(3, 10, 'fail', 'unit'),
    check(2, 10, 'fail', 'notify'),
  ];
  const one = selectJobs([group([e2e], undefined, [notify])], sel(false, null));
  assert.deepEqual(
    one.actions.map((a) => [a.method, a.jobId, a.jobs]),
    [['job', 1, ['e2e']]],
  );
  assert.deepEqual([one.widened, one.skipped], [[], []]);

  const two = selectJobs([group([e2e, unit], undefined, [notify])], sel(false, null));
  assert.deepEqual(
    two.actions.map((a) => [a.method, a.jobs]),
    [['failed-jobs', ['e2e', 'unit', 'notify']]],
  );
  // The run reruns more than the considered jobs: one RERUN_WIDENED, naming the ignored one in both lists.
  assert.deepEqual(two.widened, [{ runId: 10, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]);
  // Unfiltered, the message says the run is rerun as a whole and how to leave the ignored job red.
  assert.equal(
    widenedMessage(two.widened[0] as Widened, false, 'o/r#7'),
    'Run 10: its failed jobs are rerun as a whole, so notify, which ci.ignore ignores, is rerun too ' +
      '(GitHub cannot rerun a subset of a run). To leave it red, rerun one job at a time instead: ' +
      'ghx ci rerun o/r#7 --job=e2e, then, once run 10 completes, ghx ci rerun o/r#7 again, which reruns ' +
      'the one considered failure left alone (with more left, name the next with --job). Each is another attempt ' +
      'of run 10 and counts against ci.maxRerunAttempts.',
  );
  // The PR target, never run:<id>, which applies no ci.ignore; a glob-like name gets the glob note.
  const odd = widenedMessage(
    { runId: 10, selected: ['shard*'], extra: ['notify'], ignored: ['notify'] },
    false,
    'o/r#7',
  );
  assert.match(odd, /ghx ci rerun o\/r#7 '--job=shard\*', then/);
  assert.match(odd, /\(--job is a glob: \* and \? in a name also match other jobs\)\.$/);
  assert.doesNotMatch(odd, /run:10/);

  // A cut job list alone (no ignored job) is no widening: the default asked for the run's failed jobs.
  const cut = selectJobs([{ ...group([e2e]), complete: false }], sel(false, null));
  assert.deepEqual([cut.actions.map((a) => a.method), cut.widened], [['failed-jobs'], []]);
});

test('selectJobs: a cut job list is never "all selected", so a filter does not fall back to rerun-failed-jobs', () => {
  const [a, b] = [check(1, 10, 'fail'), check(2, 10, 'fail')];
  const cut = { ...group([a]), complete: false };
  const s = selectJobs([cut], sel(true, null));
  assert.deepEqual(
    s.actions.map((x) => [x.method, x.jobId]),
    [['job', 1]],
  );
  const flaky = selectJobs(
    [{ ...group([a, b]), complete: false }],
    sel(false, [
      [1, true],
      [2, true],
    ]),
  );
  assert.deepEqual(
    flaky.actions.map((x) => [x.method, x.jobId]),
    [['job', 1]],
  );
  assert.deepEqual(
    flaky.skipped.map((x) => [x.reason, x.jobs]),
    [['DEFERRED', ['job2']]],
  );
  // Unfiltered, the run's failed jobs are what is asked for.
  assert.equal(selectJobs([cut], sel(false, null)).actions[0]?.method, 'failed-jobs');
});

test('runJobGroups: red, ignored and candidates come from the run’s job list by job id, not the rollup', () => {
  // The rollup saw one `test` (102) in run 10; the job list has two, plus an ignored notify and a pass.
  const rollupGroup = group([check(102, 10, 'fail', 'test')]);
  const list = {
    checks: [
      check(101, 10, 'fail', 'test'),
      check(102, 10, 'fail', 'test'),
      check(103, 10, 'fail', 'notify'),
      check(104, 10, 'pass', 'lint'),
    ],
    complete: false,
  };
  const i = { ...input([check(102, 10, 'fail', 'test')]), ignore: ['notify'] };
  const r = runJobGroups(i, [rollupGroup], new Map([[10, list]]));
  const [g] = r.groups as [RunGroup];
  assert.deepEqual(
    [g.red.map((c) => c.jobId), g.ignored.map((c) => c.jobId), g.matched.map((c) => c.jobId), g.complete],
    [[101, 102, 103], [103], [101, 102], false],
  );
  assert.deepEqual(r.ignoredNotSelected, []);

  // --job matching a considered job and ignored ones: the ignored ones are reported, one command per run,
  // from the job list for a run read and from the rollup for a run that was not.
  const byJob = {
    ...input([check(102, 10, 'fail', 'test')], {
      ignoredChecks: [check(201, 20, 'fail', 'notify')],
      jobPatterns: [/^test$/, /^notify$/],
    }),
    ignore: ['notify'],
  };
  const j = runJobGroups(byJob, [rollupGroup], new Map([[10, list]]));
  assert.deepEqual(j.ignoredNotSelected, [
    { runId: 10, jobs: ['notify'], command: 'ghx ci rerun run:10 --job=notify -R o/r' },
    { runId: 20, jobs: ['notify'], command: 'ghx ci rerun run:20 --job=notify -R o/r' },
  ]);

  // A list without a candidate (the rollup was stale) drops the run.
  const stale = runJobGroups(
    i,
    [rollupGroup],
    new Map([[10, { checks: [check(102, 10, 'pass', 'test')], complete: true }]]),
  );
  assert.deepEqual(stale.groups, []);
});

test('runJobGroups: a cut job list keeps the rollup’s ignored red jobs of the run, so the default never widens to them unwarned', () => {
  const [e2e, unit] = [check(1, 10, 'fail', 'e2e'), check(3, 10, 'fail', 'unit')];
  // notify (job 2) sits past the page bound: the rollup saw it, the cut list did not.
  const notify = check(2, 10, 'fail', 'notify');
  const elsewhere = check(4, 20, 'fail', 'notify');
  const run = { runId: 10, workflow: 'wf10', attempt: 1, url: 'u' };
  const i = { ...input([e2e], { ignoredChecks: [notify, elsewhere] }), ignore: ['notify'] };
  const cut = runJobGroups(i, [run], new Map([[10, { checks: [e2e], complete: false }]]));
  const [g] = cut.groups as [RunGroup];
  assert.deepEqual(
    [g.red.map((c) => c.jobId), g.ignored.map((c) => c.jobId), g.matched.map((c) => c.jobId), g.complete],
    [[1, 2], [2], [1], false],
  );
  // One considered job: rerun alone by id, as on main (#27), so notify stays red.
  const one = selectJobs(cut.groups, sel(false, null));
  assert.deepEqual(
    one.actions.map((a) => [a.method, a.jobId, a.jobs]),
    [['job', 1, ['e2e']]],
  );
  assert.deepEqual(one.widened, []);
  // Two considered jobs: the run's failed jobs, and RERUN_WIDENED names notify.
  const two = selectJobs(
    runJobGroups(i, [run], new Map([[10, { checks: [e2e, unit], complete: false }]])).groups,
    sel(false, null),
  );
  assert.deepEqual(
    two.actions.map((a) => [a.method, a.jobs]),
    [['failed-jobs', ['e2e', 'unit', 'notify']]],
  );
  assert.deepEqual(two.widened, [{ runId: 10, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]);
  // A whole list is the truth: the rollup's notify is not added when the run's list lacks it.
  const whole = runJobGroups(i, [run], new Map([[10, { checks: [e2e], complete: true }]]));
  assert.deepEqual(
    whole.groups.map((x) => x.ignored),
    [[]],
  );
  // An ignored job the list already holds is not counted twice.
  const listed = runJobGroups(i, [run], new Map([[10, { checks: [e2e, notify], complete: false }]]));
  assert.deepEqual(
    listed.groups.map((x) => x.ignored.map((c) => c.jobId)),
    [[2]],
  );
});

test('runJobGroups: a cut job list keeps the rollup’s considered red jobs too, so a hidden failure is neither dropped nor left red', () => {
  const [e2e, unit, notify] = [
    check(1, 10, 'fail', 'e2e'),
    check(3, 10, 'fail', 'unit'),
    check(2, 10, 'fail', 'notify'),
  ];
  const run = { runId: 10, workflow: 'wf10', attempt: 1, url: 'u' };
  // unit (job 3) is a considered failure past the page bound; notify is ignored, listed or not.
  for (const listed of [[e2e], [e2e, notify]]) {
    const i = { ...input([e2e, unit], { ignoredChecks: [notify] }), ignore: ['notify'] };
    const { groups } = runJobGroups(i, [run], new Map([[10, { checks: listed, complete: false }]]));
    const [g] = groups as [RunGroup];
    assert.deepEqual(
      [g.red.map((c) => c.jobId), g.ignored.map((c) => c.jobId), g.matched.map((c) => c.jobId)],
      [[1, 3, 2], [2], [1, 3]],
    );
    // The default: two considered failures, so the run's failed jobs, with RERUN_WIDENED naming notify.
    const s = selectJobs(groups, sel(false, null));
    assert.deepEqual(
      s.actions.map((a) => [a.method, a.jobs]),
      [['failed-jobs', ['e2e', 'unit', 'notify']]],
    );
    assert.deepEqual(s.widened, [{ runId: 10, selected: ['e2e', 'unit'], extra: ['notify'], ignored: ['notify'] }]);
    // --job unit, past the bound: the run stays, and unit is rerun by its own id.
    const byJob = runJobGroups(
      { ...i, jobPatterns: [/^unit$/] },
      [run],
      new Map([[10, { checks: listed, complete: false }]]),
    );
    const one = selectJobs(byJob.groups, sel(true, null));
    assert.deepEqual(
      one.actions.map((a) => [a.method, a.jobId, a.jobs]),
      [['job', 3, ['unit']]],
    );
  }
  // A whole list is the truth: the rollup's unit is not added when the run's list lacks it.
  const whole = runJobGroups(
    { ...input([e2e, unit]), ignore: ['notify'] },
    [run],
    new Map([[10, { checks: [e2e], complete: true }]]),
  );
  assert.deepEqual(
    whole.groups.map((x) => x.red.map((c) => c.jobId)),
    [[1]],
  );
  // A considered job the list already holds is not counted twice.
  const dup = runJobGroups(
    { ...input([e2e, unit]), ignore: [] },
    [run],
    new Map([[10, { checks: [e2e, unit], complete: false }]]),
  );
  assert.deepEqual(
    dup.groups.map((x) => x.red.map((c) => c.jobId)),
    [[1, 3]],
  );
});

test('notRerun: an ignored job --job matched is reported only where its run is not rerun whole', () => {
  const notify = check(2, 10, 'fail', 'notify');
  const e2e = check(1, 10, 'fail', 'e2e');
  const unit = check(3, 10, 'fail', 'unit');
  const i = { ...input([e2e, unit], { jobPatterns: [/.*/] }), ignore: ['notify'] };
  const list = { checks: [e2e, unit, notify], complete: true };
  const { groups, ignoredNotSelected } = runJobGroups(i, [group([e2e, unit])], new Map([[10, list]]));
  assert.equal(ignoredNotSelected.length, 1);
  // --job '*' selects e2e and unit: the run widens to rerun-failed-jobs, which reruns notify too.
  const widened = selectJobs(groups, sel(true, null));
  assert.equal(widened.actions[0]?.method, 'failed-jobs');
  assert.deepEqual(notRerun(ignoredNotSelected, widened.actions), []);
  // One job rerun by id: notify stays red, so it is reported.
  const one = selectJobs([{ ...(groups[0] as RunGroup), matched: [e2e] as RunGroup['matched'] }], sel(true, null));
  assert.equal(one.actions[0]?.method, 'job');
  assert.deepEqual(
    notRerun(ignoredNotSelected, one.actions).map((w) => w.jobs),
    [['notify']],
  );
});

test('overrides: an allowed code with a reason; reason missing, too long or code not allowed is VALIDATION', () => {
  assert.deepEqual(parseCommandOverrides(['RERUN_LIMIT'], ' user asked ', ['RERUN_LIMIT']), {
    codes: ['RERUN_LIMIT'],
    reason: 'user asked',
  });
  assert.equal(parseCommandOverrides(undefined, 'x', ['RERUN_LIMIT']), null);
  for (const [codes, reason] of [
    [['RERUN_LIMIT'], undefined],
    [['RERUN_LIMIT'], 'x'.repeat(201)],
    [['RERUN_LIMIT'], 'a\nb'],
    [['AUTHOR_NOT_VIEWER'], 'x'],
  ] as const) {
    assert.equal(
      codeOf(() => parseCommandOverrides(codes, reason, ['RERUN_LIMIT'])),
      'VALIDATION',
      `${codes} ${reason}`,
    );
  }
});

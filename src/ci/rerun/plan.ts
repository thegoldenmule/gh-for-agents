// The pure half of `ghx ci rerun` (02 §13.1; 03 M5.1). Only red Actions checks on the head H count, grouped
// by run. A run is skipped while still going (RUN_IN_PROGRESS, §3.1) or at ci.maxRerunAttempts
// (RERUN_LIMIT, overridable). A run GitHub rejected before any job ran (invalid-runs.ts) is never rerun:
// its file is the same on every attempt, so it is skipped as WORKFLOW_INVALID. With nothing left:
// WORKFLOW_INVALID > NO_FAILED_RUNS > RUN_IN_PROGRESS > RERUN_LIMIT.
//
// Targeting: a run is rerun with `rerun-failed-jobs`, except that one selected job (--job/--flaky) out of
// several red ones goes through `jobs/{id}/rerun` (GitHub also reruns the jobs that depend on it). GitHub
// has no endpoint for a subset of jobs, and refuses a second job rerun while the run is going again ("This
// workflow is already running"). A --job selection of two or more jobs widens to the run's failed jobs
// (RERUN_WIDENED). --flaky never widens (04 final review): it reruns the run's failed jobs only when every
// red job is a candidate; otherwise it reruns one candidate and defers the rest (DEFERRED), to be rerun
// once the run completes.
//
// A run's red jobs come from its job list (runJobGroups: actions/runs/{id}/jobs?filter=latest, by job
// id), not from the check rollup, which collapses jobs sharing a workflow and name across runs and within
// one. Deciding "every red job is selected" from the rollup would widen to a real failure it hid.
//
// ci.ignore (PR targets) decides which red jobs are candidates, never what a run's red jobs are:
// rerun-failed-jobs reruns an ignored failed job too, so a run's `red` counts its ignored red jobs. A run
// whose only red jobs are ignored is not rerun (#16). Without --job or --flaky, a run with one considered
// red job and ignored ones reruns that job alone (jobs/{id}/rerun), so the ignored failure is not rerun;
// with two or more, the run's failed jobs, ignored ones included: RERUN_WIDENED, one per run, names them in
// `extra` and `ignored`.
import { GhxError } from '../../core/errors.ts';
import { type RepoRef, repoSlug } from '../../gh/types.ts';
import type { Check, CiSummary, Flake } from '../../schemas/ci.ts';
import { ignoreRuleFor } from '../checks.ts';
import type { ActionsRun } from '../github.ts';
import { invalidRunNext, isInvalidRunCheck } from '../invalid-runs.ts';
import { isRed } from '../summary.ts';

/** 02 §13.1: runs at this attempt or later are not rerun without an override. */
export const DEFAULT_MAX_RERUN_ATTEMPTS = 3;

export type SkipReason = 'RUN_IN_PROGRESS' | 'RERUN_LIMIT' | 'NOT_FLAKY' | 'DEFERRED' | 'REFUSED' | 'WORKFLOW_INVALID';

export interface Skipped {
  runId: number;
  workflow: string;
  reason: SkipReason;
  /** run_attempt when known. */
  attempt: number | null;
  /**
   * GitHub's refusal message (REFUSED, or a RUN_IN_PROGRESS race on the POST); when to rerun (DEFERRED);
   * the file to fix and the run page (WORKFLOW_INVALID).
   */
  message?: string;
  /** DEFERRED: the flaky candidates not rerun yet, because GitHub reruns one job per run at a time. */
  jobs?: string[];
  /** WORKFLOW_INVALID: the run page, where GitHub shows why it rejected the file. */
  url?: string;
}

export type RedJob = Check & { runId: number; jobId: number };

/** A completed run on H under the limit, from its `actions/runs/{id}` row: its jobs are read next. */
export interface RunRef {
  runId: number;
  workflow: string;
  attempt: number;
  url: string;
}

/** A rerunnable run with its red jobs, rebuilt from its job list (runJobGroups). */
export interface RunGroup extends RunRef {
  /** Every red job of the run on H, ci.ignore's included: rerun-failed-jobs reruns all of them. */
  red: RedJob[];
  /** The red jobs of `red` that ci.ignore ignores: never candidates. */
  ignored: RedJob[];
  /** The considered red jobs --job selects (all of them without --job): the candidates. */
  matched: RedJob[];
  /** False when the job list was cut at the page bound: `red` may miss jobs, so never "all selected". */
  complete: boolean;
}

export interface RunClassification {
  /** Runs only: which jobs are red comes from each run's job list (runJobGroups), never the rollup. */
  rerunnable: RunRef[];
  skipped: Skipped[];
}

export interface ClassifyInput {
  repo: RepoRef;
  /** The target as a ghx argument, for hints: owner/repo#N or `run:<id> -R owner/repo`. */
  ref: string;
  headSha: string;
  ciState: CiSummary['state'];
  /** Considered checks (ci.ignore applied). */
  checks: readonly Check[];
  /** The checks ci.ignore removed (empty for run:<id>): their red jobs count toward a run's `red`. */
  ignoredChecks: readonly Check[];
  /** --job globs, compiled; empty means every red job. */
  jobPatterns: readonly RegExp[];
  maxAttempts: number;
  /** --override RERUN_LIMIT. */
  overrideLimit: boolean;
}

export const isRedJob = (c: Check): c is RedJob =>
  c.kind === 'actions' && c.runId !== null && c.jobId !== null && isRed(c);

/** A red check for a run GitHub rejected before any job ran: nothing to rerun, a file to fix. */
export const isRejectedRun = (c: Check): boolean => isRed(c) && isInvalidRunCheck(c);

export function runUrl(repo: RepoRef, runId: number): string {
  return `https://${repo.host}/${repo.owner}/${repo.name}/actions/runs/${runId}`;
}

/**
 * The runs to read (`GET actions/runs/{id}`): runs with a red job --job selects. NO_FAILED_RUNS without
 * any, unless a rejected run is red (classifyRuns then names it).
 */
export function failingRunIds(
  i: Pick<ClassifyInput, 'checks' | 'ignoredChecks' | 'jobPatterns' | 'headSha' | 'ciState' | 'repo'>,
): number[] {
  const red = i.checks.filter(isRedJob);
  const matched = red.filter((c) => matchesJob(c, i.jobPatterns));
  if (matched.length === 0 && (red.length > 0 || !i.checks.some(isRejectedRun))) throw noFailedRuns(i, red);
  return [...new Set(matched.map((c) => c.runId))];
}

function matchesJob(c: Check, patterns: readonly RegExp[]): boolean {
  return patterns.length === 0 || patterns.some((p) => p.test(c.name));
}

/** A job name as one shell word for a hint: bare when safe, else single-quoted. */
function shellWord(s: string): string {
  return /^[\w.:/@+=-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * `ghx ci rerun run:<id> --job=<name>… -R o/r`: one command per run (a second rerun of the run while the
 * first is going is refused). `--job=` keeps a name that starts with `-` a value.
 */
function runRerunCommand(repo: RepoRef, runId: number, names: readonly string[]): string {
  const jobs = [...new Set(names)].map((n) => shellWord(`--job=${n}`)).join(' ');
  return `ghx ci rerun run:${runId} ${jobs} -R ${repoSlug(repo)}`;
}

/** --job is a glob with no escape: a name with * or ? also matches other jobs. */
function globNote(names: readonly string[]): string {
  return names.some((n) => /[*?]/.test(n)) ? ' (--job is a glob: * and ? in a name also match other jobs)' : '';
}

/** Commands to rerun ignored jobs by naming their runs, one per run. */
function byRun(repo: RepoRef, jobs: readonly RedJob[]): { runId: number; jobs: string[]; command: string }[] {
  const runs = new Map<number, string[]>();
  for (const c of jobs) runs.set(c.runId, [...(runs.get(c.runId) ?? []), c.name]);
  return [...runs].map(([runId, names]) => ({ runId, jobs: names, command: runRerunCommand(repo, runId, names) }));
}

type NoFailedInput = Pick<ClassifyInput, 'headSha' | 'ciState' | 'jobPatterns'> &
  Partial<Pick<ClassifyInput, 'ignoredChecks' | 'repo'>>;

function noFailedRuns(i: NoFailedInput, red: readonly RedJob[]): GhxError {
  const short = i.headSha.slice(0, 7);
  // --job naming a job ci.ignore ignores: a PR target never reruns it on its own; run:<id> names the run.
  const ignored =
    i.jobPatterns.length > 0 && i.repo
      ? (i.ignoredChecks ?? []).filter(isRedJob).filter((c) => matchesJob(c, i.jobPatterns))
      : [];
  if (ignored.length > 0 && i.repo) {
    const names = [...new Set(ignored.map((c) => c.name))];
    const commands = byRun(i.repo, ignored).map((r) => r.command);
    const them = names.length === 1 ? 'it' : 'them';
    return new GhxError('NO_FAILED_RUNS', `No considered failed Actions job on ${short} matches --job.`, {
      hint:
        `ci.ignore ignores ${names.join(', ')}, so a PR target does not rerun ${them}. ` +
        `To rerun ${them} anyway, name the run: ${commands.join('; ')}${globNote(names)}.`,
      details: {
        ciState: i.ciState,
        failing: [...new Set(red.map((c) => c.name))],
        ignored: ignored.map((c) => ({ name: c.name, runId: c.runId })),
      },
    });
  }
  if (red.length > 0 && i.jobPatterns.length > 0) {
    return new GhxError('NO_FAILED_RUNS', `No failed Actions job on ${short} matches --job.`, {
      hint: 'Pick a name from details.failing, or drop --job to rerun every failed job.',
      details: { ciState: i.ciState, failing: [...new Set(red.map((c) => c.name))] },
    });
  }
  return new GhxError('NO_FAILED_RUNS', `No failed Actions runs for head ${short}.`, {
    hint: 'Nothing to rerun. If CI never started after a base change, use ghx ci retrigger.',
    details: { ciState: i.ciState },
  });
}

/** Split the failing runs into rerunnable and skipped, from their `actions/runs/{id}` rows. */
export function classifyRuns(i: ClassifyInput, runs: ReadonlyMap<number, ActionsRun>): RunClassification {
  const red = i.checks.filter(isRedJob);
  const rerunnable: RunRef[] = [];
  const skipped: Skipped[] = i.checks.filter(isRejectedRun).map(rejectedSkip);
  for (const runId of new Set(red.filter((c) => matchesJob(c, i.jobPatterns)).map((c) => c.runId))) {
    const row = runs.get(runId);
    // Only runs on the head count [G-SHA]; a row for another commit is not this PR's CI.
    if (!row || row.head_sha !== i.headSha) continue;
    const workflow = red.find((c) => c.runId === runId)?.workflow ?? '';
    const attempt = row.run_attempt ?? 1;
    if (row.status !== 'completed') {
      skipped.push({ runId, workflow, reason: 'RUN_IN_PROGRESS', attempt });
    } else if (attempt >= i.maxAttempts && !i.overrideLimit) {
      skipped.push({ runId, workflow, reason: 'RERUN_LIMIT', attempt });
    } else {
      rerunnable.push({ runId, workflow, attempt, url: runUrl(i.repo, runId) });
    }
  }
  if (rerunnable.length === 0) throw nothingRerunnable(i, skipped, red);
  return { rerunnable, skipped };
}

/** A run's latest-attempt jobs as checks, and whether the list is whole. */
export interface RunJobs {
  checks: readonly Check[];
  complete: boolean;
}

/**
 * Ignored red jobs --job matched, one entry per run. Not selected; RERUN_IGNORED_NOT_SELECTED once notRerun
 * drops the runs rerun-failed-jobs reruns whole.
 */
export interface IgnoredNotSelected {
  runId: number;
  jobs: string[];
  /** `ghx ci rerun run:<id> --job=<name>… -R o/r`. */
  command: string;
}

/**
 * Rebuild each rerunnable run from its job list, by job id: `red` is every red job of the latest attempt,
 * `ignored` those ci.ignore matches, `matched` the considered ones --job selects. A run whose list holds no
 * candidate (the rollup was stale) is dropped. A list cut at the page bound may miss red jobs the rollup
 * saw: they are added by job id, ignored ones to `ignored` (so the default never widens to them unwarned)
 * and considered ones to the candidates (so a hidden failure is neither dropped nor left red unsaid). With
 * --job, also the ignored red jobs it matched (never selected): from the job lists of the runs read, from
 * the rollup for the others.
 */
export function runJobGroups(
  i: ClassifyInput & { ignore: Parameters<typeof ignoreRuleFor>[1] },
  runs: readonly RunRef[],
  jobs: ReadonlyMap<number, RunJobs>,
): { groups: RunGroup[]; ignoredNotSelected: IgnoredNotSelected[] } {
  const out: RunGroup[] = [];
  const notSelected: RedJob[] = [];
  for (const g of runs) {
    const list = jobs.get(g.runId);
    if (!list) throw new GhxError('INTERNAL', `ci rerun: the jobs of run ${g.runId} were not read.`);
    const red = list.checks.filter(isRedJob).filter((c) => c.runId === g.runId);
    const listed = new Set(red.map((c) => c.jobId));
    // Past the page bound: the rollup's red jobs of this run that the list does not hold, by job id. For
    // run:<id> the rollup is the same cut list, so nothing is added.
    const hidden = (checks: readonly Check[]) =>
      list.complete ? [] : checks.filter(isRedJob).filter((c) => c.runId === g.runId && !listed.has(c.jobId));
    const listedIgnored = red.filter((c) => ignoreRuleFor(c, i.ignore) !== undefined);
    const ignored = [...listedIgnored, ...hidden(i.ignoredChecks)];
    const considered = [...red.filter((c) => !listedIgnored.includes(c)), ...hidden(i.checks)];
    const matched = considered.filter((c) => matchesJob(c, i.jobPatterns));
    if (i.jobPatterns.length > 0) notSelected.push(...ignored.filter((c) => matchesJob(c, i.jobPatterns)));
    if (matched.length === 0) continue;
    out.push({
      runId: g.runId,
      workflow: g.workflow,
      attempt: g.attempt,
      url: g.url,
      red: [...considered, ...ignored],
      ignored,
      matched,
      complete: list.complete,
    });
  }
  if (i.jobPatterns.length > 0) {
    notSelected.push(
      ...i.ignoredChecks.filter(isRedJob).filter((c) => !jobs.has(c.runId) && matchesJob(c, i.jobPatterns)),
    );
  }
  return { groups: out, ignoredNotSelected: byRun(i.repo, notSelected) };
}

/**
 * The ignored jobs --job matched that stay red: those of runs not rerun with rerun-failed-jobs, which reruns
 * every failed job of the run (RERUN_WIDENED names them there, in `ignored`).
 */
export function notRerun(list: readonly IgnoredNotSelected[], actions: readonly RerunAction[]): IgnoredNotSelected[] {
  const whole = new Set(actions.filter((a) => a.method === 'failed-jobs').map((a) => a.runId));
  return list.filter((w) => !whole.has(w.runId));
}

/** A rejected run, skipped: a rerun replays the same file, so GitHub would reject it again. `workflow` is the file. */
function rejectedSkip(c: Check): Skipped {
  return {
    runId: c.runId as number,
    workflow: c.name,
    reason: 'WORKFLOW_INVALID',
    attempt: c.attempt,
    message: invalidRunNext([c]).join(''),
    url: c.url,
  };
}

/**
 * The error when no run is left: WORKFLOW_INVALID > NO_FAILED_RUNS > RUN_IN_PROGRESS > RERUN_LIMIT >
 * GitHub's refusal. A rejected file comes first: waiting or overriding the limit cannot fix it, and the
 * push that does restarts every run.
 */
export function nothingRerunnable(
  i: Pick<ClassifyInput, 'ref' | 'headSha' | 'ciState' | 'jobPatterns' | 'maxAttempts'> &
    Partial<Pick<ClassifyInput, 'ignoredChecks' | 'repo'>>,
  skipped: readonly Skipped[],
  red: readonly RedJob[] = [],
): GhxError {
  const short = i.headSha.slice(0, 7);
  const { ref } = i;
  const of = (r: SkipReason) => skipped.filter((s) => s.reason === r);
  const rejected = of('WORKFLOW_INVALID');
  // --job matching none of the red jobs: the names to pick from are the better answer.
  if (rejected.length > 0 && !(red.length > 0 && i.jobPatterns.length > 0)) return workflowInvalid(i, rejected);
  if (skipped.length === rejected.length) return noFailedRuns(i, red);
  const running = of('RUN_IN_PROGRESS');
  if (running.length > 0) {
    return new GhxError(
      'RUN_IN_PROGRESS',
      `All failed runs for ${short} are still running; GitHub rejects reruns until a run completes.`,
      {
        // --until settled: the default first-failure would return at once on the failure already there.
        hint: `Run ghx ci wait ${ref} --until settled with run_in_background: true; once it exits, ghx ci rerun ${ref}.`,
        details: { runs: running.map((s) => s.runId) },
      },
    );
  }
  const limited = of('RERUN_LIMIT');
  if (limited.length > 0) {
    const first = limited[0] as Skipped;
    const msg =
      limited.length === 1
        ? `Run ${first.runId} is on attempt ${first.attempt} (limit ${i.maxAttempts}).`
        : `Runs ${limited.map((s) => s.runId).join(', ')} are at the rerun limit (${i.maxAttempts}).`;
    return new GhxError('RERUN_LIMIT', msg, {
      hint: `Diagnose instead: ghx ci why ${ref}. Override with --override RERUN_LIMIT --reason only if the user approved.`,
      details: {
        runId: first.runId,
        attempt: first.attempt,
        limit: i.maxAttempts,
        runs: limited.map((s) => ({ runId: s.runId, attempt: s.attempt })),
      },
    });
  }
  const refused = of('REFUSED');
  const first = refused[0] ?? (skipped[0] as Skipped);
  return new GhxError('GH_FAILED', `GitHub refused to rerun run ${first.runId}: ${first.message ?? 'refused'}.`, {
    hint: `Read the failure instead: ghx ci why ${ref}.`,
    details: { runs: refused.map((s) => ({ runId: s.runId, message: s.message ?? null })) },
  });
}

/** WORKFLOW_INVALID: each rejected file and its run page; the fix is a commit, never a rerun. */
function workflowInvalid(i: Pick<ClassifyInput, 'headSha'>, rejected: readonly Skipped[]): GhxError {
  const short = i.headSha.slice(0, 7);
  const each = rejected.map((s) => `${s.workflow} (run ${s.runId}: ${s.url})`).join(', ');
  return new GhxError(
    'WORKFLOW_INVALID',
    `GitHub rejected ${each} on ${short} before any job ran. A rerun replays the same file, so nothing is rerun.`,
    {
      hint: "Read GitHub's error on each run page, fix the file, then commit and push; the push starts CI again.",
      details: { runs: rejected.map((s) => ({ runId: s.runId, file: s.workflow, url: s.url ?? null })) },
    },
  );
}

export interface JobFlake extends Flake {
  job: string;
  jobId: number;
}

export interface RerunAction {
  runId: number;
  workflow: string;
  /**
   * `failed-jobs`: POST runs/{id}/rerun-failed-jobs (every failed job of the run, ci.ignore's included);
   * `job`: POST jobs/{jobId}/rerun (GitHub also reruns the jobs that depend on it).
   */
  method: 'failed-jobs' | 'job';
  jobId: number | null;
  /** The failed jobs GitHub reruns (for `job`, the one job; its dependents rerun too). */
  jobs: string[];
  previousAttempt: number;
  url: string;
  /** --flaky evidence for the selected jobs; null without --flaky. */
  flake: JobFlake[] | null;
}

export interface SelectInput {
  ref: string;
  headSha: string;
  /**
   * --job given. With --job or --flaky, one selected job short of the run's red jobs is rerun alone; without
   * them, only when the rest are ignored (a cut job list alone still reruns the run's failed jobs).
   */
  byJob: boolean;
  /** --flaky: flake per job id (a job missing here was not assessed and is not a candidate). */
  flake: ReadonlyMap<number, Flake> | null;
}

export interface Selection {
  actions: RerunAction[];
  skipped: Skipped[];
  /**
   * Runs where rerun-failed-jobs reruns more than was selected, one entry per run: `extra` is every red job
   * rerun beyond `selected`, `ignored` (⊆ extra) the ones ci.ignore ignores.
   */
  widened: Widened[];
}

export interface Widened {
  runId: number;
  selected: string[];
  extra: string[];
  ignored: string[];
}

/**
 * RERUN_WIDENED's message. With --job or --flaky (`filtered`), the selection was narrowed and GitHub cannot
 * rerun a subset of a run. Without them, the only extra jobs are ci.ignore'd ones: the run is rerun as a
 * whole, and rerunning one job at a time by run is the way to leave them red.
 */
export function widenedMessage(w: Widened, filtered: boolean, ref: string): string {
  const list = w.ignored.join(', ');
  const isAre = w.ignored.length === 1 ? 'is' : 'are';
  if (filtered || w.ignored.length === 0) {
    const note =
      w.ignored.length > 0
        ? ` ci.ignore ignores ${list}, but ${w.ignored.length === 1 ? 'it' : 'they'} ${isAre} rerun too.`
        : '';
    return (
      `Run ${w.runId}: GitHub reruns one job per run at a time, so all its failed jobs are rerun ` +
      `(also ${w.extra.join(', ')}).${note}`
    );
  }
  const them = w.ignored.length === 1 ? 'it' : 'them';
  const first = w.selected.slice(0, 1);
  // The PR target, not run:<id>: run:<id> applies no ci.ignore, so its plain rerun would rerun them unwarned.
  const byJob = first.map((n) => shellWord(`--job=${n}`)).join(' ');
  return (
    `Run ${w.runId}: its failed jobs are rerun as a whole, so ${list}, which ci.ignore ignores, ${isAre} rerun too ` +
    `(GitHub cannot rerun a subset of a run). To leave ${them} red, rerun one job at a time instead: ` +
    `ghx ci rerun ${ref} ${byJob}, then, once run ${w.runId} completes, ghx ci rerun ${ref} again, which reruns ` +
    `the one considered failure left alone (with more left, name the next with --job). Each is another attempt ` +
    `of run ${w.runId} and counts against ci.maxRerunAttempts${globNote(first)}.`
  );
}

/** Choose what to POST per rerunnable run. --flaky with no candidate anywhere is NO_FLAKY_CANDIDATES. */
export function selectJobs(groups: readonly RunGroup[], i: SelectInput): Selection {
  const actions: RerunAction[] = [];
  const skipped: Skipped[] = [];
  const widened: Widened[] = [];
  for (const g of groups) {
    const flake = i.flake;
    const selected = flake ? g.matched.filter((c) => flake.get(c.jobId)?.candidate === true) : g.matched;
    if (selected.length === 0) {
      skipped.push({ runId: g.runId, workflow: g.workflow, reason: 'NOT_FLAKY', attempt: g.attempt });
      continue;
    }
    const evidence = flake
      ? selected.map((c) => ({ job: c.name, jobId: c.jobId, ...(flake.get(c.jobId) as Flake) }))
      : null;
    const base = { runId: g.runId, workflow: g.workflow, previousAttempt: g.attempt, url: g.url, flake: evidence };
    const filtered = i.byJob || flake !== null;
    // Over every red job of the run, ignored ones included: rerun-failed-jobs reruns them all. A cut job
    // list may hide red jobs, so it is never "all".
    const all = g.complete && selected.length === g.red.length;
    // Without a filter, one considered red job beside ignored ones is rerun alone: the ignored failure stays.
    const single = filtered || g.ignored.length > 0;
    if (single && !all && (selected.length === 1 || flake !== null)) {
      const [job, ...rest] = selected as [RedJob, ...RedJob[]];
      actions.push({
        ...base,
        method: 'job',
        jobId: job.jobId,
        jobs: [job.name],
        flake: evidence?.slice(0, 1) ?? null,
      });
      if (rest.length > 0) {
        skipped.push({
          runId: g.runId,
          workflow: g.workflow,
          reason: 'DEFERRED',
          attempt: g.attempt,
          jobs: rest.map((c) => c.name),
          message:
            `GitHub reruns one job per run at a time; rerun these once run ${g.runId} completes: ghx ci rerun ${i.ref} --flaky. ` +
            `Each later rerun is another attempt of run ${g.runId} and counts against ci.maxRerunAttempts.`,
        });
      }
      continue;
    }
    if (!all) {
      // More than was selected: red jobs --job did not select, or (any selection) the ignored red jobs. A
      // cut list alone, unfiltered, adds none: the run's failed jobs are what was asked for.
      const names = new Set(selected.map((c) => c.jobId));
      const extra = g.red.filter((c) => !names.has(c.jobId)).map((c) => c.name);
      if (extra.length > 0) {
        const ignored = g.ignored.map((c) => c.name);
        widened.push({ runId: g.runId, selected: selected.map((c) => c.name), extra, ignored });
      }
    }
    actions.push({ ...base, method: 'failed-jobs', jobId: null, jobs: g.red.map((c) => c.name) });
  }
  if (actions.length === 0 && i.flake) {
    const failing = [...new Set(groups.flatMap((g) => g.matched.map((c) => c.name)))];
    throw new GhxError('NO_FLAKY_CANDIDATES', `No failed job on ${i.headSha.slice(0, 7)} looks flaky.`, {
      hint: `Treat it as a real failure: ghx ci why ${i.ref}`,
      details: { failing },
    });
  }
  return { actions, skipped, widened };
}

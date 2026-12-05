// The pure half of `ghx ci rerun` (02 §13.1; 03 M5.1). Only red Actions checks on the head H count, grouped
// by run. A run is skipped while still going (RUN_IN_PROGRESS, §3.1) or at ci.maxRerunAttempts
// (RERUN_LIMIT, overridable). A run GitHub rejected before any job ran (invalid-runs.ts) is never rerun:
// its file is the same on every attempt, so it is skipped as WORKFLOW_INVALID. With nothing left:
// WORKFLOW_INVALID > NO_FAILED_RUNS > RUN_IN_PROGRESS > RERUN_LIMIT.
//
// Candidates are the red jobs ci.ignore keeps (and --job selects), but a run's red jobs include its ignored
// ones: `rerun-failed-jobs` reruns every failed job of the run, ignored or not.
//
// Targeting: a run is rerun with `rerun-failed-jobs` when every red job is selected; one selected job out
// of several red ones (ignored ones included) goes through `jobs/{id}/rerun`. GitHub refuses a second job rerun while the run is going
// again ("This workflow is already running"). A --job selection of two or more jobs widens to the run's
// failed jobs (RERUN_WIDENED). --flaky never widens (04 final review): it reruns the run's failed jobs only
// when every red job is a candidate; otherwise it reruns one candidate and defers the rest (DEFERRED), to
// be rerun once the run completes.
import { GhxError } from '../../core/errors.ts';
import type { RepoRef } from '../../gh/types.ts';
import type { Check, CiSummary, Flake } from '../../schemas/ci.ts';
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

export interface RunGroup {
  runId: number;
  workflow: string;
  attempt: number;
  url: string;
  /** Every red job of the run on H, ci.ignore matches included: what rerun-failed-jobs reruns. */
  red: RedJob[];
  /** The candidates: the red jobs ci.ignore keeps that --job selects (all of those without --job). */
  matched: RedJob[];
}

export interface RunClassification {
  rerunnable: RunGroup[];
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
  /**
   * The checks ci.ignore removed: never candidates, but rerun-failed-jobs reruns their failed jobs too, so
   * they count among a run's red jobs.
   */
  ignored?: readonly Check[];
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
export function failingRunIds(i: Pick<ClassifyInput, 'checks' | 'jobPatterns' | 'headSha' | 'ciState'>): number[] {
  const red = i.checks.filter(isRedJob);
  const matched = red.filter((c) => matchesJob(c, i.jobPatterns));
  if (matched.length === 0 && (red.length > 0 || !i.checks.some(isRejectedRun))) throw noFailedRuns(i, red);
  return [...new Set(matched.map((c) => c.runId))];
}

function matchesJob(c: Check, patterns: readonly RegExp[]): boolean {
  return patterns.length === 0 || patterns.some((p) => p.test(c.name));
}

function noFailedRuns(i: Pick<ClassifyInput, 'headSha' | 'ciState' | 'jobPatterns'>, red: readonly RedJob[]): GhxError {
  const short = i.headSha.slice(0, 7);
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
  const rerunnable: RunGroup[] = [];
  const skipped: Skipped[] = i.checks.filter(isRejectedRun).map(rejectedSkip);
  const ignoredRed = (i.ignored ?? []).filter(isRedJob);
  for (const runId of new Set(red.filter((c) => matchesJob(c, i.jobPatterns)).map((c) => c.runId))) {
    const row = runs.get(runId);
    // Only runs on the head count [G-SHA]; a row for another commit is not this PR's CI.
    if (!row || row.head_sha !== i.headSha) continue;
    const jobs = red.filter((c) => c.runId === runId);
    const workflow = jobs[0]?.workflow ?? '';
    const attempt = row.run_attempt ?? 1;
    if (row.status !== 'completed') {
      skipped.push({ runId, workflow, reason: 'RUN_IN_PROGRESS', attempt });
    } else if (attempt >= i.maxAttempts && !i.overrideLimit) {
      skipped.push({ runId, workflow, reason: 'RERUN_LIMIT', attempt });
    } else {
      rerunnable.push({
        runId,
        workflow,
        attempt,
        url: runUrl(i.repo, runId),
        red: [...jobs, ...ignoredRed.filter((c) => c.runId === runId)],
        matched: jobs.filter((c) => matchesJob(c, i.jobPatterns)),
      });
    }
  }
  if (rerunnable.length === 0) throw nothingRerunnable(i, skipped, red);
  return { rerunnable, skipped };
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
  i: Pick<ClassifyInput, 'ref' | 'headSha' | 'ciState' | 'jobPatterns' | 'maxAttempts'>,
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
  /** `failed-jobs`: POST runs/{id}/rerun-failed-jobs; `job`: POST jobs/{jobId}/rerun. */
  method: 'failed-jobs' | 'job';
  jobId: number | null;
  /** The jobs GitHub reruns. */
  jobs: string[];
  previousAttempt: number;
  url: string;
  /** --flaky evidence for the selected jobs; null without --flaky. */
  flake: JobFlake[] | null;
}

export interface SelectInput {
  ref: string;
  headSha: string;
  /** --flaky: flake per job id (a job missing here was not assessed and is not a candidate). */
  flake: ReadonlyMap<number, Flake> | null;
}

export interface Selection {
  actions: RerunAction[];
  skipped: Skipped[];
  /** Runs where rerun-failed-jobs reruns more than was selected. */
  widened: { runId: number; selected: string[]; extra: string[] }[];
}

/** Choose what to POST per rerunnable run. --flaky with no candidate anywhere is NO_FLAKY_CANDIDATES. */
export function selectJobs(groups: readonly RunGroup[], i: SelectInput): Selection {
  const actions: RerunAction[] = [];
  const skipped: Skipped[] = [];
  const widened: Selection['widened'] = [];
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
    // Without --job or --flaky, `selected` falls short of `red` only by the ignored red jobs.
    const all = selected.length === g.red.length;
    if (!all && (selected.length === 1 || flake !== null)) {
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
          message: `GitHub reruns one job per run at a time; rerun these once run ${g.runId} completes: ghx ci rerun ${i.ref} --flaky.`,
        });
      }
      continue;
    }
    if (!all) {
      const names = new Set(selected.map((c) => c.jobId));
      widened.push({
        runId: g.runId,
        selected: selected.map((c) => c.name),
        extra: g.red.filter((c) => !names.has(c.jobId)).map((c) => c.name),
      });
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

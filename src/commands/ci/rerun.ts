// ghx ci rerun <pr|run:<id>> (02 §13.1; 03 M5.1): rerun the failed jobs of completed runs, within
// ci.maxRerunAttempts. A PR: the runs on its head H, read through the rollup [G-SHA], then GET
// actions/runs/{id} per failing run and GET actions/runs/{id}/jobs?filter=latest per rerunnable one (its red
// jobs by job id; the rollup collapses same-named jobs). A run (run:<id>, a run or job URL): that run alone,
// read once with its jobs; the run id is the pin (one run, one commit), so there is no head to move and
// --expect-head checks the run's commit. Then (--flaky) the diagnosis engine's flake signals → POST rerun-failed-jobs or
// jobs/{id}/rerun (--dry-run halts at the first). The selection rules and the error precedence live in
// src/ci/rerun/plan.ts.
import { z } from 'zod';
import { createDiagnoser, DIAGNOSIS_BUDGET_MS, DIAGNOSIS_MAX_JOBS } from '../../ci/diagnose.ts';
import { wildcard } from '../../ci/flake.ts';
import { type ActionsRun, fetchRun, listRunJobsBounded, RUN_JOBS_MAX_PAGES } from '../../ci/github.ts';
import { assertExpectHead, parseCommandOverrides } from '../../ci/rerun/overrides.ts';
import {
  classifyRuns,
  DEFAULT_MAX_RERUN_ATTEMPTS,
  failingRunIds,
  nothingRerunnable,
  notRerun,
  type RerunAction,
  type RunJobs,
  runJobGroups,
  type Skipped,
  selectJobs,
  widenedMessage,
} from '../../ci/rerun/plan.ts';
import { jobCheck, readSubject } from '../../ci/subject.ts';
import { parseCiTarget, targetRepo } from '../../ci/wait/targets.ts';
import { defineCommand } from '../../core/command.ts';
import { rethrowControlFlow } from '../../core/control-flow.ts';
import { GhxError } from '../../core/errors.ts';
import { GhFailure } from '../../gh/index.ts';
import { githubMessage } from '../../pr/feedback-writes/post.ts';
import { Flake } from '../../schemas/ci.ts';
import { PrRef, Sha, ShaInput } from '../../schemas/common.ts';

/** Time kept back from the command deadline for the POSTs and the output. */
const OUTPUT_MARGIN_MS = 15_000;

const Input = z.strictObject({
  target: z
    .string()
    .min(1)
    .describe('A PR (3198, owner/repo#3198, a PR URL), or run:<id> (or a run or job URL) for one workflow run'),
  job: z.array(z.string().min(1)).optional().describe('Only failed jobs whose name matches (repeatable; * and ?)'),
  flaky: z.boolean().default(false).describe('Only jobs whose flake score is medium or higher'),
  expectHead: ShaInput.optional().describe(
    "Refuse with HEAD_MOVED unless the head (for run:<id>, the run's commit) is this SHA",
  ),
  override: z.array(z.string().min(1)).optional().describe('RERUN_LIMIT: rerun past ci.maxRerunAttempts'),
  reason: z.string().optional().describe('Why the override is allowed (who asked); required with --override'),
});

const SkipReason = z.enum(['RUN_IN_PROGRESS', 'RERUN_LIMIT', 'NOT_FLAKY', 'DEFERRED', 'REFUSED', 'WORKFLOW_INVALID']);

const Output = z.object({
  /** owner/repo#N for a PR; null for run:<id>. */
  ref: PrRef.nullable(),
  /** What was rerun: owner/repo#N or run:<id>. */
  target: z.string(),
  headSha: Sha,
  rerun: z.array(
    z.object({
      runId: z.number().int(),
      workflow: z.string(),
      method: z
        .enum(['failed-jobs', 'job'])
        .describe(
          'failed-jobs: every failed job of the run, ci.ignore-ignored ones included; job: the one job, and GitHub also reruns the jobs that depend on it',
        ),
      jobs: z.array(z.string()).describe('The failed jobs rerun (for job, the one job; its dependents rerun too)'),
      previousAttempt: z.number().int(),
      url: z.string(),
      flake: z.array(Flake.extend({ job: z.string(), jobId: z.number().int() })).nullable(),
    }),
  ),
  skipped: z.array(
    z.object({
      runId: z.number().int(),
      workflow: z.string(),
      reason: SkipReason,
      attempt: z.number().int().nullable(),
      message: z.string().optional(),
      jobs: z.array(z.string()).optional(),
      /** WORKFLOW_INVALID: the run page, where GitHub shows the error. */
      url: z.string().optional(),
    }),
  ),
  overrides: z.array(z.object({ code: z.literal('RERUN_LIMIT'), reason: z.string() })),
  next: z.array(z.string()),
});

const ALREADY_RUNNING = /already running/i;

export default defineCommand({
  name: ['ci', 'rerun'],
  summary: 'Rerun failed jobs of completed runs on the PR head, or of one run (--flaky: only likely-flaky jobs)',
  description:
    'Reruns the failed jobs of completed Actions runs for the current PR head, or of one run (run:<id>, for CI ' +
    'without a PR, such as main). The run id pins a run target to its commit; --expect-head checks it. Runs still in progress are skipped ' +
    '(RUN_IN_PROGRESS) and runs at ci.maxRerunAttempts (RERUN_LIMIT, default 3). --job reruns matching jobs: one ' +
    'match in a run through jobs/{id}/rerun (GitHub also reruns the jobs that depend on it); several matches in one ' +
    'run widen to all its failed jobs (RERUN_WIDENED), as GitHub cannot rerun a subset. ' +
    '--flaky only jobs with flake evidence (NO_FLAKY_CANDIDATES if none), never widening to a real failure: ' +
    'one job per run at a time, the rest DEFERRED until that run completes (each later rerun is another attempt). ' +
    "A run's failed jobs are read from the run (by job id), not the check rollup; a list cut at the page bound " +
    "adds the rollup's red jobs and warns RUN_JOBS_TRUNCATED. On a PR, a job ci.ignore " +
    'ignores is never selected, but an ignored failure in the same run still counts: with one other failed job, ' +
    'that job is rerun alone; with two or more, or when --job widens, the ignored one is rerun too ' +
    '(one RERUN_WIDENED per run names it in extra and ignored). --job matching an ignored job in a run not rerun whole warns ' +
    'RERUN_IGNORED_NOT_SELECTED with the run:<id> command that reruns it. A run GitHub rejected before any job ' +
    'ran is never rerun (WORKFLOW_INVALID): fix the file and push. A rerun reuses the original merge ' +
    'ref: after a base change, use ghx ci retrigger. ci.ignore does not apply to run:<id>, which names the run: ' +
    'its ignored failed jobs are rerun too (as ghx ci wait run:<id> waits on them).',
  kind: 'write',
  input: Input,
  positionals: ['target'],
  output: Output,
  needs: { repo: 'inferred', config: 'optional' },
  timeout: { defaultMs: 120_000, maxMs: 300_000 },
  brief: [
    'target',
    'headSha',
    'rerun.runId',
    'rerun.workflow',
    'rerun.jobs',
    'rerun.method',
    'skipped.runId',
    'skipped.workflow',
    'skipped.reason',
    'skipped.message',
    'next',
  ],
  replaces: [
    'gh run rerun <run-id>',
    'gh run rerun <run-id> --failed',
    'gh run rerun <run-id> --job',
    'gh api -X POST repos/{o}/{r}/actions/runs/{id}/rerun',
    'gh api -X POST repos/{o}/{r}/actions/runs/{id}/rerun-failed-jobs',
    'gh api -X POST repos/{o}/{r}/actions/jobs/{id}/rerun',
  ],
  examples: [
    { argv: 'ghx ci rerun powerhouse-inc/powerhouse#3301 --flaky', note: 'Rerun only the jobs that look flaky' },
    { argv: 'ghx ci rerun 3301', note: 'Rerun every failed job of the completed runs on the head' },
    { argv: "ghx ci rerun 3301 --job 'Test Reactor*'", note: 'Rerun matching failed jobs' },
    { argv: 'ghx ci rerun run:40345582950 -R owner/repo', note: 'Rerun the failed jobs of one run (main, no PR)' },
    {
      argv: 'ghx ci rerun 3301 --override RERUN_LIMIT --reason "user asked in chat"',
      note: 'Past ci.maxRerunAttempts',
    },
  ],
  async run(input, ctx) {
    const target = parseCiTarget(input.target, 'ci rerun', ['pr', 'run']);
    const overrides = parseCommandOverrides(input.override, input.reason, ['RERUN_LIMIT'] as const);
    const resolved = await ctx.repo({ ref: targetRepo(target) });
    const { repo } = resolved;
    const ci = (await ctx.config({ ref: repo })).config.ci;
    // A named run overrides ci.ignore: ci wait run:<id> waits on its ignored jobs and suggests this rerun (#16).
    const ignore = target.kind === 'run' ? [] : ci.ignore;
    const subject = await readSubject(ctx, resolved, target, ignore);
    // `ref` in hints and `next`: owner/repo#N, or `run:<id> -R owner/repo`.
    const ref = subject.arg;
    const headSha = subject.headSha;
    if (target.kind === 'pr') assertExpectHead(ref, headSha, input.expectHead);
    else if (target.kind === 'run') assertRunCommit(target.runId, headSha, input.expectHead);

    const classifyInput = {
      repo,
      ref,
      headSha,
      ciState: subject.summary.state,
      checks: subject.checks,
      // A PR target's ignored red jobs are never candidates, but rerun-failed-jobs reruns them: the planner
      // counts them to choose between that and jobs/{id}/rerun, and reports them.
      ignoredChecks: subject.ignoredChecks,
      jobPatterns: (input.job ?? []).map(wildcard),
      maxAttempts: ci.maxRerunAttempts ?? DEFAULT_MAX_RERUN_ATTEMPTS,
      overrideLimit: overrides !== null,
    };
    const rows = new Map<number, ActionsRun>();
    for (const runId of failingRunIds(classifyInput)) {
      rows.set(runId, subject.runRows.get(runId) ?? (await fetchRun({ gh: ctx.gh, repo, runId })));
    }
    const classified = classifyRuns(classifyInput, rows);
    const { skipped } = classified;
    // Each rerunnable run's latest-attempt jobs, by job id: the rollup collapses same-named jobs, so it can
    // hide a real failure in the run. One read per rerunnable run (run:<id> has its jobs already).
    const jobs = new Map<number, RunJobs>();
    for (const g of classified.rerunnable) {
      const known = subject.jobsByRun.get(g.runId);
      jobs.set(
        g.runId,
        known
          ? { checks: known.map((j) => jobCheck(j, repo)), complete: !subject.jobsTruncated.has(g.runId) }
          : await readRunJobs(ctx.gh, repo, ref, g.runId),
      );
    }
    const regrouped = runJobGroups({ ...classifyInput, ignore }, classified.rerunnable, jobs);
    const rerunnable = regrouped.groups;
    if (rerunnable.length === 0) throw nothingRerunnable(classifyInput, skipped);

    let flake: Map<number, Flake> | null = null;
    if (input.flaky) {
      const diagnoser = createDiagnoser({
        gh: ctx.gh,
        artifacts: ctx.artifacts,
        clock: ctx.clock,
        repo,
        headSha,
        defaultBranch: subject.defaultBranch,
        runs: subject.runs,
        config: ci,
        warn: ctx.warn,
      });
      const remaining = ctx.deadline === undefined ? Infinity : ctx.deadline - ctx.clock.monotonic() - OUTPUT_MARGIN_MS;
      const d = await diagnoser.diagnose(
        rerunnable.flatMap((g) => g.matched),
        { maxJobs: DIAGNOSIS_MAX_JOBS, budgetMs: Math.max(0, Math.min(DIAGNOSIS_BUDGET_MS, remaining)) },
      );
      if (d.omitted > 0) {
        ctx.warn({
          code: 'FLAKE_UNCHECKED',
          message: `${d.omitted} failed job(s) beyond the first ${DIAGNOSIS_MAX_JOBS} were not checked for flakiness and are not rerun; narrow with --job.`,
        });
      }
      flake = new Map(d.jobs.map((j) => [j.jobId, j.flake]));
    }
    const selection = selectJobs(rerunnable, { ref, headSha, byJob: (input.job ?? []).length > 0, flake });
    const filtered = (input.job ?? []).length > 0 || input.flaky;
    for (const w of selection.widened) {
      ctx.warn({
        code: 'RERUN_WIDENED',
        message: widenedMessage(w, filtered, ref),
        details: { runId: w.runId, selected: w.selected, extra: w.extra, ignored: w.ignored },
      });
    }
    // A job list cut at the page bound: `jobs` holds the failed jobs read plus those the rollup shows.
    const cut = new Set(rerunnable.filter((g) => !g.complete).map((g) => g.runId));
    for (const a of selection.actions.filter((x) => cut.has(x.runId))) {
      ctx.warn({
        code: 'RUN_JOBS_TRUNCATED',
        message:
          `Run ${a.runId} has more jobs than ghx reads (${RUN_JOBS_MAX_PAGES * 100}): its failed jobs are those read ` +
          'plus those the check rollup shows, so jobs may be incomplete.',
        details: { runId: a.runId },
      });
    }
    // After selection: a run that widens to rerun-failed-jobs reruns its ignored jobs (RERUN_WIDENED's `ignored`).
    for (const w of notRerun(regrouped.ignoredNotSelected, selection.actions)) {
      ctx.warn({
        code: 'RERUN_IGNORED_NOT_SELECTED',
        message: `Run ${w.runId}: --job also matches ${w.jobs.join(', ')}, which ci.ignore ignores, so it is not rerun. To rerun it: ${w.command}.`,
        details: { runId: w.runId, jobs: w.jobs, command: w.command },
      });
    }
    ctx.preview({ rerun: selection.actions, skipped: [...skipped, ...selection.skipped] });

    const done: RerunAction[] = [];
    const refused: Skipped[] = [];
    for (const a of selection.actions) {
      const path =
        a.method === 'job'
          ? `repos/{owner}/{repo}/actions/jobs/${a.jobId}/rerun`
          : `repos/{owner}/{repo}/actions/runs/${a.runId}/rerun-failed-jobs`;
      try {
        await ctx.gh.apiText({ method: 'POST', path, repo }, { notFound: 'RUN_NOT_FOUND' });
        done.push(a);
      } catch (e) {
        rethrowControlFlow(e);
        if (!(e instanceof GhFailure)) throw e;
        const message = githubMessage(e);
        const status = e.failure.status;
        const base = { runId: a.runId, workflow: a.workflow, attempt: a.previousAttempt, message };
        if (ALREADY_RUNNING.test(message)) {
          // The run restarted between the read and the POST (§3.1 "This workflow is already running").
          refused.push({ ...base, reason: 'RUN_IN_PROGRESS' });
        } else if (status === 403 || status === 422) {
          refused.push({ ...base, reason: 'REFUSED' });
        } else if (done.length > 0) {
          throw new GhxError('PARTIAL_FAILURE', `Reran ${done.length} run(s); run ${a.runId} failed: ${message}.`, {
            hint: `Re-run the same command; runs already rerun are in progress and are skipped. Then ghx ci wait ${ref}.`,
            details: { rerun: done.map((d) => d.runId), failed: { runId: a.runId, message } },
          });
        } else {
          throw e;
        }
      }
    }
    const allSkipped = [...skipped, ...selection.skipped, ...refused];
    if (done.length === 0) throw nothingRerunnable(classifyInput, allSkipped);
    const rerunIds = new Set(done.map((a) => a.runId));
    const deferred = selection.skipped.filter((s) => s.reason === 'DEFERRED' && rerunIds.has(s.runId));
    return {
      ref: subject.ref,
      target: subject.target,
      headSha,
      rerun: done.map((a) => ({
        runId: a.runId,
        workflow: a.workflow,
        method: a.method,
        jobs: a.jobs,
        previousAttempt: a.previousAttempt,
        url: a.url,
        flake: a.flake,
      })),
      skipped: allSkipped,
      overrides: overrides ? [{ code: 'RERUN_LIMIT' as const, reason: overrides.reason }] : [],
      next: [
        // A rejected file stays red after the rerun: fixing it is the other half of the work.
        ...allSkipped.filter((s) => s.reason === 'WORKFLOW_INVALID').map((s) => s.message ?? ''),
        `ghx ci wait ${ref}`,
        ...deferred.map((s) => `ghx ci rerun ${ref} --flaky (after run ${s.runId} completes)`),
      ],
    };
  },
});

/**
 * Without a run's job list, which red jobs it has is a guess: refuse (before any POST) rather than risk
 * rerun-failed-jobs rerunning a real failure. The failure keeps its own code (GH_RATE_LIMITED and its
 * retryAfterMs, GH_AUTH, RUN_NOT_FOUND, …), with the run in details.
 */
async function readRunJobs(
  gh: Parameters<typeof listRunJobsBounded>[0]['gh'],
  repo: Parameters<typeof listRunJobsBounded>[0]['repo'],
  ref: string,
  runId: number,
): Promise<RunJobs> {
  try {
    // filter=latest: the latest attempt's jobs, one row per job id.
    const r = await listRunJobsBounded({ gh, repo, runId, filter: 'latest' });
    return { checks: r.jobs.map((j) => jobCheck(j, repo)), complete: !r.truncated };
  } catch (e) {
    rethrowControlFlow(e);
    if (!(e instanceof GhxError)) throw e;
    const message = e instanceof GhFailure ? githubMessage(e) : e.message;
    throw new GhxError(
      e.code,
      `Could not read the jobs of run ${runId}: ${message.replace(/\.$/, '')}. Nothing was rerun.`,
      {
        hint:
          e.hint ??
          `ghx reruns the selected jobs by job id and reads them from the run, never from the check rollup. Re-run the same command (target ${ref}).`,
        details: { ...e.details, runId },
        cause: e,
      },
    );
  }
}

/** --expect-head for a run target: the run's commit is fixed, so a mismatch names another commit's run. */
function assertRunCommit(runId: number, head: string, expected: string | undefined): void {
  if (expected === undefined || head.startsWith(expected)) return;
  throw new GhxError(
    'HEAD_MOVED',
    `Run ${runId} is for commit ${head.slice(0, 7)}, expected ${expected.slice(0, 7)}.`,
    {
      hint: `That run belongs to another commit. Find the run for ${expected.slice(0, 7)}: ghx ci why branch:<name>@${expected.slice(0, 7)}.`,
      details: { expected, actual: head, runId },
    },
  );
}

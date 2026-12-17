// REST shapes for the Actions endpoints the CI core reads (jobs, runs, attempts). Parsed with z.object
// (unknown keys stripped); enum-like fields stay strings so a new GitHub value is never a parse error.
import { z } from 'zod';
import { type ApiCallOptions, type Gh, GhFailure } from '../gh/index.ts';
import type { RepoRef } from '../gh/types.ts';

export const ActionsStep = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  number: z.number().int(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
});

export const ActionsJob = z.object({
  id: z.number().int(),
  run_id: z.number().int(),
  run_attempt: z.number().int().nullish(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  created_at: z.string().nullish(),
  started_at: z.string().nullish(),
  completed_at: z.string().nullish(),
  html_url: z.string().nullish(),
  workflow_name: z.string().nullish(),
  head_sha: z.string(),
  head_branch: z.string().nullish(),
  runner_id: z.number().int().nullish(),
  runner_name: z.string().nullish(),
  /** The `runs-on` labels. */
  labels: z.array(z.string()).nullish(),
  steps: z.array(ActionsStep).nullish(),
});

export type ActionsStep = z.infer<typeof ActionsStep>;
export type ActionsJob = z.infer<typeof ActionsJob>;

/** GET repos/{o}/{r}/actions/jobs/{id}. A JSON 404 is RUN_NOT_FOUND. */
export async function fetchJob(o: { gh: Gh; repo: RepoRef; jobId: number }): Promise<ActionsJob> {
  const r = await o.gh.api({ path: `repos/{owner}/{repo}/actions/jobs/${o.jobId}`, repo: o.repo }, ActionsJob, {
    notFound: 'RUN_NOT_FOUND',
  });
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return r.data;
}

/** Job conclusions that, with no runner and no step, mean the job never ran (isNoRunner). */
const NO_RUNNER_CONCLUSIONS = ['cancelled', 'failure'];

/**
 * A job GitHub ended before any runner picked it up: completed red with no runner and no step, so it
 * has no log (its log URL is a blob 404, which otherwise reads as "not ready"). Seen when a hosted
 * runner pool is starved: the job sits queued, then GitHub cancels it. A run someone cancelled while
 * the job was still queued looks the same from the job alone.
 */
export function isNoRunner(j: Pick<ActionsJob, 'status' | 'conclusion' | 'runner_name' | 'steps'>): boolean {
  return (
    j.status === 'completed' &&
    NO_RUNNER_CONCLUSIONS.includes(j.conclusion ?? '') &&
    !j.runner_name &&
    (j.steps ?? []).length === 0
  );
}

const RED_STEP = ['failure', 'timed_out', 'cancelled'];

/** The step that failed, from the jobs API (never "UNKNOWN STEP"): the first failure, else timed out/cancelled. */
export function failingStep(steps: readonly ActionsStep[]): { number: number; name: string } | null {
  const s = steps.find((x) => x.conclusion === 'failure') ?? steps.find((x) => RED_STEP.includes(x.conclusion ?? ''));
  return s ? { number: s.number, name: s.name } : null;
}

export const ActionsRun = z.object({
  id: z.number().int(),
  head_sha: z.string(),
  head_branch: z.string().nullish(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  workflow_id: z.number().int(),
  /** The workflow's name; for a workflow file GitHub could not parse, its path. */
  name: z.string().nullish(),
  path: z.string().nullish(),
  html_url: z.string().nullish(),
  run_attempt: z.number().int().nullish(),
  created_at: z.string(),
  run_started_at: z.string().nullish(),
});
export type ActionsRun = z.infer<typeof ActionsRun>;

const RunsPage = z.object({ total_count: z.number().int(), workflow_runs: z.array(ActionsRun) });
const JobsPage = z.object({ total_count: z.number().int(), jobs: z.array(ActionsJob) });

/** GET repos/{o}/{r}/actions/runs/{id}. */
export async function fetchRun(o: { gh: Gh; repo: RepoRef; runId: number }): Promise<ActionsRun> {
  const r = await o.gh.api({ path: `repos/{owner}/{repo}/actions/runs/${o.runId}`, repo: o.repo }, ActionsRun, {
    notFound: 'RUN_NOT_FOUND',
  });
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return r.data;
}

/** GET repos/{o}/{r}/actions/workflows/{id}/runs with filters (one page, newest first). */
export async function listWorkflowRuns(o: {
  gh: Gh;
  repo: RepoRef;
  workflowId: number;
  fields: Record<string, string | number>;
}): Promise<ActionsRun[]> {
  const r = await o.gh.api(
    { path: `repos/{owner}/{repo}/actions/workflows/${o.workflowId}/runs`, repo: o.repo, fields: o.fields },
    RunsPage,
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return r.data.workflow_runs;
}

/** Pages of 100 jobs read per run: 300 jobs. */
export const RUN_JOBS_MAX_PAGES = 3;

/**
 * The jobs of a run (latest attempt), or of one attempt with `attempt`, bounded to RUN_JOBS_MAX_PAGES pages;
 * `truncated` when more jobs remain past the bound. `filter: 'latest'` asks for the latest attempt explicitly.
 */
export async function listRunJobsBounded(
  o: {
    gh: Gh;
    repo: RepoRef;
    runId: number;
    attempt?: number;
    filter?: 'latest';
  },
  call: ApiCallOptions = {},
): Promise<{ jobs: ActionsJob[]; truncated: boolean }> {
  const path =
    o.attempt === undefined
      ? `repos/{owner}/{repo}/actions/runs/${o.runId}/jobs`
      : `repos/{owner}/{repo}/actions/runs/${o.runId}/attempts/${o.attempt}/jobs`;
  const r = await o.gh.api(
    {
      path,
      repo: o.repo,
      ...(o.filter ? { fields: { filter: o.filter } } : {}),
      paginate: { maxPages: RUN_JOBS_MAX_PAGES, itemsKey: 'jobs' },
    },
    JobsPage,
    {
      ...call,
      notFound: 'RUN_NOT_FOUND',
    },
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return { jobs: r.data.jobs, truncated: r.truncated };
}

/** The jobs of a run (latest attempt), or of one attempt with `attempt`. Bounded to 3 pages. */
export async function listRunJobs(
  o: {
    gh: Gh;
    repo: RepoRef;
    runId: number;
    attempt?: number;
    filter?: 'latest';
  },
  call: ApiCallOptions = {},
): Promise<ActionsJob[]> {
  return (await listRunJobsBounded(o, call)).jobs;
}

/**
 * GET repos/{o}/{r}/actions/runs/{id}/jobs?filter=latest: the jobs of the run's latest attempt, one row per
 * job id (the check rollup collapses jobs that share a workflow and name). `complete` is false when more
 * jobs remain past the page bound.
 */
export async function listLatestRunJobs(o: {
  gh: Gh;
  repo: RepoRef;
  runId: number;
}): Promise<{ jobs: ActionsJob[]; complete: boolean }> {
  const r = await listRunJobsBounded({ ...o, filter: 'latest' });
  return { jobs: r.jobs, complete: !r.truncated };
}

/**
 * GET repos/{o}/{r}/actions/runs?head_sha=… (newest first): the runs on one commit, or only those of one
 * trigger with `event` (e.g. merge_group). Defaults to the newest 20. With requireComplete, follow
 * up to ten pages of 100 and return no runs if the result is incomplete.
 */
export async function listRunsForSha(
  o: { gh: Gh; repo: RepoRef; headSha: string; event?: string; requireComplete?: boolean },
  call: ApiCallOptions = {},
): Promise<ActionsRun[]> {
  const fields = { head_sha: o.headSha, ...(o.event ? { event: o.event } : {}) };
  const r = await o.gh.api(
    {
      path: 'repos/{owner}/{repo}/actions/runs',
      repo: o.repo,
      fields: o.requireComplete ? fields : { ...fields, per_page: 20 },
      ...(o.requireComplete ? { paginate: { maxPages: 10, itemsKey: 'workflow_runs' } } : {}),
    },
    RunsPage,
    call,
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  if (o.requireComplete && (r.truncated || r.data.workflow_runs.length < r.data.total_count)) return [];
  return r.data.workflow_runs;
}

const WorkflowsPage = z.object({ total_count: z.number().int().min(0) });

/**
 * GET repos/{o}/{r}/actions/workflows (per_page=1): the repo's workflow count, `total_count`. Read-only.
 * CI_NO_CHECKS (02 §8.2 row 10b) auto-passes only when it is 0 (CiFacts.workflowsTotal).
 */
export async function countWorkflows(o: { gh: Gh; repo: RepoRef }): Promise<number> {
  const r = await o.gh.api(
    { path: 'repos/{owner}/{repo}/actions/workflows', repo: o.repo, fields: { per_page: 1 } },
    WorkflowsPage,
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return r.data.total_count;
}

// ── Merge-queue preflight (ghx doctor --merge-queue) ──────────────────────
export const ActionsWorkflow = z.object({
  id: z.number().int(),
  name: z.string(),
  /** `.github/workflows/<file>`, or `dynamic/…` for a workflow GitHub generates (CodeQL, Dependabot). */
  path: z.string(),
  /** `active`, `disabled_manually`, `disabled_inactivity`, … */
  state: z.string(),
});
export type ActionsWorkflow = z.infer<typeof ActionsWorkflow>;

const WorkflowList = z.object({ workflows: z.array(ActionsWorkflow) });

/** GET repos/{o}/{r}/actions/workflows: the repo's workflows with paths and states. Bounded to 3 pages. */
export async function listWorkflows(o: {
  gh: Gh;
  repo: RepoRef;
}): Promise<{ workflows: ActionsWorkflow[]; truncated: boolean }> {
  const r = await o.gh.api(
    { path: 'repos/{owner}/{repo}/actions/workflows', repo: o.repo, paginate: { maxPages: 3, itemsKey: 'workflows' } },
    WorkflowList,
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return { workflows: r.data.workflows, truncated: r.truncated };
}

const FileContents = z.object({
  encoding: z.string().nullish(),
  content: z.string().nullish(),
  size: z.number().nullish(),
});

/** A workflow file read: its text, absent at the ref (404), or present but without readable content. */
export type WorkflowFile =
  | { status: 'ok'; text: string }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string };

/**
 * A workflow file at a ref (`GET contents/<path>?ref=<ref>`; needs contents:read). A 404 is `missing`;
 * a file over 1 MB (GitHub sends `encoding: "none"` and no content) or any other non-base64 reply is
 * `unreadable`. Every other failure propagates.
 */
export async function fetchWorkflowFile(o: {
  gh: Gh;
  repo: RepoRef;
  path: string;
  ref: string;
}): Promise<WorkflowFile> {
  try {
    const r = await o.gh.api(
      {
        path: `repos/{owner}/{repo}/contents/${o.path.split('/').map(encodeURIComponent).join('/')}`,
        repo: o.repo,
        fields: { ref: o.ref },
      },
      FileContents,
    );
    if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
    const { encoding, content, size } = r.data;
    if (encoding === 'base64' && typeof content === 'string') {
      return { status: 'ok', text: Buffer.from(content, 'base64').toString('utf8') };
    }
    return {
      status: 'unreadable',
      reason:
        encoding === 'none'
          ? `too large for the contents API${typeof size === 'number' ? ` (${size} bytes)` : ''}`
          : `no base64 content (encoding ${encoding ?? 'missing'})`,
    };
  } catch (e) {
    if (e instanceof GhFailure && e.failure.code === 'GH_NOT_FOUND') return { status: 'missing' };
    throw e;
  }
}

/** GET repos/{o}/{r}/actions/runs?event=merge_group&per_page=1: the newest merge-group run, or null. */
export async function latestMergeGroupRun(o: { gh: Gh; repo: RepoRef }): Promise<ActionsRun | null> {
  const r = await o.gh.api(
    { path: 'repos/{owner}/{repo}/actions/runs', repo: o.repo, fields: { event: 'merge_group', per_page: 1 } },
    RunsPage,
  );
  if (r.notModified) throw new Error('unreachable: unconditional request returned 304');
  return r.data.workflow_runs[0] ?? null;
}

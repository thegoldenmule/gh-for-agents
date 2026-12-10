// GitHub reports deployment rules per run, without a mapping from jobs to environments.
import { z } from 'zod';
import { rethrowControlFlow } from '../core/control-flow.ts';
import type { Gh } from '../gh/index.ts';
import type { RepoRef } from '../gh/types.ts';
import type { Check, PendingApproval } from '../schemas/ci.ts';
import { webBase } from './checks.ts';

export const PendingDeploymentRest = z.object({
  environment: z.object({ name: z.string(), html_url: z.string().nullish() }),
  wait_timer: z.number().int().nonnegative().nullish(),
  wait_timer_started_at: z.string().nullish(),
  current_user_can_approve: z.boolean().nullish(),
  reviewers: z
    .array(
      z.object({
        type: z.string(),
        reviewer: z
          .object({
            login: z.string().optional(),
            slug: z.string().optional(),
            organization: z.object({ login: z.string() }).nullish(),
          })
          .nullish(),
      }),
    )
    .nullish(),
});
type Row = z.infer<typeof PendingDeploymentRest>;
const Rows = z.array(PendingDeploymentRest);
export const ApprovalCache = z.record(
  z.string(),
  z.object({
    waitingJobs: z.array(z.number().int()),
    fetchedAt: z.number(),
    firstSeenAt: z.number().optional(),
    rows: Rows.nullable(),
    reason: z.string().optional(),
    emptyReads: z.number().int().nonnegative(),
  }),
);
export type ApprovalCache = z.infer<typeof ApprovalCache>;

export async function fetchPendingDeployments(o: {
  gh: Gh;
  repo: RepoRef;
  runId: number;
}): Promise<{ ok: true; rows: Row[] } | { ok: false; reason: string }> {
  try {
    const res = await o.gh.api(
      { repo: o.repo, path: `repos/{owner}/{repo}/actions/runs/${o.runId}/pending_deployments` },
      Rows,
      { retry: 'none' },
    );
    if (!res.notModified) return { ok: true, rows: res.data };
    return { ok: false, reason: 'No deployment details returned' };
  } catch (e) {
    rethrowControlFlow(e);
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export function waitingGroups(
  checks: readonly Check[],
  o: {
    waitingRuns?: readonly number[] | undefined;
    runStatus?: { id: number; status: string | null } | null | undefined;
  } = {},
): Map<number, Check[]> {
  const groups = new Map<number, Check[]>();
  for (const id of o.waitingRuns ?? []) groups.set(id, []);
  if (o.runStatus?.status === 'waiting') groups.set(o.runStatus.id, []);
  for (const c of checks) {
    if (c.status !== 'waiting' || c.runId === null) continue;
    const group = groups.get(c.runId) ?? [];
    group.push(c);
    groups.set(c.runId, group);
  }
  return groups;
}

function gate(row: Row | null): PendingApproval['gate'] {
  if (row?.reviewers?.length) return 'reviewers';
  return (row?.wait_timer ?? 0) > 0 ? 'wait-timer' : 'unknown';
}

export const isBlocking = (a: PendingApproval): boolean => a.gate !== 'wait-timer';

interface Observation {
  repo: RepoRef;
  groups: ReadonlyMap<number, Check[]>;
  now: number;
  firstSeen?: (check: Check) => number | undefined;
}

/** Flatten observed environments. Keep blocking entries first when a summary must truncate. */
export function toApprovals(o: Observation & { deployments: ApprovalCache }): PendingApproval[] {
  const approvals: PendingApproval[] = [];
  for (const [runId, checks] of o.groups) {
    const entry = o.deployments[runId];
    if (!entry) continue;
    const firstSeen = entry.firstSeenAt ?? entry.fetchedAt;
    const times = checks.map((c) => {
      const start = c.startedAt ? Date.parse(c.startedAt) : Number.NaN;
      return Number.isFinite(start) ? start : (o.firstSeen?.(c) ?? firstSeen);
    });
    const since = times.length ? Math.min(...times) : firstSeen;
    for (const row of entry.rows?.length ? entry.rows : [null]) {
      const kind = gate(row);
      const reviewers =
        row?.reviewers?.flatMap(({ type, reviewer }) => {
          const name = reviewer?.slug
            ? `${reviewer.organization?.login ?? o.repo.owner}/${reviewer.slug}`
            : reviewer?.login;
          return name ? [{ type, name }] : [];
        }) ?? null;
      approvals.push({
        environment: row?.environment.name ?? null,
        runId,
        workflow: checks[0]?.workflow ?? null,
        jobs: checks.slice(0, 10).map((c) => c.name),
        required: checks.some((c) => c.required),
        gate: kind,
        url: `${webBase(o.repo)}/actions/runs/${runId}`,
        environmentUrl: row?.environment.html_url ?? null,
        reviewers: reviewers?.slice(0, 10) ?? null,
        currentUserCanApprove: row?.current_user_can_approve ?? null,
        waitTimerMinutes: row?.wait_timer ?? null,
        waitingSince: new Date(since).toISOString(),
        waitingSec: Math.max(0, Math.floor((o.now - since) / 1000)),
      });
    }
  }
  const order = { reviewers: 0, unknown: 1, 'wait-timer': 2 };
  return approvals.sort((a, b) => order[a.gate] - order[b.gate]);
}

/** A new waiting set needs one read, plus a confirming read next tick for an unknown rule. */
export async function resolveApprovals(o: Observation & { gh: Gh; cache: ApprovalCache }) {
  const cache: ApprovalCache = {};
  const changed = new Set<number>();
  for (const [runId, checks] of o.groups) {
    const ids = checks.flatMap((c) => (c.jobId === null ? [] : [c.jobId])).sort((a, b) => a - b);
    const old = o.cache[runId];
    const same = old && ids.length === old.waitingJobs.length && ids.every((id, i) => id === old.waitingJobs[i]);
    if (same && old.emptyReads !== 1) {
      cache[runId] = old;
    } else {
      const result = await fetchPendingDeployments({ gh: o.gh, repo: o.repo, runId });
      const rows = result.ok ? result.rows : null;
      const unknown = !rows?.length || rows.some((r) => gate(r) === 'unknown');
      cache[runId] = {
        waitingJobs: ids,
        fetchedAt: o.now,
        firstSeenAt: same ? (old.firstSeenAt ?? old.fetchedAt) : o.now,
        rows,
        emptyReads: unknown ? (same ? old.emptyReads : 0) + 1 : 0,
        ...(result.ok ? {} : { reason: result.reason }),
      };
      changed.add(runId);
    }
  }
  const approvals = toApprovals({ ...o, deployments: cache });
  const confirmed = approvals.filter((a) => a.gate !== 'unknown' || (cache[a.runId]?.emptyReads ?? 0) >= 2);
  return { cache, changed, approvals, confirmed };
}

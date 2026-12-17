// The merge queue (GitHub rulesets' "Require merge queue"): where the base branch has one, GitHub refuses
// the REST merge ("Changes must be made through the merge queue"), so pr merge adds the PR to the queue
// instead and pr land waits for the queue to merge or drop it.
// - Enqueue is the GraphQL enqueuePullRequest mutation with {pullRequestId, expectedHeadOid: H}: pinned
//   like the REST merge, GitHub refuses it server-side if the head moved after the snapshot.
// - A failed enqueue never blindly re-sends: it re-reads first. A moved head is HEAD_MOVED; a PR found in
//   the queue is a success (alreadyQueued); open at H after a transient failure gets exactly one more
//   attempt; anything else is MERGE_BLOCKED with GitHub's own message.
// - The wait polls one small query. Merged ends it; an open PR seen out of the queue on
//   DROP_CONFIRM_READS reads in a row was dropped (MERGE_QUEUE_DROPPED, with the reason GitHub recorded in
//   the timeline). One read is not enough: the entry and the PR state are not updated together. The
//   timeline event alone never means dropped: GitHub records one with reason "merged" on success too
//   (seen live).
// - A drop for failed_checks names the merge group's Actions runs: the event's beforeCommit is the merge
//   group commit the queue tested (the PR head's own checks can be green), so its merge_group runs go in
//   details.runIds and the hint names ghx ci why run:<id> -R <repo>. Best effort: beforeCommit is read
//   once, after the drop (never in the poll); no commit, no run, a failed lookup or an interrupt during it
//   leaves runIds out, and the error is MERGE_QUEUE_DROPPED (exit 9) all the same.
// - The poll assumes MergeQueueEntry.headCommit, present since the queue shipped. An older GHES schema
//   without that field would reject the poll query.
// Field, enum and mutation names were read from the live schema (GraphQL introspection), not from memory.
import { z } from 'zod';
import { type ApprovalCache, isBlocking, resolveApprovals, waitingGroups } from '../../ci/approvals.ts';
import { checkRunBucket, type IgnoreRule, ignoreRuleFor } from '../../ci/checks.ts';
import { type ActionsRun, listRunJobs, listRunsForSha } from '../../ci/github.ts';
import { jobCheck } from '../../ci/subject.ts';
import { isRed } from '../../ci/summary.ts';
import type { Context } from '../../core/command.ts';
import { rethrowControlFlow } from '../../core/control-flow.ts';
import { GhxError } from '../../core/errors.ts';
import { createDeadline, isAbort } from '../../core/signals.ts';
import { type Gh, GhFailure } from '../../gh/index.ts';
import { type RepoRef, repoSlug } from '../../gh/types.ts';
import { ENQUEUE_MUTATION } from '../../policy/merge.ts';
import type { MergePlan } from '../../policy/schemas.ts';
import type { Check, PendingApproval } from '../../schemas/ci.ts';
import { RawQueueEntry } from '../snapshot/query.ts';
import { headMovedError } from './plan.ts';
import { blockedAtPut } from './put.ts';

/** How often the queue is read while the PR is in it. */
export const QUEUE_POLL_MS = 10_000;
/** Minimum interval between approval lookups on the merge group. */
export const QUEUE_APPROVAL_CHECK_MS = 60_000;
const APPROVAL_LOOKUP_MS = 15_000;
/** Reads in a row that must show an open PR out of the queue before it counts as dropped. */
export const DROP_CONFIRM_READS = 2;
/**
 * The same, when the timeline says the queue removed the PR because it merged it (GitHub records a
 * RemovedFromMergeQueueEvent with reason "merged" on success too): the PR state is about to follow.
 */
export const MERGED_EVENT_CONFIRM_READS = 6;
/** Consecutive failed queue reads after which the wait gives up (the gh error, exit 7). */
export const MAX_QUEUE_READ_FAILURES = 5;
/** Enqueue attempts in total: the first, plus one after a transient failure re-read open at H, not queued. */
export const ENQUEUE_ATTEMPTS = 2;
/** Per enqueue attempt (the gh layer still caps it at the command deadline). */
export const ENQUEUE_TIMEOUT_MS = 60_000;
/**
 * The one merge group run lookup on a failed_checks drop: its timeout, and how far past the wait's return
 * it may still run (as the wait's last diagnosis may run past it).
 */
export const DROP_RUNS_LOOKUP_MS = 15_000;

export const QUEUE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
  'pullRequest(number:$number){state headRefOid mergedAt mergeCommit{oid} isInMergeQueue ' +
  'mergeQueueEntry{state position enqueuedAt headCommit{oid}} ' +
  'timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename ' +
  '... on RemovedFromMergeQueueEvent{createdAt reason actor{login}}}}}}}';

/**
 * The merge group commit of the last removal, read once on a failed_checks drop and never in the poll: a
 * schema without RemovedFromMergeQueueEvent.beforeCommit (an older GHES) then only loses the run IDs.
 */
export const REMOVAL_COMMIT_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){' +
  'pullRequest(number:$number){' +
  'timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename ' +
  '... on RemovedFromMergeQueueEvent{createdAt beforeCommit{oid}}}}}}}';

const RemovalCommitData = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          timelineItems: z.object({
            nodes: z.array(
              z
                .looseObject({
                  createdAt: z.string().optional(),
                  beforeCommit: z.looseObject({ oid: z.string() }).nullable().optional(),
                })
                .nullable(),
            ),
          }),
        })
        .nullable(),
    })
    .nullable(),
});

const QueueData = z.object({
  repository: z
    .object({
      pullRequest: z
        .object({
          state: z.string(),
          headRefOid: z.string(),
          mergedAt: z.string().nullable(),
          mergeCommit: z.object({ oid: z.string() }).nullable(),
          isInMergeQueue: z.boolean(),
          mergeQueueEntry: RawQueueEntry.nullable(),
          timelineItems: z.object({
            nodes: z.array(
              z
                .looseObject({
                  createdAt: z.string().optional(),
                  reason: z.string().nullable().optional(),
                  actor: z.looseObject({ login: z.string() }).nullable().optional(),
                })
                .nullable(),
            ),
          }),
        })
        .nullable(),
    })
    .nullable(),
});

const EnqueueData = z.object({
  enqueuePullRequest: z.object({ mergeQueueEntry: RawQueueEntry.nullable() }).nullable(),
});

export interface QueueEntry {
  state: string;
  position: number;
  enqueuedAt: string | null;
}

/** One read of the PR as the queue sees it. */
export interface QueueRead {
  state: string;
  headSha: string;
  mergedAt: string | null;
  mergeCommit: string | null;
  entry: QueueEntry | null;
  /** The merge group commit currently being tested. */
  headCommit: string | null;
  /** The last time the PR was removed from a queue (GitHub's timeline); null when it never was. */
  removed: { at: string; reason: string | null; by: string | null } | null;
}

export interface QueueTarget {
  ctx: Context;
  repo: RepoRef;
  number: number;
  ref: string;
  /** The pinned head. */
  head: string;
}

const short = (sha: string) => sha.slice(0, 7);
const entryOf = (e: RawQueueEntry | null): QueueEntry | null =>
  e ? { state: e.state, position: e.position, enqueuedAt: e.enqueuedAt ?? null } : null;

export async function readQueue(o: QueueTarget): Promise<QueueRead> {
  const data = await o.ctx.gh.graphql(
    QUEUE_QUERY,
    { owner: o.repo.owner, name: o.repo.name, number: o.number },
    QueueData,
    { repo: o.repo, notFound: 'PR_NOT_FOUND' },
  );
  const pr = data.repository?.pullRequest;
  if (!pr) throw new GhxError('PR_NOT_FOUND', `PR ${o.ref} was not found.`, { details: { ref: o.ref } });
  const ev = pr.timelineItems.nodes.at(-1) ?? null;
  return {
    state: pr.state,
    headSha: pr.headRefOid,
    mergedAt: pr.mergedAt,
    mergeCommit: pr.mergeCommit?.oid ?? null,
    headCommit: pr.mergeQueueEntry?.headCommit?.oid ?? null,
    // isInMergeQueue and the entry are read together; either one says the PR is in the queue.
    entry:
      entryOf(pr.mergeQueueEntry) ?? (pr.isInMergeQueue ? { state: 'QUEUED', position: 0, enqueuedAt: null } : null),
    removed: ev?.createdAt ? { at: ev.createdAt, reason: ev.reason ?? null, by: ev.actor?.login ?? null } : null,
  };
}

async function tryReadQueue(o: QueueTarget): Promise<QueueRead | null> {
  try {
    return await readQueue(o);
  } catch (e) {
    rethrowControlFlow(e);
    return null;
  }
}

function notOpen(o: QueueTarget, state: string, extra: object = {}): GhxError {
  return new GhxError('PR_NOT_OPEN', `${o.ref} is ${state}.`, {
    hint: 'Reopen it in the UI or create a new PR.',
    details: { state, ...extra },
  });
}

export type EnqueueOutcome =
  | { kind: 'queued'; entry: QueueEntry | null; alreadyQueued: boolean }
  /** Merged at H by the time the failed mutation was re-read. */
  | { kind: 'merged'; mergeCommit: string | null; mergedAt: string | null };

/** Send the plan's enqueuePullRequest mutation and classify the result. */
export async function enqueue(o: QueueTarget & { plan: MergePlan }): Promise<EnqueueOutcome> {
  const { query, variables } = o.plan.request.body as {
    query?: unknown;
    variables?: { input?: Record<string, unknown> };
  };
  const input = variables?.input;
  if (o.plan.via !== 'queue' || query !== ENQUEUE_MUTATION || typeof input?.pullRequestId !== 'string') {
    throw new GhxError('INTERNAL', `The merge plan of ${o.ref} is not a merge queue request.`, {
      details: { request: o.plan.request },
    });
  }
  for (let attempt = 1; ; attempt++) {
    let failure: GhFailure;
    try {
      const r = await o.ctx.gh.graphql(ENQUEUE_MUTATION, { input }, EnqueueData, {
        repo: o.repo,
        mutates: true,
        notFound: 'PR_NOT_FOUND',
      });
      return { kind: 'queued', entry: entryOf(r.enqueuePullRequest?.mergeQueueEntry ?? null), alreadyQueued: false };
    } catch (e) {
      rethrowControlFlow(e);
      if (!(e instanceof GhFailure)) throw e;
      failure = e;
    }
    const github = failure.message.replace(/^GraphQL: /, '');
    // The mutation may have gone through, or the PR may have changed under it: look before deciding.
    const now = await tryReadQueue(o);
    if (now === null) {
      throw new GhxError('GH_FAILED', `Adding ${o.ref} to the merge queue failed: ${github}`, {
        hint: `The PR could not be re-read, so whether it is queued is unknown: run ghx pr status ${o.ref} before retrying.`,
        details: { ...(failure.details ?? {}), github },
        cause: failure,
      });
    }
    if (now.headSha !== o.head)
      throw headMovedError(o.ref, o.head, now.headSha, { github, queued: now.entry !== null });
    if (now.state === 'MERGED') return { kind: 'merged', mergeCommit: now.mergeCommit, mergedAt: now.mergedAt };
    if (now.state !== 'OPEN') throw notOpen(o, now.state, { github });
    if (now.entry) return { kind: 'queued', entry: now.entry, alreadyQueued: true };
    if (failure.failure.transient && attempt < ENQUEUE_ATTEMPTS) continue;
    throw blockedAtPut(
      o.plan,
      'BLOCKED_BY_PROTECTION',
      `GitHub refused to add ${o.ref} to the merge queue: ${github}`,
      {
        status: failure.failure.status ?? null,
        github,
        hint: `Check why it cannot be queued (required checks, reviews, the ruleset of the base branch): ghx pr status ${o.ref}`,
      },
    );
  }
}

export type QueueWait =
  | { kind: 'merged'; mergeCommit: string | null; mergedAt: string | null }
  /** Approvals are set when a deployment gate ended the wait. */
  | { kind: 'pending'; entry: QueueEntry | null; approvals?: PendingApproval[] };

export interface QueueWaitOptions extends QueueTarget {
  /** clock.monotonic() at which to stop waiting and return `pending`; Infinity waits to the end. */
  returnAt: number;
  /** The entry as last seen (from the enqueue or the snapshot), for the first report. */
  entry: QueueEntry | null;
  requiredContexts?: readonly string[];
  ignore?: readonly IgnoreRule[];
  /** Called with each read that shows the PR in the queue. */
  onEntry?: (entry: QueueEntry) => void;
  approvals?: { stop: boolean; onFound: (approvals: PendingApproval[]) => void };
}

async function consideredRunChecks(o: QueueWaitOptions, gh: Gh, run: ActionsRun): Promise<Check[]> {
  const jobs = await listRunJobs({ gh, repo: o.repo, runId: run.id, filter: 'latest' }, { retry: 'none' });
  const checks: Check[] = [];
  for (const job of jobs) {
    const check = jobCheck(job, o.repo);
    check.workflow = run.name ?? check.workflow;
    if (ignoreRuleFor(check, o.ignore ?? [])) continue;
    check.required = o.requiredContexts?.includes(job.name) ?? false;
    check.startedAt = job.started_at ?? job.created_at ?? run.run_started_at ?? run.created_at;
    checks.push(check);
  }
  return checks;
}

async function queueApprovals(o: QueueWaitOptions, headSha: string, cache: ApprovalCache, now: number) {
  const { clock, signal } = o.ctx;
  const ms = Math.min(APPROVAL_LOOKUP_MS, o.returnAt - clock.monotonic());
  if (ms <= 0) return;
  const deadline = createDeadline(clock, ms, signal, 'Merge queue approval lookup');
  const gh = o.ctx.gh.withSignal?.(deadline.signal) ?? o.ctx.gh;
  try {
    const runs = await listRunsForSha(
      { gh, repo: o.repo, headSha, event: 'merge_group', requireComplete: true },
      { retry: 'none' },
    );
    const groupRuns = runs.filter((r) => r.head_sha === headSha && r.event === 'merge_group');
    const waitingRuns: number[] = [];
    const previous = { ...cache };
    const checks: Check[] = [];
    for (const run of groupRuns) {
      if (run.status !== 'waiting') continue;
      try {
        checks.push(...(await consideredRunChecks(o, gh, run)));
      } catch (e) {
        deadline.signal.throwIfAborted();
        rethrowControlFlow(e);
        if (e instanceof GhFailure && e.failure.code === 'GH_RATE_LIMITED') throw e;
        waitingRuns.push(run.id);
        // Missing job data is not evidence that the previously waiting jobs moved on.
        if (previous[run.id]?.waitingJobs.length) delete previous[run.id];
      }
    }
    const found = await resolveApprovals({
      gh,
      repo: o.repo,
      groups: waitingGroups(checks, { waitingRuns }),
      now,
      cache: previous,
      refresh: true,
    });
    // Resolve the gate first so a failed-run job lookup that exhausts the deadline cannot hide it.
    if (found.confirmed.some(isBlocking) && o.requiredContexts?.length) {
      for (const run of groupRuns) {
        if (!run.conclusion || !isRed({ bucket: checkRunBucket('completed', run.conclusion) })) continue;
        try {
          const jobs = await consideredRunChecks(o, gh, run);
          if (jobs.some((c) => c.required && isRed(c))) return { cache: found.cache, confirmed: [] };
        } catch (e) {
          signal.throwIfAborted();
          if (deadline.signal.aborted) break;
          rethrowControlFlow(e);
          if (e instanceof GhFailure && e.failure.code === 'GH_RATE_LIMITED') break;
          // Another failed run may still establish a required failure.
        }
      }
    }
    return found;
  } catch (e) {
    signal.throwIfAborted();
    if (!deadline.signal.aborted) rethrowControlFlow(e);
    // A failed lookup leaves the ordinary queue wait in charge.
  } finally {
    deadline.cancel();
  }
}

/** Keep current blocking gates first, followed by earlier gates and any accompanying timers. */
function observedApprovals(current: PendingApproval[], previous: PendingApproval[]): PendingApproval[] {
  const earlier = previous.filter(
    (old) => isBlocking(old) && !current.some((a) => a.runId === old.runId && a.environment === old.environment),
  );
  return [...current.filter(isBlocking), ...earlier, ...current.filter((a) => !isBlocking(a))].slice(0, 5);
}

/** Warn again only when a later observation raises the risk of a queue drop. */
function approvalWarning(ref: string, gates: PendingApproval[]) {
  if (gates.some((a) => a.required)) {
    return {
      priority: 3,
      message: `The merge queue will drop ${ref} if nobody approves before its status-check timeout.`,
    };
  }
  if (gates.some((a) => !a.jobs.length)) {
    return {
      priority: 2,
      message: `The merge queue may drop ${ref} if a required job is waiting for this deployment approval.`,
    };
  }
  return {
    priority: 1,
    message: `A non-required job in the merge queue for ${ref} is waiting for deployment approval.`,
  };
}

/** The timeline's last removal, when it is this entry's: not older than the entry it would have ended. */
function removalOf(last: QueueEntry | null, read: QueueRead): QueueRead['removed'] {
  const since = last?.enqueuedAt ? Date.parse(last.enqueuedAt) : Number.NaN;
  return read.removed && !(Date.parse(read.removed.at) < since) ? read.removed : null;
}

/**
 * How a merge group run ranks for the hint: red first, then runs not done or not passed (the failing run
 * is often still in progress when the drop is confirmed; a cancelled one may be the drop cutting it
 * short), then runs that passed or were skipped.
 */
function runRank(conclusion: string | null): number {
  if (['failure', 'timed_out', 'startup_failure'].includes(conclusion ?? '')) return 0;
  if (['success', 'neutral', 'skipped'].includes(conclusion ?? '')) return 2;
  return 1;
}

interface GroupRun {
  id: number;
  conclusion: string | null;
}

/** The commit the removal `ev` tested, from a one-off read of the same timeline event; null if none. */
async function removalCommit(o: QueueWaitOptions, ev: NonNullable<QueueRead['removed']>, timeoutMs: number) {
  const data = await o.ctx.gh.graphql(
    REMOVAL_COMMIT_QUERY,
    { owner: o.repo.owner, name: o.repo.name, number: o.number },
    RemovalCommitData,
    { repo: o.repo, timeoutMs, retry: 'none' },
  );
  const node = data.repository?.pullRequest?.timelineItems.nodes.at(-1);
  // A newer removal than the one confirmed is not this drop's.
  return node?.createdAt === ev.at ? (node.beforeCommit?.oid ?? null) : null;
}

/**
 * The Actions runs of the merge group a failed_checks removal tested (its beforeCommit, event
 * merge_group), ranked by runRank. Best effort, within DROP_RUNS_LOOKUP_MS for both reads and not past
 * that much after the wait's return: [] when there is no commit, no such run, no time, or the lookup
 * failed, including when the command is interrupted meanwhile (the drop is then still what is reported).
 */
async function mergeGroupRuns(o: QueueWaitOptions, ev: QueueRead['removed']): Promise<GroupRun[]> {
  if (ev?.reason?.toLowerCase() !== 'failed_checks') return [];
  const { clock } = o.ctx;
  const by = Math.min(clock.monotonic() + DROP_RUNS_LOOKUP_MS, o.returnAt + DROP_RUNS_LOOKUP_MS);
  const left = () => Math.floor(by - clock.monotonic());
  try {
    if (left() <= 0) return [];
    const sha = await removalCommit(o, ev, left());
    if (!sha || left() <= 0) return [];
    const runs = await listRunsForSha(
      { gh: o.ctx.gh, repo: o.repo, headSha: sha, event: 'merge_group' },
      { timeoutMs: left(), retry: 'none' },
    );
    return runs
      .filter((r) => r.head_sha === sha && r.event === 'merge_group')
      .map((r) => ({ id: r.id, conclusion: r.conclusion }))
      .sort((a, b) => runRank(a.conclusion) - runRank(b.conclusion));
  } catch (e) {
    // An interrupt or deadline here must not turn the drop into "interrupted, still queued".
    if (o.ctx.signal.aborted || isAbort(e)) return [];
    rethrowControlFlow(e);
    return [];
  }
}

/** The hint's lead for the merge group's runs ('' for none): ci why only when the first did not pass. */
function runsHint(o: QueueTarget, runs: readonly GroupRun[]): string {
  const first = runs[0];
  if (!first) return '';
  if (runRank(first.conclusion) === 2) return "Its merge group's runs are in details.runIds. ";
  const others = runs.length > 1 ? ' (all its runs: details.runIds)' : '';
  return `See why its merge group failed: ghx ci why run:${first.id} -R ${repoSlug(o.repo)}${others}. `;
}

async function droppedError(
  o: QueueWaitOptions,
  last: QueueEntry | null,
  read: QueueRead,
  gate?: PendingApproval,
): Promise<GhxError> {
  const ev = removalOf(last, read);
  const why = ev?.reason ? `: ${ev.reason}` : '';
  const by = ev?.by ? ` by ${ev.by}` : '';
  const runs = await mergeGroupRuns(o, ev);
  const runIds = runs.map((r) => r.id);
  const run = runsHint(o, runs);
  const approval = gate
    ? ` Its merge group was waiting for approval of ${gate.environment ?? 'a deployment'} (${gate.url}).`
    : '';
  const timeout = gate ? "The queue's status-check timeout likely dropped the PR while waiting for approval. " : '';
  return new GhxError(
    'MERGE_QUEUE_DROPPED',
    `${o.ref} was removed from the merge queue${by} without merging${why}.${approval}`,
    {
      hint:
        `${timeout}${run}See what blocks it: ghx pr status ${o.ref} (the checks of its merge group failed, it conflicts ` +
        `with the base, or someone removed it). Fix that, then queue it again: ghx pr land ${o.ref}.`,
      details: {
        ref: o.ref,
        headSha: o.head,
        reason: ev?.reason ?? null,
        removedBy: ev?.by ?? null,
        removedAt: ev?.at ?? null,
        lastState: last?.state ?? null,
        ...(runIds.length ? { runIds } : {}),
      },
    },
  );
}

/**
 * Wait until the queue has merged the PR (`merged`), dropped it (MERGE_QUEUE_DROPPED), the head moved
 * (HEAD_MOVED), the PR was closed (PR_NOT_OPEN) or `returnAt` passed (`pending`). An abort rejects.
 */
export async function waitForQueue(o: QueueWaitOptions): Promise<QueueWait> {
  const { clock } = o.ctx;
  let last = o.entry;
  let out = 0;
  let failures = 0;
  // Use one monotonic timeline for the throttle and cache age, anchored to epoch time for waitingSec.
  const epochOffset = clock.now() - clock.monotonic();
  let nextApprovalCheck = 0;
  let seen: PendingApproval[] = [];
  let approvalHead: string | null = null;
  let blockingGate: PendingApproval | undefined;
  let warnedPriority = 0;
  let approvalCache: ApprovalCache = {};
  for (;;) {
    let read: QueueRead | null = null;
    try {
      read = await readQueue(o);
      failures = 0;
    } catch (e) {
      rethrowControlFlow(e);
      // Like a failed ci wait tick: a gh failure is retried on the next poll, a few times in a row.
      if (!(e instanceof GhFailure) || e.code === 'PR_NOT_FOUND' || ++failures >= MAX_QUEUE_READ_FAILURES) throw e;
      o.ctx.warn({
        code: 'MERGE_QUEUE_RETRY',
        message: `The merge queue could not be read (${e.message}); retrying on the next poll.`,
      });
    }
    if (read !== null) {
      if (read.state === 'MERGED') {
        if (read.headSha !== o.head) {
          throw new GhxError(
            'READBACK_MISMATCH',
            `${o.ref} was merged, but at head ${short(read.headSha)}, not ${short(o.head)}.`,
            {
              hint: `Check the merge: ghx pr status ${o.ref}.`,
              details: { ref: o.ref, field: 'head', sent: o.head, stored: read.headSha },
            },
          );
        }
        return { kind: 'merged', mergeCommit: read.mergeCommit, mergedAt: read.mergedAt };
      }
      if (read.state !== 'OPEN') throw notOpen(o, read.state);
      // A push takes the PR out of the queue: the queued commit is no longer the one that was evaluated.
      if (read.headSha !== o.head) throw headMovedError(o.ref, o.head, read.headSha, { queued: read.entry !== null });
      if (read.entry) {
        last = read.entry;
        out = 0;
        o.onEntry?.(read.entry);
        if (read.headCommit !== approvalHead) {
          approvalHead = read.headCommit;
          blockingGate = undefined;
          approvalCache = {};
        }
        if (
          read.entry.state === 'AWAITING_CHECKS' &&
          read.headCommit &&
          o.approvals &&
          clock.monotonic() >= nextApprovalCheck
        ) {
          const found = await queueApprovals(o, read.headCommit, approvalCache, epochOffset + clock.monotonic());
          nextApprovalCheck = clock.monotonic() + QUEUE_APPROVAL_CHECK_MS;
          if (found) {
            approvalCache = found.cache;
            const gates = found.confirmed.filter(isBlocking);
            blockingGate = gates[0];
            if (gates.length) {
              const warning = approvalWarning(o.ref, gates);
              if (warning.priority > warnedPriority) {
                warnedPriority = warning.priority;
                o.ctx.warn({ code: 'MERGE_QUEUE_APPROVAL', message: warning.message });
              }
              seen = observedApprovals(found.confirmed, seen);
              o.approvals.onFound(seen);
              if (o.approvals.stop) return { kind: 'pending', entry: read.entry, approvals: seen };
            }
          }
        }
      } else {
        const mergedEvent = removalOf(last, read)?.reason?.toLowerCase() === 'merged';
        if (++out >= (mergedEvent ? MERGED_EVENT_CONFIRM_READS : DROP_CONFIRM_READS))
          throw await droppedError(o, last, read, blockingGate);
      }
    }
    if (clock.monotonic() + QUEUE_POLL_MS > o.returnAt) return { kind: 'pending', entry: last };
    await clock.sleep(QUEUE_POLL_MS, o.ctx.signal);
  }
}

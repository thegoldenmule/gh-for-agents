// The ci wait loop (02 §11; 03 M4.7–M4.9). One loop polls up to 10 targets; each target has its own
// binding, machine and state file. Per tick: poll (conditional REST), bind or re-bind, normalise,
// observe, diagnose new failures (one diagnoser per SHA, 60 s budget per SHA), detect stalls, decide,
// save. The loop sleeps until the earliest target is due, never past the unattended self-return.
// A run target (run:<id>) is one workflow run's jobs: no expected set, and never settled while the run
// itself is not completed, and ci.ignore does not apply to it: the caller named the run, so its jobs are
// waited on and counted (ignoredByConfig notes when the rules would have dropped some). PR and branch
// targets keep ci.ignore. A PR that settles as no-checks while it conflicts with its base says so.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type ConfigSource, describeSource, sourceLabel } from '../../config/load.ts';
import type { CiSection } from '../../config/sections/ci.ts';
import type { StreamContext } from '../../core/command.ts';
import { rethrowControlFlow } from '../../core/control-flow.ts';
import { GhxError, isGhxError } from '../../core/errors.ts';
import { exitForSignal } from '../../core/exit.ts';
import { DEFAULT_MAX_BYTES } from '../../core/output.ts';
import { isAbort } from '../../core/signals.ts';
import { DryRunHalt, GhFailure } from '../../gh/index.ts';
import { enrichNotFound, type ResolvedRepo } from '../../gh/repo.ts';
import { type RepoRef, repoSlug } from '../../gh/types.ts';
import { PR_CI_CACHE_NS, REQUIRED_TTL_MS, requiredCacheKey } from '../../pr/ci-summary.ts';
import type {
  Check,
  ConfigSourceInfo,
  ExpectedCheck,
  FailingJob,
  Outcome,
  PendingApproval,
  StalledCheck,
  TargetSummary,
  WaitEvent,
  WaitSummary,
} from '../../schemas/ci.ts';
import { matchesGlob } from '../../util/glob.ts';
import { blockingReason, isBlocking, resolveApprovals, waitingGroups } from '../approvals.ts';
import { type JsonCache, repoCache } from '../cache.ts';
import { type IgnoreRule, ignoreRuleFor, normaliseRollup, type WorkflowRunInfo } from '../checks.ts';
import {
  compactDiagnosis,
  createDiagnoser,
  DIAGNOSIS_BUDGET_MS,
  DIAGNOSIS_MAX_JOBS,
  type Diagnoser,
  eventDiagnosis,
  isDiagnosable,
} from '../diagnose.ts';
import { type ActionsJob, listRunJobs } from '../github.ts';
import { invalidRunNext, invalidRunWarning, isInvalidRunCheck, WORKFLOW_INVALID_REASON } from '../invalid-runs.ts';
import { isRed, summariseCi } from '../summary.ts';
import { computeEta, type EtaEstimate } from './eta.ts';
import {
  buildExpectedSet,
  configExpected,
  type ExpectedDef,
  previousHeadCandidates,
  requiredChecks,
} from './expected.ts';
import {
  fetchBaseline,
  fetchChangedFiles,
  fetchCommitParent,
  fetchEtaStats,
  fetchPrCommits,
  fetchRequiredSources,
  fetchWorkflowTimeouts,
} from './fetch.ts';
import { pollInterval } from './interval.ts';
import {
  checkKey,
  type Decision,
  decide,
  failureKey,
  initialState,
  type MachineConfig,
  type MachineEvent,
  type MachineState,
  markReported,
  observe,
  openPhase,
  redOutcome,
  type UntilMode,
  WAIT_DEFAULTS,
} from './machine.ts';
import { createPoller, type Poller, type PullInfo, TickFailed, type TickResult } from './poller.ts';
import { detectStalls, settledAt, stallConfig } from './stall.ts';
import {
  ciConfigFingerprint,
  createWaitStore,
  LEASE_GRACE_MS,
  type Lease,
  type WaitState,
  type WaitStore,
} from './state.ts';
import { aggregate, type CommandShape, compactTarget, fitDocument, identicalCommand, nextFor } from './summary.ts';
import {
  boundKey,
  type HeadPolicy,
  headPolicy,
  parseWaitTarget,
  targetArg,
  targetKey,
  targetLabel,
  targetRepo,
  type WaitTarget,
} from './targets.ts';

/** Unattended sessions self-return `pending` after this much waiting (02 §11.1). */
export const UNATTENDED_RETURN_MS = 25 * 60_000;
/**
 * --foreground self-returns `pending` (exit 15) after this much waiting, so a foreground Bash call ends
 * under Claude Code's 10-minute cap (the hook sets the call's timeout to that cap). A subagent cannot end
 * its turn and be woken by a background task, so it waits in the foreground and re-runs the identical
 * command, which resumes from the saved state. The minute left covers startup, the last tick (whose
 * diagnosis is cut to FOREGROUND_TICK_MARGIN_MS past the return) and the merge gate's read.
 */
export const FOREGROUND_RETURN_MS = 9 * 60_000;
/** How far past FOREGROUND_RETURN_MS the last tick's diagnosis may run. */
export const FOREGROUND_TICK_MARGIN_MS = 15_000;
/** An explicit --expect-head the PR never reaches (nor passes) within this ends `superseded` (exit 12). */
export const EXPECT_HEAD_WAIT_MS = 5 * 60_000;
/** The local-HEAD default gives up sooner: it warns and binds the PR's head as it is. */
export const EXPECT_HEAD_DEFAULT_WAIT_MS = 2 * 60_000;
/** How often the PR is re-read while its head is not the expected one yet. */
export const EXPECT_HEAD_POLL_MS = 10_000;
/** How often a wait that follows another one (same target, repo and machine) looks for its answer. */
export const FOLLOW_POLL_MS = 5_000;
/** Consecutive failed ticks after which a mid-wait gh failure is fatal (error line, exit 7). */
export const MAX_TICK_FAILURES = 5;
/** Room kept for the runner's `warnings` array when fitting the summary into maxBytes. */
const WARNINGS_RESERVE_BYTES = 3_072;
/** At most this many distinct warnings reach the summary; all of them go to diagnosisPath. */
const MAX_SUMMARY_WARNINGS = 8;
/** A summary warning's message is cut to this many characters; diagnosisPath keeps the full text. */
export const MAX_WARNING_CHARS = 300;

export interface WaitOptions {
  targets: string[];
  until: UntilMode;
  any: boolean;
  onHeadChange?: HeadPolicy | undefined;
  check?: string[] | undefined;
  diagnose: boolean;
  compareMain: boolean;
  stream: boolean;
  throughApproval?: boolean | undefined;
  /** Self-return `pending` after FOREGROUND_RETURN_MS (a foreground call under the Bash tool's cap). */
  foreground?: boolean | undefined;
  /**
   * One PR target: judge CI only once the PR's head is this SHA (7–40 hex) or has moved past it (it is
   * among the PR's commits). Closes the race where a wait started right after a push sees the old head.
   * Default: the local HEAD, when the cwd is a checkout of the target repo on the PR's head branch and
   * HEAD equals its upstream (it was pushed). Under `exactHead`, only the head itself counts.
   */
  expectHead?: string | undefined;
  /**
   * ghx pr land: the expected head (explicit or the local-HEAD default) must become the PR's head itself.
   * Its presence among the PR's commits is not taken as the head having moved past it (GitHub can list a
   * force-pushed commit there while the PR still reports the previous head). Never reached within the
   * bound: superseded, expect-head-not-seen (exit 12), for the default too.
   */
  exactHead?: boolean | undefined;
  /** The command a re-run uses, when it is not this ci wait (ghx pr land's own). */
  rerun?: string | undefined;
}

/** M6.6: given a settled CI outcome, the merge gate's final word, or null to keep polling. */
export type SettleHook = (o: {
  target: WaitTarget;
  repo: RepoRef;
  headSha: string;
  ciOutcome: Outcome;
  checks: readonly Check[];
  /** Baseline checks this wait aged out (02 §11.3), for the gate's expected set. */
  agedOut: readonly string[];
  /** The expected definitions this wait bound: the gate judges the same set (04, one check set). */
  expected: readonly ExpectedDef[];
  /** The gate's first-settled time an earlier process saved for this binding (survives re-runs). */
  gateSettledSince?: number | null;
  /** Save the gate's first-settled time (or null) with the wait state. */
  setGateSettledSince?: (at: number | null) => void;
  /** The wait's warning sink (deduplicated and capped in the summary). */
  warn: (w: { code: string; message: string }) => void;
}) => Promise<{
  outcome: Outcome;
  reason?: string;
  merge: NonNullable<TargetSummary['merge']>;
  next?: string[];
  stalled?: StalledCheck[];
} | null>;

export type WaitEventOut = MachineEvent | WaitStartEvent | OtherEvent;
type WaitStartEvent = {
  type: 'start';
  target: string;
  headSha: string;
  until: UntilMode;
  phase: Exclude<WaitState['machine']['phase'], null>;
  counts: TargetSummary['ci']['counts'];
  expected: ExpectedCheck[];
  eta: EtaEstimate['eta'];
  config?: ConfigSourceInfo;
};
type OtherEvent =
  | Extract<WaitEvent, { type: 'approval' }>
  | { type: 'diagnosis'; target: string; headSha: string; job: ReturnType<typeof eventDiagnosis> }
  | { type: 'head-changed'; target: string; from: string; to: string; action: 'restart' | 'stop' }
  | { type: 'branch-advanced'; target: string; boundSha: string; branchHead: string }
  | { type: 'rate-limit'; target: string; remaining: number; resetAt: string; intervalSec: number };

type CiConfig = z.output<typeof CiSection>;

interface Observed {
  approvals?: PendingApproval[];
  checks: Check[];
  ignored: string[];
  expected: ExpectedCheck[];
  open: boolean;
}

interface Run {
  target: WaitTarget;
  resolved: ResolvedRepo;
  repo: RepoRef;
  key: string;
  label: string;
  policy: HeadPolicy;
  store: WaitStore;
  cache: JsonCache;
  ci: CiConfig;
  /** Where `ci` was read, for the `start` event. */
  configSource: ConfigSource;
  /** The ci.ignore rules this target applies: none for a run target, which the caller named explicitly. */
  ignore: readonly IgnoreRule[];
  /**
   * ciConfigFingerprint of ci with `ignore` (the rules applied): a stored state derived under another
   * config is re-derived (bind), and a run target's state saved while ci.ignore still applied to it is too.
   */
  configFingerprint: string;
  /**
   * A run target: ci.ignore matches some of its considered checks (TargetSummary.ignoredByConfig). Set when
   * the run is observed; a replayed or adopted terminal keeps the value it was stored with, even if ci.ignore
   * changed since, because the run's fingerprint leaves ci.ignore out.
   */
  ignoredByConfig: boolean;
  poller: Poller;
  st: WaitState | null;
  /** A state loaded from disk for the latest binding (resume), until the first tick confirms it. */
  resumed: boolean;
  /** Whether this process has emitted `start` for the current binding. */
  started: boolean;
  /** Whether this process has bound any SHA yet (a resumed binding keeps its elapsed time and restarts). */
  bound: boolean;
  diagnoser: Diagnoser | null;
  runs: Record<string, WorkflowRunInfo>;
  last: Observed | null;
  lastDecision: Decision | null;
  summary: TargetSummary | null;
  nextAt: number;
  advanced: Set<string>;
  rateLimited: boolean;
  failures: number;
  waitStartedAt: number;
  restarts: number;
  jobs: Map<number, ActionsJob[]>;
  /** PR targets: the PR as last read (its mergeable state explains a no-checks). */
  pull: PullInfo | null;
  /** The target's lease while this process polls it (one wait per target; state.ts). */
  lease: Lease | null;
  /** Another wait holds the lease: this one follows it (no polls) from `since` (epoch ms). */
  following: { since: number; pid: number; nonce: string } | null;
  /**
   * --expect-head (or its local default) until the PR's head reaches or passes it (under exactHead:
   * reaches it); null once it has (a
   * later head change follows the head policy). `since` is clock.monotonic(); `checked` are heads whose
   * PR commits were read without the expected SHA among them.
   */
  expect: { sha: string; explicit: boolean; since: number; checked: Set<string> } | null;
  /** The local-HEAD default for --expect-head was looked for (once per wait). */
  defaultLooked: boolean;
}

/**
 * When a wait started at `startedMono` self-returns `pending` (clock.monotonic()): after
 * FOREGROUND_RETURN_MS under --foreground, after UNATTENDED_RETURN_MS in an unattended session, never
 * otherwise. pr land's merge queue wait shares it, counted from the start of the whole command.
 */
export function selfReturnAt(ctx: Pick<StreamContext, 'env'>, foreground: boolean, startedMono: number): number {
  const attended = ctx.env.CLAUDE_CODE_SESSION_ATTENDED === '1';
  const offset = ctx.env.GHX_TEST_HOOKS === '1' ? Number(ctx.env.GHX_TEST_CLOCK_OFFSET_MS ?? 0) || 0 : 0;
  return Math.min(
    attended ? Number.POSITIVE_INFINITY : startedMono + UNATTENDED_RETURN_MS - offset,
    foreground ? startedMono + FOREGROUND_RETURN_MS - offset : Number.POSITIVE_INFINITY,
  );
}

export async function* runWait(
  o: WaitOptions,
  ctx: StreamContext,
  hooks: { onSettled?: SettleHook } = {},
): AsyncGenerator<WaitEventOut, WaitSummary, void> {
  const clock = ctx.clock;
  const attended = ctx.env.CLAUDE_CODE_SESSION_ATTENDED === '1';
  const startedMono = clock.monotonic();
  const foreground = o.foreground === true;
  const returnAt = selfReturnAt(ctx, foreground, startedMono);
  /** A foreground call's diagnosis never runs far past the return (the Bash tool kills it at its cap). */
  const diagnoseBy = foreground ? returnAt + FOREGROUND_TICK_MARGIN_MS : Number.POSITIVE_INFINITY;

  const globs = [...(o.check ?? [])].sort();
  const sameSelection = (check: readonly string[] = []) =>
    check.length === globs.length && check.every((g, i) => g === globs[i]);
  const includeRequired = globs.length > 0 && o.until === 'mergeable';
  const matchesCheck = (name: string, glob: string) => name === glob || matchesGlob(name, glob);
  // --until mergeable evaluates the full required set (04, final review): a required check outside the
  // --check filter still gates, else the wait settles without it and the gate spins at CI_PENDING.
  const consider = (c: { name: string; required?: boolean; source?: string }) =>
    globs.length === 0 ||
    globs.some((g) => matchesCheck(c.name, g)) ||
    (includeRequired && (c.required === true || c.source === 'required'));
  const cfg: MachineConfig = {
    until: o.until,
    throughApproval: o.throughApproval,
    ...WAIT_DEFAULTS,
    ...(globs.length > 0 ? { consider } : {}),
  };

  // Warnings: every one goes to diagnosisPath; the summary gets the first of each code, capped.
  const allWarnings: { code: string; message: string }[] = [];
  const shownCodes = new Set<string>();
  const warnedDeploymentRuns = new Set<string>();
  const warn = (w: { code: string; message: string }): void => {
    allWarnings.push(w);
    if (shownCodes.has(w.code) || shownCodes.size >= MAX_SUMMARY_WARNINGS) return;
    shownCodes.add(w.code);
    ctx.warn(
      w.message.length <= MAX_WARNING_CHARS ? w : { ...w, message: `${w.message.slice(0, MAX_WARNING_CHARS - 1)}…` },
    );
  };

  /** `branch:<name>@<short sha>` binds the full SHA (state keys and events carry 40 chars). */
  const fullSha = async (t: WaitTarget, resolved: ResolvedRepo): Promise<WaitTarget> => {
    if (t.kind !== 'branch' || t.sha === null || t.sha.length === 40) return t;
    try {
      const r = await ctx.gh.api({ path: `repos/{owner}/{repo}/commits/${t.sha}`, repo: resolved.repo }, CommitSchema, {
        notFound: 'REF_NOT_FOUND',
      });
      return r.notModified ? t : { ...t, sha: r.data.sha };
    } catch (e) {
      throw enrichNotFound(e, resolved, `Commit ${t.sha}`);
    }
  };

  const parsed = o.targets.map(parseWaitTarget);
  if (o.until === 'mergeable') {
    const other = o.targets.filter((_, i) => parsed[i]?.kind !== 'pr');
    if (other.length > 0) {
      throw new GhxError(
        'VALIDATION',
        `--until mergeable waits on PRs; ${other.join(', ')} ${other.length === 1 ? 'is not a PR' : 'are not PRs'}.`,
        {
          hint: 'Pass the PR (owner/repo#N), or use --until settled for a branch or run target.',
          details: {
            issues: [{ path: 'targets', code: 'invalid', message: 'branch and run targets have no mergeable state' }],
          },
        },
      );
    }
  }
  if (o.expectHead !== undefined && (parsed.length !== 1 || parsed[0]?.kind !== 'pr')) {
    throw new GhxError('VALIDATION', '--expect-head takes exactly one PR target.', {
      hint: 'Wait on one PR: ghx ci wait <pr> --expect-head <sha>. A branch target pins its commit as branch:<name>@<sha>.',
      details: {
        issues: [{ path: 'expectHead', code: 'invalid', message: 'needs exactly one PR target' }],
      },
    });
  }
  const runs: Run[] = [];
  let flagRepo: string | undefined;
  for (const given of parsed) {
    const resolved = await ctx.repo({ ref: targetRepo(given) });
    if (resolved.source === 'flag') flagRepo = repoSlug(resolved.repo);
    const repo = resolved.repo;
    const target = await fullSha(given, resolved);
    const key = targetKey(target);
    const label = targetLabel(target, repo);
    if (runs.some((r) => r.key === key && repoSlug(r.repo) === repoSlug(repo))) {
      throw new GhxError('VALIDATION', `Target ${label} is listed twice.`, {
        details: { issues: [{ path: 'targets', code: 'duplicate', message: `${label} is listed twice` }] },
      });
    }
    const loadedConfig = await ctx.config({ ref: repo });
    const ci = loadedConfig.config.ci;
    const ignore = target.kind === 'run' ? [] : ci.ignore;
    const store = await createWaitStore({
      artifacts: ctx.artifacts,
      repo,
      clock,
      onStale: ({ pid, reason, lease }) =>
        warn(
          lease
            ? {
                code: 'WAIT_TAKEN_OVER',
                message: `${label}: took over from a wait that ${reason === 'gone' ? 'is gone' : reason === 'old' ? 'stopped refreshing its lease' : 'left an unreadable lease'}${pid === null ? '' : ` (pid ${pid})`}.`,
              }
            : {
                code: 'WAIT_STATE_DISCARDED',
                message: `${label}: broke a ${reason === 'timeout' ? 'held' : 'stale'} wait-state lock${pid === null ? '' : ` (pid ${pid}${reason === 'gone' ? ' is gone' : ''})`}.`,
              },
        ),
    });
    // The latest binding's ETags make the first poll a 304 when nothing changed. Its state is not
    // resumed here: the first tick reads the current head, and bind() loads the state for that SHA.
    const latest = store.latest(key);
    const prior = latest ? store.load(boundKey(target, latest), latest) : ({ kind: 'miss' } as const);
    const seed = prior.kind === 'hit' ? prior.state.poller : undefined;
    runs.push({
      target,
      resolved,
      repo,
      key,
      label,
      policy: headPolicy(target, o.onHeadChange),
      store,
      // pr status's namespace: the merge gate (M6.6) then reuses this wait's baselines and ETA samples.
      cache: await repoCache({ artifacts: ctx.artifacts, repo, clock, ns: PR_CI_CACHE_NS }),
      ci,
      configSource: loadedConfig.source,
      ignore,
      configFingerprint: ciConfigFingerprint({ ...ci, ignore }),
      ignoredByConfig: false,
      poller: createPoller({
        gh: ctx.gh,
        repo,
        ignore,
        target:
          target.kind === 'pr'
            ? { kind: 'pr', number: target.number }
            : target.kind === 'run'
              ? { kind: 'run', runId: target.runId }
              : { kind: 'branch', branch: target.branch },
        now: () => clock.now(),
        ...(seed ? { initial: seed } : {}),
      }),
      st: null,
      resumed: false,
      started: false,
      bound: false,
      diagnoser: null,
      runs: {},
      last: null,
      lastDecision: null,
      summary: null,
      nextAt: clock.monotonic(),
      advanced: new Set(),
      rateLimited: false,
      failures: 0,
      waitStartedAt: clock.now(),
      restarts: 0,
      jobs: new Map(),
      pull: null,
      lease: null,
      following: null,
      expect:
        o.expectHead === undefined
          ? null
          : { sha: o.expectHead.toLowerCase(), explicit: true, since: clock.monotonic(), checked: new Set() },
      // Outside a checkout of the target repo there is no local-HEAD default to look for (localHeadDefault).
      defaultLooked:
        o.expectHead !== undefined ||
        !resolved.cwdRepo ||
        repoSlug(resolved.cwdRepo).toLowerCase() !== repoSlug(repo).toLowerCase(),
    });
  }

  const shape: CommandShape = { ...o, repo: flagRepo };
  /**
   * The identical command, with each bound unpinned branch target pinned to its bound SHA: re-running
   * `branch:<name>` after the branch moved would bind the new head and lose the commit being waited on.
   */
  const identical = (): string =>
    o.rerun ??
    identicalCommand({
      ...shape,
      targets: runs.map((r, i) =>
        r.target.kind === 'branch' && r.target.sha === null && r.st
          ? `branch:${r.target.branch}@${r.st.boundSha}`
          : (o.targets[i] as string),
      ),
    });
  const prRef = (r: Run) => (r.target.kind === 'pr' ? r.label : null);
  /** The target ci rerun takes: the PR, or `run:<id> -R owner/repo`; a branch has none (one per run). */
  const rerunRef = (r: Run) =>
    r.target.kind === 'pr' ? r.label : r.target.kind === 'run' ? targetArg(r.target, r.repo) : null;
  /** A PR whose no-checks is its merge conflict: GitHub runs no pull_request workflow until it is resolved. */
  const conflicted = (r: Run) => (r.target.kind === 'pr' && r.pull?.mergeable === 'CONFLICTING' ? r.pull : null);
  const active = () => runs.filter((r) => r.summary === null);
  const save = (r: Run) => {
    if (!r.st) return;
    r.st.savedAt = clock.now();
    r.st.poller = r.poller.state();
    // An unpinned branch's own index names its latest binding, so a re-run's first poll carries ETags.
    r.store.save(r.key, r.st, targetKey(r.target));
  };

  const notObserved = () => ({ state: 'pending' as const, phase: 'registering' as const, observed: false });

  const nextContext = (r: Run, headSha: string, reason: string | null) => ({
    prRef: prRef(r),
    rerunRef: rerunRef(r),
    conflictBase: conflicted(r)?.baseRef ?? null,
    headSha,
    identical: identical(),
    gatedRedRef: reason === 'red-while-gated' ? targetArg(r.target, r.repo, headSha) : undefined,
  });

  /** The result for one target in this process (terminal, or pending/interrupted for an unfinished one). */
  const summarise = (r: Run, outcome: Outcome, reason: string | null, d: Decision | null): TargetSummary => {
    const st = r.st as WaitState;
    const obs = r.last ?? { checks: [], ignored: [], expected: [], open: false };
    const s = summariseCi({ headSha: st.boundSha, checks: obs.checks, ignored: obs.ignored, expected: obs.expected });
    const red = obs.checks.filter(isRed);
    const rejected = reason === WORKFLOW_INVALID_REASON ? red.filter(isInvalidRunCheck) : [];
    const diags = red.flatMap((c) => {
      const j = c.jobId === null ? undefined : st.diagnoses[String(c.jobId)];
      return j ? [j] : [];
    });
    const flaky = diags.filter((j) => j.flake.candidate).map((j) => j.jobId);
    return {
      target: r.label,
      outcome,
      reason,
      headSha: st.boundSha,
      restarts: r.restarts,
      elapsedSec: Math.max(0, Math.round((clock.now() - r.waitStartedAt) / 1000)),
      ci: {
        // Before the first observation or while waiting for more jobs, only a known failure is decisive.
        state: r.last === null || (obs.open && s.state !== 'red') ? 'pending' : s.state,
        phase: openPhase(s.phase, obs.open, obs.checks),
        counts: s.counts,
        failing: red.map((c) => ({ name: c.name, workflow: c.workflow, jobId: c.jobId, runId: c.runId })),
        expectedMissing: s.expectedMissing.map((e) => e.name),
        observed: r.last !== null,
      },
      ...(obs.approvals?.length ? { approvals: obs.approvals.slice(0, 5) } : {}),
      ...(r.ignoredByConfig ? { ignoredByConfig: true as const } : {}),
      diagnosis:
        diags.length > 0
          ? { jobs: diags.slice(0, DIAGNOSIS_MAX_JOBS).map(compactDiagnosis), partial: st.diagnosis.partial }
          : null,
      stalled: d?.stalled ?? [],
      rerunCandidates: flaky,
      merge: null,
      next: nextFor({
        outcome,
        ...nextContext(r, st.boundSha, reason),
        settled: d?.settled ?? false,
        flaky: flaky.length > 0,
        workflowInvalid: invalidRunNext(rejected),
      }),
    };
  };

  /** A target whose every poll failed so far (rate limited, transient errors): nothing is known yet. */
  const unbound = (r: Run, outcome: Outcome, reason: string): TargetSummary => ({
    target: r.label,
    outcome,
    reason,
    headSha: r.target.kind === 'branch' ? r.target.sha : null,
    restarts: r.restarts,
    elapsedSec: Math.max(0, Math.round((clock.now() - r.waitStartedAt) / 1000)),
    ci: {
      ...notObserved(),
      counts: { pass: 0, fail: 0, pending: 0, skipped: 0, cancelled: 0, neutral: 0, ignored: 0 },
      failing: [],
      expectedMissing: [],
    },
    diagnosis: null,
    stalled: [],
    rerunCandidates: [],
    merge: null,
    next: [identical()],
  });

  const finish = (
    r: Run,
    outcome: Outcome,
    reason: string,
    d: Decision | null,
    gate?: Pick<TargetSummary, 'merge'> & { next?: string[] | undefined },
  ): void => {
    const st = r.st as WaitState;
    if ((outcome === 'red' || outcome === 'red-shared') && d) st.machine = markReported(st.machine, d.failing);
    if (reason === WORKFLOW_INVALID_REASON) {
      for (const c of (d?.failing ?? []).filter(isInvalidRunCheck)) warn(invalidRunWarning(c));
    }
    const s = summarise(r, outcome, reason, d);
    r.summary = gate ? { ...s, merge: gate.merge, next: gate.next ?? s.next } : s;
    st.terminal = {
      outcome,
      settled: d?.settled ?? false,
      summary: r.summary,
      until: o.until,
      check: globs,
      compareMain: o.compareMain,
    };
    save(r);
    // Saved, then released: a follower finds the answer before it could take the lease over.
    r.lease?.release();
    r.lease = null;
  };

  /** WAIT_CONFIG_CHANGED, once per target per process. */
  const configWarned = new Set<string>();
  function configChanged(r: Run, what: string): void {
    if (configWarned.has(r.label)) return;
    configWarned.add(r.label);
    warn({
      code: 'WAIT_CONFIG_CHANGED',
      message: `${r.label}: ${what} another ci.expected/ci.ignore than ${sourceLabel(r.configSource)}; re-deriving the expected checks from this one.`,
    });
  }

  /** A fresh binding: the expected set (required, config, baseline), read once and stored. */
  async function bind(r: Run, sha: string, t: TickResult): Promise<WaitState> {
    // An unpinned branch target's state lives under its pinned key, the target its `next` names.
    r.key = boundKey(r.target, sha);
    const loaded = r.store.load(r.key, sha);
    // After a no-checks answer the next step is `ci retrigger` on the same SHA: give its checks a full grace.
    const afterNoChecks = (m: MachineState): MachineState =>
      loaded.kind === 'hit' && loaded.state.terminal?.outcome === 'no-checks' ? { ...m, emptySince: null } : m;
    const first = !r.bound;
    r.bound = true;
    if (loaded.kind === 'hit') {
      r.resumed = true;
      if (first) {
        r.waitStartedAt = loaded.state.waitStartedAt;
        r.restarts = loaded.state.restarts;
      }
      const stored = loaded.state.configFingerprint;
      if (stored !== r.configFingerprint) {
        // Bound under another ci.expected / ci.ignore (another checkout, or an edit since), or saved before
        // the fingerprint was recorded (unknown): judge this run's config, as pr status and pr merge from
        // the same cwd do. Observations, ETags and diagnoses stay; a stored answer may no longer hold.
        if (stored !== undefined) configChanged(r, 'the saved wait state was derived from');
        const expected = await expectedDefs(r, sha, loaded.state.base);
        return {
          ...loaded.state,
          configFingerprint: r.configFingerprint,
          terminal: null,
          machine: { ...afterNoChecks(loaded.state.machine), expected, othersSettledAt: null },
        };
      }
      return { ...loaded.state, machine: afterNoChecks(loaded.state.machine) };
    }
    if (loaded.kind === 'discarded') {
      warn({
        code: 'WAIT_STATE_DISCARDED',
        message: `${r.label}: the saved wait state was unreadable (${loaded.reason}); starting fresh.`,
      });
    }
    r.resumed = false;
    const defaultBranch = t.pull?.defaultBranch ?? (await repoDefaultBranch(r));
    // A run's ETA samples come from its workflow on the default branch (a feature branch has few).
    const base =
      t.pull?.baseRef ??
      (r.target.kind === 'branch' ? r.target.branch : r.target.kind === 'run' ? defaultBranch : 'main');
    const expected = await expectedDefs(r, sha, base);
    return {
      v: 1,
      target: r.label,
      boundSha: sha,
      savedAt: clock.now(),
      settledAt: null,
      waitStartedAt: r.waitStartedAt,
      restarts: r.restarts,
      base,
      defaultBranch,
      configFingerprint: r.configFingerprint,
      machine: initialState({ target: r.label, boundSha: sha, boundAt: clock.now(), expected }),
      poller: r.poller.state(),
      baselines: {},
      etaWorkflows: [],
      timeouts: {},
      diagnoses: {},
      diagnosis: { spentMs: 0, partial: false },
      terminal: null,
    };
  }

  async function repoDefaultBranch(r: Run): Promise<string> {
    try {
      const res = await ctx.gh.api({ path: 'repos/{owner}/{repo}', repo: r.repo }, RepoInfoSchema, {
        notFound: 'REPO_NOT_FOUND',
      });
      return res.notModified ? 'main' : res.data.default_branch;
    } catch (e) {
      rethrowControlFlow(e);
      throw enrichNotFound(e, r.resolved, `Repository ${repoSlug(r.repo)}`);
    }
  }

  async function expectedDefs(r: Run, sha: string, base: string) {
    // A run is its own jobs: other workflows' required or baseline checks are not part of it.
    if (r.target.kind === 'run') return [];
    const degrade = (what: string, e: unknown) => {
      rethrowControlFlow(e);
      warn({
        code: 'EXPECTED_CHECKS_PARTIAL',
        message: `${r.label}: ${what} could not be read (${e instanceof Error ? e.message : String(e)}).`,
      });
    };
    let required: string[] = [];
    let baseHeadSha: string | null | undefined;
    // Required contexts (rules, branch protection) gate PRs; a branch push never runs PR-only checks (04).
    if (r.target.kind === 'pr') {
      try {
        const req = await fetchRequiredSources({ gh: ctx.gh, repo: r.repo, base, warn });
        required = requiredChecks(req.sources);
        baseHeadSha = req.baseHeadSha;
        // pr status's quiet read (no REST) shows required checks from this cached set.
        const { rules, branch } = req.sources;
        r.cache.set(
          requiredCacheKey(base),
          { rules: rules ? [...rules] : null, branch: branch ? [...branch] : null },
          REQUIRED_TTL_MS,
        );
      } catch (e) {
        degrade('required checks', e);
      }
    }
    const entries = r.ci.expected ?? [];
    let changed: string[] | null = null;
    if (r.target.kind === 'pr' && entries.some((e) => e.paths)) {
      try {
        changed = await fetchChangedFiles({ gh: ctx.gh, repo: r.repo, number: r.target.number });
      } catch (e) {
        degrade('changed files', e);
      }
    }
    let baseline = null;
    try {
      const previousHeads =
        r.target.kind === 'pr'
          ? previousHeadCandidates(await fetchPrCommits({ gh: ctx.gh, repo: r.repo, number: r.target.number }), sha)
          : [await fetchCommitParent({ gh: ctx.gh, repo: r.repo, sha })].filter((s): s is string => s !== null);
      baseline = await fetchBaseline({
        gh: ctx.gh,
        repo: r.repo,
        base,
        headSha: sha,
        previousHeads,
        ...(r.target.kind === 'pr' ? { number: r.target.number } : { previousOnly: true }),
        ...(baseHeadSha !== undefined ? { baseHeadSha } : {}),
        cache: r.cache,
      });
    } catch (e) {
      degrade('baseline checks', e);
    }
    return buildExpectedSet({
      required,
      config: configExpected(entries, changed),
      baseline,
      ignore: r.ignore,
    });
  }

  /** ETA samples for workflows not sampled yet (cached on disk for 24 h). */
  async function ensureEta(r: Run, st: WaitState, checks: readonly Check[]): Promise<void> {
    const byWf = new Map<number, string[]>();
    for (const c of checks) {
      const wf = c.runId === null ? null : (r.runs[String(c.runId)]?.workflowId ?? null);
      if (wf === null || st.etaWorkflows.includes(wf) || c.bucket !== 'pending') continue;
      byWf.set(wf, [...(byWf.get(wf) ?? []), c.name]);
    }
    for (const [workflowId, jobNames] of byWf) {
      // Marked sampled only once the read finished: an interrupt mid-fetch (which saves the state) must
      // leave the workflow to be sampled again, not marked sampled with no stats.
      try {
        Object.assign(
          st.baselines,
          await fetchEtaStats({ gh: ctx.gh, repo: r.repo, base: st.base, workflowId, jobNames, cache: r.cache }),
        );
      } catch (e) {
        rethrowControlFlow(e);
        warn({ code: 'ETA_UNAVAILABLE', message: `${r.label}: no ETA baseline for workflow ${workflowId}.` });
      }
      st.etaWorkflows.push(workflowId);
    }
  }

  /** Workflow timeouts for running checks with no baseline (the first-run stall rule), once per run. */
  async function ensureTimeouts(r: Run, st: WaitState, checks: readonly Check[]): Promise<void> {
    for (const c of checks) {
      if (c.bucket !== 'pending' || c.runId === null || st.baselines[c.name] || String(c.runId) in st.timeouts)
        continue;
      const path = r.runs[String(c.runId)]?.workflowPath;
      if (!path) continue;
      try {
        st.timeouts[String(c.runId)] = await fetchWorkflowTimeouts({
          gh: ctx.gh,
          repo: r.repo,
          path,
          ref: st.boundSha,
          cache: r.cache,
        });
      } catch (e) {
        rethrowControlFlow(e);
        st.timeouts[String(c.runId)] = null;
      }
    }
  }

  /** Stalls from the checks alone; a suspected one is confirmed against its run's jobs (runner, siblings). */
  async function stalls(r: Run, st: WaitState, checks: Check[], expected: ExpectedCheck[]): Promise<StalledCheck[]> {
    const input = {
      checks,
      jobs: [] as ActionsJob[],
      baselines: st.baselines,
      timeouts: st.timeouts,
      expected,
      now: clock.now(),
      config: stallConfig(r.ci.stall),
      ...(st.machine.firstSeen ? { firstSeen: st.machine.firstSeen } : {}),
    };
    const rough = detectStalls(input);
    const runIds = [
      ...new Set(
        rough.flatMap((s) =>
          s.state === 'missing' ? [] : checks.filter((c) => c.name === s.name).map((c) => c.runId),
        ),
      ),
    ].filter((id): id is number => id !== null);
    if (runIds.length === 0) return rough;
    const jobs: ActionsJob[] = [];
    for (const runId of runIds) {
      try {
        jobs.push(...(await listRunJobs({ gh: ctx.gh, repo: r.repo, runId })));
      } catch (e) {
        rethrowControlFlow(e);
      }
    }
    return detectStalls({ ...input, jobs });
  }

  function* approvalEvents(
    r: Run,
    st: WaitState,
    { approvals, confirmed, changed }: Awaited<ReturnType<typeof resolveApprovals>>,
    previousApprovals: PendingApproval[],
  ): Generator<Extract<WaitEvent, { type: 'approval' }>> {
    const current = Map.groupBy(approvals, (a) => a.runId);
    const previous = Map.groupBy(previousApprovals, (a) => a.runId);
    for (const [runId, entries] of new Map([...previous, ...current])) {
      const waiting = current.has(runId);
      if (waiting && !changed.has(runId) && previous.has(runId)) continue;
      const first = entries[0] as PendingApproval; // Map.groupBy only creates non-empty groups.
      yield {
        type: 'approval',
        target: r.label,
        headSha: st.boundSha,
        state: waiting ? 'waiting' : 'cleared',
        runId,
        environments: entries.flatMap((a) => (a.environment === null ? [] : [a.environment])),
        jobs: first.jobs,
        url: first.url,
        gate: first.gate,
        waitingSince: first.waitingSince,
        action: !o.throughApproval && confirmed.some((a) => a.runId === runId && isBlocking(a)) ? 'return' : 'through',
      };
    }
  }

  const diagnoserFor = (r: Run, st: WaitState) =>
    createDiagnoser({
      gh: ctx.gh,
      artifacts: ctx.artifacts,
      clock,
      repo: r.repo,
      headSha: st.boundSha,
      defaultBranch: st.defaultBranch,
      runs: r.runs,
      config: r.ci,
      compareMain: o.compareMain,
      warn,
    });

  async function* diagnoseNew(r: Run, st: WaitState, failures: readonly Check[]): AsyncGenerator<WaitEventOut> {
    if (!o.diagnose) return;
    for (const c of failures) {
      if (!isDiagnosable(c) || !needsDiagnosis(st, c)) continue;
      if (!st.diagnoses[String(c.jobId)] && Object.keys(st.diagnoses).length >= DIAGNOSIS_MAX_JOBS) return;
      const budget = DIAGNOSIS_BUDGET_MS - st.diagnosis.spentMs;
      if (budget <= 0) {
        st.diagnosis.partial = true;
        return;
      }
      // Out of foreground time: leave it undiagnosed (not partial), so the re-run diagnoses it in full.
      const left = Math.min(budget, diagnoseBy - clock.monotonic());
      if (left <= 0) return;
      r.diagnoser ??= diagnoserFor(r, st);
      const t0 = clock.monotonic();
      const job: FailingJob = await r.diagnoser.job(c, { budgetMs: left, signal: ctx.signal });
      const spent = clock.monotonic() - t0;
      st.diagnosis.spentMs += spent;
      if (spent >= left) st.diagnosis.partial = true;
      st.diagnoses[String(c.jobId)] = job;
      const uncompared = new Set(st.diagnosis.uncompared);
      if (o.compareMain) uncompared.delete(String(c.jobId));
      else uncompared.add(String(c.jobId));
      st.diagnosis.uncompared = [...uncompared];
      save(r);
      yield { type: 'diagnosis', target: r.label, headSha: st.boundSha, job: eventDiagnosis(job) };
    }
  }

  /**
   * The local-HEAD default for --expect-head: HEAD, when the cwd is a checkout of the target repo, on the
   * PR's head branch, and HEAD is its upstream (pushed). Anything unknown: no default.
   */
  async function localHeadDefault(r: Run, headRef: PullInfo['headRef']): Promise<string | null> {
    try {
      const cwdRepo = r.resolved.cwdRepo;
      if (!cwdRepo || repoSlug(cwdRepo).toLowerCase() !== repoSlug(r.repo).toLowerCase() || !headRef) return null;
      const branch = await ctx.git.currentBranch();
      if (branch !== headRef) return null;
      const local = await ctx.git.revParse('HEAD');
      const upstream = (await ctx.git.revParse('@{u}')) ?? (await ctx.git.revParse(`refs/remotes/origin/${branch}`));
      return local !== undefined && local === upstream ? local.toLowerCase() : null;
    } catch (e) {
      rethrowControlFlow(e);
      return null;
    }
  }

  /**
   * Before binding a PR: has its head reached the expected SHA, or moved past it (the SHA is among the PR's
   * commits)? false: not yet; keep re-reading the PR (or give up: an explicit expectation ends superseded,
   * the default warns and binds the head as it is). Under exactHead only the head itself counts, and the
   * default ends superseded too.
   */
  async function expectedHeadReached(r: Run, res: TickResult): Promise<boolean> {
    const pull = res.pull;
    if (pull?.state !== 'OPEN') return true;
    if (!r.defaultLooked) {
      r.defaultLooked = true;
      const sha = await localHeadDefault(r, pull.headRef);
      if (sha !== null) r.expect = { sha, explicit: false, since: clock.monotonic(), checked: new Set() };
    }
    const x = r.expect;
    const head = pull.headSha.toLowerCase();
    if (x === null || head.startsWith(x.sha)) {
      r.expect = null;
      return true;
    }
    // pr land: a commits list can show a force-pushed SHA before the PR's head does, so it is no evidence.
    if (!o.exactHead && !x.checked.has(head)) {
      let commits: string[] = [];
      try {
        commits = (await fetchPrCommits({ gh: ctx.gh, repo: r.repo, number: pull.number })).map((c) => c.toLowerCase());
      } catch (e) {
        rethrowControlFlow(e);
      }
      if (commits.some((c) => c.startsWith(x.sha))) {
        warn({
          code: 'EXPECT_HEAD_PASSED',
          message: `${r.label}: the head moved past ${x.sha.slice(0, 7)} to ${head.slice(0, 7)}; waiting on ${head.slice(0, 7)}.`,
        });
        r.expect = null;
        return true;
      }
      x.checked.add(head);
    }
    const waited = clock.monotonic() - x.since;
    if (waited < (x.explicit ? EXPECT_HEAD_WAIT_MS : EXPECT_HEAD_DEFAULT_WAIT_MS)) {
      r.nextAt = clock.monotonic() + (attended ? EXPECT_HEAD_POLL_MS : Math.max(EXPECT_HEAD_POLL_MS, 30_000));
      return false;
    }
    r.expect = null;
    if (!x.explicit && !o.exactHead) {
      warn({
        code: 'EXPECT_HEAD_DEFAULT_SKIPPED',
        message:
          `${r.label}: the PR head is still ${head.slice(0, 7)}, not the local HEAD ${x.sha.slice(0, 7)} ` +
          `(pushed ${Math.round(waited / 1000)} s ago or more); waiting on ${head.slice(0, 7)}. Pass --expect-head to insist.`,
      });
      return true;
    }
    r.summary = {
      ...unbound(r, 'superseded', 'expect-head-not-seen'),
      headSha: pull.headSha,
      next: [`ghx pr status ${r.label}`],
    };
    const after = `after ${Math.round(waited / 60_000)} min`;
    warn({
      code: 'EXPECT_HEAD_NOT_SEEN',
      message: o.exactHead
        ? x.explicit
          ? `${r.label}: its head is ${head.slice(0, 7)}, and ${x.sha.slice(0, 7)} never became the head ${after}. ` +
            `Was it pushed to the PR's branch, or replaced by a later push? Check: ghx pr status ${r.label}.`
          : // A stale checkout: someone else pushed on top. Name the way forward.
            `${r.label}: its head is ${head.slice(0, 7)}, and ${x.sha.slice(0, 7)} (the local HEAD) never became ` +
            `the head ${after}. Check: ghx pr status ${r.label}. To land ${head.slice(0, 7)}, pass --expect-head ` +
            `${head.slice(0, 7)} (or pull it and re-run).`
        : `${r.label}: its head is ${head.slice(0, 7)}, and ${x.sha.slice(0, 7)} is neither the head nor among its ` +
          `commits ${after}. Was it pushed to the PR's branch? Check: ghx pr status ${r.label}.`,
    });
    return false;
  }

  /** One tick for one target. */
  async function* tick(r: Run): AsyncGenerator<WaitEventOut> {
    try {
      yield* pollTarget(r);
    } catch (e) {
      if (e instanceof GhFailure && e.failure.code === 'GH_RATE_LIMITED') {
        const b = ctx.gh.rateBudget(e.failure.resource);
        const until = Math.max(clock.now() + Math.max(60_000, e.failure.retryAfterMs ?? 0), b?.resetAt ?? 0);
        r.nextAt = clock.monotonic() + (until - clock.now());
        yield {
          type: 'rate-limit',
          target: r.label,
          remaining: 0,
          resetAt: new Date(until).toISOString(),
          intervalSec: Math.round((until - clock.now()) / 1000),
        };
        return;
      }
      throw e;
    }
  }

  async function* pollTarget(r: Run): AsyncGenerator<WaitEventOut> {
    const pinned = r.target.kind === 'branch' ? r.target.sha : null;
    let res: TickResult;
    try {
      res = await r.poller.tick({ sha: r.st?.boundSha ?? pinned, required: requiredSet(r) });
      r.failures = 0;
    } catch (e) {
      rethrowControlFlow(e);
      if (e instanceof GhFailure && e.failure.code === 'GH_RATE_LIMITED') throw e;
      const transient =
        e instanceof TickFailed || (e instanceof GhFailure && r.st !== null && !isGhxError(e, 'PR_NOT_FOUND'));
      if (!transient || ++r.failures >= MAX_TICK_FAILURES) {
        throw enrichNotFound(e instanceof TickFailed ? e.cause : e, r.resolved, r.label);
      }
      r.nextAt = clock.monotonic() + 30_000;
      return;
    }

    const head = res.headSha;
    if (res.pull) r.pull = res.pull;
    if (r.st) delete r.st.liveApproval;
    if (r.st === null && r.target.kind === 'pr' && !(await expectedHeadReached(r, res))) return;
    if (r.st === null) {
      r.st = await bind(r, res.sha, res);
      delete r.st.liveApproval;
      res = { ...res, nodes: markRequired(res.nodes, requiredSet(r)) };
      if (r.resumed && res.notModified && r.st.terminal && honoured(r.st.terminal)) {
        // Nothing changed since the stored answer (every read a 304): return it as it was.
        r.summary = r.st.terminal.summary;
        return;
      }
    } else if (r.target.kind === 'pr' && head !== null && head !== r.st.boundSha) {
      if (r.policy === 'restart') {
        yield { type: 'head-changed', target: r.label, from: r.st.boundSha, to: head, action: 'restart' };
        save(r);
        r.restarts++;
        r.st = null;
        r.started = false;
        r.diagnoser = null;
        r.last = null;
        r.nextAt = clock.monotonic();
        return;
      }
      if (r.policy === 'stop') {
        yield { type: 'head-changed', target: r.label, from: r.st.boundSha, to: head, action: 'stop' };
        finish(r, 'superseded', 'head-moved', null);
        return;
      }
    }
    const st = r.st;
    // Only a replay above retains the saved answer. Followers need this leader's current observation.
    st.terminal = null;
    if (head !== null && head !== st.boundSha && !r.advanced.has(head) && r.policy === 'stay') {
      r.advanced.add(head);
      yield { type: 'branch-advanced', target: r.label, boundSha: st.boundSha, branchHead: head };
    }

    const norm = normaliseRollup(res.nodes, { repo: r.repo, headSha: st.boundSha, ignore: r.ignore });
    Object.assign(r.runs, norm.runs);
    // A rejected workflow run counts whatever --check selects: the checks it would have run never come.
    const checks = norm.checks.filter((c) => consider(c) || isInvalidRunCheck(c));
    // The latest jobs listing can lag a rerun. Each selector must match a job from this attempt.
    const run = res.run;
    const groups = waitingGroups(
      checks.filter((c) => !run || c.attempt === null || c.attempt === run.attempt),
      globs.length ? {} : { waitingRuns: res.waitingRuns, runStatus: run },
    );
    if (r.target.kind === 'run') r.ignoredByConfig = checks.some((c) => ignoreRuleFor(c, r.ci.ignore) !== undefined);
    const ignored = norm.ignored;
    if (res.pull && res.pull.state !== 'OPEN') {
      r.last = { checks, ignored, expected: r.last?.expected ?? [], open: false };
      finish(r, 'closed', res.pull.state === 'MERGED' ? 'merged' : 'closed', null);
      return;
    }

    const now = clock.now();
    const previousApprovals = r.last?.approvals ?? [];
    const deployments = await resolveApprovals({
      gh: ctx.gh,
      repo: r.repo,
      groups,
      cache: st.approvals ?? {},
      now,
      firstSeen: (c) => st.machine.firstSeen?.[checkKey(c)],
    });
    st.approvals = deployments.cache;
    for (const [runId, reason] of deployments.errors) {
      const key = `${r.repo.host}/${repoSlug(r.repo)}/${runId}`;
      if (warnedDeploymentRuns.has(key)) continue;
      warnedDeploymentRuns.add(key);
      warn({ code: 'APPROVAL_DETAILS_UNAVAILABLE', message: `Run ${runId}: ${reason}` });
    }
    const open =
      deployments.open ||
      (run != null &&
        run.status !== 'completed' &&
        (globs.length === 0 ||
          globs.some((g) => !checks.some((c) => c.attempt === run.attempt && matchesCheck(c.name, g)))));

    await ensureEta(r, st, checks);
    const estimate = computeEta(
      checks.filter((c) => c.bucket === 'pending'),
      st.baselines,
      now,
    );
    const ob = observe(st.machine, { checks, ignored, eta: estimate.eta, now, open }, cfg);
    st.machine = ob.state;
    st.settledAt = deployments.open ? null : settledAt(checks);
    r.last = { checks, ignored, expected: ob.expected, open, approvals: deployments.approvals };
    if (!r.started) {
      r.started = true;
      yield {
        type: 'start',
        target: r.label,
        headSha: st.boundSha,
        until: o.until,
        phase: ob.phase,
        counts: summariseCi({ headSha: st.boundSha, checks, ignored }).counts,
        expected: ob.expected,
        eta: estimate.eta,
        config: describeSource(r.configSource) as ConfigSourceInfo,
      };
    }
    yield* ob.events;
    // Failures seen before (a resumed state) whose diagnosis was cut off are retried here too.
    const undiagnosed = checks.filter((c) => isRed(c) && c.jobId !== null && needsDiagnosis(st, c));
    yield* diagnoseNew(r, st, [...ob.newFailures, ...undiagnosed.filter((c) => !ob.newFailures.includes(c))]);

    await ensureTimeouts(r, st, checks);
    const stalled = await stalls(r, st, checks, ob.expected);
    const diagnosis = (c: Check) => (c.jobId === null ? undefined : st.diagnoses[String(c.jobId)]);
    yield* approvalEvents(r, st, deployments, previousApprovals);
    const d = decide(
      st.machine,
      { checks, ignored, now: clock.now(), open },
      { cfg, diagnosis, stalled, approvals: deployments.confirmed },
    );
    r.lastDecision = d;
    const blocking = deployments.confirmed.find(isBlocking);
    if (
      o.throughApproval &&
      blocking &&
      r.lease &&
      (!d || d.outcome === 'stalled' || d.reason === 'first-failure') &&
      (!res.pull || res.pull.headSha === st.boundSha)
    ) {
      // Followers can stop on this observation even when this poll also ends the leader's wait.
      const failing = checks.filter(isRed);
      const uncompared = failing.filter((c) => {
        if (!isDiagnosable(c)) return false;
        const job = diagnosis(c);
        return !job || job.sameOnMain.verdict === 'not-compared';
      });
      st.liveApproval = {
        lease: r.lease.nonce,
        headRef: res.pull?.headRef ?? null,
        check: globs,
        includeRequired,
        ...(failing.length
          ? { red: { outcome: redOutcome(failing, diagnosis), failureKeys: failing.map(failureKey), uncompared } }
          : {}),
        summary: summarise(r, 'pending', blockingReason(blocking), null),
      };
    }

    // The gate's settled clock counts only while CI stays settled: a tick that does not reach the gate (a
    // ci rerun in progress, new checks registering) restarts it, here and on disk.
    if (!d?.gate) st.gateSettledSince = null;
    if (d) {
      if (d.gate) {
        const gated = hooks.onSettled
          ? await hooks.onSettled({
              target: r.target,
              repo: r.repo,
              headSha: st.boundSha,
              ciOutcome: d.outcome,
              checks,
              agedOut: st.machine.agedOut,
              expected: st.machine.expected,
              gateSettledSince: st.gateSettledSince ?? null,
              setGateSettledSince: (at) => {
                st.gateSettledSince = at;
              },
              warn,
            })
          : { outcome: d.outcome, reason: d.reason, merge: null };
        if (gated) {
          const dd = 'stalled' in gated && gated.stalled ? { ...d, settled: false, stalled: gated.stalled } : d;
          finish(r, gated.outcome, gated.reason ?? d.reason, dd, gated.merge ? gated : undefined);
          return;
        }
      } else {
        const conflict = d.outcome === 'no-checks' ? conflicted(r) : null;
        if (conflict) {
          warn({
            code: 'MERGE_CONFLICT',
            message:
              `${r.label} conflicts with ${conflict.baseRef}, and GitHub runs no pull_request workflows on a ` +
              `conflicting PR. Merge or rebase ${conflict.baseRef} into the head branch, resolve the conflicts and ` +
              `push; then wait again: ${identical()}.`,
          });
        }
        finish(r, d.outcome, conflict ? 'merge-conflict' : d.reason, d);
        return;
      }
    }
    save(r);
    const iv = pollInterval({
      phase: ob.phase,
      estimate,
      attended,
      budget: res.budget,
      now: clock.now(),
      random: ctx.random,
    });
    r.nextAt = clock.monotonic() + iv.ms;
    if (iv.rateLimited && !r.rateLimited && res.budget) {
      yield {
        type: 'rate-limit',
        target: r.label,
        remaining: res.budget.remaining,
        resetAt: new Date(res.budget.resetAt).toISOString(),
        intervalSec: Math.round(iv.ms / 1000),
      };
    }
    r.rateLimited = iv.rateLimited;
  }

  /**
   * A stored terminal answers the identical question only when CI had settled (an early red continues to
   * the next failure), --until and --check match, it compared with main if this run does, and, for mergeable, the PR was ready: a merge-blocked
   * red can clear without a new commit (an approval), so it is re-gated.
   */
  function honoured(t: NonNullable<WaitState['terminal']>): boolean {
    if (!t.settled || !sameSelection(t.check)) return false;
    // red vs red-shared depends on the comparison with main: an answer stored without it (or by a run
    // that did not record it) does not stand for a comparing run. A compared answer stands for either.
    if (o.compareMain && t.compareMain !== true) return false;
    if (o.until !== 'mergeable') return t.until !== 'mergeable';
    return t.until === 'mergeable' && t.summary.merge?.ready === true;
  }

  /** No diagnosis yet, or one made under --no-compare-main while this run compares with main. */
  function needsDiagnosis(st: WaitState, c: Check): boolean {
    const id = String(c.jobId);
    return !st.diagnoses[id] || (o.compareMain && (st.diagnosis.uncompared ?? []).includes(id));
  }

  /** Required names for REST check runs (which carry no isRequired). */
  function requiredSet(r: Run): Set<string> {
    return new Set((r.st?.machine.expected ?? []).filter((e) => e.source === 'required').map((e) => e.name));
  }

  const writeDiagnosisFile = async (results: TargetSummary[], force: boolean): Promise<string | null> => {
    const diagnoses = runs.flatMap((r) =>
      Object.values(r.st?.diagnoses ?? {}).map((job) => ({ target: r.label, job })),
    );
    if (diagnoses.length === 0 && !force) return null;
    const first = runs[0] as Run;
    const name =
      runs.length === 1
        ? `${first.key}-${(first.st?.boundSha ?? 'unbound').slice(0, 7)}.json`
        : `multi-${createHash('sha256')
            .update(runs.map((r) => `${repoSlug(r.repo)}:${r.key}`).join('\n'))
            .digest('hex')
            .slice(0, 12)}.json`;
    const ref = await ctx.artifacts.write({
      kind: 'ci-wait',
      name,
      content: `${JSON.stringify({ results, diagnoses, warnings: allWarnings }, null, 2)}\n`,
      repo: first.repo,
    });
    return ref.path;
  };

  /** The lease's promise: back by this target's next tick, plus the grace. */
  const leaseUntil = (r: Run) => clock.now() + Math.max(0, r.nextAt - clock.monotonic()) + LEASE_GRACE_MS;

  /** Lead the target (take its lease), or follow the wait that holds it. */
  const leadOrFollow = (r: Run): void => {
    const got = r.store.lease(targetKey(r.target), leaseUntil(r));
    if (!('holder' in got)) {
      r.lease = got;
      return;
    }
    r.following = { since: clock.now(), pid: got.holder.pid, nonce: got.holder.nonce };
    r.nextAt = clock.monotonic() + FOLLOW_POLL_MS;
    warn({
      code: 'WAIT_ATTACHED',
      message:
        `${r.label}: another ghx ci wait (pid ${got.holder.pid}) is already polling it on this machine; ` +
        'following it instead of polling. Its answer, when it answers this question, is returned here.',
    });
  };

  /**
   * A terminal another wait stored answers this one's question: the same --until (or a settled answer for
   * first-failure), --check and main comparison, the expected head (exactHead: a known one), and not a
   * superseded stop this wait would have restarted.
   */
  const answers = (r: Run, t: NonNullable<WaitState['terminal']>): boolean => {
    if (o.throughApproval && (t.outcome === 'awaiting-approval' || t.summary.reason === 'red-while-gated'))
      return false;
    if (!sameSelection(t.check)) return false;
    if (o.compareMain && t.compareMain !== true) return false;
    if (
      t.until !== o.until &&
      !(o.until === 'first-failure' && t.until === 'settled' && t.summary.reason !== 'red-while-gated')
    )
      return false;
    if (o.expectHead !== undefined && !t.summary.headSha?.toLowerCase().startsWith(o.expectHead.toLowerCase()))
      return false;
    // exactHead without --expect-head, in a checkout of the target repo: a follower has not read the PR, so
    // it does not know yet whether the local HEAD is the head it must land. It adopts nothing; once the
    // leader is gone it leads, resolves the default and binds (resuming the leader's saved state when that
    // is the same head). Outside such a checkout there is no default (defaultLooked from the start).
    if (o.exactHead && !r.defaultLooked) return false;
    return t.outcome !== 'superseded' || r.policy === 'stop';
  };

  /** A live approval is saved after diagnosis. A leader that skipped comparison or ran out of
   * budget cannot finish it on the next poll. Give the missing jobs the follower’s own budget. */
  async function liveRedVerdict(
    r: Run,
    st: WaitState,
    { red, summary }: NonNullable<WaitState['liveApproval']>,
  ): Promise<'red' | 'red-shared' | undefined> {
    if (!red || !o.diagnose || !o.compareMain) return red?.outcome;
    if (!red.uncompared) {
      // Older observations have no checks to retry. Follow until a judged observation or takeover.
      const unknown = summary.ci.failing.some((c) => {
        const job = st.diagnoses[String(c.jobId)];
        return c.jobId !== null && c.runId !== null && (!job || job.sameOnMain.verdict === 'not-compared');
      });
      return unknown ? undefined : red.outcome;
    }
    if (!red.uncompared.length) return red.outcome;
    const { jobs, partial } = await diagnoserFor(r, st).diagnose(red.uncompared, {
      budgetMs: Math.min(DIAGNOSIS_BUDGET_MS, Math.max(0, diagnoseBy - clock.monotonic())),
      signal: ctx.signal,
    });
    for (const job of jobs) st.diagnoses[String(job.jobId)] = job;
    const failing = summary.ci.failing;
    const diagnoses = failing.flatMap((c) => st.diagnoses[String(c.jobId)] ?? []);
    summary.diagnosis = { jobs: diagnoses.slice(0, DIAGNOSIS_MAX_JOBS).map(compactDiagnosis), partial };
    summary.rerunCandidates = diagnoses.filter((job) => job.flake.candidate).map((job) => job.jobId);
    return redOutcome(failing, (c) => st.diagnoses[String(c.jobId)]);
  }

  /** Adopt the answer the leader saved since this wait began following, if it answers this question. */
  const adopt = async (r: Run, follower: NonNullable<Run['following']>): Promise<boolean> => {
    const key = targetKey(r.target);
    const sha = r.store.latest(key);
    if (sha === undefined) return false;
    const loaded = r.store.load(boundKey(r.target, sha), sha);
    if (loaded.kind !== 'hit') return false;
    const { terminal, liveApproval, configFingerprint, boundSha, savedAt } = loaded.state;
    if (
      !o.throughApproval &&
      liveApproval?.lease === follower.nonce &&
      configFingerprint === r.configFingerprint &&
      sameSelection(liveApproval.check) &&
      liveApproval.includeRequired === includeRequired
    ) {
      const expected = o.expectHead ?? (r.defaultLooked ? null : await localHeadDefault(r, liveApproval.headRef));
      if (!expected || boundSha.startsWith(expected.toLowerCase())) {
        const { red, summary } = liveApproval;
        let outcome: Outcome = 'awaiting-approval';
        let reason = summary.reason;
        if (red?.outcome === 'red') {
          const firstFailure = o.until === 'first-failure';
          // finish() already marked a simultaneous first-failure terminal as reported for its leader.
          const reportedByLeader = terminal?.summary.reason === 'first-failure' && savedAt >= follower.since;
          if (
            !firstFailure ||
            reportedByLeader ||
            red.failureKeys.some((key) => !loaded.state.machine.reported.includes(key))
          ) {
            const verdict = await liveRedVerdict(r, loaded.state, liveApproval);
            if (verdict === undefined) return false;
            if (verdict === 'red') {
              outcome = 'red';
              reason = firstFailure ? 'first-failure' : 'red-while-gated';
              r.store.reportFailures(boundKey(r.target, sha), sha, red.failureKeys);
            }
          }
        }
        r.st = loaded.state;
        r.summary = {
          ...summary,
          outcome,
          reason,
          next: nextFor({
            ...nextContext(r, boundSha, reason),
            outcome,
            settled: false,
            flaky: summary.rerunCandidates.length > 0,
          }),
        };
      }
    }
    if (r.summary === null) {
      if (!terminal || savedAt < follower.since || !answers(r, terminal)) return false;
      if (configFingerprint !== r.configFingerprint) {
        configChanged(r, 'the wait it follows judged');
        return false;
      }
      r.st = loaded.state;
      r.summary = terminal.summary;
    }
    r.following = null;
    return true;
  };

  /** One look for a follower: the leader's answer, else the lease once the leader is gone. */
  const follow = async (r: Run): Promise<void> => {
    const follower = r.following as NonNullable<Run['following']>;
    if (await adopt(r, follower)) return;
    const got = r.store.lease(targetKey(r.target), clock.now() + LEASE_GRACE_MS);
    if ('holder' in got) {
      follower.pid = got.holder.pid;
      follower.nonce = got.holder.nonce;
      r.nextAt = clock.monotonic() + FOLLOW_POLL_MS;
      return;
    }
    // The leader saved an answer and exited between the two looks.
    if (await adopt(r, follower)) {
      got.release();
      return;
    }
    r.lease = got;
    r.following = null;
    r.nextAt = clock.monotonic();
  };

  const result = async (interruptedBy?: string): Promise<WaitSummary> => {
    // --any returned because another target finished, not because this session self-returned.
    const anySatisfied = o.any && runs.some((r) => r.summary !== null);
    for (const r of runs) {
      if (r.summary !== null) continue;
      const outcome: Outcome = interruptedBy ? 'interrupted' : 'pending';
      const reason = interruptedBy
        ? `signal ${interruptedBy}`
        : anySatisfied
          ? 'any-satisfied'
          : foreground
            ? 'foreground-self-return'
            : 'unattended-self-return';
      if (r.st) {
        r.summary = summarise(r, outcome, reason, r.lastDecision);
        save(r);
      } else {
        const why = r.following ? `following pid ${r.following.pid}` : 'no SHA bound yet';
        r.summary = unbound(r, outcome, `${reason}; ${why}`);
      }
    }
    const results = runs.map((r) => r.summary as TargetSummary);
    if (foreground && !interruptedBy && !anySatisfied && results.some((x) => x.outcome === 'pending')) {
      warn({
        code: 'WAIT_FOREGROUND_RETURN',
        message:
          `Returned before the Bash tool's 10-minute cap; CI is still running. Re-run the identical command ` +
          `in the foreground (next[0]) to resume from the saved state: ${identical()}`,
      });
    }
    const done = o.any ? results.filter((x) => x.outcome !== 'pending') : results;
    const agg = interruptedBy
      ? { outcome: 'interrupted' as const, exitCode: exitForSignal(interruptedBy) }
      : aggregate(done.length > 0 ? done : results);
    // Fixed at 16 KB: the command ignores --max-bytes and GHX_MAX_BYTES (spec maxBytes 'fixed'), never spills.
    const maxBytes = DEFAULT_MAX_BYTES - WARNINGS_RESERVE_BYTES;
    const eventsPath = await ctx.events.path();
    const build = (diagnosisPath: string | null) => (lvl: number) => ({
      outcome: agg.outcome,
      exitCode: agg.exitCode,
      results: results.map((t) => compactTarget(t, lvl)),
      diagnosisPath,
      eventsPath,
      resumed: runs.some((r) => r.resumed),
    });
    const path = await writeDiagnosisFile(results, false);
    // Under --fields/--brief the bound is on the projected summary, so unselected detail costs nothing.
    const fitted = fitDocument(build(path), maxBytes, ctx.project);
    if (fitted.level === 0 || path !== null) return fitted.doc;
    // Compaction cut detail and nothing was written yet: keep the full form on disk.
    return fitDocument(build(await writeDiagnosisFile(results, true)), maxBytes, ctx.project).doc;
  };

  for (const r of runs) leadOrFollow(r);
  try {
    for (;;) {
      for (const r of active()) {
        if (r.nextAt > clock.monotonic()) continue;
        if (r.following) {
          await follow(r);
          if (r.following || r.summary !== null) continue;
        }
        yield* tick(r);
        // A re-bind wants an immediate tick on the new head.
        while (r.summary === null && r.st === null && r.nextAt <= clock.monotonic()) yield* tick(r);
      }
      const open = active();
      if (open.length === 0 || (o.any && open.length < runs.length)) break;
      if (clock.monotonic() >= returnAt) break;
      const wake = Math.min(returnAt, ...open.map((r) => r.nextAt));
      for (const r of open) if (r.lease && !r.lease.refresh(leaseUntil(r))) r.lease = null;
      await clock.sleep(Math.max(0, wake - clock.monotonic()), ctx.signal);
    }
    return await result();
  } catch (e) {
    if (e instanceof DryRunHalt) throw e;
    // Interrupted before any target bound: the plain INTERRUPTED error (nothing to summarise).
    if (!isAbort(e) || runs.every((r) => !r.bound)) throw e;
    const details = (e as GhxError).details as { signal?: string } | null | undefined;
    return await result(isGhxError(e, 'INTERRUPTED') ? (details?.signal ?? 'SIGTERM') : 'SIGTERM');
  } finally {
    // After result() saved the state: a follower takes over from where this wait stopped.
    for (const r of runs) r.lease?.release();
  }
}

/** REST check runs carry no isRequired: mark the expected set's required names (after a fresh bind). */
function markRequired(nodes: TickResult['nodes'], required: ReadonlySet<string>): TickResult['nodes'] {
  if (required.size === 0) return nodes;
  return nodes.map((n) =>
    n.__typename === 'CheckRun' && !n.isRequired && required.has(n.name) ? { ...n, isRequired: true } : n,
  );
}

const RepoInfoSchema = z.object({ default_branch: z.string() });
const CommitSchema = z.object({ sha: z.string() });

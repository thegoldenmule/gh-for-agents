// The shared CI-summary composition (04; 02 §4.3 steps 6–7), called by pr status, pr merge and ci wait
// --until mergeable so merge.ready has one set of inputs.
// - The expected set is derived as ci wait derives it: required sources (cached, else read and cached),
//   config and baseline, read via ci wait's helpers and cached under PR_CI_CACHE_NS. `config` is this
//   process's (the cwd working tree when it is the target's checkout), so two checkouts can disagree.
//   The merge gate of ci wait --until mergeable therefore passes `expectedDefs`, the set the wait bound,
//   and judges exactly that (04, one check set); pr status and pr merge derive their own.
// - Baselines age to `absent` as in ci wait's machine (02 §11.3): only once everything else settled
//   EXPECT_GRACE_MS ago, unless the caller passes `agedOut`. Quiet (that case, cache warm): no REST call,
//   no baseline read, `eta: null`.
// - Shared-with-main: ≤5 failing Actions checks, no flake signals (02 §14.5); uncompared stays null.
import { z } from 'zod';
import { type JsonCache, repoCache } from '../ci/cache.ts';
import type { IgnoreRule } from '../ci/checks.ts';
import { createMainComparer } from '../ci/compare-main.ts';
import {
  comparisonFacts,
  DIAGNOSIS_LOG_TIMEOUT_MS,
  DIAGNOSIS_MAX_JOBS,
  diagnosisOrder,
  isDiagnosable,
} from '../ci/diagnose.ts';
import { countWorkflows } from '../ci/github.ts';
import { isInvalidRunCheck } from '../ci/invalid-runs.ts';
import { findSuspicious } from '../ci/key-steps.ts';
import { analyzeJob } from '../ci/logs/analyze.ts';
import { type CiSnapshot, snapshotSummary } from '../ci/snapshot.ts';
import { isRed } from '../ci/summary.ts';
import { type BaselineStats, computeEta } from '../ci/wait/eta.ts';
import {
  addRequired,
  buildExpectedSet,
  type ConfigExpectedEntry,
  configExpected,
  type ExpectedDef,
  expectedState,
  previousHeadCandidates,
  type RequiredSources,
  requiredChecks,
  satisfies,
  withoutIgnoredBaselines,
} from '../ci/wait/expected.ts';
import {
  fetchBaseline,
  fetchChangedFiles,
  fetchEtaStats,
  fetchPrCommits,
  fetchRequiredSources,
} from '../ci/wait/fetch.ts';
import type { ArtifactStore } from '../core/artifacts.ts';
import type { Clock } from '../core/clock.ts';
import { rethrowControlFlow } from '../core/control-flow.ts';
import type { Gh } from '../gh/index.ts';
import type { RepoRef } from '../gh/types.ts';
import type { CiFacts } from '../policy/merge.ts';
import type { Check, CiSummary, ExpectedCheck, SameOnMain } from '../schemas/ci.ts';
import type { Warning } from '../schemas/common.ts';

/** The repoCache namespace for the required sources, baselines and ETA samples read here. */
export const PR_CI_CACHE_NS = 'ci-expected';
/** How long the required-check sources of a base branch are reused. */
export const REQUIRED_TTL_MS = 60 * 60_000;
/** The PR_CI_CACHE_NS key of a base branch's required-check sources (ci wait writes it too). */
export const requiredCacheKey = (base: string): string => `required:${base}`;
/** 02 §11.4's diagnosis budget also bounds the comparison pass. */
export const COMPARE_BUDGET_MS = 60_000;
/** 02 §11.3 `--expect-grace`: a missing baseline check ages to `absent` this long after the rest settled. */
export const EXPECT_GRACE_MS = 90_000;

/** The ci.* keys read here (GhxConfig['ci'] satisfies it). */
export interface CiSummaryConfig {
  ignore: readonly IgnoreRule[];
  expected?: readonly ConfigExpectedEntry[] | undefined;
  keySteps?: readonly string[] | undefined;
  logPatterns?: readonly string[] | undefined;
}

export interface CiSummaryOptions {
  gh: Gh;
  artifacts: ArtifactStore;
  clock: Clock;
  repo: RepoRef;
  /** owner/repo#N, for `next`. */
  ref: string;
  number: number;
  /** The PR base branch (expected set and ETA baselines are per base). */
  base: string;
  /** PrSnapshot.ci. */
  ci: CiSnapshot;
  config: CiSummaryConfig;
  /** false: no shared-with-main pass (`--no-compare-main`); failing checks keep sameOnMain null. */
  compareMain?: boolean;
  /** The comparison budget (default COMPARE_BUDGET_MS); pass less near a deadline. */
  compareBudgetMs?: number;
  /** Baseline names a stateful caller (ci wait) has aged out itself; replaces the grace rule. */
  agedOut?: readonly string[];
  /**
   * The expected definitions a stateful caller (ci wait) bound: used as is instead of re-deriving them
   * from this process's config, so the merge gate judges the set the wait settled on (04, one check set).
   */
  expectedDefs?: readonly ExpectedDef[];
  /** A CI policy gate cannot reuse a prior invocation’s required-check observation. */
  freshRequired?: boolean;
  warn: (w: Warning) => void;
}

export interface CiSummaryResult {
  summary: CiSummary;
  facts: CiFacts;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function optional<T>(o: CiSummaryOptions, what: string, fallback: T, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    rethrowControlFlow(e);
    o.warn({ code: 'CI_DETAIL_UNAVAILABLE', message: `${what} could not be read: ${messageOf(e)}` });
    return fallback;
  }
}

/** Epoch ms of the last completion, or null while anything is pending (or nothing reported). */
function settledAt(checks: readonly Check[]): number | null {
  if (checks.length === 0 || checks.some((c) => c.bucket === 'pending')) return null;
  const times = checks.map((c) => (c.completedAt ? Date.parse(c.completedAt) : Number.NaN)).filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : 0;
}

const CachedRequired = z.object({ rules: z.array(z.string()).nullable(), branch: z.array(z.string()).nullable() });

/** The base's required-check sources: the cached set (ci wait writes it too), else read and cached. */
async function requiredSources(
  o: CiSummaryOptions,
  cache: JsonCache,
): Promise<{ sources: RequiredSources; baseHeadSha?: string | null }> {
  const key = requiredCacheKey(o.base);
  const hit = o.freshRequired ? undefined : cache.get(key, CachedRequired);
  if (hit) return { sources: hit };
  const fetched = await optional(o, `The required checks for ${o.base}`, null, () =>
    fetchRequiredSources({
      gh: o.gh,
      repo: o.repo,
      base: o.base,
      warn: o.warn,
      requireComplete: o.freshRequired === true,
    }),
  );
  if (!fetched) return { sources: { rules: null, branch: null } };
  if (o.freshRequired && (fetched.sources.rules === null || fetched.sources.branch === null)) {
    o.warn({
      code: 'REQUIRED_CHECKS_UNKNOWN',
      message: `The complete required-check sources for ${o.base} could not be established.`,
    });
  }
  const { rules, branch } = fetched.sources;
  const sources = { rules: rules ? [...rules] : null, branch: branch ? [...branch] : null };
  cache.set(key, sources, REQUIRED_TTL_MS);
  return { sources, baseHeadSha: fetched.baseHeadSha };
}

/**
 * The expected set, derived as ci wait derives it (04, one check set): required, config and baseline,
 * with ci wait's aging rule (machine.ts observe): a missing baseline check ages to `absent` only once
 * everything else has settled (nothing pending, no required or config check missing) for EXPECT_GRACE_MS
 * of CI time. When that holds, every baseline check is reported or absent, so the baseline is not read
 * (the quiet read); otherwise it is read through the shared `baseline:v3:` cache.
 */
async function expectedSet(o: CiSummaryOptions, graceOver: boolean): Promise<ExpectedCheck[]> {
  const checks = o.ci.checks;
  const entries = o.config.expected ?? [];
  const unreported = entries.some(
    (e) => e.paths && !checks.some((c) => satisfies({ name: e.name, workflow: e.workflow ?? null }, c)),
  );
  const changedFiles = unreported
    ? await optional(o, 'The changed files', null, () =>
        fetchChangedFiles({ gh: o.gh, repo: o.repo, number: o.number }),
      )
    : null;
  const cache = await repoCache({ artifacts: o.artifacts, repo: o.repo, clock: o.clock, ns: PR_CI_CACHE_NS });
  const req = await requiredSources(o, cache);
  const input = {
    required: requiredChecks(req.sources, checks),
    config: configExpected(entries, changedFiles),
    ignore: o.config.ignore,
  };
  const head = expectedState(buildExpectedSet({ ...input, baseline: null }), checks);
  const othersSettled =
    checks.length > 0 && !checks.some((c) => c.bucket === 'pending') && !head.some((e) => e.state === 'missing');
  if (othersSettled && graceOver) return head;
  const baseline = await optional(o, 'The baseline checks', null, async () => {
    const commits = await fetchPrCommits({ gh: o.gh, repo: o.repo, number: o.number });
    return fetchBaseline({
      gh: o.gh,
      repo: o.repo,
      base: o.base,
      headSha: o.ci.headSha,
      previousHeads: previousHeadCandidates(commits, o.ci.headSha),
      number: o.number,
      ...(req.baseHeadSha !== undefined ? { baseHeadSha: req.baseHeadSha } : {}),
      cache,
    });
  });
  const defs = buildExpectedSet({ ...input, baseline });
  return expectedState(withoutIgnoredBaselines(defs, o.ci.ignored), checks, o.agedOut ?? []);
}

/**
 * A caller's bound definitions plus the required contexts read now (cached as pr status reads them). It
 * only ever adds: a set bound from a partial or old required read cannot drop a required check at the
 * merge gate or at pr land's final merge.
 */
async function withFreshRequired(o: CiSummaryOptions, defs: readonly ExpectedDef[]): Promise<ExpectedDef[]> {
  const cache = await repoCache({ artifacts: o.artifacts, repo: o.repo, clock: o.clock, ns: PR_CI_CACHE_NS });
  const required = requiredChecks((await requiredSources(o, cache)).sources, o.ci.checks);
  return addRequired(defs, required, o.config.ignore);
}

/**
 * A caller's bound definitions matched against the checks: its `agedOut` when it passes one, else the
 * grace rule (every missing baseline check is absent once everything else settled EXPECT_GRACE_MS ago).
 */
export function boundExpected(
  defs: readonly ExpectedDef[],
  checks: readonly Check[],
  agedOut: readonly string[] | undefined,
  graceOver: boolean,
): ExpectedCheck[] {
  if (agedOut) return expectedState(defs, checks, agedOut);
  const head = expectedState(
    defs.filter((d) => d.source !== 'baseline'),
    checks,
  );
  const othersSettled =
    checks.length > 0 && !checks.some((c) => c.bucket === 'pending') && !head.some((e) => e.state === 'missing');
  const aged = othersSettled && graceOver ? defs.filter((d) => d.source === 'baseline').map((d) => d.name) : [];
  return expectedState(defs, checks, aged);
}

async function etaOf(o: CiSummaryOptions, pending: readonly Check[]): Promise<CiSummary['eta']> {
  const byWorkflow = new Map<number, string[]>();
  for (const c of pending) {
    const wf = c.runId === null ? null : (o.ci.runs[String(c.runId)]?.workflowId ?? null);
    if (c.kind !== 'actions' || wf === null) continue;
    byWorkflow.set(wf, [...(byWorkflow.get(wf) ?? []), c.name]);
  }
  if (byWorkflow.size === 0) return null;
  const cache = await repoCache({ artifacts: o.artifacts, repo: o.repo, clock: o.clock, ns: PR_CI_CACHE_NS });
  const stats: BaselineStats = {};
  for (const [workflowId, jobNames] of byWorkflow) {
    Object.assign(
      stats,
      await optional(o, `The ETA baseline of workflow ${workflowId}`, {}, () =>
        fetchEtaStats({ gh: o.gh, repo: o.repo, base: o.base, workflowId, jobNames, cache }),
      ),
    );
  }
  return computeEta(pending, stats, o.clock.now()).eta;
}

interface Compared {
  sameOnMain: SameOnMain;
  /** The jobs API's run_attempt (the rollup has none). */
  attempt: number | null;
}

/** Shared-with-main verdicts for up to DIAGNOSIS_MAX_JOBS failing Actions checks, keyed by job id. */
async function compareFailing(o: CiSummaryOptions, failing: readonly Check[]): Promise<Map<number, Compared>> {
  const out = new Map<number, Compared>();
  const all = diagnosisOrder(failing.filter(isDiagnosable));
  const picked = all.slice(0, DIAGNOSIS_MAX_JOBS);
  if (picked.length === 0) return out;
  if (all.length > picked.length) {
    o.warn({
      code: 'COMPARE_MAIN_PARTIAL',
      message: `Only ${picked.length} of ${all.length} failing jobs were compared with ${o.ci.defaultBranch}; ghx ci why ${o.ref} --job '<name>' covers the rest.`,
    });
  }
  const comparer = createMainComparer({
    gh: o.gh,
    artifacts: o.artifacts,
    clock: o.clock,
    repo: o.repo,
    defaultBranch: o.ci.defaultBranch,
    prHeadSha: o.ci.headSha,
    ...(o.config.logPatterns ? { logPatterns: o.config.logPatterns } : {}),
    warn: o.warn,
  });
  // Sequential: two jobs may share a main job's log, and the second must hit the comparer's disk cache.
  const work = (async () => {
    for (const c of picked) {
      try {
        const analysis = await analyzeJob({
          gh: o.gh,
          artifacts: o.artifacts,
          repo: o.repo,
          jobId: c.jobId,
          ...(o.config.logPatterns ? { logPatterns: o.config.logPatterns } : {}),
          timeoutMs: DIAGNOSIS_LOG_TIMEOUT_MS,
          clock: o.clock,
        });
        for (const w of analysis.warnings) o.warn({ code: w.code, message: `${c.name}: ${w.message}` });
        const workflowId = o.ci.runs[String(c.runId)]?.workflowId ?? null;
        const sameOnMain = await comparer.compare({
          ...comparisonFacts(analysis, workflowId),
          name: c.name,
          runId: c.runId,
        });
        out.set(c.jobId, { sameOnMain, attempt: analysis.job.run_attempt ?? c.attempt });
      } catch (e) {
        rethrowControlFlow(e);
        o.warn({
          code: 'DIAGNOSIS_INCOMPLETE',
          message: `${c.name}: ${o.ci.defaultBranch} comparison failed: ${messageOf(e)}`,
        });
      }
    }
  })();
  const budgetMs = Math.max(0, o.compareBudgetMs ?? COMPARE_BUDGET_MS);
  const timer = new AbortController();
  const budget = o.clock.sleep(budgetMs, timer.signal).then(
    () => 'expired' as const,
    () => 'cancelled' as const,
  );
  try {
    if ((await Promise.race([work.then(() => 'done' as const), budget])) === 'expired') {
      work.catch(() => {});
      o.warn({
        code: 'DIAGNOSIS_PARTIAL',
        message: `The ${o.ci.defaultBranch} comparison ran out of time (${Math.round(budgetMs / 1000)} s); unfinished failing checks have sameOnMain null.`,
      });
    }
  } finally {
    timer.abort();
  }
  // A copy, so comparisons finishing after an overrun cannot change what the caller returned.
  return new Map(out);
}

/** CiFacts for evaluateMerge (02 §8.2 rows 10b and 12). */
async function ciFacts(o: CiSummaryOptions, summary: CiSummary): Promise<CiFacts> {
  const workflowsTotal =
    summary.state === 'no-checks'
      ? await optional(o, 'The workflow list', null, () => countWorkflows({ gh: o.gh, repo: o.repo }))
      : null;
  const keySteps = o.config.keySteps ?? [];
  if (keySteps.length === 0) return { workflowsTotal, keyStepsSkipped: [] };
  // A rejected run has no job, so no key step to check.
  const runIds = [
    ...new Set(
      o.ci.checks.flatMap((c) => (c.kind === 'actions' && c.runId !== null && !isInvalidRunCheck(c) ? [c.runId] : [])),
    ),
  ];
  const found = await findSuspicious({ gh: o.gh, repo: o.repo, runIds, keySteps, warn: o.warn });
  // A run whose jobs could not be read fails KEY_STEP_SKIPPED closed (04, key steps).
  return {
    workflowsTotal,
    keyStepsSkipped: found.suspicious.map((s) => ({ job: s.job, step: s.step })),
    keyStepsUnchecked: found.unchecked,
  };
}

/** The full CiSummary and the policy's CiFacts for a PR snapshot's CI part. */
export async function buildCiSummary(o: CiSummaryOptions): Promise<CiSummaryResult> {
  const s = o.ci;
  if (!s.forHeadSha) {
    return {
      summary: snapshotSummary(s, { next: [`ghx ci wait ${o.ref}`] }),
      facts: { workflowsTotal: null, keyStepsSkipped: null },
    };
  }
  const pending = s.checks.filter((c) => c.bucket === 'pending');
  const at = settledAt(s.checks);
  const graceOver = at !== null && o.clock.now() - at >= EXPECT_GRACE_MS;
  const expected = o.expectedDefs
    ? boundExpected(
        await withFreshRequired(o, withoutIgnoredBaselines(o.expectedDefs, s.ignored)),
        s.checks,
        o.agedOut,
        graceOver,
      )
    : await expectedSet(o, graceOver);
  const summary = snapshotSummary(s, { expected, eta: pending.length > 0 ? await etaOf(o, pending) : null });
  const red = s.checks.filter(isRed);
  if (o.compareMain !== false && red.length > 0) {
    const verdicts = await compareFailing(o, red);
    summary.failing = summary.failing.map((f) => {
      const v = f.jobId !== null ? verdicts.get(f.jobId) : undefined;
      return v ? { ...f, attempt: v.attempt, sameOnMain: v.sameOnMain } : f;
    });
  }
  if (summary.state === 'red') summary.next.push(`ghx ci why ${o.ref}`);
  else if (summary.state !== 'green') summary.next.push(`ghx ci wait ${o.ref}`);
  return { summary, facts: await ciFacts(o, summary) };
}

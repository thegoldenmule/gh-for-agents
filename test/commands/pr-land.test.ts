// ghx pr land (wait until mergeable, then merge pinned to that head): merges on green, never on red CI, a
// moved head or a merge refusal, and returns one JSON outcome whose exit code is the outcome.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ciConfigFingerprint } from '../../src/ci/wait/state.ts';
import { LandSummary } from '../../src/commands/pr/land.ts';
import { parseConfigText } from '../../src/config/load.ts';
import { createShutdown, type Shutdown } from '../../src/core/signals.ts';
import { DROP_RUNS_LOOKUP_MS } from '../../src/pr/merge/queue.ts';
import type { ProcRequest } from '../../src/proc/runner.ts';
import { EXIT } from '../contract/exit-table.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { fakeGit } from '../helpers/fake-git.ts';
import { runInProcess, scratchDir } from '../helpers/harness.ts';
import { ok } from '../unit/ci/_helpers.ts';
import {
  ENQUEUED_AT,
  enqueueReply,
  isEnqueue,
  isMergeable,
  isPrCommits,
  isQ1,
  isQ2,
  isQueueRead,
  isRemovalCommitRead,
  mergeableReply,
  prCommitsReply,
  type QueueEntryFixture,
  q1Pr,
  q1Reply,
  q2Reply,
  queueFields,
  queueReadReply,
  removalCommitReply,
} from '../unit/pr/snapshot-fixture.ts';
import {
  drive,
  endpoint,
  forbidden,
  GitHubSim,
  type ProcResultLike,
  query,
  reviewerDeployment,
  type SimJob,
  sha,
} from './ci-wait-world.ts';
import { httpReply, okJson } from './ci-why-world.ts';
import { CONFIG } from './pr-status-world.ts';

const H = sha('a');
const NEW = sha('c');
const MC = sha('e');
const MIN = 60_000;

const reply = (r: { exitCode: number; stdout: string; stderr: string }): ProcResultLike => ({ status: 200, ...r });
const isPut = (argv: string[]) => argv.includes('PUT') && endpoint(argv) === 'repos/o/r/pulls/7/merge';

/** The PR snapshot's GraphQL mirrored from the sim (as in ci-wait-mergeable.test.ts), plus the merge PUT. */
function world(
  o: {
    merge?: [string, string];
    jobs?: SimJob[];
    repo?: Record<string, unknown>;
    /** More Q1 pull request fields, read at each call (the merge queue's). */
    pr?: () => Record<string, unknown>;
    config?: Record<string, unknown>;
  } = {},
) {
  const clock = new FakeClock();
  const t: SimJob = { id: 21, runId: 600, name: 'test', status: 'in_progress', startedAt: 0 };
  const sim = new GitHubSim(
    clock,
    { pr: { state: 'open', head: H }, checks: { [H]: o.jobs ?? [t] } },
    { config: o.config ?? CONFIG },
  );
  const [mergeable, mergeStateStatus] = o.merge ?? ['MERGEABLE', 'CLEAN'];
  sim.override(isQ1, () => {
    const st = sim.stateAt();
    const contexts = (st.checks[st.pr.head] ?? []).map((j) => {
      const r = sim.checkRun(j) as Record<string, string | null>;
      return {
        __typename: 'CheckRun',
        databaseId: j.id,
        name: j.name,
        status: String(r.status).toUpperCase(),
        conclusion: r.conclusion === null ? null : String(r.conclusion).toUpperCase(),
        startedAt: r.started_at,
        completedAt: r.completed_at,
        detailsUrl: r.html_url,
        isRequired: false,
        checkSuite: {
          app: { slug: 'github-actions' },
          workflowRun: {
            databaseId: j.runId,
            event: 'pull_request',
            file: { path: '.github/workflows/w5.yml' },
            workflow: { databaseId: 5, name: 'CI' },
          },
        },
      };
    });
    const pr = q1Pr(
      {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        headRefName: 'feat/x',
        headRefOid: st.pr.head,
        headRepository: { nameWithOwner: 'o/r' },
        state: st.pr.merged ? 'MERGED' : 'OPEN',
        mergeable,
        mergeStateStatus,
        ...o.pr?.(),
      },
      { contexts },
    );
    return reply(q1Reply(pr, o.repo));
  });
  sim.override(isMergeable, () =>
    reply(mergeableReply(mergeable, { head: sim.stateAt().pr.head, mergeState: mergeStateStatus })),
  );
  sim.override(isQ2, () => reply(q2Reply({ children: { nodes: [] } })));
  sim.override(isPrCommits, () => reply(prCommitsReply([sim.stateAt().pr.head], { head: sim.stateAt().pr.head })));
  sim.override(isPut, () => {
    sim.at(clock.monotonic(), (s) => ({ ...s, pr: { ...s.pr, state: 'closed', merged: true, mergeCommit: MC } }));
    return {
      status: 200,
      exitCode: 0,
      stdout: JSON.stringify({ sha: MC, merged: true, message: 'merged' }),
      stderr: '',
    };
  });
  return { clock, sim, t };
}

const green = (sim: GitHubSim, t: SimJob, at: number, conclusion = 'success') =>
  sim.at(at, (s) => {
    s.checks[s.pr.head] = [{ ...t, status: 'completed', conclusion, completedAt: at }];
    return s;
  });

async function land(
  sim: GitHubSim,
  argv: string[],
  env: Record<string, string | undefined> = {},
  o: { shutdown?: Shutdown; onCall?: (req: ProcRequest) => void } = {},
) {
  const artifacts = mkdtempSync(join(scratchDir(), 'land-'));
  let done = false;
  const runner = sim.runner();
  const p = runInProcess(['pr', 'land', ...argv], {
    proc: (req) => {
      o.onCall?.(req);
      return runner(req);
    },
    git: fakeGit({}),
    clock: sim.clock,
    env: { GHX_ARTIFACT_DIR: artifacts, CLAUDE_CODE_SESSION_ATTENDED: '1', ...env },
    ...(o.shutdown ? { shutdown: o.shutdown } : {}),
  }).then((r) => {
    done = true;
    return r;
  });
  await drive(sim, () => done, { stepMs: 5_000, maxMs: 2 * 3_600_000 });
  return p;
}

test('green and mergeable: one PUT pinned to the judged head; merged, exit 0', async () => {
  const { sim, t } = world();
  green(sim, t, 4 * MIN);
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.headSha, H);
  assert.equal(s.merge?.mergeCommit, MC);
  assert.equal(s.wait?.outcome, 'green');
  assert.equal(s.merge?.headSha, H, 'the merge is pinned to the head the wait judged');
  assert.equal(s.merge?.plan.request.body.sha, H);
  assert.equal(puts(sim), 1);
  assert.equal(s.error, null);
  assert.deepEqual(s.next, s.merge?.next);
});

const puts = (sim: GitHubSim) => sim.calls.filter((c) => isPut(c.argv)).length;

test('issue #2: in a repo that deletes head branches on merge, merge.headBranch says GitHub deleted it', async () => {
  const { sim, t } = world({ repo: { deleteBranchOnMerge: true } });
  sim.override(
    (argv) => endpoint(argv) === 'repos/o/r/git/ref/heads/feat/x',
    () => ({
      status: 404,
      exitCode: 1,
      stdout: httpReply('HTTP/2.0 404 Not Found', '{"message":"Not Found"}'),
      stderr: 'gh: Not Found (HTTP 404)\n',
    }),
  );
  green(sim, t, 4 * MIN);
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.merge?.deletedBranch, false);
  assert.deepEqual(s.merge?.headBranch, { state: 'deleted', deletedBy: 'github', autoDelete: true });
});

test('red CI: not merged, exit 10, the diagnosis, ci why next; no PUT', async () => {
  const { sim, t } = world();
  green(sim, t, 3 * MIN, 'failure');
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.wait?.outcome, 'red');
  assert.equal(s.merge, null);
  assert.ok(s.next.includes('ghx ci why o/r#7'), JSON.stringify(s.next));
  assert.ok(!s.next.some((n) => n.startsWith('ghx ci wait') || n.startsWith('ghx pr merge')));
  assert.equal(puts(sim), 0);
});

test('the head moves mid-wait: not merged, exit 12, pr status next; no PUT', async () => {
  const { sim, t } = world();
  sim.at(2 * MIN, (s) => {
    s.pr = { ...s.pr, head: NEW };
    s.checks[NEW] = [{ ...t, id: 22, runId: 601 }];
    return s;
  });
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.SUPERSEDED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.headSha, H);
  assert.deepEqual(s.next, ['ghx pr status o/r#7']);
  assert.equal(puts(sim), 0);
});

test('a conflict: pr merge refuses (MERGE_BLOCKED, exit 9) with its plan as error; no PUT', async () => {
  const { sim, t } = world({ merge: ['CONFLICTING', 'DIRTY'] });
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.reason, 'MERGE_BLOCKED');
  assert.equal(s.error?.code, 'MERGE_BLOCKED');
  assert.deepEqual(s.wait?.merge?.blockers, ['MERGE_CONFLICT']);
  assert.equal(puts(sim), 0);
});

test('a policy refusal (no merge permission): exit 6, the error says which; no PUT', async () => {
  const { sim, t } = world({ repo: { viewerPermission: 'READ' } });
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.POLICY, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.error?.code, 'MERGE_BLOCKED');
  assert.match(JSON.stringify(s.error?.details), /NO_MERGE_PERMISSION/);
  assert.equal(puts(sim), 0);
});

test('--dry-run: waits, plans the pinned merge, sends nothing; would-merge', async () => {
  const { sim, t } = world();
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--dry-run']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'would-merge');
  assert.equal(s.plan?.request.body.sha, H);
  assert.deepEqual(s.next, ['ghx pr land o/r#7']);
  assert.deepEqual(sim.mutations(), []);
});

test('--foreground: pending, exit 15 at 9 min; next and the warning name the identical pr land', async () => {
  const { sim } = world();
  const r = await land(sim, ['--foreground', 'o/r#7', '--method', 'merge']);
  assert.equal(r.exitCode, EXIT.CI_PENDING_RESUME, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'pending');
  assert.deepEqual(s.next, ['ghx pr land o/r#7 --method merge --foreground']);
  assert.match(JSON.stringify(r.json.warnings), /ghx pr land o\/r#7 --method merge --foreground/);
  assert.equal(puts(sim), 0);
});

test('merged by someone else at the judged head while waiting: already-merged, exit 0, no PUT', async () => {
  const { sim, t } = world();
  sim.at(2 * MIN, (s) => ({
    ...s,
    pr: { ...s.pr, state: 'closed', merged: true, mergeCommit: MC },
    checks: { [H]: [{ ...t, status: 'completed', conclusion: 'success', completedAt: 2 * MIN }] },
  }));
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'already-merged');
  assert.equal(puts(sim), 0);
});

/** Run one ghx command against the sim with a shared artifact dir (a saved wait state carries over). */
async function runIn(sim: GitHubSim, argv: string[], artifacts: string) {
  let done = false;
  const p = runInProcess(argv, {
    proc: sim.runner(),
    git: fakeGit({}),
    clock: sim.clock,
    env: { GHX_ARTIFACT_DIR: artifacts, CLAUDE_CODE_SESSION_ATTENDED: '1' },
  }).then((r) => {
    done = true;
    return r;
  });
  await drive(sim, () => done, { stepMs: 5_000, maxMs: 2 * 3_600_000 });
  return p;
}

test('tally#27: a wait bound under another ci.expected is re-derived, and a check that never comes stalls (exit 14)', async () => {
  // The wait state is bound from one checkout's config (the PR's worktree); land then runs from a
  // checkout whose ci.expected still names a retired job. It used to settle green on the stored set
  // while the merge gate, re-deriving from its own config, held CI_PENDING forever: a 12 h hang.
  const { sim, t, clock } = world();
  const expected = [{ name: 'test', workflow: 'CI' }];
  sim.o.config = { ...CONFIG, ci: { ...CONFIG.ci, expected } };
  green(sim, t, 2 * MIN);
  const artifacts = mkdtempSync(join(scratchDir(), 'land-'));
  const first = await runIn(sim, ['ci', 'wait', 'o/r#7'], artifacts);
  assert.equal(first.exitCode, EXIT.OK, first.stdout);

  sim.o.config = {
    ...CONFIG,
    ci: { ...CONFIG.ci, expected: [...expected, { name: 'packaging snapshot', workflow: 'CI' }] },
  };
  const startedAt = clock.monotonic();
  const r = await runIn(sim, ['pr', 'land', 'o/r#7'], artifacts);
  assert.equal(r.exitCode, EXIT.CI_STALLED, r.stdout);
  assert.ok(clock.monotonic() - startedAt <= 15 * MIN, 'bounded by ci.stall.missingMinutes, not open-ended');
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.wait?.outcome, 'stalled');
  assert.deepEqual(
    s.wait?.stalled.map((x) => [x.name, x.state]),
    [['packaging snapshot', 'missing']],
  );
  assert.equal(puts(sim), 0);
  assert.match(JSON.stringify(r.json.warnings), /WAIT_CONFIG_CHANGED/);
  const start = readFileSync(s.eventsPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((e) => e.type === 'start');
  assert.equal(start?.config?.kind, 'remote', 'the start event names where ci.expected was read');
  assert.ok(start?.expected.some((e: { name: string }) => e.name === 'packaging snapshot'));
});

/** A saved wait (config A expects `test`), then the cwd's config B also expects `packaging snapshot`. */
async function boundUnderA(edit: (state: Record<string, unknown>, b: Record<string, unknown>) => void) {
  const { sim, t, clock } = world();
  const expected = [{ name: 'test', workflow: 'CI' }];
  sim.o.config = { ...CONFIG, ci: { ...CONFIG.ci, expected } };
  green(sim, t, 2 * MIN);
  const artifacts = mkdtempSync(join(scratchDir(), 'land-'));
  const first = await runIn(sim, ['ci', 'wait', 'o/r#7'], artifacts);
  assert.equal(first.exitCode, EXIT.OK, first.stdout);
  const b = {
    ...CONFIG,
    ci: { ...CONFIG.ci, expected: [...expected, { name: 'packaging snapshot', workflow: 'CI' }] },
  };
  sim.o.config = b;
  const file = join(artifacts, 'github.com', 'o', 'r', 'ci-wait', `pr-7-${H}.json`);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  edit(state, b);
  writeFileSync(file, JSON.stringify(state));
  return { sim, clock, artifacts };
}

test('a saved state from before the fingerprint is re-derived, not trusted (review finding 5)', async () => {
  const { sim, artifacts } = await boundUnderA((state) => {
    delete state.configFingerprint;
  });
  const r = await runIn(sim, ['pr', 'land', 'o/r#7'], artifacts);
  assert.equal(r.exitCode, EXIT.CI_STALLED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.deepEqual(
    s.wait?.stalled.map((x) => x.name),
    ['packaging snapshot'],
  );
  assert.equal(puts(sim), 0);
});

test('land merges on the set its gate judged: the merge does not re-derive one (review finding 5)', async () => {
  // The stored set (without `packaging snapshot`) is the one this config's fingerprint vouches for; the
  // merge used to re-derive from the config, see CI_PENDING and refuse with exit 9 after the gate said ready.
  const { sim, artifacts } = await boundUnderA((state, b) => {
    state.configFingerprint = ciConfigFingerprint(parseConfigText(JSON.stringify(b), { kind: 'default' }).ci);
  });
  const r = await runIn(sim, ['pr', 'land', 'o/r#7'], artifacts);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(puts(sim), 1);
});

test('a required check missing from the bound set is added back at the gate and the merge (re-review item 2)', async () => {
  // The wait bound with the required-check reads failing (as on a private Free repo), so its set has no
  // required checks. When the reads work at land time, `build` is required and never reports: land must
  // not merge on the narrower set.
  const { sim, t } = world();
  let fail = true;
  sim.override(
    (argv) => fail && /\/rules\/branches\/|\/branches\/main$/.test(endpoint(argv) ?? ''),
    () => forbidden(),
  );
  green(sim, t, 2 * MIN);
  const artifacts = mkdtempSync(join(scratchDir(), 'land-'));
  const first = await runIn(sim, ['ci', 'wait', 'o/r#7'], artifacts);
  assert.equal(first.exitCode, EXIT.OK, first.stdout);
  assert.match(JSON.stringify(first.json.warnings), /EXPECTED_CHECKS_PARTIAL/);
  fail = false;
  sim.o.required = ['build'];
  const r = await runIn(sim, ['pr', 'land', 'o/r#7'], artifacts);
  assert.equal(r.exitCode, EXIT.CI_STALLED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.wait?.reason, 'expected-missing');
  assert.deepEqual(
    s.wait?.stalled.map((x) => x.name),
    ['build'],
  );
  assert.equal(puts(sim), 0, 'never merged on the bound set alone');
});

// ── The merge queue ─────────────────────────────────────────────────────────
const REBASE = { ...CONFIG, merge: { method: 'merge', allowedMethods: ['merge', 'rebase'] } };

/**
 * A base branch with a merge queue (rebase). The enqueue mutation puts the PR in the queue; from then on
 * `after(ms since the enqueue)` scripts what the queue does: keep it, merge it, or drop it.
 */
function queueWorld(
  after: (ms: number) => 'queued' | 'limbo' | 'merged' | 'dropped' | 'pushed',
  o: {
    /** The drop's removal event; beforeCommit is served by the one-off removal commit read only. */
    removed?: { reason: string | null; actor: { login: string } | null; beforeCommit?: string | null };
    entry?: QueueEntryFixture | null;
    enqueuedEntry?: QueueEntryFixture;
    /** The removal event GitHub shows while the PR is out of the queue but not merged yet. */
    limboRemoved?: { reason: string | null; actor: { login: string } | null };
  } = {},
) {
  const q: { entry: QueueEntryFixture | null; at: number | null; enqueues: number; droppedAt: string | null } = {
    entry: o.entry ?? null,
    at: o.entry ? 0 : null,
    enqueues: 0,
    droppedAt: null,
  };
  const { beforeCommit = null, ...removed } = o.removed ?? { reason: null, actor: null };
  const w = world({ config: REBASE, pr: () => queueFields({ entry: q.entry }) });
  const { sim, clock } = w;
  /** Advance the scripted queue to now. */
  const step = () => {
    if (q.at === null || q.entry === null) return 'out' as const;
    const what = after(clock.monotonic() - q.at);
    if (what === 'merged' && !sim.stateAt().pr.merged) {
      sim.at(clock.monotonic(), (s) => ({ ...s, pr: { ...s.pr, state: 'closed', merged: true, mergeCommit: MC } }));
    }
    if (what === 'pushed' && sim.stateAt().pr.head !== NEW) {
      sim.at(clock.monotonic(), (s) => ({ ...s, pr: { ...s.pr, head: NEW }, checks: { ...s.checks, [NEW]: [] } }));
    }
    if (what !== 'queued' && what !== 'limbo') q.entry = null;
    return what;
  };
  sim.override(isEnqueue, () => {
    q.enqueues++;
    q.entry = o.enqueuedEntry ?? { state: 'AWAITING_CHECKS', position: 1 };
    q.at = clock.monotonic();
    return reply(enqueueReply(q.entry));
  });
  sim.override(isQueueRead, () => {
    // limbo: the entry is gone but the PR does not read as merged yet (the two are not updated together).
    const limbo = step() === 'limbo';
    const st = sim.stateAt();
    const removedAt = sim.iso(clock.monotonic()) as string;
    const dropped = q.at !== null && q.entry === null && !st.pr.merged && o.removed !== undefined;
    // One removal event: the drop keeps the time of its first read.
    if (dropped) q.droppedAt ??= removedAt;
    return reply(
      queueReadReply({
        state: st.pr.merged ? 'MERGED' : 'OPEN',
        head: st.pr.head,
        entry: limbo ? null : q.entry,
        mergeCommit: st.pr.merged ? MC : null,
        mergedAt: st.pr.merged ? removedAt : null,
        removed:
          limbo && o.limboRemoved
            ? { createdAt: removedAt, ...o.limboRemoved }
            : dropped
              ? { createdAt: q.droppedAt ?? removedAt, ...removed }
              : null,
      }),
    );
  });
  // The one-off read after a failed_checks drop: the same removal event, with its merge group commit.
  sim.override(isRemovalCommitRead, () =>
    reply(removalCommitReply(q.droppedAt ? { createdAt: q.droppedAt, beforeCommit } : null)),
  );
  return { ...w, q };
}

test('a merge queue: green, enqueued pinned to the judged head, then land waits until the queue has merged it', async () => {
  const { sim, t, q } = queueWorld((ms) => (ms < 3 * MIN ? 'queued' : 'merged'));
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.headSha, H);
  assert.equal(s.merge?.merged, true);
  assert.equal(s.merge?.queued, false);
  assert.equal(s.merge?.alreadyMerged, false);
  assert.equal(s.merge?.mergeCommit, MC);
  assert.equal(s.merge?.method, 'rebase');
  assert.equal(s.merge?.queue?.alreadyQueued, false);
  assert.equal(s.merge?.queue?.state, null, 'it left the queue by merging');
  assert.equal(s.merge?.plan.via, 'queue');
  assert.deepEqual(s.merge?.plan.request.body.variables, {
    input: { pullRequestId: queueFields().id, expectedHeadOid: H },
  });
  assert.equal(q.enqueues, 1);
  assert.equal(puts(sim), 0, 'never the REST merge GitHub refuses on a queued branch');
  assert.ok(sim.clock.monotonic() >= 5 * MIN, 'it waited for the queue, not just for the enqueue');
  assert.deepEqual(s.next, [`ghx ci wait branch:main@${MC}`]);
});

test('one read showing the PR open and out of the queue is not a drop: the next read shows it merged', async () => {
  const { sim, t, q } = queueWorld((ms) => (ms < MIN ? 'queued' : ms < MIN + 10_000 ? 'limbo' : 'merged'));
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.merge?.mergeCommit, MC);
  assert.equal(q.enqueues, 1);
});

test('GitHub records the removal with reason "merged" before the PR reads as merged: land keeps waiting, then merged', async () => {
  // Seen live: a successful queue merge leaves a RemovedFromMergeQueueEvent (reason "merged") too.
  const { sim, t } = queueWorld((ms) => (ms < MIN ? 'queued' : ms < MIN + 40_000 ? 'limbo' : 'merged'), {
    limboRemoved: { reason: 'merged', actor: null },
  });
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.merge?.queue?.enqueuedAt, ENQUEUED_AT, 'when it was queued is kept once merged');
});

test('a merge queue drops the PR: outcome queue-dropped, MERGE_QUEUE_DROPPED (exit 9) with the reason GitHub recorded', async () => {
  const { sim, t, q } = queueWorld((ms) => (ms < 2 * MIN ? 'queued' : 'dropped'), {
    removed: { reason: 'FAILED_CHECKS', actor: { login: 'github-merge-queue' } },
  });
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'queue-dropped');
  assert.equal(s.reason, 'MERGE_QUEUE_DROPPED');
  assert.equal(s.error?.code, 'MERGE_QUEUE_DROPPED');
  assert.match(
    s.error?.message ?? '',
    /removed from the merge queue by github-merge-queue without merging: FAILED_CHECKS/,
  );
  assert.match(s.error?.hint ?? '', /ghx pr status o\/r#7/);
  assert.equal(s.error?.details?.reason, 'FAILED_CHECKS');
  assert.equal(s.error?.details?.lastState, 'AWAITING_CHECKS');
  assert.equal(s.merge, null);
  assert.deepEqual(s.next, ['ghx pr status o/r#7']);
  assert.equal(q.enqueues, 1);
  assert.equal(puts(sim), 0);
  // Issue #11: no beforeCommit on the event, so no merge group to look up, and no runIds.
  assert.equal(removalCommitReads(sim).length, 1, 'the commit is read once, after the drop');
  assert.equal(mergeGroupLookups(sim).length, 0);
  assert.equal(s.error?.details?.runIds, undefined);
  assert.doesNotMatch(s.error?.hint ?? '', /ghx ci why/);
});

// ── Issue #11: a failed_checks drop names the merge group's runs ─────────────
const MG = sha('f');
const isGroupLookup = (argv: readonly string[]) =>
  endpoint(argv) === 'repos/o/r/actions/runs' && query(argv).event === 'merge_group';
const mergeGroupLookups = (sim: GitHubSim) => sim.calls.filter((c) => isGroupLookup(c.argv));
const removalCommitReads = (sim: GitHubSim) => sim.calls.filter((c) => isRemovalCommitRead(c.argv));
const groupRun = (id: number, conclusion: string | null, o: { sha?: string; event?: string } = {}) => ({
  id,
  head_sha: o.sha ?? MG,
  head_branch: 'gh-readonly-queue/main/pr-7-abc',
  event: o.event ?? 'merge_group',
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  workflow_id: 5,
  name: 'CI',
  created_at: '2026-11-17T10:00:00Z',
});
const runsReply =
  (...runs: ReturnType<typeof groupRun>[]) =>
  (): ProcResultLike => ({ status: 200, ...okJson({ total_count: runs.length, workflow_runs: runs }) });

const waitingGroupRun = { ...groupRun(802, null), status: 'waiting' };

function approvalQueue(
  o: {
    after?: Parameters<typeof queueWorld>[0];
    removed?: NonNullable<Parameters<typeof queueWorld>[1]>['removed'];
    fresh?: boolean;
    state?: string;
    job?: string;
  } = {},
) {
  const entry = { state: o.state ?? 'AWAITING_CHECKS', position: 1, headCommit: { oid: MG } };
  const w = queueWorld(o.after ?? ((ms) => (ms < 5 * MIN ? 'queued' : 'merged')), {
    entry: o.fresh ? null : entry,
    enqueuedEntry: entry,
    ...(o.removed ? { removed: o.removed } : {}),
  });
  w.sim.at(0, (s) => ({
    ...s,
    checks: {
      ...s.checks,
      [MG]: [
        { id: 81, runId: 802, name: o.job ?? 'test', workflow: 'job metadata', status: 'waiting', createdAt: -2 * MIN },
        { id: 82, runId: 802, name: 'build', status: 'completed' },
      ],
    },
    deployments: { 802: [reviewerDeployment] },
  }));
  green(w.sim, w.t, 0);
  w.sim.override(isGroupLookup, runsReply(waitingGroupRun));
  return w;
}

test('a merge group waiting for a deployment approval returns exit 16 with the PR still queued', async () => {
  const { sim, q } = approvalQueue({ fresh: true });
  sim.o.required = ['test'];
  sim.override(
    isGroupLookup,
    runsReply(
      groupRun(803, null),
      groupRun(806, 'failure', { sha: H }),
      { ...waitingGroupRun, id: 804, head_sha: H },
      { ...waitingGroupRun, id: 805, event: 'pull_request' },
      waitingGroupRun,
    ),
  );
  const r = await land(sim, ['7', '-R', 'o/r', '--method', 'rebase', '--foreground']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'awaiting-approval');
  assert.equal(s.reason, 'merge-queue-approval');
  assert.equal(s.merge?.queued, true);
  assert.equal(s.merge?.merged, false);
  assert.equal(s.wait?.approvals, undefined);
  assert.equal(s.approvals?.[0]?.environment, 'production');
  assert.equal(s.approvals?.[0]?.url, 'https://github.com/o/r/actions/runs/802');
  const gate = s.approvals?.[0];
  assert.ok(gate && 'jobs' in gate);
  assert.equal(gate.required, true);
  assert.equal(gate.workflow, waitingGroupRun.name);
  assert.deepEqual(gate.jobs, ['test']);
  assert.equal(gate.waitingSince, sim.iso(-2 * MIN));
  assert.ok((gate.waitingSec ?? 0) >= 120);
  assert.equal(q.enqueues, 1);
  const jobs = sim.calls.filter((c) => endpoint(c.argv) === 'repos/o/r/actions/runs/802/jobs');
  assert.deepEqual(
    jobs.map((c) => query(c.argv).filter),
    ['latest'],
  );
  assert.deepEqual(s.next, ['ghx pr land 7 --method rebase --through-approval --foreground -R o/r']);
  assert.match(JSON.stringify(r.json.warnings), /drop.*if nobody approves.*status-check timeout/);
  assert.deepEqual(
    mergeGroupLookups(sim).map((c) => query(c.argv).head_sha),
    [MG],
  );
  assert.deepEqual(
    sim.calls.map((c) => endpoint(c.argv)).filter((p) => p?.endsWith('/pending_deployments')),
    ['repos/o/r/actions/runs/802/pending_deployments'],
  );
  assert.ok(sim.calls.some((c) => isQueueRead(c.argv) && c.argv.some((a) => a.includes('headCommit{oid}'))));
});

test('--through-approval waits for the queue to merge and checks merge-group runs at most once per minute', async () => {
  const { sim } = approvalQueue();
  sim.at(2 * MIN, (s) => ({
    ...s,
    deployments: {
      802: [{ ...reviewerDeployment, environment: { name: 'release' } }],
    },
  }));
  sim.at(4 * MIN, (s) => ({ ...s, deployments: {} }));
  sim.override(isGroupLookup, () =>
    runsReply(sim.clock.monotonic() < 4 * MIN ? waitingGroupRun : groupRun(802, 'success'))(),
  );
  const r = await land(sim, ['o/r#7', '--method', 'rebase', '--through-approval']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.merge?.mergeCommit, MC);
  assert.deepEqual(
    s.approvals?.map((a) => a.environment),
    ['release', 'production'],
  );
  assert.match(JSON.stringify(r.json.warnings), /non-required job/);
  assert.doesNotMatch(JSON.stringify(r.json.warnings), /queue will drop/);
  const lookups = mergeGroupLookups(sim);
  assert.ok(lookups.length >= 2);
  for (const [i, call] of lookups.slice(1).entries()) assert.ok(call.at - lookups[i]!.at >= MIN);
});

test('a queued entry with a head commit skips approval lookups until AWAITING_CHECKS', async () => {
  const { sim, q } = approvalQueue({ state: 'QUEUED' });
  const r = await land(
    sim,
    ['o/r#7', '--method', 'rebase'],
    {},
    {
      onCall: (req) => {
        if (isQueueRead([...req.args]) && sim.clock.monotonic() >= 2 * MIN && q.entry)
          q.entry.state = 'AWAITING_CHECKS';
      },
    },
  );
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  const [lookup] = mergeGroupLookups(sim);
  assert.ok(lookup && lookup.at >= 2 * MIN);
  assert.ok(sim.calls.some((c) => isQueueRead(c.argv) && c.at < 2 * MIN));
});

test('a considered non-required job stops land and falls back to the merge-group creation time', async () => {
  const { sim } = approvalQueue();
  const since = sim.iso(-3 * MIN);
  sim.override(isGroupLookup, runsReply({ ...waitingGroupRun, created_at: since! }));
  sim.override(
    (args) => endpoint(args)?.endsWith('/802/jobs') === true,
    () => ({
      status: 200,
      ...okJson({
        total_count: 1,
        jobs: [{ id: 81, run_id: 802, head_sha: MG, name: 'preview', status: 'waiting', conclusion: null }],
      }),
    }),
  );
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.equal(r.json.approvals[0].required, false);
  assert.equal(r.json.approvals[0].waitingSince, since);
  assert.ok(r.json.approvals[0].waitingSec >= 180);
  assert.match(JSON.stringify(r.json.warnings), /non-required job/);
});

test('ci.ignore excludes a non-required waiting queue job by workflow and name', async () => {
  const { sim } = approvalQueue({ job: 'deploy-preview' });
  sim.o.config = { ...REBASE, ci: { ignore: [{ workflow: 'CI', name: 'deploy-*', reason: 'optional preview' }] } };
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.outcome, 'merged');
  assert.equal(r.json.approvals, undefined);
  assert.ok(!sim.calls.some((c) => endpoint(c.argv)?.endsWith('/802/pending_deployments')));
});

function failedGroupJob(sim: GitHubSim, name = 'test') {
  sim.at(0, (s) => ({
    ...s,
    checks: {
      ...s.checks,
      [MG]: [...(s.checks[MG] ?? []), { id: 83, runId: 803, name, status: 'completed', conclusion: 'failure' }],
    },
  }));
}

for (const failure of ['non-required', 'ignored', 'unreadable', 'stalled']) {
  test(`the merge group reports its required production gate when the failed job is ${failure}`, async () => {
    const { sim } = approvalQueue();
    sim.o.required = ['test'];
    if (failure === 'ignored')
      sim.o.config = { ...REBASE, ci: { ignore: [{ workflow: 'Lint', name: 'test', reason: 'optional lint' }] } };
    failedGroupJob(sim, failure === 'non-required' ? 'lint' : 'test');
    sim.override(isGroupLookup, runsReply({ ...groupRun(803, 'failure'), name: 'Lint' }, waitingGroupRun));
    const jobs = (args: readonly string[]) => endpoint(args)?.endsWith('/803/jobs') === true;
    if (failure === 'unreadable') sim.override(jobs, forbidden);
    if (failure === 'stalled')
      sim.override(jobs, () => ({ status: 200, exitCode: 0, stdout: '', stderr: '', hang: true }));
    const r = await land(sim, ['o/r#7', '--method', 'rebase']);
    assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
    assert.equal(r.json.approvals[0].environment, 'production');
    assert.equal(r.json.approvals[0].required, true);
    assert.deepEqual(
      sim.calls.filter((c) => jobs(c.argv)).map((c) => query(c.argv).filter),
      ['latest'],
    );
  });
}

test('a waiting run with unreadable jobs reports its deployment with unknown required status', async () => {
  const { sim } = approvalQueue();
  sim.o.required = ['test'];
  sim.override((args) => endpoint(args)?.endsWith('/802/jobs') === true, forbidden);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.equal(r.json.approvals[0].environment, 'production');
  assert.deepEqual(r.json.approvals[0].jobs, []);
  assert.match(JSON.stringify(r.json.warnings), /may drop/i);
  assert.doesNotMatch(JSON.stringify(r.json.warnings), /non-required|will drop/i);
});

test('a failed run on the same merge group leaves the drop in charge of reporting', async () => {
  const { sim } = approvalQueue({ after: (ms) => (ms < 3 * MIN ? 'queued' : 'dropped') });
  sim.o.required = ['test'];
  failedGroupJob(sim);
  sim.override(isGroupLookup, runsReply(waitingGroupRun, groupRun(803, 'failure')));
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'MERGE_QUEUE_DROPPED');
  assert.equal(r.json.approvals, undefined);
});

test('a failed run on a later page of the same merge group prevents an approval stop', async () => {
  const { sim } = approvalQueue({ after: (ms) => (ms < 3 * MIN ? 'queued' : 'dropped') });
  sim.o.required = ['test'];
  failedGroupJob(sim);
  const next = `https://api.github.com/repos/o/r/actions/runs?event=merge_group&head_sha=${MG}&page=2`;
  sim.override(isGroupLookup, () => ({
    status: 200,
    exitCode: 0,
    stderr: '',
    stdout: httpReply('HTTP/2.0 200 OK', JSON.stringify({ total_count: 2, workflow_runs: [waitingGroupRun] }), {
      Link: `<${next}>; rel="next"`,
    }),
  }));
  sim.override((args) => args.includes(next), runsReply(groupRun(803, 'failure')));
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.error.code, 'MERGE_QUEUE_DROPPED');
  assert.ok(sim.calls.some((c) => c.argv.includes(next)));
  assert.equal(r.json.approvals, undefined);
});

test('an incomplete merge-group run list leaves land waiting for the queue result', async () => {
  const { sim } = approvalQueue();
  sim.override(isGroupLookup, () => ({
    status: 200,
    ...okJson({ total_count: 2, workflow_runs: [waitingGroupRun] }),
  }));
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.outcome, 'merged');
  assert.equal(r.json.approvals, undefined);
});

test('--through-approval retains the observed environment and run on a queue drop', async () => {
  const { sim } = approvalQueue({ after: (ms) => (ms < 3 * MIN ? 'queued' : 'dropped') });
  const r = await land(sim, ['o/r#7', '--method', 'rebase', '--through-approval']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.approvals?.[0]?.environment, 'production');
  assert.equal(s.error?.code, 'MERGE_QUEUE_DROPPED');
  assert.match(s.error.message, /waiting (?:on|for) approval/i);
  assert.match(s.error.message, /production/);
  assert.ok(s.error.message.includes('https://github.com/o/r/actions/runs/802'));
  assert.match(s.error.hint ?? '', /status-check timeout likely dropped.*waiting for approval/i);
});

test('--through-approval keeps an approved gate in history when a later required failure drops the PR', async () => {
  const { sim } = approvalQueue({
    after: (ms) => (ms < 3 * MIN ? 'queued' : 'dropped'),
    removed: { reason: 'FAILED_CHECKS', actor: null, beforeCommit: MG },
  });
  sim.o.required = ['test'];
  failedGroupJob(sim);
  sim.override(isGroupLookup, () => {
    const ms = sim.clock.monotonic();
    if (ms < MIN) return runsReply(waitingGroupRun)();
    return runsReply(groupRun(802, 'success'), groupRun(803, ms < 2 * MIN ? null : 'failure'))();
  });
  const r = await land(sim, ['o/r#7', '--method', 'rebase', '--through-approval']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.approvals[0].environment, 'production');
  assert.equal(r.json.error.code, 'MERGE_QUEUE_DROPPED');
  assert.match(r.json.error.hint, /ci why run:803/);
  assert.doesNotMatch(r.json.error.message + r.json.error.hint, /approval|production/i);
});

test('a rebuilt merge group drops before the next lookup without blaming the previous group’s gate', async () => {
  const { sim, q } = approvalQueue({ after: (ms) => (ms < 30_000 ? 'queued' : 'dropped') });
  const r = await land(
    sim,
    ['o/r#7', '--method', 'rebase', '--through-approval'],
    {},
    {
      onCall: (req) => {
        if (isQueueRead([...req.args]) && sim.clock.monotonic() >= 10_000 && q.entry) q.entry.headCommit = { oid: NEW };
      },
    },
  );
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.approvals[0].environment, 'production');
  assert.equal(r.json.error.code, 'MERGE_QUEUE_DROPPED');
  assert.doesNotMatch(r.json.error.message + r.json.error.hint, /approval|production/i);
});

test('--through-approval retains the queue gate on foreground self-return', async () => {
  const { sim } = approvalQueue({ after: () => 'queued' });
  const r = await land(sim, ['o/r#7', '--method', 'rebase', '--through-approval', '--foreground']);
  assert.equal(r.exitCode, EXIT.CI_PENDING_RESUME, r.stdout);
  assert.equal(r.json.reason, 'in-merge-queue');
  assert.equal(r.json.approvals?.[0]?.environment, 'production');
});

test('a merge group wait timer keeps waiting and detects a later reviewer gate on the same run', async () => {
  const { sim } = approvalQueue();
  sim.at(0, (s) => ({ ...s, deployments: { 802: [{ ...reviewerDeployment, reviewers: [], wait_timer: 1 }] } }));
  sim.at(2 * MIN, (s) => ({ ...s, deployments: { 802: [reviewerDeployment] } }));
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.equal(r.json.approvals[0].gate, 'reviewers');
  assert.ok(mergeGroupLookups(sim).length >= 2);
});

for (const step of ['runs', 'jobs', 'pending_deployments']) {
  test(`the 15-second approval lookup deadline aborts a stalled ${step} read and resumes queue polling`, async () => {
    const { sim } = approvalQueue();
    const matches = (args: readonly string[]) =>
      step === 'runs' ? isGroupLookup(args) : endpoint(args) === `repos/o/r/actions/runs/802/${step}`;
    sim.override(matches, () => ({ status: 200, exitCode: 0, stdout: '', stderr: '', hang: true }));
    const elapsed: number[] = [];
    const r = await land(
      sim,
      ['o/r#7', '--method', 'rebase'],
      {},
      {
        onCall: (req) => {
          if (!matches(req.args)) return;
          const start = sim.clock.monotonic();
          req.signal.addEventListener('abort', () => elapsed.push(sim.clock.monotonic() - start), { once: true });
        },
      },
    );
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    assert.equal(r.json.outcome, 'merged');
    assert.ok(elapsed.length > 0);
    for (const ms of elapsed) assert.equal(ms, 15_000);
  });
}

test('a transient deployment error retries on the next lookup across a wall-clock correction', async () => {
  const { sim, clock } = approvalQueue();
  const wallTime = clock.now.bind(clock);
  const attempts: number[] = [];
  sim.override(
    (args) => endpoint(args)?.endsWith('/802/pending_deployments') === true,
    () => {
      attempts.push(clock.monotonic());
      if (attempts.length > 1) return;
      clock.now = () => wallTime() - MIN;
      return { status: 502, exitCode: 1, stderr: 'gh: Bad Gateway (HTTP 502)', stdout: '' };
    },
  );
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.deepEqual(
    attempts,
    mergeGroupLookups(sim).map((c) => c.at),
  );
  assert.equal(attempts.length, 2);
});

test('a failed merge-group run lookup leaves the queue wait running', async () => {
  const { sim } = approvalQueue();
  sim.override(isGroupLookup, forbidden);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.outcome, 'merged');
  assert.equal(r.json.approvals, undefined);
  assert.ok(mergeGroupLookups(sim).length >= 2);
});

/**
 * A queue that drops the PR for failed checks, whose removal event names the merge group commit MG
 * (or `beforeCommit`). Asserts what every case shares: MERGE_QUEUE_DROPPED, outcome queue-dropped.
 */
async function droppedForChecks(
  o: {
    reason?: string;
    beforeCommit?: string | null;
    runs?: () => ProcResultLike;
    /** Replaces the removal commit read (a schema without beforeCommit). */
    commitRead?: () => ProcResultLike;
    shutdown?: Shutdown;
    onCall?: (req: ProcRequest) => void;
    exitCode?: number;
  } = {},
) {
  const w = queueWorld((ms) => (ms < 2 * MIN ? 'queued' : 'dropped'), {
    removed: {
      reason: o.reason ?? 'failed_checks',
      actor: null,
      beforeCommit: o.beforeCommit === undefined ? MG : o.beforeCommit,
    },
  });
  if (o.runs) w.sim.override(isGroupLookup, o.runs);
  if (o.commitRead) w.sim.override(isRemovalCommitRead, o.commitRead);
  green(w.sim, w.t, 2 * MIN);
  const r = await land(
    w.sim,
    ['o/r#7', '--method', 'rebase'],
    {},
    { ...(o.shutdown ? { shutdown: o.shutdown } : {}), ...(o.onCall ? { onCall: o.onCall } : {}) },
  );
  assert.equal(r.exitCode, o.exitCode ?? EXIT.STATE, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'queue-dropped');
  assert.equal(s.exitCode, EXIT.STATE);
  assert.equal(s.reason, 'MERGE_QUEUE_DROPPED');
  assert.equal(s.error?.code, 'MERGE_QUEUE_DROPPED');
  assert.deepEqual(s.next, ['ghx pr status o/r#7']);
  assert.equal(puts(w.sim), 0);
  return { ...w, r, s };
}

test('issue #11: a failed_checks drop looks up the merge group runs of its beforeCommit: runIds, failed first, and ci why -R in the hint', async () => {
  const timeouts: (number | undefined)[] = [];
  const { sim, s } = await droppedForChecks({
    runs: runsReply(groupRun(801, 'success'), groupRun(802, 'failure'), groupRun(803, 'failure', { sha: H })),
    onCall: (req) => {
      if (isRemovalCommitRead([...req.args]) || isGroupLookup(req.args)) timeouts.push(req.timeoutMs);
    },
  });
  assert.equal(removalCommitReads(sim).length, 1, 'beforeCommit is read once, after the drop');
  const calls = mergeGroupLookups(sim);
  assert.equal(calls.length, 1, 'one lookup');
  assert.equal(query(calls[0]?.argv ?? []).head_sha, MG, 'by the merge group commit, not the PR head');
  assert.deepEqual(s.error?.details?.runIds, [802, 801], 'the failed run first; another commit is not one of them');
  assert.equal(s.error?.details?.reason, 'failed_checks');
  assert.match(
    s.error?.hint ?? '',
    /See why its merge group failed: ghx ci why run:802 -R o\/r \(all its runs: details\.runIds\)/,
  );
  assert.match(s.error?.hint ?? '', /ghx pr status o\/r#7/);
  // Both reads share the DROP_RUNS_LOOKUP_MS budget (the fake clock stands still between them).
  assert.deepEqual(timeouts, [DROP_RUNS_LOOKUP_MS, DROP_RUNS_LOOKUP_MS]);
});

test('issue #11: the failing run still in progress ranks before a green one; ci why names it', async () => {
  const { s } = await droppedForChecks({ runs: runsReply(groupRun(801, 'success'), groupRun(802, null)) });
  assert.deepEqual(s.error?.details?.runIds, [802, 801]);
  assert.match(s.error?.hint ?? '', /See why its merge group failed: ghx ci why run:802 -R o\/r/);
});

test('issue #11: only green merge group runs: runIds, but the hint never sends ci why to a run that passed', async () => {
  const { s } = await droppedForChecks({ runs: runsReply(groupRun(801, 'success'), groupRun(804, 'skipped')) });
  assert.deepEqual(s.error?.details?.runIds, [801, 804]);
  assert.doesNotMatch(s.error?.hint ?? '', /ghx ci why/);
  assert.match(s.error?.hint ?? '', /Its merge group's runs are in details\.runIds/);
});

test('issue #11: no merge_group run on the beforeCommit: MERGE_QUEUE_DROPPED (exit 9) without runIds', async () => {
  const { sim, s } = await droppedForChecks({ runs: runsReply() });
  assert.equal(mergeGroupLookups(sim).length, 1);
  assert.equal(s.error?.details?.runIds, undefined);
  assert.doesNotMatch(s.error?.hint ?? '', /ghx ci why/);
  assert.match(s.error?.hint ?? '', /ghx pr status o\/r#7/);
});

test('issue #11: GitHub gives the removal no beforeCommit (null): no run lookup, no runIds', async () => {
  const { sim, s } = await droppedForChecks({ beforeCommit: null, runs: runsReply(groupRun(802, 'failure')) });
  assert.equal(removalCommitReads(sim).length, 1);
  assert.equal(mergeGroupLookups(sim).length, 0);
  assert.equal(s.error?.details?.runIds, undefined);
});

test('issue #11: a schema without beforeCommit (older GHES) fails only the one-off read: no runIds, the queue wait unaffected', async () => {
  const { sim, s } = await droppedForChecks({
    runs: runsReply(groupRun(802, 'failure')),
    commitRead: () =>
      reply(
        ok({
          data: null,
          errors: [{ message: "Field 'beforeCommit' doesn't exist on type 'RemovedFromMergeQueueEvent'" }],
        }),
      ),
  });
  assert.equal(removalCommitReads(sim).length, 1, 'tried once, not retried');
  assert.equal(mergeGroupLookups(sim).length, 0);
  assert.equal(s.error?.details?.runIds, undefined);
});

test("issue #11: the one-off read finds a different removal than the drop's (createdAt differs): its beforeCommit is not used", async () => {
  const { sim, s } = await droppedForChecks({
    runs: runsReply(groupRun(802, 'failure')),
    commitRead: () => reply(removalCommitReply({ createdAt: '2026-10-22T13:00:00Z', beforeCommit: MG })),
  });
  assert.equal(removalCommitReads(sim).length, 1);
  assert.equal(mergeGroupLookups(sim).length, 0);
  assert.equal(s.error?.details?.runIds, undefined);
});

test('issue #11: the run lookup fails: MERGE_QUEUE_DROPPED (exit 9) without runIds, never another error', async () => {
  // Upper case as well: the reason is compared without case.
  const { sim, s } = await droppedForChecks({ reason: 'FAILED_CHECKS', runs: forbidden });
  assert.equal(mergeGroupLookups(sim).length, 1, 'tried once, not retried');
  assert.equal(s.error?.details?.reason, 'FAILED_CHECKS');
  assert.equal(s.error?.details?.runIds, undefined);
  assert.doesNotMatch(s.error?.hint ?? '', /ghx ci why/);
});

test('issue #11: a signal during the run lookup still reports the drop (queue-dropped, exit 9 in the summary), never "interrupted, still queued"', async () => {
  const shutdown = createShutdown();
  const { r, s } = await droppedForChecks({
    shutdown,
    runs: () => {
      shutdown.trigger('SIGINT');
      return { status: 200, exitCode: 0, stdout: '', stderr: '', hang: true };
    },
    // The process exit is the signal's: the stream runner's rule for any summary after a signal. The
    // summary itself is the drop (exitCode 9, checked in droppedForChecks), with no re-land advice.
    exitCode: EXIT.SIGINT,
  });
  assert.equal(r.forced, false, 'the summary went out within the grace window');
  assert.equal(s.error?.details?.runIds, undefined);
  assert.ok(!s.next.some((n) => n.startsWith('ghx pr land')), 'never "the PR stays queued: land again"');
});

test('issue #11: a drop for another reason does not look up runs', async () => {
  const { sim, s } = await droppedForChecks({ reason: 'merge_conflict', runs: runsReply(groupRun(802, 'failure')) });
  assert.equal(removalCommitReads(sim).length, 0);
  assert.equal(mergeGroupLookups(sim).length, 0);
  assert.equal(s.error?.details?.runIds, undefined);
});

test('a push while queued takes the PR out of the queue: HEAD_MOVED (exit 9), not queue-dropped', async () => {
  const { sim, t } = queueWorld((ms) => (ms < MIN ? 'queued' : 'pushed'));
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase']);
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.error?.code, 'HEAD_MOVED');
  assert.equal(s.error?.details?.actual, NEW);
});

test('--foreground in the queue: pending (exit 15, in-merge-queue); the identical re-run resumes the wait without a second enqueue', async () => {
  const { sim, t, q } = queueWorld((ms) => (ms < 12 * MIN ? 'queued' : 'merged'));
  green(sim, t, 2 * MIN);
  const artifacts = mkdtempSync(join(scratchDir(), 'land-'));
  const argv = ['pr', 'land', 'o/r#7', '--method', 'rebase', '--foreground'];
  const first = await runIn(sim, argv, artifacts);
  assert.equal(first.exitCode, EXIT.CI_PENDING_RESUME, first.stdout);
  const a = LandSummary.parse(first.json);
  assert.equal(a.outcome, 'pending');
  assert.equal(a.reason, 'in-merge-queue');
  assert.equal(a.merge?.queued, true);
  assert.equal(a.merge?.merged, false);
  assert.equal(a.merge?.queue?.state, 'AWAITING_CHECKS');
  assert.deepEqual(a.next, ['ghx pr land o/r#7 --method rebase --foreground']);
  assert.match(JSON.stringify(first.json.warnings), /WAIT_FOREGROUND_RETURN.*still in the merge queue/);
  assert.ok(sim.clock.monotonic() <= 9 * MIN + 30_000, 'returned under the Bash cap');

  const second = await runIn(sim, argv, artifacts);
  assert.equal(second.exitCode, EXIT.OK, second.stdout);
  const b = LandSummary.parse(second.json);
  assert.equal(b.outcome, 'merged');
  assert.equal(b.merge?.mergeCommit, MC);
  assert.equal(b.merge?.queue?.alreadyQueued, true, 'the re-run found it queued and only waited');
  assert.equal(q.enqueues, 1);
  assert.equal(puts(sim), 0);
});

test('--dry-run with a merge queue: would-queue, the plan is the enqueue, nothing is sent', async () => {
  const { sim, t, q } = queueWorld(() => 'queued');
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7', '--method', 'rebase', '--dry-run']);
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'would-queue');
  assert.equal(s.plan?.via, 'queue');
  assert.equal(s.plan?.request.method, 'POST');
  assert.deepEqual(s.next, ['ghx pr land o/r#7 --method rebase']);
  assert.equal(q.enqueues, 0);
  assert.deepEqual(sim.mutations(), []);
});

test("a merge queue with another method than the one asked for: MERGE_BLOCKED (exit 6) naming the queue's; nothing sent", async () => {
  const { sim, t, q } = queueWorld(() => 'queued');
  green(sim, t, 2 * MIN);
  const r = await land(sim, ['o/r#7']);
  assert.equal(r.exitCode, EXIT.POLICY, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.error?.code, 'MERGE_BLOCKED');
  assert.match(JSON.stringify(s.error?.details), /METHOD_NOT_ALLOWED/);
  assert.match(s.error?.hint ?? '', /--method rebase/);
  assert.equal(q.enqueues, 0);
  assert.equal(puts(sim), 0);
});

test('pr land returns the required PR-head deployment before attempting a merge', async () => {
  const { sim, t } = world();
  sim.o.required = [t.name];
  sim.at(0, (s) => ({
    ...s,
    checks: { [H]: [{ ...t, status: 'waiting' }] },
    deployments: { 600: [reviewerDeployment] },
  }));
  const r = await land(sim, ['o/r#7', '--expect-head', H, '--foreground']);
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'awaiting-approval');
  assert.equal(s.reason, 'deployment-approval');
  assert.equal(s.wait?.approvals?.[0]?.environment, 'production');
  assert.equal(r.json.wait.approvals[0].required, true);
  assert.deepEqual(s.next, [`ghx pr land o/r#7 --expect-head ${H} --through-approval --foreground`]);
  assert.deepEqual(sim.mutations(), []);
  const preview = await land(sim, ['7', '-R', 'o/r', '--dry-run']);
  assert.equal(preview.exitCode, EXIT.CI_AWAITING_APPROVAL, preview.stdout);
  assert.deepEqual(preview.json.next, ['ghx pr land 7 --through-approval -R o/r --dry-run']);
  assert.deepEqual(preview.json.wait.next, preview.json.next);
  green(sim, t, 3 * MIN);
  const through = await land(sim, ['o/r#7', '--through-approval']);
  assert.equal(through.exitCode, EXIT.OK, through.stdout);
  assert.equal(puts(sim), 1);
});

test('red CI takes precedence over a deployment approval when landing', async () => {
  const { sim, t } = world();
  sim.at(0, (s) => ({
    ...s,
    checks: {
      [H]: [
        { ...t, status: 'completed', conclusion: 'failure', completedAt: 0 },
        { ...t, id: 27, name: 'deploy', status: 'waiting' },
      ],
    },
    deployments: { 600: [reviewerDeployment] },
  }));
  const r = await land(sim, ['7', '-R', 'o/r']);
  assert.equal(r.exitCode, EXIT.CI_RED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.reason, 'red-while-gated');
  assert.deepEqual(s.next, ['ghx ci why o/r#7']);
  assert.equal(puts(sim), 0);
});

test('land waits for approval before waiving a failure shared with main', async () => {
  const { sim, t } = world({ merge: ['MERGEABLE', 'UNSTABLE'] });
  const failed = {
    ...t,
    status: 'completed' as const,
    conclusion: 'failure',
    completedAt: 0,
    tests: ['src/a.test.ts > flaky'],
  };
  const deploy = { ...t, id: 27, runId: 601, name: 'deploy', status: 'waiting' as const };
  sim.o.mainRuns = [
    { id: 950, jobs: [{ ...failed, id: 9501, runId: 950, startedAt: -60 * MIN, completedAt: -50 * MIN }] },
  ];
  sim.at(0, (s) => ({ ...s, checks: { [H]: [failed, deploy] }, deployments: { 601: [reviewerDeployment] } }));
  sim.at(3 * MIN, (s) => ({
    ...s,
    checks: { [H]: [failed, { ...deploy, status: 'completed', conclusion: 'success', completedAt: 3 * MIN }] },
  }));
  const gated = await land(sim, ['o/r#7']);
  assert.equal(gated.exitCode, EXIT.CI_AWAITING_APPROVAL, gated.stdout);
  assert.equal(puts(sim), 0);
  const through = await land(sim, ['o/r#7', '--through-approval']);
  assert.deepEqual(through.json.wait.merge.waivers, ['CI_RED']);
  assert.equal(through.exitCode, EXIT.OK, through.stdout);
  assert.equal(puts(sim), 1);
});

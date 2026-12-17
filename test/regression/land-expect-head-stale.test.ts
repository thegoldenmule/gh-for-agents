// Issue #12. Guards pr land started just after a force-push: GitHub's PR commits list already had the
// pushed SHA while the PR itself still reported the previous head, so the wait took the SHA as passed
// (EXPECT_HEAD_PASSED), bound the previous head and stopped with exit 12 once the pushed one showed. land
// waits until the expected head (--expect-head, or the pushed local HEAD) is the PR's head itself, and
// ends EXPECT_HEAD_NOT_SEEN (superseded, exit 12) if it never is. ci wait keeps following forward
// (test/commands/ci-wait-expect-head.test.ts).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXPECT_HEAD_DEFAULT_WAIT_MS, EXPECT_HEAD_WAIT_MS } from '../../src/ci/wait/driver.ts';
import { LandSummary } from '../../src/commands/pr/land.ts';
import type { Git } from '../../src/git/index.ts';
import type { ProcessRunner } from '../../src/proc/runner.ts';
import {
  drive,
  endpoint,
  GitHubSim,
  type ProcResultLike,
  reviewerDeployment,
  type SimJob,
  sha,
  startWait,
} from '../commands/ci-wait-world.ts';
import { put409 } from '../commands/pr-merge-world.ts';
import { CONFIG } from '../commands/pr-status-world.ts';
import { EXIT } from '../contract/exit-table.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { fakeGit, gitCheckout } from '../helpers/fake-git.ts';
import { runInProcess, scratchDir } from '../helpers/harness.ts';
import {
  isMergeable,
  isPrCommits,
  isQ1,
  isQ2,
  mergeableReply,
  prCommitsReply,
  q1Pr,
  q1Reply,
  q2Reply,
} from '../unit/pr/snapshot-fixture.ts';

const PREV = sha('a');
const PUSHED = sha('b');
const MC = sha('e');
const MIN = 60_000;

const reply = (r: { exitCode: number; stdout: string; stderr: string }): ProcResultLike => ({ status: 200, ...r });
const isPut = (argv: string[]) => argv.includes('PUT') && endpoint(argv) === 'repos/o/r/pulls/7/merge';
const puts = (sim: GitHubSim) => sim.calls.filter((c) => isPut(c.argv)).length;
const codes = (r: { json: { warnings?: { code: string }[] } }) => (r.json.warnings ?? []).map((w) => w.code);

/**
 * The previous head is green (from the start, or at `prevGreenAt`) and mergeable. The PR's commits list already holds the pushed SHA (its
 * previous-head commits diverged: a rebase or amend), but the PR reports the previous head until `flipAt`
 * (never, when unset). The pushed head's check goes green 3 min after it shows.
 */
function world(o: { flipAt?: number; prevGreenAt?: number } = {}) {
  const clock = new FakeClock();
  const done = (j: SimJob, at: number): SimJob => ({
    ...j,
    status: 'completed',
    conclusion: 'success',
    completedAt: at,
  });
  const t: SimJob = { id: 21, runId: 600, name: 'test', status: 'in_progress', startedAt: 0 };
  const u: SimJob = { id: 22, runId: 601, name: 'test', status: 'in_progress', startedAt: 0 };
  const sim = new GitHubSim(
    clock,
    { pr: { state: 'open', head: PREV }, checks: { [PREV]: [o.prevGreenAt === undefined ? done(t, 0) : t] } },
    { config: CONFIG, prCommits: [PUSHED] },
  );
  const { flipAt, prevGreenAt } = o;
  if (prevGreenAt !== undefined) {
    sim.at(prevGreenAt, (s) => {
      s.checks[PREV] = [done(t, prevGreenAt)];
      return s;
    });
  }
  if (flipAt !== undefined) {
    sim.at(flipAt, (s) => {
      s.pr = { ...s.pr, head: PUSHED };
      s.checks[PUSHED] = [{ ...u, startedAt: flipAt }];
      return s;
    });
    sim.at(flipAt + 3 * MIN, (s) => {
      s.checks[PUSHED] = [done({ ...u, startedAt: flipAt }, flipAt + 3 * MIN)];
      return s;
    });
  }
  // The PR snapshot's GraphQL mirrored from the sim (as in test/commands/pr-land.test.ts), plus the PUT.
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
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      },
      { contexts },
    );
    return reply(q1Reply(pr));
  });
  sim.override(isMergeable, () =>
    reply(mergeableReply('MERGEABLE', { head: sim.stateAt().pr.head, mergeState: 'CLEAN' })),
  );
  sim.override(isQ2, () => reply(q2Reply({ children: { nodes: [] } })));
  sim.override(isPrCommits, () => reply(prCommitsReply([sim.stateAt().pr.head], { head: sim.stateAt().pr.head })));
  // The PUT body's sha (stdin), which the sim's overrides do not see: runner() records it.
  let putSha: string | undefined;
  sim.override(isPut, () => {
    // As GitHub does: a merge pinned to another SHA than the head is refused, so a wrong pin fails loudly.
    if (putSha !== sim.stateAt().pr.head) return { status: 409, ...put409() };
    sim.at(clock.monotonic(), (s) => ({ ...s, pr: { ...s.pr, state: 'closed', merged: true, mergeCommit: MC } }));
    return {
      status: 200,
      exitCode: 0,
      stdout: JSON.stringify({ sha: MC, merged: true, message: 'merged' }),
      stderr: '',
    };
  });
  /** The sim's runner, recording the PUT's sha and, given `calls`, every gh argv this process sends. */
  const runner = (calls?: string[][]): ProcessRunner => {
    const base = sim.runner();
    return (req) => {
      calls?.push([...req.args]);
      if (isPut([...req.args])) putSha = (JSON.parse(req.stdin ?? '{}') as { sha?: string }).sha;
      return base(req);
    };
  };
  return { clock, sim, runner };
}
type World = ReturnType<typeof world>;

function startLand(w: World, argv: string[], o: { git?: Git; artifacts?: string; calls?: string[][] } = {}) {
  const artifacts = o.artifacts ?? mkdtempSync(join(scratchDir(), 'land-'));
  let done = false;
  const p = runInProcess(['pr', 'land', ...argv], {
    proc: w.runner(o.calls),
    git: o.git ?? fakeGit({}),
    clock: w.clock,
    env: { GHX_ARTIFACT_DIR: artifacts, CLAUDE_CODE_SESSION_ATTENDED: '1' },
  }).then((r) => {
    done = true;
    return r;
  });
  return { p, artifacts, isDone: () => done };
}

async function land(w: World, argv: string[], git?: Git) {
  const run = startLand(w, argv, git ? { git } : {});
  await drive(w.sim, run.isDone, { stepMs: 5_000, maxMs: 2 * 3_600_000 });
  return run.p;
}

/** The cwd is the PR branch with PUSHED committed and pushed (the local-HEAD default), its config on disk. */
function pushedCheckout(): Git {
  const toplevel = mkdtempSync(join(scratchDir(), 'checkout-'));
  mkdirSync(join(toplevel, '.github'));
  writeFileSync(join(toplevel, '.github', 'ghx.json'), JSON.stringify(CONFIG));
  return gitCheckout('o/r', { toplevel, branch: 'feat/x', refs: { HEAD: PUSHED, '@{u}': PUSHED } });
}

for (const [name, argv, git] of [
  ['--expect-head', ['o/r#7', '--expect-head', PUSHED.slice(0, 7)], undefined],
  ['the pushed local HEAD', ['o/r#7'], pushedCheckout],
] as const) {
  test(`#12 (${name}): the commits list has the pushed SHA before the head does; land binds and merges the pushed head`, async () => {
    const w = world({ flipAt: 40_000 });
    const r = await land(w, [...argv], git?.());
    assert.equal(r.exitCode, EXIT.OK, r.stdout);
    const s = LandSummary.parse(r.json);
    assert.equal(s.outcome, 'merged');
    assert.equal(s.headSha, PUSHED, 'bound to the expected head, not the previous one');
    assert.equal(s.merge?.plan.request.body.sha, PUSHED, 'the merge is pinned to the expected head');
    assert.equal(puts(w.sim), 1);
    assert.ok(!codes(r).includes('EXPECT_HEAD_PASSED'), r.stdout);
    assert.ok(!codes(r).includes('EXPECT_HEAD_DEFAULT_SKIPPED'), r.stdout);
  });
}

test('#12: --expect-head that never becomes the head (only in the commits list) is EXPECT_HEAD_NOT_SEEN, exit 12; no PUT', async () => {
  const w = world();
  const { clock, sim } = w;
  const run = startLand(w, ['o/r#7', '--expect-head', PUSHED.slice(0, 7)]);
  await clock.advance(EXPECT_HEAD_WAIT_MS - 20_000);
  assert.equal(run.isDone(), false, 'it keeps waiting for the head within the bound');
  await drive(sim, run.isDone, { stepMs: 5_000, maxMs: 5 * MIN });
  const r = await run.p;
  assert.equal(r.exitCode, EXIT.SUPERSEDED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.reason, 'expect-head-not-seen');
  assert.equal(s.wait?.outcome, 'superseded');
  assert.equal(s.headSha, PREV);
  assert.deepEqual(s.next, ['ghx pr status o/r#7']);
  assert.ok(codes(r).includes('EXPECT_HEAD_NOT_SEEN'), r.stdout);
  assert.ok(!codes(r).includes('EXPECT_HEAD_PASSED'), r.stdout);
  const warning = (r.json.warnings as { code: string; message: string }[]).find(
    (x) => x.code === 'EXPECT_HEAD_NOT_SEEN',
  );
  assert.match(warning?.message ?? '', /never became the head/);
  assert.equal(sim.callsTo('repos/o/r/pulls/7/commits').length, 0, 'the commits list is not consulted');
  assert.equal(puts(sim), 0);
});

test('#12: the pushed local HEAD that never becomes the head is EXPECT_HEAD_NOT_SEEN after the default bound, exit 12; no PUT', async () => {
  const w = world();
  const { clock, sim } = w;
  const run = startLand(w, ['7', '-R', 'o/r', '--dry-run'], { git: pushedCheckout() });
  await clock.advance(EXPECT_HEAD_DEFAULT_WAIT_MS - 20_000);
  assert.equal(run.isDone(), false);
  await drive(sim, run.isDone, { stepMs: 5_000, maxMs: 5 * MIN });
  const r = await run.p;
  assert.equal(r.exitCode, EXIT.SUPERSEDED, r.stdout);
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'not-merged');
  assert.equal(s.reason, 'expect-head-not-seen');
  assert.equal(s.headSha, PREV);
  assert.ok(codes(r).includes('EXPECT_HEAD_NOT_SEEN'), r.stdout);
  assert.ok(!codes(r).includes('EXPECT_HEAD_DEFAULT_SKIPPED'), 'it does not bind the previous head instead');
  const warning = (r.json.warnings as { code: string; message: string }[]).find(
    (x) => x.code === 'EXPECT_HEAD_NOT_SEEN',
  );
  assert.match(warning?.message ?? '', /\(the local HEAD\) never became the head/);
  assert.match(
    warning?.message ?? '',
    new RegExp(`To land ${PREV.slice(0, 7)}, pass --expect-head ${PREV.slice(0, 7)}`),
  );
  assert.deepEqual(s.next, ['ghx pr status o/r#7', `ghx pr land 7 --expect-head ${PREV.slice(0, 7)} -R o/r --dry-run`]);
  assert.ok(clock.monotonic() < EXPECT_HEAD_WAIT_MS, 'the default keeps its own, shorter bound');
  assert.equal(sim.callsTo('repos/o/r/pulls/7/commits').length, 0, 'the commits list is not consulted');
  assert.equal(puts(sim), 0);
});

test('#12: a land following a ci wait does not adopt its answer for another head than the pushed local HEAD', async () => {
  // A ci wait --until mergeable (no checkout: no expectation) leads and answers green on the previous head
  // at 30 s. The land that follows it expects the pushed local HEAD: it adopts nothing, takes over once the
  // leader is gone, and lands the pushed head itself.
  const w = world({ prevGreenAt: 30_000, flipAt: 60_000 });
  const { clock, sim } = w;
  const leader = startWait(sim, ['o/r#7', '--until', 'mergeable']);
  await clock.advance(5_000);
  const follower = startLand(w, ['o/r#7'], { git: pushedCheckout(), artifacts: leader.artifacts });
  await drive(sim, () => leader.isDone() && follower.isDone(), { stepMs: 5_000, maxMs: 60 * MIN });
  const lead = await leader.p;
  assert.equal(lead.exitCode, EXIT.OK, lead.stdout);
  assert.equal(lead.json.results[0].headSha, PREV, 'the leader answered for the previous head');
  const r = await follower.p;
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.ok(codes(r).includes('WAIT_ATTACHED'), 'it did follow the leader');
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.headSha, PUSHED);
  assert.equal(s.merge?.plan.request.body.sha, PUSHED);
  assert.equal(puts(sim), 1);
});

test('#12: a land outside a checkout of the repo (no default to look for) adopts the matching answer it follows', async () => {
  // No local HEAD can be expected here, so the follower need not wait out the leader to resolve one: it
  // adopts the leader's green answer for the head as it is and merges it, without polling CI itself.
  const w = world({ prevGreenAt: 30_000 });
  const { clock, sim } = w;
  const leader = startWait(sim, ['o/r#7', '--until', 'mergeable']);
  await clock.advance(5_000);
  const calls: string[][] = [];
  const follower = startLand(w, ['o/r#7'], { artifacts: leader.artifacts, calls });
  await drive(sim, () => leader.isDone() && follower.isDone(), { stepMs: 5_000, maxMs: 60 * MIN });
  const lead = await leader.p;
  assert.equal(lead.exitCode, EXIT.OK, lead.stdout);
  const r = await follower.p;
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.ok(codes(r).includes('WAIT_ATTACHED'), 'it did follow the leader');
  const s = LandSummary.parse(r.json);
  assert.equal(s.outcome, 'merged');
  assert.equal(s.headSha, PREV);
  assert.equal(s.wait?.outcome, lead.json.results[0].outcome, "the leader's answer");
  assert.equal(
    calls.filter((a) => /\/check-runs$/.test(endpoint(a) ?? '')).length,
    0,
    'adopted: it never polled the checks itself',
  );
  assert.equal(puts(sim), 1);
});

test('a land follower reports a live deployment gate for its pushed head', async () => {
  const w = world({ flipAt: 0 });
  w.sim.at(0, (s) => ({
    ...s,
    checks: { [PUSHED]: [{ id: 22, runId: 601, name: 'deploy', status: 'waiting' }] },
    deployments: { 601: [reviewerDeployment] },
  }));
  const leader = startWait(w.sim, ['o/r#7', '--through-approval']);
  await w.clock.advance(5_000);
  const follower = startLand(w, ['7', '-R', 'o/r', '--dry-run'], {
    artifacts: leader.artifacts,
    git: pushedCheckout(),
  });
  await drive(w.sim, follower.isDone, { stepMs: 5_000, maxMs: 5 * MIN });
  const r = await follower.p;
  assert.equal(r.exitCode, EXIT.CI_AWAITING_APPROVAL, r.stdout);
  assert.equal(r.json.wait.approvals[0].environment, 'production');
  assert.deepEqual(r.json.next, ['ghx pr land 7 --through-approval -R o/r --dry-run']);
  assert.equal(leader.isDone(), false);
  await drive(w.sim, leader.isDone, { stepMs: 5_000, maxMs: 5 * MIN });
  assert.equal((await leader.p).exitCode, EXIT.OK);
  assert.equal(puts(w.sim), 0);
});

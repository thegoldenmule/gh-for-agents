// Resume after SIGKILL (02 §11.1; R21 end to end): the real bin is killed mid-wait with no chance to
// clean up, and the identical re-run resumes from the state on disk: `resumed: true`, its first polls are
// conditional (the stored ETags), and no baseline, expected-set, ETA or diagnosis call is repeated.
// The scenario is recorded from two in-process runs on the sim (run 2's conditional GETs carry
// If-None-Match, a different fake-gh key from run 1's), so the spawned runs replay exactly those replies.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createShutdown } from '../../src/core/signals.ts';
import { type Recorded, recordingRunner, writeScenario } from '../commands/ci-wait-record.ts';
import { drive, GitHubSim, type SimState, sha, startWait } from '../commands/ci-wait-world.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { scratchDir } from '../helpers/harness.ts';
import { spawnGhx } from '../helpers/spawn.ts';
import { dirs } from './ci-wait-scenario.ts';
import { EXIT } from './exit-table.ts';

const H = sha('a');
const ARGV = ['o/r#7', '--until', 'settled'];
/**
 * Calls a resumed run must not repeat: PR commits (baseline), rules/branches (expected set), Actions (but
 * not the head's runs, which every poll lists), workflow files (job timeouts).
 */
const SETUP =
  /\/pulls\/7\/commits|\/rules\/|\/branches\/|\/actions\/(?!runs\?head_sha=[0-9a-f]{40}&per_page=100\b)|\/contents\/\.github\/workflows\//;

const state = (): SimState => ({
  pr: { state: 'open', head: H },
  checks: {
    [H]: [
      { id: 31, runId: 600, name: 'unit', status: 'completed', conclusion: 'failure', completedAt: 0 },
      { id: 32, runId: 600, name: 'e2e', status: 'in_progress', startedAt: 0 },
    ],
  },
});

/** One in-process run's first tick (diagnosis included), then SIGTERM so the lock is released. */
async function recordRun(sim: GitHubSim, artifacts: string, rec: Recorded[]): Promise<void> {
  const shutdown = createShutdown();
  const run = startWait(sim, ARGV, { proc: recordingRunner(sim, rec), artifacts, shutdown });
  await drive(sim, () => false, { stepMs: 5_000, maxMs: 5_000 }).catch(() => {});
  shutdown.trigger('SIGTERM');
  await drive(sim, run.isDone, { maxMs: 10_000 });
}

const logLines = (path: string) =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

// Generous: every gh call spawns a fake-gh process, which takes far longer while the whole suite runs in
// parallel (15 s logged only 11 of 19 calls there; alone the test takes ~3 s). The polls of one spawned run
// share a deadline that ends before spawnGhx's own timeout, so a poll that gives up reports why.
const SPAWN_TIMEOUT_MS = 75_000;
const pollDeadline = (): number => Date.now() + SPAWN_TIMEOUT_MS - 5_000;

/** Poll (real time) until `done()` holds; throws `fail()` once the epoch-ms `deadline` passes. */
async function pollUntil(done: () => boolean, fail: () => string, deadline: number): Promise<void> {
  while (!done()) {
    if (Date.now() > deadline) throw new Error(fail());
    await new Promise((r) => setTimeout(r, 25));
  }
}

const waitForCalls = (path: string, n: number, deadline: number): Promise<void> =>
  pollUntil(
    () => logLines(path).length >= n,
    () => `only ${logLines(path).length}/${n} gh calls logged`,
    deadline,
  );

/**
 * Whether the first tick's final save is on disk: a wait state that the index names (a save writes the
 * state, then the index) and that carries both job `jobId`'s diagnosis and run `runId`'s workflow timeouts.
 * The diagnosis is saved mid-tick, before ensureTimeouts fetches the workflow file; only the tick's last
 * save carries the timeouts. Killing before it would make the resumed run fetch the workflow again.
 */
function firstTickSaved(artifacts: string, jobId: number, runId: number): boolean {
  if (!existsSync(artifacts)) return false;
  type Saved = { boundSha?: string; diagnoses?: Record<string, unknown>; timeouts?: Record<string, unknown> };
  const read = (f: string): Saved | undefined => {
    try {
      return JSON.parse(readFileSync(join(artifacts, f), 'utf8'));
    } catch {
      return undefined; // not written yet
    }
  };
  const files = readdirSync(artifacts, { recursive: true, encoding: 'utf8' }).filter((f) =>
    /(^|[/\\])ci-wait[/\\][^/\\]+\.json$/.test(f),
  );
  const indexed = new Set(files.filter((f) => f.endsWith('.index.json')).map((f) => read(f)?.boundSha));
  return files.some((f) => {
    if (f.endsWith('.index.json')) return false;
    const st = read(f);
    return (
      st?.diagnoses?.[String(jobId)] !== undefined &&
      st.timeouts?.[String(runId)] !== undefined &&
      indexed.has(st.boundSha)
    );
  });
}

/**
 * Run `then` once `ready` resolves, with the child still running. A failure kills the child (so the spawn
 * returns at once) and is the caller's to await: a timeout fails the test, not the process.
 */
function whenReady(child: ChildProcess, ready: Promise<void>, then: () => void): Promise<void> {
  const p = ready.then(then, (e: unknown) => {
    child.kill('SIGKILL');
    throw e;
  });
  p.catch(() => {}); // awaited after the spawn returns
  return p;
}

// ~3 s: two spawned runs, each replaying its calls through fake-gh processes.
test('SIGKILL mid-wait, then the identical command resumes with no repeated baseline or diagnosis calls', {
  timeout: 180_000,
}, async () => {
  const sim = new GitHubSim(new FakeClock(Date.now()), state());
  const rec: Recorded[] = [];
  const recArtifacts = join(dirs().dir, 'artifacts');
  await recordRun(sim, recArtifacts, rec);
  const run1Calls = rec.length;
  assert.ok(
    rec.some((c) => c.argv.some((a) => /\/actions\/jobs\/31\/logs/.test(a))),
    'run 1 diagnosed unit',
  );
  await recordRun(sim, recArtifacts, rec);
  const scenario = join(scratchDir(), `wait-resume-${process.pid}-${Date.now()}`);
  writeScenario(scenario, rec, 'recorded from two runs of the ci wait GitHub sim');

  const d = dirs();
  const artifacts = d.env(scenario).GHX_ARTIFACT_DIR;
  let killed1: Promise<void> | undefined;
  const r1 = await spawnGhx(['ci', 'wait', ...ARGV], {
    fakeGh: true,
    env: d.env(scenario),
    timeoutMs: SPAWN_TIMEOUT_MS,
    onSpawn: (child) => {
      // Killed once its whole first tick is done and saved (its calls, the diagnosis, the workflow timeouts
      // and the tick's final save), with no chance to clean up: no signal handler runs.
      const deadline = pollDeadline();
      const saved = waitForCalls(d.log, run1Calls, deadline).then(() =>
        pollUntil(
          () => firstTickSaved(artifacts, 31, 600),
          () => "run 1 logged its calls but never saved its first tick (job 31's diagnosis and run 600's timeouts)",
          deadline,
        ),
      );
      killed1 = whenReady(child, saved, () => child.kill('SIGKILL'));
    },
  });
  await killed1;
  assert.equal(r1.signal, 'SIGKILL');
  assert.equal(r1.stdout, '', 'a killed wait prints nothing');
  const setupBefore = logLines(d.log).filter((c) => SETUP.test(c.argv.join(' '))).length;
  assert.ok(setupBefore > 0);

  const before = logLines(d.log).length;
  let killed2: Promise<void> | undefined;
  const r2 = await spawnGhx(['ci', 'wait', ...ARGV], {
    fakeGh: true,
    env: d.env(scenario),
    timeoutMs: SPAWN_TIMEOUT_MS,
    onSpawn: (child) => {
      // The 200 ms only lets the last logged call's reply land, so the summary comes from the poll sleep.
      // It races nothing asserted below: the calls are already logged, `resumed` is fixed when the state is
      // loaded, and the next poll is seconds of real time away.
      killed2 = whenReady(child, waitForCalls(d.log, before + rec.length - run1Calls, pollDeadline()), () =>
        setTimeout(() => child.kill('SIGTERM'), 200),
      );
    },
  });
  await killed2;
  assert.equal(r2.exitCode, EXIT.SIGTERM, r2.stdout + r2.stderr);
  const s = JSON.parse(r2.stdout);
  assert.equal(s.resumed, true);
  assert.equal(s.outcome, 'interrupted');
  const run2 = logLines(d.log).slice(before);
  assert.deepEqual(
    run2.filter((c) => SETUP.test(c.argv.join(' '))).map((c) => c.argv.join(' ')),
    [],
    'no repeated baseline, expected-set, ETA, diagnosis or workflow-timeouts call',
  );
  const polls = run2.filter((c) => /repos\/o\/r\/(pulls\/7|commits\/)/.test(c.argv.join(' ')));
  assert.ok(polls.length > 0 && polls.every((c) => c.argv.some((a: string) => /^if-none-match:/i.test(a))));
});

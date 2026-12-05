// fetchJobLog over the spike §3.3 responses (gh/logs-api). Lives here rather than in test/commands/
// (03's ci-logs-fetch.test.ts) because there is no command yet; it drives createGh directly.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fetchJobLog, LOG_CAP_BYTES } from '../../../../src/ci/logs/fetch.ts';
import { isGhxError } from '../../../../src/core/errors.ts';
import { recorded } from '../../../commands/ci-why-world.ts';
import { ciEnv, notFound, repoOf } from '../_helpers.ts';

test('200: the log streams to <root>/<host>/<owner>/<repo>/logs/job-<id>.log, cleaned, with step segments', async () => {
  const env = ciEnv('logs-api');
  const r = await fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('cli/cli'), jobId: 119137909038 });
  assert.ok(r.ok);
  assert.equal(r.log.path, join(env.artifacts.root, 'github.com', 'cli', 'cli', 'logs', 'job-119137909038.log'));
  const text = readFileSync(r.log.path, 'utf8');
  assert.equal(r.log.bytes, Buffer.byteLength(text));
  assert.ok(text.startsWith('Current runner version'), 'no headers, BOM or timestamp');
  assert.ok(!text.includes('\u001b['), 'no ANSI');
  assert.ok(!/^\d{4}-\d{2}-\d{2}T/m.test(text), 'no timestamps');
  assert.ok(text.includes('##[error]Process completed with exit code 1.'));
  assert.ok(r.log.segments.some((s) => s.header === 'Run go mod tidy -diff' && s.ts !== null));
  // Only the cleaned log remains.
  assert.deepEqual(
    readdirSync(dirname(r.log.path)).filter((f) => f.startsWith('job-')),
    ['job-119137909038.log'],
  );
  env.fake.expectNoCall({ prefix: ['run', 'view'] });
  env.fake.expectNoMutations();
});

test('blob 404 (job still running): LOGS_NOT_READY warning, no file, no throw', async () => {
  const env = ciEnv('logs-api');
  const r = await fetchJobLog({
    gh: env.gh,
    artifacts: env.artifacts,
    repo: repoOf('vercel/next.js'),
    jobId: 119958724632,
  });
  assert.deepEqual(r.ok ? null : r.warning.code, 'LOGS_NOT_READY');
  assert.equal(
    existsSync(join(env.artifacts.root, 'github.com', 'vercel', 'next.js', 'logs', 'job-119958724632.log')),
    false,
  );
});

test('410 (expired): LOGS_UNAVAILABLE warning, not GH_FAILED, and not retried', async () => {
  const env = ciEnv('logs-api');
  const r = await fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('cli/cli'), jobId: 73871539329 });
  assert.deepEqual(r.ok ? null : r.warning.code, 'LOGS_UNAVAILABLE');
  assert.equal(env.fake.calls.filter((c) => c.argv[0] === 'api').length, 1);
});

test('a GitHub JSON 404 (no such job) is RUN_NOT_FOUND', async () => {
  const env = ciEnv();
  env.fake.on({ prefix: ['api'] }, notFound());
  await assert.rejects(fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 1 }), (e) =>
    isGhxError(e, 'RUN_NOT_FOUND'),
  );
  env.fake.expectCalls([['--version'], ['api', '--include', '-X', 'GET', 'repos/o/r/actions/jobs/1/logs']], {
    exhaustive: true,
  });
});

test('a log over the cap keeps only its tail and warns LOG_TRUNCATED (02 §11.4: 8 MB per log)', async () => {
  assert.equal(LOG_CAP_BYTES, 8 * 1024 * 1024);
  const env = ciEnv('logs-api');
  const r = await fetchJobLog({
    gh: env.gh,
    artifacts: env.artifacts,
    repo: repoOf('cli/cli'),
    jobId: 119137909038,
    maxBytes: 8192,
  });
  assert.ok(r.ok);
  assert.equal(r.log.warning?.code, 'LOG_TRUNCATED');
  assert.ok(r.log.omittedBytes > 0);
  const text = readFileSync(r.log.path, 'utf8');
  assert.ok(r.log.bytes <= 8192, `kept ${r.log.bytes} bytes`);
  assert.ok(!text.startsWith('Current runner version'), 'the head was dropped');
  assert.ok(text.includes('##[error]Process completed with exit code 1.'), 'the failure near the end is kept');
  assert.ok(text.endsWith('Cleaning up orphan processes\n'), 'the tail is intact');
  assert.equal(r.log.lines, text.split('\n').length - 1);
});

test('a log under the cap is kept whole, with no warning', async () => {
  const env = ciEnv('logs-api');
  const r = await fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('cli/cli'), jobId: 119137909038 });
  assert.ok(r.ok);
  assert.equal(r.log.warning, null);
  assert.equal(r.log.omittedBytes, 0);
});

// Issue #15: gh 2.97.0+ refuses a raw body carrying terminal escape sequences (HTTP 200, exit 1, no
// body). logs-api/escapes-allowed answers only the call with --allow-escape-sequences, and
// logs-api/escapes-refused only the call without it, as a gh 2.97.0+ would.
const ghVersion = (v: string) => ({ exitCode: 0, stdout: `gh version ${v} (2026-11-01)\n`, stderr: '' });
const logCalls = (calls: { argv: string[] }[]) => calls.filter((c) => c.argv[0] === 'api').map((c) => c.argv);
const LOGS = 'repos/o/r/actions/jobs/9150/logs';
const PLAIN = ['api', '--include', '-X', 'GET', '--hostname', 'github.com', LOGS];
const FLAGGED = ['api', '--include', '-X', 'GET', '--allow-escape-sequences', '--hostname', 'github.com', LOGS];
const jobFiles = (root: string) =>
  readdirSync(join(root, 'github.com', 'o', 'r', 'logs')).filter((f) => f.startsWith('job-'));

function assertCleanLog(r: Awaited<ReturnType<typeof fetchJobLog>>): void {
  assert.ok(r.ok);
  assert.ok(r.log.bytes > 0);
  const text = readFileSync(r.log.path, 'utf8');
  assert.ok(!text.includes('\u001b'), 'no escape sequences');
  assert.ok(text.includes(' FAIL  test/queue.test.ts > drains in order'));
}

test('gh 2.97.0+: the log is fetched with --allow-escape-sequences and the escapes are stripped', async () => {
  const env = ciEnv('logs-api');
  env.fake.on(['--version'], ghVersion('2.97.0'));
  const r = await fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 });
  assertCleanLog(r);
  assert.deepEqual(logCalls(env.fake.calls), [FLAGGED]);
});

for (const [label, version] of [
  ['an older gh (2.96.0)', ghVersion('2.96.0')],
  ['a source build (2.96.0-12-g1a2b3c4)', ghVersion('2.96.0-12-g1a2b3c4')],
  ['a dev build (gh version DEV)', { exitCode: 0, stdout: 'gh version DEV\n', stderr: '' }],
  ['a failed version probe', { exitCode: 1, stdout: '', stderr: 'gh: broken\n' }],
] as const) {
  test(`${label}: the plain call first; gh's refusal shows it knows the flag, so one retry with it`, async () => {
    const env = ciEnv('logs-api');
    env.fake.on(['--version'], version);
    const r = await fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 });
    assertCleanLog(r);
    assert.deepEqual(logCalls(env.fake.calls), [PLAIN, FLAGGED]);
  });
}

test('a refusal that survives the retry is GH_FAILED, reworded, never an empty log or advice to pass the flag', async () => {
  const env = ciEnv('logs-api');
  env.fake.on(['--version'], ghVersion('2.96.0'));
  env.fake.on(FLAGGED, recorded('logs-api/escapes-refused.json'));
  await assert.rejects(fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 }), (e) => {
    assert.ok(isGhxError(e, 'GH_FAILED'));
    assert.equal(e.message, 'gh refused to output the log for job 9150 because it contains terminal escape sequences.');
    // gh's "pass --allow-escape-sequences" advice is not passed on (details.argv still names the call ghx made).
    assert.doesNotMatch(`${e.message} ${e.hint ?? ''}`, /allow-escape/);
    assert.equal(e.details?.stderrTail, undefined);
    assert.equal(e.details?.status, 200);
    return true;
  });
  assert.deepEqual(logCalls(env.fake.calls), [PLAIN, FLAGGED], 'retried once, not again');
  assert.deepEqual(jobFiles(env.artifacts.root), [], 'no partial file');
});

test('gh 2.97.0+: a failure of the flagged call is not retried', async () => {
  const env = ciEnv('logs-api');
  env.fake.on(['--version'], ghVersion('2.97.0'));
  env.fake.on(FLAGGED, recorded('logs-api/escapes-refused.json'));
  await assert.rejects(fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 }), (e) =>
    isGhxError(e, 'GH_FAILED'),
  );
  assert.deepEqual(logCalls(env.fake.calls), [FLAGGED]);
  assert.deepEqual(jobFiles(env.artifacts.root), [], 'no partial file');
});

// pflag's own error, from a gh that does not know the flag (a fork, or a version probe that read high).
// It names the flag but is no refusal of escape sequences: GH_FAILED with gh's stderr, not reworded or retried.
const UNKNOWN_FLAG = {
  exitCode: 1,
  stdout: '',
  stderr: 'unknown flag: --allow-escape-sequences\n\nUsage:  gh api <endpoint> [flags]\n',
};

test('gh 2.97.0+ and "unknown flag: --allow-escape-sequences": plain GH_FAILED with the real stderrTail', async () => {
  const env = ciEnv('logs-api');
  env.fake.on(['--version'], ghVersion('2.97.0'));
  env.fake.on(FLAGGED, UNKNOWN_FLAG);
  await assert.rejects(fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 }), (e) => {
    assert.ok(isGhxError(e, 'GH_FAILED'));
    assert.doesNotMatch(e.message, /refused to output the log/);
    assert.match(e.message, /unknown flag: --allow-escape-sequences/);
    assert.match(String(e.details?.stderrTail), /^unknown flag: --allow-escape-sequences/);
    return true;
  });
  assert.deepEqual(logCalls(env.fake.calls), [FLAGGED], 'not retried without the flag');
  assert.deepEqual(jobFiles(env.artifacts.root), [], 'no partial file');
});

test('gh 2.96: a plain call failing with that stderr is not taken for a refusal, so no retry with the flag', async () => {
  const env = ciEnv('logs-api');
  env.fake.on(['--version'], ghVersion('2.96.0'));
  env.fake.on(PLAIN, UNKNOWN_FLAG);
  await assert.rejects(fetchJobLog({ gh: env.gh, artifacts: env.artifacts, repo: repoOf('o/r'), jobId: 9150 }), (e) => {
    assert.ok(isGhxError(e, 'GH_FAILED'));
    assert.match(String(e.details?.stderrTail), /unknown flag/);
    return true;
  });
  assert.deepEqual(logCalls(env.fake.calls), [PLAIN]);
});

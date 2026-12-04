// Issue #15. Guards: gh 2.97.0+ refuses a raw job log that carries terminal escape sequences (HTTP 200,
// exit 1, no body), and ci why reported the failed job with "logBytes":0 and an empty excerpt. Job-log
// capture passes --allow-escape-sequences on a gh that knows it and strips the escapes itself; a
// refusal that still happens surfaces as an error, never as an empty log.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { install, type World, why } from '../commands/ci-why-world.ts';
import { EXIT } from '../contract/exit-table.ts';
import { FakeGh } from '../helpers/fake-gh.ts';

const LOGS = 'repos/o/r/actions/jobs/9150/logs';

/** A red PR whose failed job's log comes from logs-api/escapes-allowed or logs-api/escapes-refused. */
const world: World = {
  slug: 'o/r',
  number: 15,
  headSha: 'e'.repeat(40),
  jobs: [{ id: 9150, runId: 9100, name: 'test', conclusion: 'failure', step: 'Run pnpm test' }],
};

function scene(ghVersion?: string): FakeGh {
  const fake = install(FakeGh.fromScenario('logs-api'), world);
  if (ghVersion) fake.on(['--version'], { exitCode: 0, stdout: `gh version ${ghVersion} (2026-11-01)\n`, stderr: '' });
  return fake;
}

const logCalls = (fake: FakeGh) => fake.calls.filter((c) => c.argv.includes(LOGS)).map((c) => c.argv);

test('#15: an escape-bearing job log on gh 2.97.0 is fetched whole, normalized and diagnosed', async () => {
  const fake = scene('2.97.0');
  const r = await why(world, [], { fake });
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ci.state, 'red');
  const f = r.json.failing[0];
  assert.ok(f.logBytes > 0, `logBytes ${f.logBytes}`);
  assert.deepEqual(f.tests, ['test/queue.test.ts > drains in order']);
  assert.ok(f.excerpt.length > 0, 'a non-empty excerpt');
  assert.ok(!JSON.stringify(f).includes('\\u001b'), 'no escape sequence reaches the output');
  assert.ok(!readFileSync(f.logPath, 'utf8').includes('\u001b'), 'the saved log is normalized');
  assert.equal(
    (r.json.warnings ?? []).find((w: { code: string }) => w.code === 'DIAGNOSIS_INCOMPLETE'),
    undefined,
    'the diagnosis is complete',
  );
  assert.deepEqual(logCalls(fake), [
    ['api', '--include', '-X', 'GET', '--allow-escape-sequences', '--hostname', 'github.com', LOGS],
  ]);
  fake.expectNoMutations();
});

test('#15: when gh still refuses the log (version unknown), ci why says so instead of reporting an empty log', async () => {
  const fake = scene();
  const r = await why(world, [], { fake });
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  const f = r.json.failing[0];
  assert.notEqual(f.logBytes, 0, 'no empty log is reported as the job log');
  assert.equal(f.logPath, null);
  const w = (r.json.warnings ?? []).find((x: { code: string }) => x.code === 'DIAGNOSIS_INCOMPLETE');
  assert.match(w?.message ?? '', /terminal escape sequences/);
  assert.deepEqual(logCalls(fake), [['api', '--include', '-X', 'GET', '--hostname', 'github.com', LOGS]]);
});

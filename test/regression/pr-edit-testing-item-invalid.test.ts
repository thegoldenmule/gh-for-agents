// Issue #31. pr edit reports invalid testing items and checks the remaining items at their original indexes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editScene } from '../commands/pr-edit-scene.ts';
import { EXIT } from '../contract/exit-table.ts';
import { runInProcess } from '../helpers/harness.ts';

const ARGV = ['pr', 'edit', 'octo/demo#12', '--input', '-'];
const overlongStep = { kind: 'manual', steps: ['x'.repeat(161)], result: 'pass' };

test('#31: a testing item over a limit is VALIDATION (exit 2) with the item path, not INTERNAL; no write', async () => {
  const s = editScene();
  const testing = [{ kind: 'unit', command: 'pnpm test', result: 'pass' }, overlongStep];
  const r = await runInProcess(ARGV, { gh: s.gh, stdin: JSON.stringify({ testing }) });
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.equal(r.json.error.code, 'VALIDATION');
  assert.deepEqual(
    r.json.error.details.issues.map((i: { path: string; code: string }) => `${i.path} ${i.code}`),
    ['testing[1].steps[0] too_big'],
  );
  s.gh.expectNoMutations();
});

test('#31: rules on the good items keep their original index; no spurious min_pass', async () => {
  const s = editScene();
  const testing = [overlongStep, { kind: 'unit', result: 'fail' }];
  const r = await runInProcess(ARGV, { gh: s.gh, stdin: JSON.stringify({ testing }) });
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.equal(r.json.error.code, 'VALIDATION');
  assert.deepEqual(
    r.json.error.details.issues.map((i: { path: string; code: string }) => `${i.path} ${i.code}`),
    [
      'testing[0].steps[0] too_big',
      'testing[1].command testing.command_required',
      'testing[1].notes testing.notes_required',
    ],
  );
  s.gh.expectNoMutations();
});

test('#31: over the item limit, one too_big and rules at the patch index', async () => {
  const s = editScene();
  const ok = { kind: 'unit', command: 'pnpm test', result: 'pass' };
  const testing = [overlongStep, ok, ok, ok, ok, { kind: 'unit', result: 'pass' }, ok, ok, ok, ok, ok, ok];
  const r = await runInProcess(ARGV, { gh: s.gh, stdin: JSON.stringify({ testing }) });
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.deepEqual(
    r.json.error.details.issues.map((i: { path: string; code: string }) => `${i.path} ${i.code}`),
    ['testing too_big', 'testing[5].command testing.command_required'],
  );
  s.gh.expectNoMutations();
});

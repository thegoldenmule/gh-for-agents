// The real binary as Claude Code runs it (03 M12.2): the reply on stdout, exit 0 on every path, and
// a stdin that never closes gives up quietly instead of hanging the tool call.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnGhx } from '../helpers/spawn.ts';

const event = JSON.stringify({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'ghx ci wait 12', description: 'Wait for CI' },
});

test('the spawned hook rewrites a foreground ghx ci wait and exits 0', async () => {
  const r = await spawnGhx(['hook', 'claude-pretooluse'], { stdin: event });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(JSON.parse(r.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { command: 'ghx ci wait 12', description: 'Wait for CI', run_in_background: true },
    },
  });
});

test('unparseable stdin: exit 0, nothing on stdout', async () => {
  const r = await spawnGhx(['hook', 'claude-pretooluse'], { stdin: 'not json {' });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, '');
});

test('a stdin that never closes: exit 0 with no output after the 2 s give-up', async () => {
  const r = await spawnGhx(['hook', 'claude-pretooluse'], { openStdin: true, timeoutMs: 10_000 });
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, '');
});

// The write rule (src/hook/writes.ts) through the real binary, in a configured checkout with hook.allowWrites.
test('the spawned hook under GHX_HOOK_MODE=off: unwrapped writes pass, wrapped ones (REST or GraphQL) are denied', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ghx-hook-contract-'));
  try {
    mkdirSync(join(root, '.git'));
    // Its origin is o/r, so `repos/o/r/…` is this repo, not a foreign one.
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/o/r.git\n');
    mkdirSync(join(root, '.github'));
    writeFileSync(
      join(root, '.github', 'ghx.json'),
      JSON.stringify({ version: 1, hook: { allowWrites: ['gh run cancel'] } }),
    );
    const run = async (command: string, mode: string) => {
      const stdin = JSON.stringify({
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
        cwd: root,
      });
      const r = await spawnGhx(['hook', 'claude-pretooluse'], { stdin, env: { GHX_HOOK_MODE: mode } });
      assert.equal(r.exitCode, 0);
      return r.stdout === '' ? null : JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
    };
    const unwrapped = [
      'gh api -X PUT repos/o/r/pulls/1/update-branch',
      `gh api graphql -f query='mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }'`,
      'gh api graphql -F query=@q.graphql',
      'gh run delete 5',
    ];
    const wrapped = [
      `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`,
      'gh api -X PATCH repos/o/r/pulls/1 -f state=closed',
      'gh api -X PUT repos/o/r/pulls/1/merge',
    ];
    for (const c of unwrapped) assert.equal(await run(c, 'off'), null, `off: ${c}`);
    for (const c of wrapped) assert.equal(await run(c, 'off'), 'deny', `off: ${c}`);
    // The same unwrapped writes by mode, and an allowlisted one in none.
    for (const c of unwrapped) {
      assert.equal(await run(c, 'deny'), 'deny', `deny: ${c}`);
      assert.equal(await run(c, 'ask'), 'ask', `ask: ${c}`);
    }
    for (const mode of ['deny', 'ask', 'off']) assert.equal(await run('gh run cancel 5', mode), null, mode);
    assert.equal(await run(`gh api graphql -f query='query { viewer { login } }'`, 'deny'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

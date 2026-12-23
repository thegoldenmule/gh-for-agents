// ghx hook claude-pretooluse (03 M12.2): the run_in_background rewrite, CI polling loops, wrapped gh
// commands, modes, and fail-open, against PreToolUse events in the spike §3.6 shape.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fsRegistry, staticRegistry } from '../../src/cli/registry.ts';
import claudePreToolUse from '../../src/commands/hook/claude-pretooluse.ts';
import {
  decideHook,
  decideHookRule,
  type HookOutput,
  matchesPattern,
  REPLACES_TABLE,
  runHook,
} from '../../src/hook/rules.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { runInProcess, SRC_COMMANDS } from '../helpers/harness.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'hook');
const fixture = (name: string): string => readFileSync(join(FIX, name), 'utf8');
const event = (name: string): Record<string, any> => JSON.parse(fixture(name));

const tmp = mkdtempSync(join(tmpdir(), 'ghx-hook-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * A checkout under tmp: `.git` as a dir whose config has remote origin github.com/o/r (or a worktree's
 * file), optionally with .github/ghx.json.
 */
function checkout(name: string, o: { configured: boolean; gitFile?: boolean }): string {
  const root = join(tmp, name);
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  if (o.gitFile) writeFileSync(join(root, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
  else {
    mkdirSync(join(root, '.git'));
    writeFileSync(
      join(root, '.git', 'config'),
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/o/r.git\n',
    );
  }
  if (o.configured) {
    mkdirSync(join(root, '.github'));
    writeFileSync(join(root, '.github', 'ghx.json'), '{}\n');
  }
  return root;
}

/** The repo the fixture events run in: configured, so the hook enforces. */
const CONFIGURED = checkout('configured', { configured: true });

/** Run the hook binary in process. A JSON-object event gets `cwd` set to CONFIGURED unless it names one. */
async function hook(stdin: string, env: Record<string, string> = {}, cwd: string = CONFIGURED) {
  try {
    const ev = JSON.parse(stdin);
    if (ev && typeof ev === 'object' && !Array.isArray(ev)) stdin = JSON.stringify({ ...ev, cwd });
  } catch {
    // not JSON: sent as is
  }
  const r = await runInProcess(['hook', 'claude-pretooluse'], { stdin, env });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.calls, [], 'no gh or git calls');
  return { stdout: r.stdout, out: r.stdout === '' ? null : (JSON.parse(r.stdout) as HookOutput) };
}

const bash = (command: string, extra: Record<string, unknown> = {}) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command, ...extra },
});
const monitor = (command: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Monitor',
  tool_input: { command, description: 'watch', timeout_ms: 60_000 },
});
const reason = (o: HookOutput | null): string => o?.hookSpecificOutput.permissionDecisionReason ?? '';

// --- the run_in_background rewrite ---

test('bash-ci-wait-foreground.json: updatedInput is the whole input plus run_in_background, with no decision', async () => {
  const ev = event('bash-ci-wait-foreground.json');
  const { out } = await hook(fixture('bash-ci-wait-foreground.json'));
  assert.deepEqual(out, {
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...ev.tool_input, run_in_background: true } },
  });
  const updated = out?.hookSpecificOutput.updatedInput as Record<string, unknown>;
  assert.equal(updated.command, ev.tool_input.command);
  assert.equal(updated.description, ev.tool_input.description);
  assert.equal(updated.timeout, ev.tool_input.timeout);
  assert.ok(!('permissionDecision' in (out?.hookSpecificOutput ?? {})));
  assert.ok(!('permissionDecisionReason' in (out?.hookSpecificOutput ?? {})));
});

test('bash-ci-wait-background.json: already in the background, no output', async () => {
  assert.equal((await hook(fixture('bash-ci-wait-background.json'))).stdout, '');
});

test('the rewrite holds in deny mode and still carries no decision', async () => {
  const { out } = await hook(fixture('bash-ci-wait-foreground.json'), { GHX_HOOK_MODE: 'deny' });
  assert.equal(out?.hookSpecificOutput.updatedInput?.run_in_background, true);
  assert.equal(out?.hookSpecificOutput.permissionDecision, undefined);
});

test('leading whitespace and env prefixes are rewritten; anything before ghx is not', () => {
  for (const c of [
    '  ghx ci wait 1',
    'GHX_MAX_BYTES=9000 ghx ci wait 1',
    "A='x y' B=2 ghx ci wait 1 --until mergeable",
  ]) {
    assert.equal(decideHook(bash(c), 'ask')?.hookSpecificOutput.updatedInput?.run_in_background, true, c);
  }
  for (const c of ['cd x && ghx ci wait 1', 'ghx ci why 1', 'echo ghx ci wait 1', 'timeout 60 ghx ci wait 1']) {
    assert.equal(decideHook(bash(c), 'ask')?.hookSpecificOutput.updatedInput, undefined, c);
  }
  assert.equal(
    decideHook(bash('ghx ci wait 1', { run_in_background: false }), 'ask')?.hookSpecificOutput.updatedInput
      ?.run_in_background,
    true,
  );
});

test('bash-ci-wait-subagent.json: a subagent waits in the foreground with --foreground and the 10-minute timeout', async () => {
  const ev = event('bash-ci-wait-subagent.json');
  const { out } = await hook(fixture('bash-ci-wait-subagent.json'));
  assert.deepEqual(out, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: {
        ...ev.tool_input,
        command: 'ghx ci wait --foreground 3266 -R octo/demo --until mergeable',
        timeout: 600_000,
      },
    },
  });
  // Explicitly in the background: the subagent's choice stands.
  const bg = { ...ev, tool_input: { ...ev.tool_input, run_in_background: true } };
  assert.equal((await hook(JSON.stringify(bg))).stdout, '');
  // The same in an unconfigured repo (placement is not enforcement), but not under GHX_HOOK_MODE=off.
  const plain = checkout('plain-subagent', { configured: false });
  assert.equal(
    (await hook(fixture('bash-ci-wait-subagent.json'), {}, plain)).out?.hookSpecificOutput.updatedInput?.timeout,
    600_000,
  );
  assert.equal((await hook(fixture('bash-ci-wait-subagent.json'), { GHX_HOOK_MODE: 'off' })).stdout, '');
});

test('ghx pr land: main thread to the background, a subagent foreground with --foreground; gh pr merge still denied', () => {
  assert.equal(decideHook(bash('ghx pr land 12'), 'deny')?.hookSpecificOutput.updatedInput?.run_in_background, true);
  const sub = decideHook({ ...bash('ghx pr land 12'), agent_id: 'a1' }, 'deny')?.hookSpecificOutput.updatedInput;
  assert.deepEqual(sub, { command: 'ghx pr land --foreground 12', timeout: 600_000 });
  assert.equal(
    decideHook(bash('ghx pr land 12 && gh pr merge 12'), 'deny')?.hookSpecificOutput.permissionDecision,
    'deny',
  );
  assert.equal(decideHook(monitor('ghx pr land 12'), 'deny')?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(
    decideHook(bash('until ghx pr land 12; do sleep 60; done'), 'deny')?.hookSpecificOutput.permissionDecision,
    'deny',
  );
});

test('ghx ci wait --help or --schema is not moved anywhere', () => {
  for (const c of ['ghx ci wait --help', 'ghx ci wait -h', 'ghx ci wait --schema']) {
    assert.equal(decideHook(bash(c), 'deny'), null, c);
    assert.equal(decideHook({ ...bash(c), agent_id: 'a1' }, 'deny'), null, c);
  }
});

test('a subagent is told to wait in the foreground: Monitor and polling loops name --foreground, not the background', () => {
  const sub = (e: Record<string, unknown>) => ({ ...e, agent_id: 'a1' });
  const mon = reason(decideHook(sub(monitor('ghx ci wait 12')), 'deny'));
  assert.match(mon, /`ghx ci wait 12 --foreground`/);
  assert.match(mon, /exit 15 re-run the identical command/);
  assert.doesNotMatch(mon, /run_in_background: true/);
  const loop = reason(decideHook(sub(bash('while true; do gh pr checks 7; sleep 30; done')), 'deny'));
  assert.match(loop, /`ghx ci wait 7 --foreground`/);
  assert.doesNotMatch(loop, /run_in_background: true/);
  // The main thread keeps the background advice.
  assert.match(reason(decideHook(monitor('ghx ci wait 12'), 'deny')), /run_in_background: true/);
});

test('GHX_HOOK_MODE=off: no output, not even the rewrite', async () => {
  for (const f of ['bash-ci-wait-foreground.json', 'monitor-gh-checks-loop.json', 'bash-gh-pr-view.json']) {
    assert.equal((await hook(fixture(f), { GHX_HOOK_MODE: 'off' })).stdout, '', f);
  }
});

// --- CI polling loops ---

test('monitor-gh-checks-loop.json: deny, naming ghx ci wait 3266 with run_in_background', async () => {
  const { out } = await hook(fixture('monitor-gh-checks-loop.json'));
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason(out), /`ghx ci wait 3266`/);
  assert.match(reason(out), /run_in_background: true/);
  assert.equal(out?.hookSpecificOutput.updatedInput, undefined);
});

test('monitor-run-watch.json: deny, naming ghx ci wait run:<id> with run_in_background', async () => {
  const { out } = await hook(fixture('monitor-run-watch.json'));
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason(out), /ghx ci wait run:18234567890/);
  assert.match(reason(out), /run_in_background/);
});

test('bash-until-gh-run-list.json: deny; no PR in the command, so <pr>', async () => {
  const { out } = await hook(fixture('bash-until-gh-run-list.json'));
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason(out), /`ghx ci wait <pr>` with the Bash tool and run_in_background: true/);
});

test('ask mode asks with the same reason', async () => {
  const { out } = await hook(fixture('monitor-gh-checks-loop.json'), { GHX_HOOK_MODE: 'ask' });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(reason(out), /ghx ci wait 3266/);
});

test('an unrecognised GHX_HOOK_MODE behaves as deny, the default', async () => {
  const { out } = await hook(fixture('monitor-gh-checks-loop.json'), { GHX_HOOK_MODE: 'loud' });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
});

test('loops and sleeps around gh CI reads, in Bash or Monitor, name ghx ci wait', () => {
  const cases: [string, RegExp][] = [
    ['for i in $(seq 1 20); do gh pr checks 12 -R o/r; sleep 60; done', /`ghx ci wait 12 -R o\/r`/],
    ['watch -n 30 gh pr checks 12', /`ghx ci wait 12`/],
    ["watch -n 30 'gh pr checks octo/demo#12'", /`ghx ci wait octo\/demo#12`/],
    ['sleep 300 && gh pr checks 12', /`ghx ci wait 12`/],
    ['sleep 120; gh run list --limit 3', /`ghx ci wait <pr>`/],
    ['while gh run view 99 --json status | grep -q in_progress; do sleep 15; done', /`ghx ci wait run:99`/],
    ["bash -c 'while true; do gh api repos/o/r/commits/abc/check-runs; sleep 10; done'", /ghx ci wait <pr>/],
    ['while true; do ghx pr status 12; sleep 60; done', /`ghx ci wait 12`/],
    ['sleep 600; ghx ci wait 12', /`ghx ci wait 12`/],
  ];
  for (const [c, re] of cases) {
    for (const ev of [bash(c), monitor(c)]) {
      const out = decideHook(ev, 'ask');
      assert.equal(out?.hookSpecificOutput.permissionDecision, 'ask', c);
      assert.match(reason(out), re, c);
      assert.match(reason(out), /run_in_background/, c);
    }
  }
});

test('a for over a fixed list of PRs is not polling; one with a sleep is', () => {
  for (const c of [
    'for n in 3296 3297; do ghx pr status $n > /tmp/status-$n.json; done',
    'for pr in 12 13; do gh pr checks $pr; done',
  ]) {
    const out = decideHook(bash(c), 'deny');
    assert.doesNotMatch(out ? reason(out) : '', /Don't poll CI/, c);
  }
  assert.match(
    reason(decideHook(bash('for i in 1 2 3; do ghx pr status 12; sleep 60; done'), 'deny')),
    /ghx ci wait 12/,
  );
});

test('Monitor running ghx ci wait is redirected to Bash with run_in_background', () => {
  const out = decideHook(monitor('ghx ci wait 12'), 'ask');
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(reason(out), /Bash tool and run_in_background: true/);
  assert.match(reason(out), /ghx ci wait 12/);
});

test('monitor-unrelated.json and a single gh run view in Monitor get no ci wait response', async () => {
  assert.equal((await hook(fixture('monitor-unrelated.json'))).stdout, '');
  const { out } = await hook(fixture('monitor-run-view-single.json'));
  assert.doesNotMatch(reason(out), /ghx ci wait/);
});

// --- wrapped gh commands ---

test('bash-gh-pr-view.json: deny, quoting the exact replacement', async () => {
  const { out } = await hook(fixture('bash-gh-pr-view.json'));
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason(out), /Use: ghx pr status 3266/);
});

/** The wrapped gh writes (hooks.md deny list) and gh api writes to a wrapped endpoint. */
const WRITE = /gh (pr (create|edit|ready|merge|comment|review|close)|run rerun|api -X (PUT|POST|PATCH))\b/;

test('wrapped gh commands, including piped and chained ones, name their replacement', () => {
  const cases: [string, RegExp][] = [
    ["gh pr checks 3198 | awk '{print $2}'", /ghx ci wait 3198/],
    ['gh pr view 12 --comments', /ghx pr feedback 12/],
    ['gh run view 123 --log-failed | tail -50', /ghx ci why run:123/],
    ['gh run view --log 123', /ghx ci why run:123/],
    ['cd repo && gh pr merge 12 --merge', /ghx pr merge 12/],
    ['gh pr create --title x --body y', /ghx pr create --input pr\.json/],
    ['gh pr ready 12', /ghx pr ready 12 \(toggles draft/],
    ['gh run rerun 99 --failed', /ghx ci rerun/],
    ['X=$(gh pr view 12 --json headRefOid --jq .headRefOid)', /ghx pr status 12/],
    ['gh api repos/o/r/actions/jobs/123/logs', /ghx ci why/],
    ['gh api -X PUT repos/o/r/pulls/12/merge', /ghx pr merge/],
    ['gh pr close 12 && gh pr reopen 12', /ghx ci retrigger/],
  ];
  for (const [c, re] of cases) {
    const out = decideHook(bash(c), 'ask');
    // Wrapped writes are denied in every mode; reads follow the mode.
    assert.equal(out?.hookSpecificOutput.permissionDecision, WRITE.test(c) ? 'deny' : 'ask', c);
    assert.match(reason(out), re, c);
  }
});

test('allowlisted reads, a single gh run list and non-gh commands pass silently', () => {
  for (const c of [
    'gh pr diff 12',
    'gh pr list --author @me',
    'gh run list --limit 5',
    'gh api repos/o/r/pulls/12',
    'git push origin HEAD',
    'echo "gh pr view 12"',
    'ghx pr status 12',
    'ghx ci wait 12',
  ]) {
    assert.equal(decideHook(bash(c, { run_in_background: true }), 'ask'), null, c);
  }
});

test('every spec replaces entry matches its own example; bare allowlisted reads only in a loop', async () => {
  const specs = await fsRegistry([SRC_COMMANDS]).list();
  const fromSpecs = specs.flatMap((s) => (s.replaces ?? []).map((pattern) => ({ pattern, command: s.name.join(' ') })));
  assert.deepEqual(
    [...REPLACES_TABLE].sort((a, b) => a.pattern.localeCompare(b.pattern) || a.command.localeCompare(b.command)),
    fromSpecs.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.command.localeCompare(b.command)),
    'replaces.generated.json is in sync (pnpm docs:gen)',
  );
  for (const { pattern } of REPLACES_TABLE) {
    const concrete = pattern.replace(/\{[^}]*\}|<[^>]*>/g, '7');
    if (!pattern.includes('&&')) assert.ok(matchesPattern(pattern, concrete.split(/\s+/)), pattern);
    const out = decideHook(bash(concrete), 'ask');
    if (pattern === 'gh run list') {
      assert.equal(out, null, 'a single gh run list is an allowlisted read');
      assert.ok(decideHook(bash(`while true; do ${concrete}; sleep 9; done`), 'ask'), 'gh run list in a loop');
      continue;
    }
    assert.equal(out?.hookSpecificOutput.permissionDecision, WRITE.test(concrete) ? 'deny' : 'ask', pattern);
    assert.match(reason(out), /ghx /, pattern);
  }
});

// --- fail open ---

test('fail open: bad JSON, empty stdin, unknown tool, missing tool_input or command exit 0 with no output', async () => {
  for (const stdin of [
    fixture('invalid-json-hook-event.json'),
    '',
    'null',
    '[]',
    JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/x' } }),
    JSON.stringify({ tool_name: 'Bash' }),
    JSON.stringify({ tool_name: 'Bash', tool_input: { command: 42 } }),
    JSON.stringify({ tool_name: 'Monitor', tool_input: 'gh pr checks 1' }),
  ]) {
    assert.equal((await hook(stdin)).stdout, '', stdin);
  }
});

test('--help and --schema still describe the hook as JSON', async () => {
  const help = await runInProcess(['hook', 'claude-pretooluse', '--help']);
  assert.equal(help.json.name, 'hook claude-pretooluse');
  assert.match(help.json.description, /stdin/);
  const schema = await runInProcess(['hook', 'claude-pretooluse', '--schema']);
  assert.ok(schema.json.output.properties.hookSpecificOutput);
});

// --- wrapped writes are always denied ---

test('wrapped gh writes are denied in every mode, wherever -R/--repo sits', async () => {
  const writes: [string, RegExp][] = [
    ['gh -R o/r pr merge 1', /ghx pr merge 1 -R o\/r/],
    ['gh --repo=o/r pr create --title x', /ghx pr create --input pr\.json -R o\/r/],
    ['gh pr merge -R o/r 1', /ghx pr merge 1 -R o\/r/],
    ['gh --repo o/r pr comment 3 --body hi', /ghx pr comment 3/],
    ['cd repo && gh pr merge 12 --merge', /ghx pr merge 12/],
    ['gh run rerun 99 --failed', /ghx ci rerun/],
    ['gh api -X PUT repos/o/r/pulls/12/merge', /ghx pr merge/],
  ];
  for (const mode of ['ask', 'deny', 'off'] as const) {
    for (const [c, re] of writes) {
      for (const make of [bash, monitor]) {
        const out = decideHook(make(c), mode);
        assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
        assert.match(reason(out), re, `${mode}: ${c}`);
      }
    }
  }
  const { out } = await hook(JSON.stringify(bash('gh -R o/r pr merge 1')), { GHX_HOOK_MODE: 'off' });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
});

test('gh pr create and gh pr edit point at ghx pr create --example, not the schema', () => {
  const create = reason(decideHook(bash('gh pr create --title x --body y'), 'deny'));
  assert.match(create, /ghx pr create --input pr\.json/);
  assert.match(create, /`ghx pr create --example`/);
  assert.doesNotMatch(create, /ghx schema/);
  const edit = reason(decideHook(bash('gh pr edit 12 --body z'), 'deny'));
  assert.match(edit, /ghx pr edit 12 --input patch\.json/);
  assert.match(edit, /`ghx pr create --example`/);
  assert.match(reason(decideHook(bash('gh -R o/r pr create --title x'), 'deny')), /--input pr\.json -R o\/r/);
});

// --- --allow-escape-sequences (gh 2.97.0+ on api, pr diff, gist view and release download) ---

const MODES = ['deny', 'ask', 'off'] as const;
const rule = (c: string, mode: (typeof MODES)[number]) => decideHookRule(bash(c), mode);

// Regression (v0.3.0, #21): passthrough refused the flag before it classified gh api writes, so the hook
// lost the wrapped-write deny: `replaces` (deny or ask by mode) and nothing at all under GHX_HOOK_MODE=off.
test('a gh api merge with --allow-escape-sequences is still a wrapped write, denied in every mode', async () => {
  for (const c of [
    'gh api -X PUT repos/o/r/pulls/1/merge --allow-escape-sequences',
    'gh api -X PUT repos/{owner}/{repo}/pulls/1/merge --allow-escape-sequences=true',
    'gh api --allow-escape-sequences -X PUT repos/o/r/pulls/1/merge -f merge_method=squash',
    'cd x && gh api repos/o/r/pulls/1/merge -X PUT --allow-escape-sequences=false',
  ]) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
      assert.match(reason(d.out), /ghx pr merge/, `${mode}: ${c}`);
    }
  }
  const { out } = await hook(JSON.stringify(bash('gh api -X PUT repos/o/r/pulls/1/merge --allow-escape-sequences')), {
    GHX_HOOK_MODE: 'off',
  });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
});

test('a wrapped gh write that carries the flag still reports wrapped-write', () => {
  for (const c of ['gh pr merge 1 --allow-escape-sequences', 'gh -R o/r run rerun 5 --allow-escape-sequences']) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
  }
});

// --- bash brace expansion (src/hook/braces.ts) ---

// The scanner took `{pr,merge,1}` as one word, but bash passes gh the words it expands to, so
// `gh {pr,merge,1} --squash` merged with no reply in any mode, GHX_HOOK_MODE=deny included.
const BRACED_WRITES = [
  'gh {pr,merge,1} --squash',
  'gh pr {merge,1} --squash',
  'gh api -X PUT repos/o/r/pulls/1/{merge,}',
  'gh pr merge {1..1}',
  'gh pr merg{e,} 1',
  'gh {pr,merge} 1',
  '{gh,pr,merge,1}',
  '{gh,} pr merge 1',
  'gh -R o/r {pr,merge,1}',
  'gh {-R,o/r,pr,merge,1}',
  'gh {pr,{merge,1}}',
  'gh pr {merge,}{,} 1',
  'gh api -X PUT repos/o/r/pulls/{1..1}/merge',
  'gh api -X {PUT,} repos/o/r/pulls/1/merge',
  'gh api {-X,PUT} repos/o/r/pulls/1/merge',
  'gh api -X PUT repos/o/r/pulls/1/m{e,}rge',
  'gh {run,rerun,5}',
  'gh pr {comment,1} --body x',
  'gh pr {close,1}',
  'echo ok && gh {pr,merge,1}',
  'timeout 60 gh {pr,merge,1}',
  'env X={a,b} gh {pr,merge,1}',
  `bash -c 'gh {pr,merge,1}'`,
  'eval gh {pr,merge,1}',
  'echo "$(gh {pr,merge,1})"',
];

test('a wrapped write spelled with brace expansion is denied in every mode', () => {
  for (const c of BRACED_WRITES) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
    }
  }
  assert.equal(
    reason(rule('gh {pr,merge,1} --squash', 'off').out),
    'Bash brace expansion turns `gh {pr,merge,1} --squash` into `gh pr merge 1 --squash`. ghx replaces `gh pr merge 1 --squash`. Use: ghx pr merge 1 (policy-checked, pinned to the head SHA).' +
      ' Raw gh writes that ghx wraps are always denied: the ghx command checks policy, validates input and pins the head SHA (or the run, for run:<id>).',
  );
  assert.match(reason(rule('gh api -X PUT repos/o/r/pulls/1/{merge,}', 'deny').out), /use `ghx pr merge`/);
});

test('the hook binary denies a brace-expanded merge under GHX_HOOK_MODE=off', async () => {
  for (const c of ['gh {pr,merge,1} --squash', 'gh api -X PUT repos/o/r/pulls/1/{merge,}']) {
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
    assert.match(reason(out), /^Bash brace expansion turns `gh /, c);
  }
});

test('a brace-expanded gh call is judged as the words bash passes, in every mode', () => {
  // Each pair: the same decision, rule and all. (gh issue delete is not a write ghx wraps.)
  for (const [braced, plain] of [
    ['gh {issue,delete,1} --yes', 'gh issue delete 1 --yes'],
    ['gh pr {view,1}', 'gh pr view 1'],
    ['gh {run,view,5} --log', 'gh run view 5 --log'],
    ['gh pr view {1..1} -R o/r', 'gh pr view 1 -R o/r'],
    ['gh pr list --state {open,}', 'gh pr list --state open'],
    ['gh pr merge {1..1} -R nodejs/node', 'gh pr merge 1 -R nodejs/node'],
  ] as const) {
    for (const mode of MODES) {
      const sameRepo = (slug: string) => slug === 'o/r';
      const a = decideHookRule(bash(braced), mode, true, { sameRepo });
      const b = decideHookRule(bash(plain), mode, true, { sameRepo });
      assert.equal(a.rule, b.rule, `${mode}: ${braced}`);
      assert.equal(a.out?.hookSpecificOutput.permissionDecision, b.out?.hookSpecificOutput.permissionDecision);
    }
  }
});

test('a brace expansion too large to follow, where it decides what runs, is denied in every mode', async () => {
  const doubling = '{,}'.repeat(11);
  for (const c of [
    `gh pr${doubling} {view,merge} 1`,
    `{gh,pr}${doubling} merge 1`,
    `gh {pr,merge,1}{,}{,}{,} -R nodejs/node {1..5000}`,
    'gh {Z..a} pr merge 1',
  ]) {
    for (const mode of MODES) {
      const d = decideHookRule(bash(c), mode, true, { sameRepo: (slug) => slug === 'o/r' });
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.match(reason(d.out), /has a brace expansion the hook can't follow/, `${mode}: ${c}`);
    }
  }
  // Not where it can't decide what runs: a long expansion in another command's arguments.
  assert.equal(rule('echo {1..5000}', 'deny').rule, null);
  // Without .github/ghx.json, still nothing.
  assert.equal(decideHookRule(bash(`gh pr${doubling} merge 1`), 'deny', false).rule, null);
});

test('braces that bash does not expand leave ordinary commands as they were', () => {
  for (const [c, expected] of [
    [`gh pr view 1 --jq '{a: .b}'`, 'replaces'],
    [`gh pr view 1 --json title --jq "{t: .title}"`, 'replaces'],
    [`gh api graphql -f query='{ viewer { login } }'`, null],
    [`gh api repos/o/r/pulls/1 --jq '{title: .title, n: .number}'`, null],
    ['gh pr list --json number --jq .[]', null],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
    ['echo ${HOME} "${PATH}"', null],
    ['find . -name "*.ts" -exec grep -l x {} \\;', null],
    ['echo {a,b}', null],
    ['mkdir -p x/{a,b}', null],
    ['X={a,b} gh pr list', null],
  ] as const) {
    assert.equal(rule(c, 'deny').rule, expected, c);
    assert.equal(rule(c, 'off').rule, null, c);
  }
});

// --- heredocs and command words the shell computes (src/hook/heredoc.ts, src/hook/shell.ts) ---

// Only a delimiter matching [A-Za-z_][\w.-]* was read as one. For any other, the body was lexed as shell
// code, and an apostrophe in it (`it's`) swallowed the rest of the command, so the merge after it ran.
const HEREDOC_DELIMS: [string, string][] = [
  [`'E F'`, 'E F'],
  [`'EOF!'`, 'EOF!'],
  ['E+F', 'E+F'],
  ['1', '1'],
  [`'1'`, '1'],
  ['\\$E', '$E'],
  ['"$E"', '$E'],
  ['E:F', 'E:F'],
  ['é', 'é'],
  [`$'E\\x4fF'`, 'EOF'],
  [`"E\\F"`, 'E\\F'],
  [`-'E F'`, 'E F'],
];
const heredocMerge = (word: string, end: string) => `cat <<${word}\nit's\n${end}\ngh pr merge 1 --squash #'`;

test('a merge after a heredoc is denied in every mode, whatever the delimiter word', () => {
  for (const [word, end] of HEREDOC_DELIMS) {
    const c = heredocMerge(word, end);
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.match(reason(d.out), /ghx replaces `gh pr merge 1 --squash`/, `${mode}: ${c}`);
    }
  }
});

test('a heredoc ends only at a line that is exactly its delimiter, as in bash', () => {
  for (const c of [
    // Trailing blanks, or a `)` outside $(…), don't end it: bash reads on, so the merge runs.
    "cat <<EOF\nEOF \nit's\nEOF\ngh pr merge 1 #'",
    "cat <<EOF\nEOF)\nit's\nEOF\ngh pr merge 1 #'",
    // With <<-, leading tabs are stripped from the delimiter line.
    "cat <<-EOF\n\tit's\n\tEOF\ngh pr merge 1 #'",
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
  }
});

test('an unquoted heredoc body runs its substitutions; a quoted one does not', () => {
  for (const mode of MODES) {
    assert.equal(rule('cat <<EOF\n$(gh pr merge 1)\nEOF', mode).rule, 'wrapped-write', mode);
    assert.equal(rule('cat <<EOF\n`gh pr merge 1`\nEOF', mode).rule, 'wrapped-write', mode);
    assert.equal(rule("cat <<'EOF'\n$(gh pr merge 1)\nEOF", mode).rule, null, mode);
    assert.equal(rule('cat <<E"F"\n$(gh pr merge 1)\nEF', mode).rule, null, mode);
  }
});

test('a heredoc the hook cannot read as bash does is denied in every mode', () => {
  for (const c of [
    "cat <<'EOF'\nit's\ngh pr merge 1 #'", // no delimiter line
    'cat <<$(x)\nfoo\n$(x)\necho ok', // a substitution in the delimiter word
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
    'cat <<${E}\nfoo\n${E}\necho ok',
    'cat <<\necho ok', // no word
  ]) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.match(reason(d.out), /heredoc the hook can't read/, `${mode}: ${c}`);
    }
  }
});

test('ordinary heredocs still parse', () => {
  for (const [c, expected] of [
    ['cat <<EOF\nhello $USER\nEOF', null],
    ["cat <<'EOF'\nit's here\nEOF", null],
    ['cat <<-EOF\n\tx\n\tEOF\necho done', null],
    ['cat <<EOF\r\nx\r\nEOF\r\n', null],
    ['cat <<EOF', null],
    // A GraphQL body from --input is not provably a query: the unlisted-write rule, by mode.
    [`gh api graphql --input - <<'EOF'\n{"query": "query { viewer { login } }"}\nEOF`, 'unwrapped-write'],
    ["git commit -F - <<'EOF'\nfix: it's done\n\ngh pr merge is not run here\nEOF", null],
    [`git commit -m "$(cat <<'EOF'\nfix: it's done\nEOF\n)"`, null],
    [`git commit -m "$(cat <<'EOF'\nfix: it's done\nEOF)"`, null],
    ["x=$(cat <<'EOF'\nit's\nEOF\n)\necho \"$x\"", null],
    ['echo $((1 << 2)); ((x = 1 << 3)); cat <<< "$x"', null],
    ["cat <<'EOF'\ngh pr merge 1\nEOF\ngh pr view 1", 'replaces'],
  ] as const) {
    assert.equal(rule(c, 'deny').rule, expected, c);
    assert.equal(rule(c, 'off').rule, null, c);
  }
});

// The scanner split words at an unquoted $(…) or backquote, so `g$(:)h` was the commands `g`, `:` and `h`;
// and it compared a computed command name ($GH) with gh literally. Bash runs gh pr merge 1 for each.
const COMPUTED_WRITES = [
  'g`:`h pr merge 1',
  'g$(:)h pr merge 1',
  'GH=gh; $GH pr merge 1',
  '"$GH" pr merge 1',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell parameter expansion
  '${GH} pr merge 1',
  '$(echo gh) pr merge 1',
  "$'gh' pr merge 1",
  '/usr/bin/g? pr merge 1',
  'gh pr $(echo merge) 1',
  'gh pr m`:`erge 1',
  'V=merge; gh pr "$V" 1',
  'gh "$G" merge 1',
  'gh run $V 5',
];

test('a command whose name or gh verb the shell computes is denied in every mode when it can be a wrapped write', () => {
  for (const c of COMPUTED_WRITES) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
    }
  }
  assert.match(reason(rule('g$(:)h pr merge 1', 'deny').out), /^`g\$\(:\)h pr merge 1` runs a command whose name/);
  assert.match(reason(rule('gh pr "$V" 1', 'deny').out), /the shell computes which gh command runs/);
});

test('the hook binary denies the heredoc and computed-name repros under GHX_HOOK_MODE=off', async () => {
  for (const c of [heredocMerge(`'E F'`, 'E F'), 'g`:`h pr merge 1', 'g$(:)h pr merge 1']) {
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
});

test('computed command names that cannot be a wrapped write are left alone', () => {
  for (const [c, expected] of [
    ['"$EDITOR" file', null],
    ['$PYTHON script.py', null],
    ['$PYTHON $SCRIPT --flag', null],
    ['"$(npm prefix -g)/bin/ghx" pr merge 12', null],
    ['$HOME/.local/bin/ghx pr status 1', null],
    ['gh api "repos/$REPO/pulls" --jq ".[].number"', null],
    ['gh pr view "$PR" --json title', 'replaces'],
    ['gh pr view $(git branch --show-current)', 'replaces'],
    ['gh pr diff "$(gh pr list --json number -q .[0].number)"', null],
    ['gh run view "$RUN" --log-failed', 'replaces'],
    ['for f in *.ts; do echo "$f"; done', null],
    ['echo "$(date)" `whoami`', null],
  ] as const) {
    assert.equal(rule(c, 'deny').rule, expected, c);
  }
});

// 6000 nested "$( overflowed the lexer's stack on main, and runHook took the throw as allow, so the
// trailing merge ran in every mode. The lexer now stops reading past 64 levels and says so.
test('nesting too deep to read is denied when it may name gh, and allowed when it cannot', async () => {
  const nest = (n: number, inner: string): string => `${'"$('.repeat(n)}${inner}${')"'.repeat(n)}`;
  const quote = (x: string): string => `'${x.replaceAll("'", `'\\''`)}'`;
  const bashC = (n: number, inner: string): string => (n === 0 ? inner : `bash -c ${quote(bashC(n - 1, inner))}`);
  const denied = [
    `${nest(6000, 'x')}; gh pr merge 1`,
    `${nest(100_000, 'x')}; gh pr merge 1`,
    // Past 64 levels the unread text always holds `$(`, which can build a command word: denied with or
    // without gh, on purpose (no real command nests that deep).
    `${nest(6000, 'x')}; echo done`,
    `echo ${nest(65, 'x')} && /usr/bin/gh pr merge 1`,
    // A script in a script past MAX_DEPTH rescans: unread on main, so the merge ran.
    `echo ${nest(4, 'gh pr merge 1')}`,
    `echo ${nest(5, "g''h pr merge 1")}`,
    bashC(4, 'gh pr merge 1'),
    // Past the limit, anything that can build a command word fails closed too, not only a literal gh.
    `echo ${nest(4, "g$'h' pr merge 1 --squash")}`,
    bashC(4, "g$'h' pr merge 1"),
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's ${u}, not a template placeholder
    `echo ${nest(4, 'g${u}h pr merge 1')}`,
    `echo ${nest(4, "$'\\x67h' pr merge 1")}`,
    `echo ${nest(4, 'g$(:)h pr merge 1')}`,
    `echo ${nest(4, 'g`:`h pr merge 1')}`,
  ];
  for (const c of denied) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c.slice(0, 80)}`);
    }
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c.slice(0, 80));
  }
  assert.match(reason(rule(denied[0] as string, 'deny').out), /nested deeper than the hook reads/);
  for (const c of [
    `echo ${nest(4, 'echo 1')}`,
    `gh label list ${nest(4, 'echo 1')}`,
    `echo ${nest(3, 'gh label list')}`,
    bashC(3, 'gh label list'),
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c.slice(0, 80)}`);
  }
});

// runHook took any internal throw as allow. It now denies a command that mentions gh, and still allows the rest,
// so a hook bug can't block every Bash call. `decide` stands in for a decideHookRule that throws.
const boom = (): never => {
  throw new RangeError('Maximum call stack size exceeded');
};
// Any text that could build gh counts: `$`, a backquote, a backslash, a glob character or `{`.
const BACKSTOP_DENIED = [
  'gh pr merge 1',
  'echo hi && /usr/bin/gh pr view 1',
  "g''h pr merge 1",
  'ghx pr status 1',
  "g$'h' pr merge 1",
  '$GH pr merge 1',
  'g`:`h pr merge 1',
  'g\\h pr merge 1',
  '/usr/bin/g? pr merge 1',
  'g{h,} pr merge 1',
];
const BACKSTOP_ALLOWED = ['ls -la', 'git commit -m "fix: x"', 'npm test'];

test('an internal error in the hook denies a command that mentions gh, in every mode', () => {
  for (const mode of ['deny', 'ask', 'off']) {
    for (const command of BACKSTOP_DENIED) {
      for (const tool_name of ['Bash', 'Monitor']) {
        const out = runHook(
          JSON.stringify({ ...bash(command), tool_name, cwd: CONFIGURED }),
          { GHX_HOOK_MODE: mode },
          new FakeClock(),
          boom,
        );
        const reply = JSON.parse(out ?? 'null') as HookOutput | null;
        assert.equal(reply?.hookSpecificOutput?.permissionDecision, 'deny', `${mode} ${tool_name}: ${command}`);
        assert.match(reply?.hookSpecificOutput?.permissionDecisionReason ?? '', /internal error/);
      }
    }
    for (const command of BACKSTOP_ALLOWED) {
      const out = runHook(JSON.stringify(bash(command)), { GHX_HOOK_MODE: mode }, new FakeClock(), boom);
      assert.equal(out, null, `${mode}: ${command}`);
    }
  }
  // Not a Bash or Monitor command, or no event at all: still nothing.
  const read = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/x/gh' } };
  assert.equal(runHook(JSON.stringify(read), {}, new FakeClock(), boom), null);
  assert.equal(runHook('not json gh pr merge 1', {}, new FakeClock(), boom), null);
  assert.equal(runHook(JSON.stringify(bash(['gh'] as unknown as string)), {}, new FakeClock(), boom), null);
});

test('end to end under GHX_HOOK_MODE=off: an internal error denies gh and allows the rest', async () => {
  const registry = staticRegistry([
    { ...claudePreToolUse, protocol: (stdin, env, clock) => runHook(stdin, env, clock, boom) },
  ]);
  const run = async (command: string) => {
    const stdin = JSON.stringify({ ...bash(command), cwd: CONFIGURED });
    const r = await runInProcess(['hook', 'claude-pretooluse'], { stdin, env: { GHX_HOOK_MODE: 'off' }, registry });
    assert.equal(r.exitCode, 0);
    return r.stdout === '' ? null : (JSON.parse(r.stdout) as HookOutput);
  };
  for (const c of BACKSTOP_DENIED) assert.equal((await run(c))?.hookSpecificOutput?.permissionDecision, 'deny', c);
  for (const c of BACKSTOP_ALLOWED) assert.equal(await run(c), null, c);
});

// --- gh run by another command: wrappers, gh among other words, words fed from input ---

// On main the scanner stripped a fixed list of wrappers, and nice/sudo without their value flags: each of
// these ran the merge in every mode.
const WRAPPED_RUNS = [
  'nice -n 5 gh pr merge 1',
  'nice --adjustment 5 gh pr merge 1',
  'stdbuf -oL gh pr merge 1',
  'stdbuf -o L -e L gh pr merge 1',
  'parallel gh pr merge ::: 1',
  'parallel -j 2 gh pr merge ::: 1 2',
  "parallel 'gh pr merge {}' ::: 1",
  "parallel ::: 'gh pr merge 1'",
  "env -S 'gh pr merge 1'",
  "env -S 'gh pr' merge 1",
  "env --split-string='gh pr merge 1'",
  "env -iS'gh pr merge 1'",
  'find . -exec gh pr merge 1 \\;',
  'find . -name x -execdir gh pr merge 1 {} +',
  'sudo -u bob gh pr merge 1',
  // Wrappers the scanner doesn't know, and gh among any command's words.
  'ionice -c3 gh pr merge 1',
  'chrt -i 0 /usr/bin/gh api -X PUT repos/o/r/pulls/1/merge',
  'echo gh pr merge 1',
  // A word that holds a command line, split on blanks and operators.
  "ssh host 'gh pr merge 1'",
  "su -c 'cd x && gh pr merge 1'",
  "su -c 'cd x;gh pr merge 1'",
];

test('gh run by another command is judged as the gh call it runs, in every mode', async () => {
  for (const c of WRAPPED_RUNS) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
  assert.match(reason(rule("ssh host 'gh pr merge 1'", 'deny').out), /inside another command's words.*ghx pr merge 1/);
});

// xargs (and parallel, find -exec) put their input into the gh call, so `echo merge 1 | xargs gh pr` merged.
const FED_WRITES = [
  'echo merge 1 | xargs gh pr',
  'echo pr merge 1 | xargs gh',
  'echo repos/o/r/pulls/1/merge | xargs gh api',
  'echo -X PUT | xargs gh api repos/o/r/pulls/1/merge',
  'xargs -n 2 -P 4 gh pr',
  'xargs -I{} gh pr {} 1',
  'xargs -I X gh X merge 1',
  'find . -exec gh pr {} 1 \\;',
  'echo merge | parallel gh pr',
  'parallel gh pr {} 1 ::: merge',
];

test('a gh call whose command words xargs, parallel or find fill in is denied in every mode', async () => {
  for (const c of FED_WRITES) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
  assert.match(
    reason(rule('echo merge 1 | xargs gh pr', 'deny').out),
    /^`xargs gh pr`: xargs supplies gh's command words/,
  );
});

// `function NAME` put the name at command position, so the body after it was never read as commands.
test('the body of `function NAME { … }` is scanned like `NAME() { … }`', () => {
  for (const c of [
    'function g { gh "$@"; }; g pr merge 1 --squash',
    'function g { gh $G merge 1; }; g',
    'function g { $GH pr merge 1; }; g',
    'function g() { gh pr merge 1; }; g',
    'function g {\n  gh pr merge "$1"\n}\ng 1',
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
  }
  for (const c of ['function g { ls -la; }; g', 'function build { pnpm build; }; build']) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
});

// Whether or not a call throws inside the hook (on this branch, `g$'h' constructor` did), each of these
// runs a merge with no literal gh in it, so it is denied.
test('a throw beside a gh spelled without the letters gh is still denied', async () => {
  for (const c of ["g$'h' constructor; g$'h' pr merge 1 --squash", '$GH constructor; $GH pr merge 1']) {
    for (const mode of MODES) {
      const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: mode });
      assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
    }
  }
});

// Package runners that run a command (npx, npm exec, pnpm dlx, bun x, …) are wrappers, and their shell-mode
// strings are scripts. Their script and test forms (npm test, pnpm run x, vitest -t) stay text.
const RUNNER_WRITES = [
  'npx gh pr merge 1',
  'npm exec -- gh pr merge 1',
  'pnpm dlx gh pr merge 1',
  'yarn dlx gh pr merge 1',
  'bun x gh pr merge 1',
  "bun exec 'gh pr merge 1'",
  "bun x sh -ec 'gh pr merge 1'",
  "bunx bash -lc 'gh pr merge 1'",
  "pnpm exec sh -ec 'gh pr merge 1'",
  "pnpm --filter app exec bash -lc 'gh pr merge 1'",
  "pnpm -C dir exec bash -lc 'gh pr merge 1'",
  "pnpm -c exec 'gh pr merge 1'",
  "pnpm --shell-mode exec 'gh pr merge 1'",
  "pnpm exec --shell-mode 'gh pr merge 1'",
  "yarn exec bash -lc 'gh pr merge 1'",
  "npx -c 'gh pr merge 1'",
  "npm exec --call='cd x && gh pr merge 1'",
  "npm --prefix x exec -- bash -lc 'gh pr merge 1'",
  "npx concurrently 'npm:build' 'gh pr merge 1'",
  "npx nodemon --exec 'gh pr merge 1'",
  "npx bash -lc 'g$(:)h pr merge 1'",
];

test('package runners that run a command are wrappers, in every mode', async () => {
  for (const c of RUNNER_WRITES) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
  for (const c of [
    'npm test -- -t "denies gh pr merge"',
    'npm run test -- -t "gh pr merge"',
    'pnpm test --grep "gh pr merge"',
    'pnpm run build',
    'pnpm -r --filter ./packages/a build',
    'yarn test -t "gh pr merge"',
    'bun run test -t "gh pr merge"',
    'npx vitest -t "gh pr merge"',
    'bunx vitest -t "gh pr merge"',
    'npm exec -- vitest -t "gh pr merge"',
    'pnpm exec tsc --noEmit',
    'npx prettier --write "src/**/*.ts"',
    'pnpm dlx create-vite app',
    'npx concurrently "npm run a" "npm run b"',
    "bash -lc 'nvm use 24 && node -v'",
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
});

// A shell's options may hold values (`-euo pipefail`: the `o` takes `pipefail`) before the `c` that marks the
// command string. Reading `pipefail` as the operand dropped the script, so computed and fed gh calls ran.
const SHELL_OPTION_WRITES = [
  'bash -euo pipefail -c "g\\$\'h\' pr merge 1"',
  "bash -euo pipefail -c '$GH pr merge 1'",
  "bash -euo pipefail -c 'gh $G merge 1'",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's ${u}, not a template placeholder
  "bash -euxo pipefail -c 'g${u}h pr merge 1'",
  "bash -eo pipefail -c 'g`:`h pr merge 1'",
  'sh -eo pipefail -c "g\\$\'h\' pr merge 1"',
  "bash -Eeuo pipefail -c 'gh {pr,merge,1}'",
  'bash -euo pipefail -c \'f() { gh "$@"; }; f pr merge 1\'',
  "bash -euo pipefail -c 'echo merge 1 | xargs gh pr'",
  'bash -euo pipefail -c "bash -c \'gh pr merge 1\'"',
  'bash -co pipefail "$GH pr merge 1"',
  'bash -oc pipefail "$GH pr merge 1"',
  'bash -o errexit -o nounset -c "$GH pr merge 1"',
  'bash -c -O extglob "$GH pr merge 1"',
  'bash -c - "$GH pr merge 1"',
  "bash -c - 'gh pr merge 1'",
  'bash -c -- "$GH pr merge 1"',
];

test('a shell command string after option values is still read as a script', async () => {
  for (const c of SHELL_OPTION_WRITES) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
  assert.equal(rule("bash -euo pipefail -c 'gh pr view 1'", 'deny').rule, 'replaces');
  assert.equal(rule("bash -euo pipefail -c 'while true; do gh pr checks 1; sleep 5; done'", 'deny').rule, 'poll-loop');
  for (const c of [
    "bash -euo pipefail -c 'npm ci && npm test'",
    'bash -o pipefail script.sh',
    'bash -eux ci.sh',
    'bash scripts/check.sh -c config.yml',
    'dash script.sh -c',
    'bash -s -- arg < x.sh',
    'sh -c \'echo "$1"\' sh arg',
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
});

// A runner flag the stripper didn't know (pnpm's boolean -w, --reporter silent, npm --omit dev) or a form
// like `yarn workspace x exec` hid the subcommand, so the command after it was never read.
const RUNNER_FLAG_WRITES = [
  "pnpm -w exec sh -ec '$GH pr merge 1'",
  "pnpm --workspace-root exec sh -ec '$GH pr merge 1'",
  "pnpm --reporter silent exec sh -ec '$GH pr merge 1'",
  "pnpm --workspace-concurrency 1 -r exec sh -ec '$GH pr merge 1'",
  "pnpm --test-pattern x exec sh -ec '$GH pr merge 1'",
  "npm --omit dev exec -- bash -lc '$GH pr merge 1'",
  "npm --globalconfig x exec -- sh -ec '$GH pr merge 1'",
  "yarn workspace x exec sh -ec '$GH pr merge 1'",
  "yarn workspaces foreach -A exec sh -ec '$GH pr merge 1'",
  "bun --env-file .env x sh -ec '$GH pr merge 1'",
  "npx --shell bash -c '$GH pr merge 1'",
  "npm exec -c 'echo hi' -- sh -ec '$GH pr merge 1'",
];

test('runner flags the stripper does not know still reach the command', async () => {
  for (const c of RUNNER_FLAG_WRITES) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
  for (const c of [
    'pnpm -r exec tsc --noEmit',
    'pnpm --filter app exec vitest -t "gh pr merge"',
    'yarn workspace app add lodash',
    'npm -w pkg run build',
    'pnpm -r --parallel run dev',
    'npm run test -- --grep exec',
    'bun x vitest run -t "gh pr merge"',
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
});

// Commands an agent runs, from the security review of #41's corpus: each decides as on main. The
// intended changes are elsewhere in this file (`echo gh pr merge 1`, `ssh host gh pr merge 1`).
const CORPUS_STEERED: ReadonlyArray<readonly [string, string]> = [
  ['gh pr view 12 --json state,mergeable', 'replaces'],
  ['gh pr checks 12', 'replaces'],
  ['gh run view 123 --log-failed', 'replaces'],
  ['watch -n 5 "gh pr checks 12"', 'poll-loop'],
  ['gh pr view 1 --json body -q .body | grep "gh pr merge"', 'replaces'],
];
const CORPUS_ALLOWED = [
  'git add -A && git commit -m "fix: handle gh auth token refresh"',
  'git commit -m "deny gh pr merge"',
  'git commit -m "$(printf "deny gh pr merge")"',
  "git commit -F - <<'EOF'\nfeat: add gh pr merge wrapper\n\nThe hook now denies raw `gh pr merge`.\nEOF",
  'git commit -m "$(cat <<\'EOF\'\nfix: deny gh pr merge via xargs\n\nDetails here.\nEOF\n)"',
  'git grep -n "gh pr merge"',
  'git diff --name-only origin/main...HEAD | xargs wc -l',
  'git branch --merged | grep -v main | xargs git branch -d',
  'npm test -- -t "denies gh pr merge"',
  'pnpm test --grep "gh pr merge"',
  'npx vitest -t "gh pr merge"',
  'node --test --test-name-pattern="gh pr merge" tests/',
  'pnpm exec tsc --noEmit',
  'node -e "console.log(\'gh pr merge 1\')"',
  'python3 -c "print(\'gh pr merge\')"',
  'echo "gh pr merge is denied by the hook"',
  "echo 'use ghx pr merge instead of gh pr merge'",
  'echo "- gh pr merge is blocked" >> NOTES.md',
  "printf '%s\\n' 'gh pr create --fill' >> cheatsheet.txt",
  'printf "next: gh pr merge\\n"',
  'grep -rn "gh pr merge" src/',
  'rg "gh api" src',
  "sed -i 's/gh pr merge/ghx pr merge/g' README.md",
  "awk -F: '/gh/ {print $2}' log.txt",
  'jq -r \'.[] | select(.state=="OPEN") | .number\' prs.json',
  'find . -type f -name "*.md" | xargs grep -l "gh pr"',
  'find src -name "*.test.ts" -exec wc -l {} \\;',
  'find . -name "*.ts" -exec grep -l "gh" {} +',
  'mkdir -p src/{hook,cli,util}/__tests__',
  'cp src/hook/shell.ts{,.orig}',
  'for i in {1..5}; do echo $i; done',
  'diff src/a.ts{.orig,}',
  "cat > notes.md <<'EOF'\n# Notes\nUse `gh pr view` to check status, then `ghx pr merge`.\nEOF",
  "tee -a NOTES.md <<'EOF'\n- gh pr merge is blocked\nEOF",
  "python3 - <<'PY'\nimport json\nprint(json.dumps({'gh': 1}))\nPY",
  'cat <<-EOF\n\tindented\n\tEOF',
  'cat files.txt | xargs -I{} cp {} backup/',
  'parallel -j4 "convert {} {.}.png" ::: *.svg',
  'seq 10 | parallel echo {}',
  'ls | xargs -P4 -I% sh -c "echo %"',
  'curl -s https://api.github.com/repos/cli/cli/releases/latest | jq -r .tag_name',
  'curl -d \'{"body":"please gh pr merge"}\' http://localhost/x',
  'ssh host "cd /srv/app && git pull && npm ci"',
  "ssh host 'gh pr view 1'",
  'docker run --rm -it -v "$PWD:/app" node:24 bash',
  'sudo -u postgres psql -c "select 1"',
  'nice -n 10 make -j4',
  'stdbuf -oL tail -f x.log',
  'env NODE_ENV=test node t.js',
  'timeout 60 npm test',
  'gh pr list --state open',
  "gh api graphql -f query='query { viewer { login } }'",
  'GH_PAGER=cat gh pr list',
  'ghx pr merge 12 --squash',
  'ghx pr comment 12 --body "LGTM, gh pr merge next"',
  'echo "$(date) $(whoami)"',
  'x=$(git rev-parse HEAD); echo "$x"',
  'diff <(sort a) <(sort b)',
  'echo ghost > ghost.txt && cat ghost.txt',
  'docker pull ghcr.io/owner/img:latest',
  'bash -lc "nvm use 24 && node -v"',
];

test('a corpus of ordinary agent commands decides as on main', () => {
  for (const [c, expected] of CORPUS_STEERED) assert.equal(rule(c, 'deny').rule, expected, c);
  for (const c of CORPUS_ALLOWED) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
});

test('ordinary wrapped commands, and gh quoted as text, are left alone', () => {
  for (const c of [
    'xargs -I{} gh pr diff {}',
    "find . -name '*.ts' -exec grep -l x {} +",
    'find . -exec echo {} \\;',
    'nice make',
    'nice -n 5 make',
    'stdbuf -oL make test',
    "env -S 'make -j4'",
    'parallel echo ::: a b',
    "ssh host 'ls -la'",
    'git commit -m "fix: gh pr merge 1 is denied now"',
    "grep 'gh pr merge' docs/agents/hooks.md",
    "rg -n 'gh pr merge 1' docs",
    'xargs gh --help',
    'xargs gh pr -h',
    'echo hi gh pr view 1',
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, null, `${mode}: ${c}`);
  }
  // Not wrapped writes, but input can make them writes (a verb, `-X DELETE`): the unlisted-write rule, by mode.
  for (const c of ['ls | xargs gh issue', 'echo x | xargs gh api repos/o/r/issues']) {
    assert.equal(rule(c, 'deny').rule, 'unwrapped-write', c);
    assert.equal(rule(c, 'off').rule, null, c);
  }
});

test('gh among other words is bounded: past 256 calls or 128 words each, it fails closed', () => {
  assert.equal(rule(`echo ${'gh label list '.repeat(300)}`, 'off').rule, 'wrapped-write');
  assert.equal(rule(`echo gh label list ${'x '.repeat(200)}`, 'off').rule, 'wrapped-write');
  assert.equal(rule(`echo ${'gh label list; '.repeat(100)}`, 'off').rule, null);
  const t = Date.now();
  rule(`echo ${'gh '.repeat(200_000)}`, 'off');
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
});

// --- gh api writes to wrapped endpoints, in every spelling (predates #21) ---

// The hook matched the replaces pattern `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge` literally, so
// only `-X PUT`/`-X=PUT` counted: `--method PUT`, `-XPUT` and the rest merged with no reply in any mode.
// Methods and endpoints now go through apiShape/apiPath, the parser passthrough uses.
const METHOD_SPELLINGS = (m: string): string[] => [
  `-X ${m}`,
  `-X${m}`,
  `-X=${m}`,
  `-iX${m}`,
  `-X ${m.toLowerCase()}`,
  `--method ${m}`,
  `--method=${m}`,
  `--method ${m.toLowerCase()}`,
  `-X GET --method ${m}`, // the last one wins, as in pflag
];
const ENDPOINT_SPELLINGS = (path: string): string[] => [
  `repos/o/r/${path}`,
  `repos/{owner}/{repo}/${path}`,
  `/repos/o/r/${path}`,
  `https://api.github.com/repos/o/r/${path}`,
  `https://ghe.example.com/api/v3/repos/o/r/${path}`,
  `'repos/o/r/${path}?x=1'`,
  `repos/o/r/${path}/`,
  `repos/O/R/${path}`,
];

/** Every spelling of `method endpoint`, plus the implicit POST of fields and --input when `post`. */
function apiWrites(method: string, path: string, post: boolean): string[] {
  const out: string[] = [];
  for (const e of ENDPOINT_SPELLINGS(path)) {
    for (const m of METHOD_SPELLINGS(method)) out.push(`gh api ${m} ${e}`, `gh api ${e} ${m}`);
  }
  out.push(
    `gh api -X ${method} -- repos/o/r/${path}`,
    `gh api -iq repos/other/x -X ${method} repos/o/r/${path}`,
    `gh api -H 'Accept: application/json' --method ${method} repos/o/r/${path} --allow-escape-sequences`,
  );
  if (post) {
    for (const f of ['-f body=x', '-F body=x', '--field body=x', '--raw-field=body=x', '--input b.json', '-fbody=x']) {
      out.push(`gh api repos/o/r/${path} ${f}`, `gh api ${f} /repos/{owner}/{repo}/${path}`);
    }
  }
  return out;
}

test('a gh api merge is a wrapped write in every pflag spelling of PUT and of the endpoint, in every mode', () => {
  const cases = [...apiWrites('PUT', 'pulls/1/merge', false), 'gh api repos/o/r/pulls/1/merge -f merge_method=squash'];
  for (const c of cases) {
    for (const mode of MODES) {
      const d = rule(c, mode);
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
    }
  }
});

test('a gh api comment (POST to issues or pulls comments) is a wrapped write in every spelling, in every mode', () => {
  for (const path of ['issues/12/comments', 'pulls/12/comments']) {
    for (const c of apiWrites('POST', path, true)) {
      for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
});

test('reads of those endpoints stay reads; another endpoint or a foreign repo is not a wrapped write', () => {
  for (const c of [
    'gh api repos/o/r/pulls/1/merge',
    'gh api -X GET repos/o/r/pulls/1/merge',
    'gh api --method=get https://api.github.com/repos/o/r/pulls/1/merge',
  ]) {
    for (const mode of MODES) assert.deepEqual(rule(c, mode), { out: null, rule: null }, `${mode}: ${c}`);
  }
  // GET comments is still the pr feedback suggestion, by mode.
  assert.equal(rule('gh api --method GET /repos/o/r/issues/12/comments', 'ask').rule, 'replaces');
  // Another endpoint is not a wrapped write, but every gh api write is stopped by mode (unwrapped-write).
  assert.equal(rule('gh api -X PUT repos/o/r/pulls/1/merged', 'deny').rule, 'unwrapped-write');
  assert.equal(rule('gh api -X PUT repos/o/r/pulls/1/merged', 'off').rule, null);
  const other = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh api --method PUT repos/nodejs/node/pulls/1/merge',
    'gh api -XPUT https://api.github.com/repos/nodejs/node/pulls/1/merge',
  ]) {
    assert.equal(decideHookRule(bash(c), 'deny', true, { sameRepo: other }).rule, null, c);
  }
});

// A gh call naming another repo skips enforcement, so naming one must not be fakeable: a URL that is a
// flag's value, or a -R that a URL selector overrides (gh prefers the URL), named a foreign repo while gh
// wrote to this one.
test('a decoy foreign repo in a flag value does not exempt a wrapped write', () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh pr merge 1 --body https://github.com/nodejs/node/pull/2',
    'gh pr merge 1 -t https://github.com/nodejs/node/pull/2',
    'gh pr merge -dt https://github.com/nodejs/node/pull/2 1',
    'gh pr merge --squash --subject https://github.com/nodejs/node/pull/2',
    'gh pr comment 12 --body https://github.com/nodejs/node/issues/3',
    'gh pr merge https://github.com/o/r/pull/1 -R nodejs/node',
    'gh -R nodejs/node pr merge https://github.com/o/r/pull/1',
    'gh api -iq repos/nodejs/node -X PUT repos/o/r/pulls/1/merge',
    "gh api -H 'X-Repo: repos/nodejs/node' --method PUT repos/o/r/pulls/1/merge",
    'gh api -X PUT repos/nodejs/node/x -- repos/o/r/pulls/1/merge',
  ]) {
    for (const mode of MODES) {
      assert.equal(decideHookRule(bash(c), mode, true, { sameRepo }).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
  // A real foreign target is still out of scope.
  for (const c of [
    'gh pr merge 1 -R nodejs/node',
    'gh pr merge https://github.com/nodejs/node/pull/1 --squash',
    'gh pr merge https://github.com/nodejs/node/pull/1 -R o/r',
    'gh api --method PUT repos/nodejs/node/pulls/1/merge',
  ]) {
    assert.equal(decideHookRule(bash(c), 'deny', true, { sameRepo }).rule, null, c);
  }
});

// Review of #26: GitHub decodes escapes, resolves dot segments and reads a number with spaces around it,
// so `pulls/1%20/merge` or `pulls/1/./merge` merges like `pulls/1/merge`. The endpoint is normalized the
// same way (apiPath), and a path nothing can place (a `..` above the root) counts as a wrapped write.
const ODD_MERGE_PATHS = [
  'repos/o/r/pulls/1%20/merge',
  'repos/o/r/pulls/%201/merge',
  'repos/o/r/pulls/1%09/merge',
  'repos/o/r/pulls/%0A1/merge',
  'repos/o/r/pulls/1%0D%0A/merge',
  "'repos/o/r/pulls/1 /merge'",
  "'repos/o/r/pulls/ 1/merge'",
  'repos/o/r/pulls/+1/merge',
  'repos/o/r/pulls/%2B1/merge',
  'repos/o/r/pulls/1/merge%20',
  'repos/o/r/pulls/1/%6Derge',
  'repos/o/r/pulls%2F1%2Fmerge',
  'repos/o/r/./pulls/1/merge',
  './repos/o/r/pulls/1/merge',
  'repos/o/r/pulls/1/merge/.',
  'repos/o/r/pulls/1/%2E/merge',
  'repos/o/r/pulls/1/merge/%2e',
  'repos/o/r/pulls/1/merge%2F.',
  'repos/o/r/pulls/2/../1/merge',
  'repos/o/r/x/../pulls/1/merge',
  'repos/o/r/pulls/1/merge/x/%2E%2E',
  'https://api.github.com/repos/o/r/./pulls/1%20/merge',
  'repositories/123/pulls/1/merge',
  '../repos/o/r/pulls/1/merge',
  'repos/../../x',
  'repos/o%2Fr/../o/r/pulls/1/merge',
];

test('an escaped, spaced or dotted gh api merge endpoint is still a wrapped write, in every mode', () => {
  for (const p of ODD_MERGE_PATHS) {
    for (const c of [`gh api -X PUT ${p}`, `gh api ${p} --method=put`, `gh api -XPUT ${p} -f merge_method=squash`]) {
      for (const mode of MODES) {
        const d = rule(c, mode);
        assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
        assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
      }
    }
  }
  for (const c of [
    'gh api repos/o/r/issues/1%20/comments -f body=x',
    'gh api repos/o/r/issues/%091/comments -f body=x',
    'gh api repos/o/r/./pulls/12/comments --input b.json',
    'gh api -X POST repos/o/r/issues/12/x/../comments',
  ]) {
    for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
  }
  // Still reads: a GET, and an unplaceable path with no write method or fields.
  for (const c of ['gh api repos/o/r/pulls/1%20/merge', 'gh api repos/o/r/./pulls/1/merge', 'gh api ../x']) {
    for (const mode of MODES) assert.deepEqual(rule(c, mode), { out: null, rule: null }, `${mode}: ${c}`);
  }
});

// Re-review of #26: the GHES /api/v3 prefix came off the raw URL before dots and escapes were resolved, so
// `api/./v3`, `x/../api/v3` and `api%2Fv3` left an `api/v3/…` path that matched no pattern.
const GHES_MERGE_URLS = [
  'https://ghe.example.com/api/./v3/repos/o/r/pulls/1/merge',
  'https://ghe.example.com/x/../api/v3/repos/o/r/pulls/1/merge',
  'https://ghe.example.com/api%2Fv3/repos/o/r/pulls/1/merge',
  'https://ghe.example.com/API/V3/repos/o/r/pulls/1/merge',
  'https://ghe.example.com/api/v3/./repos/o/r/pulls/1/merge',
];

test('a GHES merge URL is a wrapped write however its /api/v3 prefix is spelled, in every mode', async () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const u of GHES_MERGE_URLS) {
    for (const c of [`gh api -X PUT '${u}'`, `gh api ${u} --method=put`, `gh api ${u} -f merge_method=squash`]) {
      for (const mode of MODES) {
        const d = rule(c, mode);
        assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
        assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
      }
    }
  }
  for (const c of [
    'gh api -X PUT https://ghe.example.com/api/./v3/repos/nodejs/node/pulls/1/merge',
    'gh api -X PUT https://ghe.example.com/api/v3/repos/nodejs/node/../../o/r/pulls/1/merge',
  ]) {
    for (const mode of MODES) {
      assert.equal(decideHookRule(bash(c), mode, true, { sameRepo }).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
  const { out } = await hook(JSON.stringify(bash(`gh api -X PUT '${GHES_MERGE_URLS[0]}'`)), { GHX_HOOK_MODE: 'off' });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  // An ordinary GHES read stays a read, and a plain GHES URL to another repo stays out of scope.
  for (const mode of MODES) {
    assert.deepEqual(rule('gh api https://ghe.example.com/api/v3/repos/o/r/pulls/1', mode), { out: null, rule: null });
  }
  const foreign = 'gh api -X PUT https://ghe.example.com/api/v3/repos/nodejs/node/pulls/1/merge';
  assert.equal(decideHookRule(bash(foreign), 'deny', true, { sameRepo }).rule, null);
});

test('a `..` cannot climb from a decoy foreign repo into this one', () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh api -X PUT repos/nodejs/node/../../o/r/pulls/1/merge',
    'gh api -X PUT https://api.github.com/repos/nodejs/node/../../../repos/o/r/pulls/1/merge',
    'gh api -X PUT https://github.com/nodejs/node/../../repos/o/r/pulls/1/merge',
    'gh api -X PUT repos/nodejs%2Fnode/../o/r/pulls/1/merge',
    'gh api -X PUT repos/nodejs/node/%2E%2E/%2E%2E/o/r/pulls/1/merge',
    // Not plain, so not a foreign repo: it fails closed even when it really is one.
    'gh api -X PUT repos/nodejs/node/./pulls/1/merge',
    'gh api -X PUT repos/nodejs/node/pulls/1%20/merge',
  ]) {
    for (const mode of MODES) {
      assert.equal(decideHookRule(bash(c), mode, true, { sameRepo }).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
  assert.equal(
    decideHookRule(bash('gh api -X PUT /repos/nodejs/node/pulls/1/merge/'), 'deny', true, { sameRepo }).rule,
    null,
  );
});

// Review of #26: pflag gives a string flag the next word even when it starts with `-`, so in
// `gh pr merge 1 -b -Revil/x` the -R is the body and gh merges in this repo. A -R names a repo only when
// the word before it cannot be a flag still waiting for its value.
test('a -R that another flag may take as its value does not exempt a wrapped write', () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh pr merge 1 -b -Rnodejs/node',
    'gh pr merge 1 -b -R nodejs/node',
    'gh pr merge 1 --body -Rnodejs/node',
    'gh pr merge 1 --body --repo=nodejs/node',
    'gh pr merge 1 --subject --repo=nodejs/node',
    'gh pr merge 1 -t -R nodejs/node',
    'gh pr merge 1 -sb -Rnodejs/node',
    'gh pr comment 12 -b --repo nodejs/node',
    'gh pr merge 1 -R o/r -b -Rnodejs/node',
    // A boolean flag before -R is denied too: without each command's flag table it could be a string one.
    'gh pr merge 1 --squash -R nodejs/node',
  ]) {
    for (const mode of MODES) {
      assert.equal(decideHookRule(bash(c), mode, true, { sameRepo }).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
  for (const c of [
    'gh pr merge 1 -R nodejs/node',
    'gh pr merge 1 -R nodejs/node --squash',
    'gh pr merge 1 --body=x -R nodejs/node',
    'gh pr merge 1 --repo=nodejs/node -b x',
    'gh -R nodejs/node pr merge 1 --squash',
    'gh pr merge 1 -R nodejs/node -- -b',
  ]) {
    assert.equal(decideHookRule(bash(c), 'deny', true, { sameRepo }).rule, null, c);
  }
});

// Review of #26: the escape rule ran after the foreign-repo exemption, so naming another repo let the
// flag through. The risk is to this transcript, whichever repo the bytes come from.
test('--allow-escape-sequences is denied on a gh call to another repo too, in every mode', () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh pr diff 1 -R nodejs/node --allow-escape-sequences',
    'gh -R nodejs/node pr diff 1 --allow-escape-sequences',
    'gh pr diff https://github.com/nodejs/node/pull/1 --allow-escape-sequences',
    'gh api repos/nodejs/node/pulls/1 --allow-escape-sequences',
    'gh api https://api.github.com/repos/nodejs/node/actions/jobs/1/logs --allow-escape-sequences',
    'gh api /repos/nodejs/node/pulls/1 --allow-escape-sequences=true',
    'gh release download v1 -R nodejs/node -O - --allow-escape-sequences',
    'cd x && gh pr diff 1 --repo=nodejs/node --allow-escape-sequences',
  ]) {
    for (const mode of MODES) {
      const d = decideHookRule(bash(c), mode, true, { sameRepo });
      assert.equal(d.rule, 'escape-sequences', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
    }
  }
  // Scope: like every rule, only in a repo that opted in with .github/ghx.json.
  assert.equal(decideHookRule(bash('gh pr diff 1 --allow-escape-sequences'), 'deny', false).rule, null);
});

test('gh with --allow-escape-sequences is denied in every mode, naming what ghx offers instead', async () => {
  const cases: [string, RegExp][] = [
    ['gh pr diff 1 --allow-escape-sequences', /ghx pr diff 1 --name-only\. .*git fetch origin pull\/1\/head/],
    ['gh -R o/r pr diff 1 --allow-escape-sequences', /ghx pr diff 1 --name-only -R o\/r/],
    ['gh pr diff --allow-escape-sequences=true 7 -R o/r', /ghx pr diff 7 --name-only -R o\/r/],
    ['gh pr diff 1 --allow-escape-sequences > /tmp/d.patch', /--name-only/],
    ['cd repo && gh pr diff 1 --allow-escape-sequences | less', /git fetch origin pull\/1\/head/],
    ['git fetch && gh pr diff 1 --allow-escape-sequences && echo done', /ghx pr diff/],
    ['gh api repos/o/r/pulls/1 --allow-escape-sequences', /JSON output never needs it/],
    ['gh api repos/o/r/actions/jobs/1/logs --allow-escape-sequences', /ghx ci why job:<id>.*failing\.logPath/],
    ['gh api repos/{owner}/{repo}/actions/jobs/1/logs --allow-escape-sequences | tail', /ghx ci why job:<id>/],
    ['gh run view 1 --log --allow-escape-sequences', /ghx ci why job:<id>/],
    ['gh gist view abc --allow-escape-sequences', /without the flag/],
    ['gh release download v1 -p notes.txt -O - --allow-escape-sequences', /--output <file>.* -D <dir>/],
  ];
  for (const [c, re] of cases) {
    for (const mode of MODES) {
      for (const make of [bash, monitor]) {
        const d = decideHookRule(make(c), mode);
        assert.equal(d.rule, 'escape-sequences', `${mode}: ${c}`);
        assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
        assert.match(reason(d.out), re, `${mode}: ${c}`);
        assert.match(reason(d.out), /denied in every mode/, `${mode}: ${c}`);
        assert.doesNotMatch(reason(d.out), /Raw gh writes/, `not a write: ${c}`);
      }
    }
  }
  const { out } = await hook(JSON.stringify(bash('gh api repos/o/r/actions/jobs/1/logs --allow-escape-sequences')), {
    GHX_HOOK_MODE: 'off',
  });
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
});

test('without the flag (or after --), gh pr diff is still allowed in every mode', () => {
  for (const c of ['gh pr diff 1', 'gh -R o/r pr diff 1 --name-only', 'gh pr diff 1 -- --allow-escape-sequences']) {
    for (const mode of MODES) assert.deepEqual(rule(c, mode), { out: null, rule: null }, `${mode}: ${c}`);
  }
});

test('a foreground ghx ci wait chained with a raw write is denied, not rewritten', () => {
  const out = decideHook(bash('ghx ci wait 1 && gh pr merge 1'), 'ask');
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
});

// --- heredocs and command substitution ---

test('a heredoc written to a file is data; one a shell reads is a script', () => {
  const script = '#!/bin/bash\nwhile true; do gh pr checks 12; sleep 30; done\ngh pr merge 12 --merge\nEOF';
  for (const c of [
    `cat > /tmp/w/land.sh <<'EOF'\n${script}\nchmod +x /tmp/w/land.sh`,
    `cat >> notes.md <<-EOF\n\tran gh pr merge 12\n\tEOF`,
    `python3 - <<'PY'\nimport subprocess\nsubprocess.run(['gh', 'pr', 'merge', '12'])\nPY`,
  ]) {
    assert.equal(decideHook(bash(c), 'deny'), null, c);
  }
  for (const c of [`bash <<'EOF'\n${script}`, `timeout 600 sh -s 12 <<EOF\n${script}`]) {
    assert.equal(decideHook(bash(c), 'ask')?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
});

test('the command after a heredoc is still seen, whatever quotes its body holds', () => {
  const c =
    "cat > /tmp/w/body.md <<'EOF'\nIt's \"done\" (mostly\nEOF\ngh pr create --title t --body-file /tmp/w/body.md";
  assert.match(reason(decideHook(bash(c), 'ask')), /ghx pr create --input pr\.json/);
  assert.match(reason(decideHook(bash('echo $((1<<2)); gh pr view 12 --comments'), 'ask')), /ghx pr feedback 12/);
});

test('"$(gh …)" inside double quotes is a call; the heredoc of a --body "$(cat <<EOF …)" is not', () => {
  const cases: [string, RegExp][] = [
    ['for p in 1 2; do echo "$(gh pr view $p --json state)"; done', /ghx pr status \$p/],
    ['X="$(gh pr checks 12)"; echo "$X"', /ghx ci wait 12/],
    ['until [ "$(gh pr checks 12 --json bucket -q length)" = 0 ]; do sleep 60; done', /`ghx ci wait 12`/],
    ['echo "head: `gh pr view 12 --json headRefOid -q .headRefOid`"', /ghx pr status 12/],
  ];
  for (const [c, re] of cases) assert.match(reason(decideHook(bash(c), 'ask')), re, c);
  const body = 'gh pr comment 12 --body "$(cat <<\'EOF\'\nSee "gh pr view 12" (it\'s red)\nEOF\n)"';
  const out = decideHook(bash(body), 'off');
  assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(reason(out), /ghx pr comment 12/);
  assert.doesNotMatch(reason(out), /pr status/);
});

test('wrapped reads and pr reopen follow GHX_HOOK_MODE, with a leading -R too', () => {
  for (const c of ['gh -R o/r pr view 1', 'gh pr reopen 1', 'gh -R o/r pr checks 1']) {
    assert.equal(decideHook(bash(c), 'ask')?.hookSpecificOutput.permissionDecision, 'ask', c);
    assert.equal(decideHook(bash(c), 'deny')?.hookSpecificOutput.permissionDecision, 'deny', c);
    assert.equal(decideHook(bash(c), 'off'), null, c);
  }
  assert.match(reason(decideHook(bash('gh -R o/r pr view 1'), 'ask')), /ghx pr status 1 -R o\/r/);
  const loop = decideHook(bash('while true; do gh -R o/r pr checks 7; sleep 30; done'), 'ask');
  assert.match(reason(loop), /ghx ci wait 7 -R o\/r/);
});

// --- enforcement only in repos with .github/ghx.json (04 "enforcement scope") ---

const raw = async (ev: Record<string, unknown>, env: Record<string, string> = {}) => {
  const r = await runInProcess(['hook', 'claude-pretooluse'], { stdin: JSON.stringify(ev), env });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.calls, [], 'no gh or git calls');
  return r.stdout === '' ? null : (JSON.parse(r.stdout) as HookOutput);
};
const at = (cwd: string | undefined, command: string, extra: Record<string, unknown> = {}) => ({
  ...bash(command, extra),
  ...(cwd === undefined ? {} : { cwd }),
});

test('a configured repo enforces: wrapped writes denied, reads suggested', async () => {
  assert.equal((await raw(at(CONFIGURED, 'gh pr merge 12')))?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await raw(at(CONFIGURED, 'gh pr view 12')))?.hookSpecificOutput.permissionDecision, 'deny');
});

test('an unconfigured repo is silent for gh reads and writes, in every mode', async () => {
  const plain = checkout('plain', { configured: false });
  for (const mode of ['ask', 'deny', 'off']) {
    for (const c of [
      'gh pr merge 12',
      'gh -R o/r pr merge 1',
      'gh pr view 12',
      'while true; do gh pr checks 1; sleep 9; done',
    ]) {
      assert.equal(await raw(at(plain, c), { GHX_HOOK_MODE: mode }), null, `${mode}: ${c}`);
    }
  }
});

test('a worktree (.git file) and a subdirectory cwd find the configured root', async () => {
  const wt = checkout('worktree', { configured: true, gitFile: true });
  assert.equal((await raw(at(wt, 'gh pr merge 1')))?.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(
    (await raw(at(join(wt, 'src', 'deep'), 'gh pr merge 1')))?.hookSpecificOutput.permissionDecision,
    'deny',
  );
  assert.equal(
    (await raw(at(join(CONFIGURED, 'src', 'deep'), 'gh pr view 1')))?.hookSpecificOutput.permissionDecision,
    'deny',
  );
  // The nearest .git wins: an unconfigured checkout nested in a configured one is silent.
  const nested = join(CONFIGURED, 'src', 'vendored');
  mkdirSync(join(nested, '.git'), { recursive: true });
  assert.equal(await raw(at(nested, 'gh pr merge 1')), null);
});

test('missing cwd, a cwd that does not exist, or no checkout above it: fail open, silent for gh', async () => {
  for (const cwd of [undefined, '', join(tmp, 'nope', 'gone'), tmpdir()]) {
    assert.equal(await raw(at(cwd, 'gh pr merge 12')), null, String(cwd));
    assert.equal(await raw(at(cwd, 'gh pr view 12')), null, String(cwd));
  }
  assert.equal(await raw({ ...bash('gh pr merge 1'), cwd: 42 }), null);
});

test('the ghx ci wait rewrite applies everywhere (but not under GHX_HOOK_MODE=off)', async () => {
  const plain = checkout('plain-rewrite', { configured: false });
  for (const cwd of [undefined, plain, CONFIGURED]) {
    const out = await raw(at(cwd, 'ghx ci wait 12', { description: 'Wait' }));
    assert.deepEqual(out, {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { command: 'ghx ci wait 12', description: 'Wait', run_in_background: true },
      },
    });
  }
  assert.equal(await raw(at(plain, 'ghx ci wait 12'), { GHX_HOOK_MODE: 'off' }), null);
  assert.equal(await raw(at(plain, 'ghx ci wait 12', { run_in_background: true })), null);
  assert.equal(decideHook(monitor('ghx ci wait 12'), 'ask', false), null, 'Monitor nudges are enforcement too');
});

test('the repo walk is fast: 200 events from a deep cwd well under 100 ms each', async () => {
  const deep = join(CONFIGURED, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
  mkdirSync(deep, { recursive: true });
  const { ghxConfigured } = await import('../../src/hook/repo.ts');
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) assert.equal(ghxConfigured(deep), true);
  assert.ok((performance.now() - t0) / 200 < 10, 'under 10 ms per walk');
});

// --- gh words that name Object.prototype properties ---

// Regression: the policy tables are plain objects, so `gh toString` reached Object.prototype.toString
// through the alias table, decide() threw, and runHook failed open for the whole command: the merge
// after it ran in every mode.
const PROTO_WORDS = [
  ...Object.getOwnPropertyNames(Object.prototype),
  ...Object.getOwnPropertyNames(Function.prototype),
].filter((w) => /^[A-Za-z_$][\w$]*$/.test(w));

test('a gh word naming an Object.prototype property never hides a later merge, in any mode', () => {
  assert.ok(PROTO_WORDS.includes('toString') && PROTO_WORDS.includes('__proto__'));
  const shapes = (w: string) => [
    `gh ${w}; gh pr merge 1 --squash`,
    `gh ${w} && gh pr merge 1 --squash`,
    `gh ${w} x; gh pr merge 1 --squash`,
    `gh pr ${w}; gh pr merge 1 --squash`,
    `gh ${w} ${w}; gh pr merge 1 --squash`,
    `gh issue ${w} 1; gh pr merge 1 --squash`,
  ];
  for (const w of PROTO_WORDS) {
    for (const c of shapes(w)) {
      for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
});

test('gh toString; gh pr merge: the hook binary denies under GHX_HOOK_MODE=off', async () => {
  for (const c of [
    'gh toString; gh pr merge 1 --squash',
    'gh constructor && gh pr merge 1',
    'gh __proto__; gh pr merge 1',
  ]) {
    const { out } = await hook(JSON.stringify(bash(c)), { GHX_HOOK_MODE: 'off' });
    assert.equal(out?.hookSpecificOutput.permissionDecision, 'deny', c);
  }
});

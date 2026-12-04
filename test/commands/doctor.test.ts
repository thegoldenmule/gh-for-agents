import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { MIN_GH_VERSION } from '../../src/gh/version.ts';
import { EXIT } from '../contract/exit-table.ts';
import { fakeGit, gitCheckout } from '../helpers/fake-git.ts';
import { FakeProc } from '../helpers/fake-proc.ts';
import { replayGh } from '../helpers/fixture-match.ts';
import { runInProcess } from '../helpers/harness.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ghx-doctor-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function checkout(name: string, config?: string) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, '.github'), { recursive: true });
  if (config !== undefined) writeFileSync(join(dir, '.github', 'ghx.json'), config);
  return gitCheckout(`o/${name}`, { toplevel: dir });
}

const VALID = '{"version":1,"components":{"core":{}}}';
const doctor = (scenario: string, git = checkout(`c-${scenario}`, VALID), env: Record<string, string> = {}) =>
  runInProcess(['doctor'], { proc: replayGh(scenario), git, env });
const check = (r: Awaited<ReturnType<typeof doctor>>, name: string) =>
  r.json.checks.find((c: { name: string }) => c.name === name);

test('all ok: exit 0 with gh, auth, git and config reported', async () => {
  const r = await doctor('doctor-ok');
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.gh.version, '2.86.0');
  assert.equal(r.json.gh.minVersion, MIN_GH_VERSION);
  assert.equal(r.json.gh.ok, true);
  assert.deepEqual(r.json.auth, {
    host: 'github.com',
    login: 'viewer-user',
    ok: true,
    scopes: ['gist', 'read:org', 'repo', 'workflow'],
  });
  assert.equal(r.json.git.repo, 'o/c-doctor-ok');
  assert.equal(r.json.git.repoSource, 'cwd');
  assert.equal(r.json.config.status, 'valid');
  assert.equal(r.json.config.source.kind, 'local');
  assert.deepEqual(
    r.calls.map((c) => c.args.join(' ')),
    ['--version', 'auth status --json hosts', 'pr checks --help'],
  );
  assert.ok(r.calls.every((c) => c.env.GH_PROMPT_DISABLED === '1' && c.env.GH_PAGER === ''));
});

test('gh missing: exit 4, gh.ok and auth.ok false, no further gh calls', async () => {
  const proc = new FakeProc().on({ cmd: 'gh' }, { spawnError: 'ENOENT' }).runner();
  const r = await runInProcess(['doctor'], { proc, git: checkout('missing', VALID) });
  assert.equal(r.exitCode, EXIT.ENV);
  assert.equal(r.json.gh.ok, false);
  assert.equal(r.json.gh.path, null);
  assert.equal(r.json.auth.ok, false);
  assert.match(check(r, 'gh-version').message, /not found/);
  assert.equal(r.calls.length, 1);
});

test('gh too old with failed probes: exit 4 with upgrade hints', async () => {
  const r = await doctor('doctor-old');
  assert.equal(r.exitCode, EXIT.ENV);
  assert.equal(r.json.gh.version, '2.40.1');
  assert.equal(r.json.gh.ok, false);
  assert.equal(check(r, 'gh-version').ok, false);
  assert.equal(check(r, 'feature: auth status --json').ok, false);
  assert.equal(check(r, 'feature: pr checks --json').ok, false);
  assert.match(check(r, 'gh-version').hint, /Upgrade/);
});

test('unauthenticated, bad token, and a token without the repo scope: exit 4', async () => {
  const none = await doctor('doctor-unauthenticated');
  assert.equal(none.exitCode, EXIT.ENV);
  assert.equal(none.json.auth.ok, false);
  assert.match(check(none, 'auth').hint, /gh auth login/);
  const bad = await doctor('doctor-bad-token');
  assert.equal(bad.exitCode, EXIT.ENV);
  assert.match(check(bad, 'auth').message, /state 'error'.*Bad credentials/);
  const scope = await doctor('doctor-no-repo-scope');
  assert.equal(scope.exitCode, EXIT.ENV);
  assert.match(check(scope, 'auth').hint, /gh auth refresh -s repo/);
});

test('invalid config: exit 3 with issues; missing config: exit 3 with an init hint', async () => {
  const invalid = await doctor('doctor-ok', checkout('invalid', '{"version":1,"componets":{}}'));
  assert.equal(invalid.exitCode, EXIT.CONFIG);
  assert.equal(invalid.json.config.status, 'invalid');
  assert.ok(invalid.json.config.issues.some((i: { suggestion?: string }) => i.suggestion === 'components'));
  const missing = await doctor('doctor-ok', checkout('nocfg'));
  assert.equal(missing.exitCode, EXIT.CONFIG);
  assert.equal(missing.json.config.status, 'missing');
  assert.match(check(missing, 'config').hint, /ghx init/);
});

test('outside a checkout: config skipped, still ok', async () => {
  const r = await doctor('doctor-ok', fakeGit({}));
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.config.status, 'skipped');
  assert.equal(r.json.git.toplevel, null);
});

test('two GitHub remotes and no gh default: the repo check fails with a --repo hint, exit 2 (not 1)', async () => {
  const dir = join(tmp, 'ambiguous');
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github', 'ghx.json'), VALID);
  const git = fakeGit({
    toplevel: dir,
    remotes: [
      { name: 'origin', url: 'git@github.com:me/fork.git' },
      { name: 'upstream', url: 'git@github.com:org/repo.git' },
    ],
  });
  const r = await doctor('doctor-ok', git);
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.equal(check(r, 'repo').ok, false);
  assert.match(check(r, 'repo').hint, /--repo/);
});

test('GHX_TEST_* in the environment is warned about', async () => {
  const r = await doctor('doctor-ok', undefined, { GHX_TEST_HOOKS: '1' });
  assert.deepEqual(
    r.json.warnings.map((w: { code: string }) => w.code),
    ['TEST_HOOKS_SET'],
  );
});

// ── --merge-queue (issue 10): a read-only preflight of the default branch ──
function widgets() {
  const dir = join(tmp, 'widgets');
  mkdirSync(join(dir, '.github'), { recursive: true });
  writeFileSync(join(dir, '.github', 'ghx.json'), VALID);
  return gitCheckout('octo/widgets', { toplevel: dir });
}
const queue = (scenario: string) =>
  runInProcess(['doctor', '--merge-queue'], { proc: replayGh(scenario), git: widgets() });
const QUEUE = ['QUEUE_NO_REQUIRED_CHECKS', 'QUEUE_TRIGGER_MISSING'];
const apiPaths = (r: Awaited<ReturnType<typeof queue>>) =>
  r.calls.filter((c) => c.args[0] === 'api').map((c) => `${c.args[3]} ${c.args.at(-1)}`);
const ROLLOUT =
  /Rollout order: make the required checks exist and run on merge_group first, then turn on the merge queue/;

test('--merge-queue, both gaps: both checks fail with evidence and the rollout order, exit 9', async () => {
  const r = await queue('doctor-merge-queue/gaps');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(r.json.ok, false);
  // The normal checks still run, and pass.
  for (const name of ['gh-version', 'auth', 'git', 'config']) assert.equal(check(r, name).ok, true, name);
  const req = check(r, 'QUEUE_NO_REQUIRED_CHECKS');
  assert.equal(req.ok, false);
  assert.equal(
    req.message,
    'No required status check on main: the rules for main require none; branch protection requires none.',
  );
  assert.match(req.hint, /Require the status checks/);
  assert.match(req.hint, ROLLOUT);
  const trig = check(r, 'QUEUE_TRIGGER_MISSING');
  assert.equal(trig.ok, false);
  assert.match(trig.message, /^No active Actions workflow on main has a merge_group trigger: /);
  assert.match(trig.message, /1 active workflow file read on main \(\.github\/workflows\/ci\.yml\)/);
  assert.match(trig.message, /1 disabled workflow not read/);
  assert.match(trig.message, /no merge_group run yet/);
  assert.match(trig.hint, /Add merge_group to the on:/);
  assert.match(trig.hint, ROLLOUT);
  // Read-only GETs; only the active file under .github/workflows is read.
  assert.deepEqual(apiPaths(r), [
    'GET repos/octo/widgets',
    'GET repos/octo/widgets/rules/branches/main?per_page=100',
    'GET repos/octo/widgets/branches/main',
    'GET repos/octo/widgets/actions/runs?event=merge_group&per_page=1',
    'GET repos/octo/widgets/actions/workflows?per_page=100',
    'GET repos/octo/widgets/contents/.github/workflows/ci.yml?ref=main',
  ]);
});

test('--merge-queue, ready: both checks pass, the latest merge-group run is linked, exit 0', async () => {
  const r = await queue('doctor-merge-queue/ready');
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(r.json.ok, true);
  const req = check(r, 'QUEUE_NO_REQUIRED_CHECKS');
  assert.equal(req.ok, true);
  assert.equal(
    req.message,
    'main requires 2 status checks: the rules for main require build, test; branch protection requires build.',
  );
  assert.equal(req.hint, null);
  const trig = check(r, 'QUEUE_TRIGGER_MISSING');
  assert.equal(trig.ok, true);
  assert.match(trig.message, /^merge_group triggers \.github\/workflows\/ci\.yml on main; /);
  assert.match(
    trig.message,
    /latest merge_group run: https:\/\/github\.com\/octo\/widgets\/actions\/runs\/9001 \(success, /,
  );
});

test('--merge-queue: a block-mapping merge_group trigger counts', async () => {
  const r = await queue('doctor-merge-queue/block-map');
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.deepEqual(
    QUEUE.map((n) => check(r, n).ok),
    [true, true],
  );
  assert.equal(
    check(r, 'QUEUE_TRIGGER_MISSING').message,
    'merge_group triggers .github/workflows/ci.yml on main; no merge_group run yet.',
  );
});

test("--merge-queue: merge_group only in a job's if: is still a missing trigger; an older run is linked", async () => {
  const r = await queue('doctor-merge-queue/if-only');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  assert.equal(check(r, 'QUEUE_NO_REQUIRED_CHECKS').ok, true);
  const trig = check(r, 'QUEUE_TRIGGER_MISSING');
  assert.equal(trig.ok, false);
  assert.match(trig.message, /none with a merge_group trigger/);
  assert.match(
    trig.message,
    /latest merge_group run: https:\/\/github\.com\/octo\/widgets\/actions\/runs\/8001 \(failure, /,
  );
});

test('--merge-queue: a rules read failure is reported, not a crash and not a false "none required"', async () => {
  const r = await queue('doctor-merge-queue/rules-forbidden');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const req = check(r, 'QUEUE_NO_REQUIRED_CHECKS');
  assert.equal(req.ok, false);
  assert.match(req.message, /^Could not evaluate the required status checks on main: .*Resource not accessible/);
  assert.match(req.hint, /rules\/branches\/main/);
  assert.equal(check(r, 'QUEUE_TRIGGER_MISSING').ok, true);
});

test('--merge-queue: unreadable workflow files and hidden branch protection are said, and fail', async () => {
  const r = await queue('doctor-merge-queue/contents-forbidden');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const req = check(r, 'QUEUE_NO_REQUIRED_CHECKS');
  assert.equal(req.ok, false);
  // protection has no required_status_checks at all: unknown, so never "No required status check".
  assert.equal(
    req.message,
    'Could not confirm any required status check on main: the rules for main require none; the branch is protected, but its required status checks are not in the reply (GitHub may hide them from a token without push access).',
  );
  const trig = check(r, 'QUEUE_TRIGGER_MISSING');
  assert.equal(trig.ok, false);
  assert.match(
    trig.message,
    /^Could not evaluate the merge_group trigger: 2 workflow files could not be read: \.github\/workflows\/ci\.yml \(.*HTTP 403.*\), \.github\/workflows\/big\.yml \(too large for the contents API \(2000000 bytes\)\); 0 active workflow files read on main/,
  );
  assert.doesNotMatch(trig.message, /not on main/);
  assert.match(trig.hint, /contents:read/);
});

test('--merge-queue: a rules 404 is "could not confirm", never "none required"; a gone workflow file is named', async () => {
  const r = await queue('doctor-merge-queue/rules-404');
  assert.equal(r.exitCode, EXIT.STATE, r.stdout);
  const req = check(r, 'QUEUE_NO_REQUIRED_CHECKS');
  assert.equal(req.ok, false);
  assert.equal(
    req.message,
    'Could not confirm any required status check on main: the rules for main could not be read (404); branch protection requires none.',
  );
  assert.doesNotMatch(req.message, /^No required/);
  // required_status_checks is present (and empty), so no hidden-checks note.
  assert.doesNotMatch(req.message, /hide/);
  const trig = check(r, 'QUEUE_TRIGGER_MISSING');
  assert.equal(trig.ok, false);
  assert.equal(
    trig.message,
    'No active Actions workflow on main has a merge_group trigger: 1 active workflow file read on main (.github/workflows/lint.yml), none with a merge_group trigger; not on main: .github/workflows/ci.yml; no merge_group run yet.',
  );
});

test('--merge-queue: reads stop once a file has the trigger, and the first one in list order is named', async () => {
  const r = await queue('doctor-merge-queue/many-workflows');
  assert.equal(r.exitCode, EXIT.OK, r.stdout);
  assert.equal(
    check(r, 'QUEUE_TRIGGER_MISSING').message,
    'merge_group triggers .github/workflows/w03.yml on main; no merge_group run yet.',
  );
  const reads = apiPaths(r).filter((p) => p.includes('/contents/'));
  assert.ok(reads.length >= 3 && reads.length < 12, `${reads.length} workflow files read`);
  assert.ok(reads.includes('GET repos/octo/widgets/contents/.github/workflows/w03.yml?ref=main'));
});

test('--merge-queue: a 404 on the repository is a repo error (exit 2); another failure is exit 9', async () => {
  const missing = await queue('doctor-merge-queue/repo-404');
  assert.equal(missing.exitCode, EXIT.USAGE, missing.stdout);
  assert.equal(check(missing, 'repo').message, 'octo/widgets was not found, or this token cannot see it.');
  assert.match(check(missing, 'repo').hint, /--repo owner\/name/);
  for (const name of QUEUE) {
    assert.equal(check(missing, name).ok, false);
    assert.match(check(missing, name).message, /^Not evaluated: the default branch of octo\/widgets could not be read/);
  }
  const forbidden = await queue('doctor-merge-queue/repo-forbidden');
  assert.equal(forbidden.exitCode, EXIT.STATE, forbidden.stdout);
  assert.equal(check(forbidden, 'repo'), undefined);
  for (const name of QUEUE) assert.match(check(forbidden, name).message, /^Not evaluated: .*HTTP 403/);
  // Nothing else is read without a default branch.
  assert.deepEqual(apiPaths(forbidden), ['GET repos/octo/widgets']);
});

test('--merge-queue --repo with a mistyped repo outside a checkout: exit 2 with repo first, not 3 and ghx init', async () => {
  const r = await runInProcess(['doctor', '--merge-queue', '--repo', 'octo/widgets'], {
    proc: replayGh('doctor-merge-queue/repo-404'),
    git: fakeGit({}),
  });
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  const failed = r.json.checks.filter((c: { ok: boolean }) => !c.ok);
  assert.equal(failed[0].name, 'repo', r.stdout);
  assert.equal(failed[0].message, 'octo/widgets was not found, or this token cannot see it.');
  // No config can be read from a repository that does not exist: skipped, with no "Run 'ghx init'".
  assert.deepEqual(r.json.config, { status: 'skipped', source: null });
  assert.equal(check(r, 'config'), undefined);
  assert.doesNotMatch(r.stdout, /ghx init/);
  assert.ok(
    apiPaths(r).some((p) => p.includes('/contents/.github/ghx.json')),
    'the config read was tried',
  );
});

test('--merge-queue without a resolvable repo: a failed repo check, exit 2, no queue reads', async () => {
  const r = await runInProcess(['doctor', '--merge-queue'], { proc: replayGh('doctor-ok'), git: fakeGit({}) });
  assert.equal(r.exitCode, EXIT.USAGE, r.stdout);
  assert.match(check(r, 'repo').message, /--merge-queue needs a repository/);
  assert.match(check(r, 'repo').hint, /--repo owner\/name/);
  assert.ok(!r.json.checks.some((c: { name: string }) => QUEUE.includes(c.name)));
  assert.ok(r.calls.every((c) => c.args[0] !== 'api'));
});

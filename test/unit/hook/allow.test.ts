// hook.allowWrites (src/hook/allow.ts): the entry grammar, matching, and reading it from .github/ghx.json.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { allowlistFrom, allowlistOf, loadAllowlist, parseAllowEntry } from '../../../src/hook/allow.ts';

const tmp = mkdtempSync(join(tmpdir(), 'ghx-allow-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

test('parseAllowEntry reads the three forms', () => {
  assert.deepEqual(parseAllowEntry('PUT repos/{owner}/{repo}/pulls/{number}/update-branch'), {
    kind: 'rest',
    method: 'PUT',
    segments: ['repos', null, null, 'pulls', null, 'update-branch'],
  });
  assert.deepEqual(parseAllowEntry('  post  /Repos/<o>/<r>/Issues/*/labels/ '), {
    kind: 'rest',
    method: 'POST',
    segments: ['repos', null, null, 'issues', null, 'labels'],
  });
  assert.deepEqual(parseAllowEntry('mutation addLabelsToLabelable'), {
    kind: 'mutation',
    name: 'addLabelsToLabelable',
  });
  assert.deepEqual(parseAllowEntry('gh run cancel'), { kind: 'gh', command: 'run cancel' });
  // Any verb of the four groups the hook stops that is not a read and not wrapped, new ones included.
  for (const name of ['issue create', 'issue delete', 'issue develop', 'pr reopen', 'pr frobnicate', 'run approve']) {
    assert.deepEqual(parseAllowEntry(`gh ${name}`), { kind: 'gh', command: name });
  }
  // gh's own aliases name their verb, which is what the hook matches.
  assert.deepEqual(parseAllowEntry('gh issue new'), { kind: 'gh', command: 'issue create' });
  assert.ok(allowlistFrom(['gh issue new']).gh('issue create'));
  // Prototype keys are verbs like any other.
  assert.deepEqual(parseAllowEntry('gh pr constructor'), { kind: 'gh', command: 'pr constructor' });
});

test('parseAllowEntry refuses what it cannot place, reads, GraphQL by path and wrapped gh writes', () => {
  for (const bad of [
    '',
    'GET repos/o/r/pulls',
    'HEAD repos/o/r',
    'FETCH repos/o/r',
    'POST',
    'POST a b',
    'POST graphql',
    'POST /api/graphql',
    'POST repos/o/r/../x',
    'POST repos/./o',
    'POST repos/o/r/pulls%2F1',
    'POST repos/o/r/pulls?x=1',
    'POST repos/o/r/pulls#x',
    'POST https://api.github.com/repos/o/r/pulls',
    'POST repos/o/r/pulls/1∕merge',
    'POST repos/o/r/a b',
    'POST /',
    'mutation',
    'mutation 1abc',
    'mutation a b',
    'mutation a-b',
    'gh pr merge',
    'gh pr create',
    'gh run rerun',
    'gh pr checkout',
    'gh pr view',
    'gh release create',
    'gh run cancel 5',
    'gh pr status',
    'gh issue status',
    'gh run view',
    'gh run watch',
    'gh run download',
    'gh workflow list',
    'gh pr checks',
    'gh pr Merge!',
    'gh pr',
    'gh repo delete',
    'POST graphql.json',
    'POST api/graphql.json',
    'POST repositories/9/issues',
    'POST Repositories/{id}/issues/*/labels',
    'DELETE repositories',
    // Aliases of a read or a wrapped verb, and mutations ghx wraps: they could never match.
    'gh pr co',
    'gh pr ls',
    'gh issue ls',
    'gh run ls',
    'gh workflow ls',
    'gh pr new',
    'mutation mergePullRequest',
    'mutation addComment',
    'mutation resolveReviewThread',
  ]) {
    assert.equal(typeof parseAllowEntry(bad), 'string', bad);
  }
  assert.match(parseAllowEntry('gh pr merge') as string, /ghx wraps/);
  assert.match(parseAllowEntry('gh pr view') as string, /only reads/);
  assert.match(parseAllowEntry('gh pr co') as string, /gh pr checkout only reads/);
  assert.match(parseAllowEntry('gh issue ls') as string, /gh issue list only reads/);
  assert.match(parseAllowEntry('gh pr new') as string, /gh pr create is a write ghx wraps/);
  assert.match(parseAllowEntry('mutation mergePullRequest') as string, /write ghx wraps \(ghx pr merge\)/);
  assert.deepEqual(parseAllowEntry('mutation constructor'), { kind: 'mutation', name: 'constructor' });
  assert.match(parseAllowEntry('POST repositories/9/issues') as string, /repos\/\{owner\}\/\{repo\}/);
  assert.match(parseAllowEntry('POST graphql.json') as string, /mutation name/);
  assert.equal(typeof parseAllowEntry(42 as unknown as string), 'string');
});

test('a REST entry matches the method and each segment; a placeholder takes one plain segment', () => {
  const a = allowlistOf([
    parseAllowEntry('PUT repos/{owner}/{repo}/pulls/{number}/update-branch'),
    parseAllowEntry('DELETE repos/o/r/git/refs/heads/*'),
  ] as never);
  assert.ok(a.rest('PUT', 'repos/o/r/pulls/1/update-branch'));
  assert.ok(a.rest('PUT', 'REPOS/O/R/PULLS/1/UPDATE-BRANCH'));
  assert.ok(a.rest('PUT', 'repos/{owner}/{repo}/pulls/1/update-branch'), 'gh fills {owner} and {repo}');
  assert.ok(a.rest('DELETE', 'repos/o/r/git/refs/heads/topic'));
  assert.ok(a.rest('DELETE', 'repos/O/R/git/refs/heads/topic'));
  assert.ok(!a.rest('POST', 'repos/o/r/pulls/1/update-branch'), 'method');
  assert.ok(!a.rest('PUT', 'repos/o/r/pulls/1/update-branch/x'), 'length');
  assert.ok(!a.rest('PUT', 'repos/o/r/pulls/1∕x/update-branch'), 'a placeholder takes only a plain segment');
  assert.ok(!a.rest('PUT', 'repos/o/r/pulls/{x}/update-branch'));
  assert.ok(!a.rest('DELETE', 'repos/other/r/git/refs/heads/topic'), 'a literal owner');
  assert.ok(!a.rest('DELETE', 'repos/o/r/git/refs/heads/a/b'), 'one segment');
  assert.ok(!a.mutation('x') && !a.gh('run cancel'));
});

test('mutation and gh entries match exactly (GraphQL names are case-sensitive)', () => {
  const a = allowlistFrom(['mutation addStar', 'gh pr update-branch']);
  assert.ok(a.mutation('addStar'));
  assert.ok(!a.mutation('AddStar'));
  assert.ok(!a.mutation('addStars'));
  assert.ok(a.gh('pr update-branch'));
  assert.ok(!a.gh('pr revert'));
});

test('allowlistFrom keeps valid strings and { write, reason } objects, and drops the rest', () => {
  const a = allowlistFrom([
    'mutation addStar',
    { write: 'gh run cancel', reason: 'stale runs' },
    { write: 'gh pr merge', reason: 'no' },
    'GET repos/o/r',
    42,
    null,
    { reason: 'x' },
    ['mutation removeStar'],
  ]);
  assert.ok(a.mutation('addStar'));
  assert.ok(a.gh('run cancel'));
  assert.ok(!a.mutation('removeStar'));
  for (const raw of [undefined, null, 'mutation addStar', { 0: 'mutation addStar' }]) {
    assert.ok(!allowlistFrom(raw).mutation('addStar'), String(raw));
  }
});

function checkout(name: string, config: string | undefined): string {
  const root = join(tmp, name);
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(join(root, 'sub'), { recursive: true });
  if (config !== undefined) {
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, '.github', 'ghx.json'), config);
  }
  return root;
}

test('loadAllowlist reads hook.allowWrites from the checkout above cwd; any doubt is empty', () => {
  const good = checkout('good', JSON.stringify({ version: 1, hook: { allowWrites: ['mutation addStar'] } }));
  assert.ok(loadAllowlist(good).mutation('addStar'));
  assert.ok(loadAllowlist(join(good, 'sub')).mutation('addStar'));
  // The hook does not need the whole config to be valid, only the key.
  const partial = checkout('partial', JSON.stringify({ hook: { allowWrites: ['gh run cancel'] }, nonsense: 1 }));
  assert.ok(loadAllowlist(partial).gh('run cancel'));
  for (const [name, text] of [
    ['bad-json', '{ "hook": '],
    ['no-hook', '{}'],
    ['hook-null', '{"hook": null}'],
    ['hook-array', '{"hook": ["mutation addStar"]}'],
    ['allow-string', '{"hook": {"allowWrites": "mutation addStar"}}'],
    ['top-null', 'null'],
    ['missing', undefined],
  ] as const) {
    assert.ok(!loadAllowlist(checkout(name, text)).mutation('addStar'), name);
  }
  for (const cwd of [undefined, '', 42, join(tmp, 'nope'), tmpdir()]) {
    assert.ok(!loadAllowlist(cwd).mutation('addStar'), String(cwd));
  }
});

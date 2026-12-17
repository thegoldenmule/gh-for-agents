import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiPath, apiShape, isGraphqlMutation, isMutating, isReadAllowed, readApiPath } from '../../../src/gh/guard.ts';

const READS: string[][] = [
  ['pr', 'view', '1', '--json', 'title'],
  ['pr', 'checks', '1'],
  ['pr', 'diff', '1'],
  ['pr', 'list'],
  ['run', 'view', '123'],
  ['run', 'list'],
  ['run', 'download', '1', '-D', 'x'],
  ['api', 'repos/o/r/pulls/1'],
  ['api', '-i', 'repos/o/r/pulls/1'],
  ['api', '--include', '-H', 'If-None-Match: W/"abc"', 'repos/o/r/commits/sha/check-runs'],
  ['api', '-X', 'GET', 'repos/o/r'],
  ['api', '--method=GET', 'repos/o/r'],
  ['api', 'graphql', '-f', 'query={ viewer { login } }'],
  ['api', 'graphql', '-f', 'query=query Q { viewer { login } }', '-F', 'n=1'],
  ['auth', 'status'],
  ['repo', 'view'],
  ['--version'],
  ['pr', 'checks', '--help'],
  ['issue', 'view', '1'],
  ['search', 'prs', 'x'],
  ['release', 'list'],
  ['workflow', 'view', 'ci.yml'],
  ['label', 'list'],
  // Attached and --flag=value forms of read flags.
  ['api', '-XGET', 'repos/o/r'],
  ['api', '-X=GET', 'repos/o/r'],
  ['api', '-iXGET', 'repos/o/r'],
  ['api', '-HAccept: x', 'repos/o/r'],
  ['api', '--header=Accept: x', '--jq=.title', 'repos/o/r'],
  ['api', '--paginate', '--slurp', 'repos/o/r/pulls'],
  ['api', '--hostname', 'github.com', 'repos/o/r'],
  // Job-log capture on gh 2.97.0+: the flag only changes how gh prints a raw body.
  [
    'api',
    '--include',
    '-X',
    'GET',
    '--allow-escape-sequences',
    '--hostname',
    'github.com',
    'repos/o/r/actions/jobs/1/logs',
  ],
  ['api', 'graphql', '-fquery={ viewer { login } }'],
  ['api', 'graphql', '--raw-field=query={ viewer { login } }'],
  ['api', 'graphql', '-F', 'query={ viewer { login } }', '-F', 'n=1'],
  ['api', 'graphql', '-f', 'query=query { search(query: "mutation testing", type: ISSUE, first: 1) { issueCount } }'],
  ['api', 'graphql', '-f', 'query=query($mutation: String) { viewer { login } }'],
  ['api', 'graphql', '-f', 'query={ a } # mutation in a comment'],
  // Doctor's feature probe stays allowed through the pr allowlist.
  ['pr', 'checks', '--help'],
];

const WRITES: string[][] = [
  ['pr', 'merge', '1'],
  ['pr', 'create'],
  ['pr', 'edit', '1'],
  ['pr', 'comment', '1'],
  ['pr', 'close', '1'],
  ['run', 'rerun', '1'],
  ['api', '-X', 'POST', 'repos/o/r/pulls'],
  ['api', '--method', 'PUT', 'repos/o/r/pulls/1/merge'],
  ['api', 'repos/o/r/issues/1/comments', '-f', 'body=x'],
  ['api', 'repos/o/r/issues/1/comments', '-F', 'n=1'],
  ['api', 'repos/o/r/pulls', '--input', '-'],
  ['api', 'graphql', '-f', 'query=mutation { resolveReviewThread(input:{}) { clientMutationId } }'],
  ['api', 'graphql', '-f', 'query=# c\n  mutation M { x }'],
  ['issue', 'create'],
  ['frobnicate'],
  [],
  // Attached short values and --flag=value forms.
  ['api', 'repos/o/r/issues', '-ftitle=x'],
  ['api', 'repos/o/r/issues', '-Ftitle=x'],
  ['api', 'repos/o/r/issues', '--field=title=x'],
  ['api', 'repos/o/r/issues', '--raw-field=title=x'],
  ['api', '-XPOST', 'repos/o/r/issues'],
  ['api', '-XDELETE', 'repos/o/r/git/refs/heads/x'],
  ['api', '-X=POST', 'repos/o/r/issues'],
  ['api', '-iXPOST', 'repos/o/r/issues'],
  ['api', '--method=DELETE', 'repos/o/r/git/refs/heads/x'],
  // --allow-escape-sequences is a boolean: it never makes a write a read, and a value makes the parse ambiguous.
  ['api', '--allow-escape-sequences', '-X', 'POST', 'repos/o/r/issues'],
  ['api', '--allow-escape-sequences', 'repos/o/r/issues', '-f', 'title=x'],
  ['api', '--allow-escape-sequences=true', 'repos/o/r'],
  ['api', 'repos/o/r/pulls', '--input=body.json'],
  // GraphQL: --input in any form, @file queries, and a mutation anywhere in the document.
  ['api', 'graphql', '--input=m.json'],
  ['api', 'graphql', '--input', 'm.json'],
  ['api', 'graphql', '-f', 'query={ a }', '--input', '-'],
  ['api', 'graphql', '-F', 'query=@m.graphql'],
  ['api', 'graphql', '--field=query=@m.graphql'],
  ['api', 'graphql', '-F', 'query={ a }', '-F', 'v=@vars.json'],
  ['api', 'graphql', '-f', 'query={ a }', '-f', 'query=mutation { b }'],
  [
    'api',
    'graphql',
    '-f',
    'query=query Q { viewer { login } } mutation M { deleteRef(input: {refId: "x"}) { clientMutationId } }',
    '-f',
    'operationName=M',
  ],
  ['api', 'graphql', '-f', 'query={ a } subscription S { b }'],
  ['api', 'graphql', '-f', 'query={ a(s: "unterminated) }'],
  // --help no longer short-circuits the guard.
  ['pr', 'comment', '1', '--body', '--help'],
  ['pr', 'merge', '1', '-h'],
  ['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/x', '--jq', '--help'],
  // Ambiguous parses are denied.
  ['api', '--help'],
  ['api'],
  ['api', '--frobnicate', 'repos/o/r'],
  ['api', '-Z', 'repos/o/r'],
  ['api', '-iZ', 'repos/o/r'],
  ['api', 'repos/o/r', 'repos/o/s'],
  ['api', '--', 'repos/o/r'],
  ['api', '-X'],
];

for (const a of READS) test(`read: gh ${a.join(' ')}`, () => assert.ok(isReadAllowed(a) && !isMutating(a)));
for (const a of WRITES) test(`mutating: gh ${a.join(' ')}`, () => assert.ok(isMutating(a)));

test('apiShape finds endpoint, method, fields and headers', () => {
  const s = apiShape(['api', '-H', 'Accept: x', '-X', 'patch', 'repos/o/r/pulls/1', '-f', 'title=t']);
  assert.equal(s.endpoint, 'repos/o/r/pulls/1');
  assert.equal(s.method, 'PATCH');
  assert.deepEqual(s.fields, { title: 't' });
  assert.deepEqual(s.headers, ['Accept: x']);
  assert.equal(apiShape(['api', 'x', '-f', 'a=b']).method, 'POST');
});

test('apiShape: the last method wins (pflag); positionals include extras and everything after --', () => {
  assert.equal(apiShape(['api', '-X', 'GET', '--method=put', 'x']).method, 'PUT');
  assert.equal(apiShape(['api', '-iXPUT', 'x']).method, 'PUT');
  assert.deepEqual(apiShape(['api', '-H', 'h: v', 'x']).positionals, ['x']);
  const s = apiShape(['api', 'a', 'b', '--', '-X', 'c']);
  assert.ok(s.ambiguous);
  assert.deepEqual(s.positionals, ['a', 'b', '-X', 'c']);
});

test('apiPath: one spelling per endpoint', () => {
  const merge = 'repos/o/r/pulls/1/merge';
  for (const e of [
    merge,
    `/${merge}`,
    `//${merge}//`,
    `${merge}?merge_method=squash`,
    `${merge}#x`,
    `https://api.github.com/${merge}`,
    `HTTPS://api.github.com/${merge}/?a=b`,
    `https://ghe.example.com/api/v3/${merge}`,
    'repos/o/r/pulls/1/%6Derge',
  ]) {
    assert.equal(apiPath(e), merge, e);
  }
  assert.equal(apiPath('api/v3/repos/o/r'), 'api/v3/repos/o/r', 'only a URL drops /api/v3');
  assert.equal(apiPath('repos/o/r/contents/%E0%A4%A'), 'repos/o/r/contents/%E0%A4%A', 'bad escapes stay');
});

test('readApiPath: escapes, whitespace and dot segments read the way GitHub routes them', () => {
  const merge = 'repos/o/r/pulls/1/merge';
  for (const e of [
    'repos/o/r/pulls/1%20/merge',
    'repos/o/r/pulls/%201/merge',
    'repos/o/r/pulls/%091/merge',
    'repos/o/r/pulls/1%0A/merge',
    'repos/o/r/pulls/ 1 /merge',
    'repos/o/r/pulls%2F1%2Fmerge',
    'repos/o/r/./pulls/1/merge',
    './repos/o/r/pulls/1/merge',
    'repos/o/r/pulls/1/%2E/merge',
    'repos/o/r/pulls/1/merge%2F.',
    'repos/o/r/pulls/2/../1/merge',
    'repos/o/r/pulls/2/%2E%2E/1/merge',
    'repos/evil/x/../../o/r/pulls/1/merge',
    'https://github.com/evil/x/../../repos/o/r/pulls/1/merge',
  ]) {
    assert.deepEqual(readApiPath(e), { path: merge, plain: false }, e);
  }
  for (const e of [merge, `/${merge}/`, `https://api.github.com/${merge}?a=b`, `${merge}#x`]) {
    assert.deepEqual(readApiPath(e), { path: merge, plain: true }, e);
  }
  // GHES's api/v3 prefix comes off a full URL after dots and escapes are resolved, in any case.
  for (const e of [
    'https://ghe.example.com/api/./v3/repos/o/r/pulls/1/merge',
    'https://ghe.example.com/x/../api/v3/repos/o/r/pulls/1/merge',
    'https://ghe.example.com/api%2Fv3/repos/o/r/pulls/1/merge',
    'https://ghe.example.com/api/v3/./repos/o/r/pulls/1/merge',
  ]) {
    assert.deepEqual(readApiPath(e), { path: merge, plain: false }, e);
  }
  assert.deepEqual(readApiPath(`https://ghe.example.com/API/V3/${merge}`), { path: merge, plain: true });
  assert.deepEqual(readApiPath('https://ghe.example.com/api/v3/repos/o/r/pulls/1'), {
    path: 'repos/o/r/pulls/1',
    plain: true,
  });
  assert.equal(apiPath('api/./v3/repos/o/r'), 'api/v3/repos/o/r', 'only a URL drops api/v3');
  // Nothing can say where these land.
  for (const e of ['..', '../repos/o/r', 'repos/../../x', '%2E%2E/x', 'repos/evil%2Fx/../o/r/pulls/1/merge']) {
    assert.deepEqual(readApiPath(e), { path: undefined, plain: false }, e);
    assert.equal(apiPath(e), undefined, e);
  }
});

test('isGraphqlMutation', () => {
  assert.ok(isGraphqlMutation('mutation { a }'));
  assert.ok(!isGraphqlMutation('{ a }'));
  assert.ok(!isGraphqlMutation('query { mutationCount }'));
  assert.ok(isGraphqlMutation('query A { a } mutation B { b }'));
  assert.ok(isGraphqlMutation('"""doc""" mutation { b }'));
  assert.ok(!isGraphqlMutation('{ a(q: "mutation") }'));
  assert.ok(!isGraphqlMutation('{ a(q: """mutation \\""" x""") }'));
  assert.ok(!isGraphqlMutation('{ a } # mutation'));
});

test('a gh word naming an Object.prototype property is mutating, and never throws', () => {
  for (const w of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    for (const a of [[w], [w, 'list'], ['pr', w], ['run', w]]) {
      assert.equal(isReadAllowed(a), false, a.join(' '));
      assert.equal(isMutating(a), true, a.join(' '));
    }
  }
});

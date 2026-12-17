// The hook's GraphQL reader (src/hook/graphql.ts): which operations a document holds, read the way the
// GraphQL spec's lexer reads it, and undefined whenever it cannot be sure.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graphqlOps, lexGraphql } from '../../../src/hook/graphql.ts';

test('queries, in every spelling, hold no mutations', () => {
  for (const doc of [
    'query { viewer { login } }',
    '{ viewer { login } }',
    'query Q($n: Int = 3) @cached { repository(owner: "o", name: "r") { pullRequest(number: $n) { title } } }',
    'query { a: viewer { login } b: viewer { name } }',
    'query { viewer { ...F } } fragment F on User { login }',
    'fragment F on User { login } query { viewer { ...F ... on User { name } } }',
    'query A { viewer { login } } query B { viewer { name } }',
    '# mutation { addComment }\nquery { viewer { login } }',
    'query { search(query: "mutation { mergePullRequest }", type: ISSUE, first: 1) { issueCount } }',
    'query { search(query: """\nmutation { x }\n""", type: ISSUE, first: 1) { issueCount } }',
    'query { search(query: "a \\" mutation { x }", type: ISSUE, first: 1) { issueCount } }',
    '\uFEFF query, { viewer, { login, }, }',
    'query { repository(owner: "o", name: "r") { issues(first: -1, after: null) { totalCount } } }',
    'query { x(f: 1.5e3, g: [1, 2], h: {a: {b: [true]}}) }',
  ]) {
    const ops = graphqlOps(doc);
    assert.ok(ops, doc);
    assert.deepEqual(ops.mutations, [], doc);
    assert.ok(ops.queries >= 1, doc);
  }
});

test('mutations report their root fields by name, aliases and arguments aside', () => {
  const cases: [string, string[][]][] = [
    ['mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }', [['mergePullRequest']]],
    [
      'mutation M($id: ID!) { a: addComment(input: {subjectId: $id, body: "hi"}) { clientMutationId } }',
      [['addComment']],
    ],
    ['mutation { addStar(input: {}) { x } removeStar(input: {}) { x } }', [['addStar', 'removeStar']]],
    ['mutation { x @include(if: true) { y } }', [['x']]],
    ['mutation{addStar(input:{starrableId:"x"}){clientMutationId}}', [['addStar']]],
    ['query { viewer { login } } mutation { addStar(input: {}) { x } }', [['addStar']]],
    [
      'mutation A { addStar(input: {}) { x } } mutation B { removeStar(input: {}) { x } }',
      [['addStar'], ['removeStar']],
    ],
    ['mutation { __typename }', [['__typename']]],
    ['# hi\nmutation # there\n{ addStar(input: {}) { x } }', [['addStar']]],
  ];
  for (const [doc, want] of cases) assert.deepEqual(graphqlOps(doc)?.mutations, want, doc);
});

test('anything the hook cannot be sure of is undefined', () => {
  for (const doc of [
    '',
    '   # only a comment',
    'subscription { x }',
    'mutation { ...F } fragment F on Mutation { addStar(input: {}) { x } }',
    'mutation { ... on Mutation { addStar(input: {}) { x } } }',
    'mutation { ... @include(if: true) { addStar(input: {}) { x } } }',
    'mutation { }',
    'mutation { addStar(input: {}) { x }',
    'query { viewer { login }',
    'query { viewer { login } } }',
    'query { x(a: "unterminated) }',
    'query { x(a: "line\nbreak") }',
    'query { x(a: """never closed) }',
    'query { x(a: 1x) }',
    'query { x(a: 01) }',
    'query { x(a: 1.) }',
    'query { x . y }',
    "query { x(a: 'single') }",
    'query { x(a: ( ]) }',
    'schema { query: Query }',
    'type Query { x: Int }',
    'extend type Query { x: Int }',
    'true',
    'mutation',
    'mutation M',
    'fragment F on User',
    'fragment F User { x }',
    'query { x } ~',
    'mutation { a: { x } }',
    'mutation { a: 1 }',
    'mutation { "x" }',
  ]) {
    assert.equal(graphqlOps(doc), undefined, JSON.stringify(doc));
  }
});

test('the lexer skips strings and comments as the spec does', () => {
  assert.deepEqual(
    lexGraphql('a "m\\"x" """b\\"""c""" # d\n e')?.map((t) => t.text),
    ['a', '""', '""', 'e'],
  );
  assert.equal(lexGraphql('"a\rb"'), undefined);
  assert.equal(lexGraphql('..'), undefined);
  assert.deepEqual(
    lexGraphql('...F')?.map((t) => t.text),
    ['...', 'F'],
  );
});

test('fuzz: graphqlOps never throws, on random and on mutated documents', () => {
  const alphabet = [
    '{',
    '}',
    '(',
    ')',
    '[',
    ']',
    '"',
    '"""',
    '\\',
    '#',
    '\n',
    '\r',
    ' ',
    ',',
    ':',
    '@',
    '$',
    '!',
    '=',
    '.',
    '...',
    '-',
    '1',
    'e',
    'mutation',
    'query',
    'fragment',
    'on',
    'subscription',
    'x',
    '\uFEFF',
    '\u2028',
    '\0',
  ];
  let seed = 7;
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let i = 0; i < 20_000; i++) {
    const len = rand(40);
    let doc = '';
    for (let k = 0; k < len; k++) doc += alphabet[rand(alphabet.length)];
    const ops = graphqlOps(doc);
    if (ops !== undefined) assert.ok(Array.isArray(ops.mutations));
  }
  // Deep nesting stays iterative.
  const deep = `query ${'{ a '.repeat(50_000)}${'}'.repeat(50_000)}`;
  assert.equal(graphqlOps(deep)?.queries, 1);
  assert.equal(graphqlOps(`mutation { x(a: ${'['.repeat(50_000)}) }`), undefined);
  assert.equal(graphqlOps('"'.repeat(100_000)), undefined);
});

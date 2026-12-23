// The hook's write rule beyond the wrapped writes (src/hook/writes.ts): in a configured repo, every raw
// gh api write, every GraphQL request not provably a query, and every gh pr, issue, run and workflow verb
// that does not only read (and ghx does not wrap) follow GHX_HOOK_MODE (deny, ask, off) unless
// hook.allowWrites in .github/ghx.json lists them.
// REST and GraphQL forms of the writes ghx wraps are wrapped writes, denied in every mode.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { allowlistFrom } from '../../src/hook/allow.ts';
import { decideHookRule, type HookOutput, runHook } from '../../src/hook/rules.ts';
import { ansiC, scanShell } from '../../src/hook/shell.ts';
import { FakeClock } from '../helpers/fake-clock.ts';
import { runInProcess } from '../helpers/harness.ts';

const MODES = ['deny', 'ask', 'off'] as const;
type Mode = (typeof MODES)[number];

const bash = (command: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const monitor = (command: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Monitor',
  tool_input: { command, description: 'watch', timeout_ms: 60_000 },
});
const reason = (o: HookOutput | null | undefined): string => o?.hookSpecificOutput.permissionDecisionReason ?? '';

interface Opts {
  allow?: readonly unknown[];
  sameRepo?: (slug: string) => boolean;
}
const rule = (c: string, mode: Mode, o: Opts = {}) =>
  decideHookRule(bash(c), mode, true, {
    allow: () => allowlistFrom(o.allow ?? []),
    ...(o.sameRepo ? { sameRepo: o.sameRepo } : {}),
  });

/** deny → deny, ask → ask, off → nothing: the unwrapped-write rule. */
function assertStopped(c: string, o: Opts = {}, re?: RegExp): void {
  for (const mode of MODES) {
    const d = rule(c, mode, o);
    if (mode === 'off') {
      assert.deepEqual(d, { out: null, rule: null }, `${mode}: ${c}`);
      continue;
    }
    assert.equal(d.rule, 'unwrapped-write', `${mode}: ${c}`);
    assert.equal(d.out?.hookSpecificOutput.permissionDecision, mode, `${mode}: ${c}`);
    assert.match(reason(d.out), /hook\.allowWrites/, `${mode}: ${c}`);
    if (re) assert.match(reason(d.out), re, `${mode}: ${c}`);
  }
}

/** Denied in every mode, as a wrapped write. */
function assertWrapped(c: string, o: Opts = {}, re?: RegExp): void {
  for (const mode of MODES) {
    for (const make of [bash, monitor]) {
      const d = decideHookRule(make(c), mode, true, { allow: () => allowlistFrom(o.allow ?? []) });
      assert.equal(d.rule, 'wrapped-write', `${mode}: ${c}`);
      assert.equal(d.out?.hookSpecificOutput.permissionDecision, 'deny', `${mode}: ${c}`);
      assert.match(reason(d.out), /always denied/, `${mode}: ${c}`);
      if (re) assert.match(reason(d.out), re, `${mode}: ${c}`);
    }
  }
}

function assertSilent(c: string, o: Opts = {}): void {
  for (const mode of MODES) assert.deepEqual(rule(c, mode, o), { out: null, rule: null }, `${mode}: ${c}`);
}

/** A shell-quoted `-f query=…` (single quotes; the documents below hold none). */
const q = (doc: string, flag = '-f'): string => `gh api graphql ${flag} query='${doc}'`;

// --- GraphQL ---

const QUERIES = [
  'query { viewer { login } }',
  '{ viewer { login } }',
  'query($o: String!, $r: String!) { repository(owner: $o, name: $r) { pullRequests(first: 5) { nodes { number } } } }',
  'query { a: viewer { login } b: viewer { name } }',
  'query { viewer { ...F } } fragment F on User { login }',
  'query A { viewer { login } } query B { viewer { name } }',
  '# mutation { mergePullRequest(input: {}) { x } }\nquery { viewer { login } }',
  'query { search(query: "mutation { addComment }", type: ISSUE, first: 1) { issueCount } }',
  'query { search(query: """mutation""", type: ISSUE, first: 1) { issueCount } }',
];

test('GraphQL queries stay reads in every mode, however the request is spelled', () => {
  for (const doc of QUERIES) {
    for (const c of [
      q(doc),
      q(doc, '-F'),
      q(doc, '--raw-field'),
      q(doc, '--field'),
      `${q(doc)} -F o=octo -f r=demo`,
      `${q(doc)} -f operationName=B`,
      `${q(doc)} --paginate --slurp`,
      `gh api /graphql -f query='${doc}'`,
      `gh api https://api.github.com/graphql -f query='${doc}'`,
      `gh api https://ghe.example.com/api/graphql -f query='${doc}'`,
      `gh api -X POST graphql -f query='${doc}' -H 'Accept: application/json'`,
      `gh api graphql -f query='${doc}' --jq .data`,
    ]) {
      assertSilent(c);
    }
  }
});

const UNWRAPPED_MUTATIONS: [string, string][] = [
  ['mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }', 'addStar'],
  [
    'mutation { addLabelsToLabelable(input: {labelableId: "x", labelIds: ["y"]}) { clientMutationId } }',
    'addLabelsToLabelable',
  ],
  [
    'mutation { disablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }',
    'disablePullRequestAutoMerge',
  ],
  ['mutation { updatePullRequestBranch(input: {pullRequestId: "x"}) { clientMutationId } }', 'updatePullRequestBranch'],
  ['mutation M { s: addStar(input: {}) { clientMutationId } }', 'addStar'],
  ['query { viewer { login } } mutation { addStar(input: {}) { clientMutationId } }', 'addStar'],
  ['# a comment\nmutation # another\n{ addStar(input: {}) { x } }', 'addStar'],
  ['mutation{addStar(input:{starrableId:"mutation"}){clientMutationId}}', 'addStar'],
  ['mutation { constructor { x } }', 'constructor'],
  ['mutation { __proto__ { x } }', '__proto__'],
];

test('a GraphQL mutation ghx does not wrap follows GHX_HOOK_MODE and names its allowWrites entry', () => {
  for (const [doc, name] of UNWRAPPED_MUTATIONS) {
    for (const c of [
      q(doc),
      q(doc, '-F'),
      `${q(doc)} -f operationName=M`,
      `gh api /graphql -f query='${doc}'`,
      `gh api %67raphql -f query='${doc}'`,
      `gh api GRAPHQL -f query='${doc}'`,
      `gh api https://api.github.com/graphql -f query='${doc}'`,
      `gh api -X GET graphql -f query='${doc}'`,
      `gh api --method=put graphql -f query='${doc}'`,
    ]) {
      assertStopped(c, {}, new RegExp(`"mutation ${name}"`));
      for (const mode of MODES) assertMonitorSame(c, mode);
    }
  }
});

function assertMonitorSame(c: string, mode: Mode): void {
  const b = decideHookRule(bash(c), mode, true);
  const m = decideHookRule(monitor(c), mode, true);
  assert.equal(m.rule, b.rule, `Monitor ${mode}: ${c}`);
}

test('hook.allowWrites lets listed mutations through, and only when every root field is listed', () => {
  const two = 'mutation { addStar(input: {}) { x } removeStar(input: {}) { x } }';
  assertSilent(q(UNWRAPPED_MUTATIONS[0]?.[0] as string), { allow: ['mutation addStar'] });
  assertSilent(q(two), { allow: ['mutation addStar', 'mutation removeStar'] });
  assertSilent(q('mutation A { addStar(input: {}) { x } } mutation B { removeStar(input: {}) { x } }'), {
    allow: ['mutation addStar', { write: 'mutation removeStar', reason: 'r' }],
  });
  assertStopped(q(two), { allow: ['mutation addStar'] }, /GraphQL mutation removeStar\)/);
  assertStopped(q(two), { allow: ['mutation AddStar', 'mutation removeStar'] }, /"mutation addStar"/);
  assertStopped(q(two), { allow: ['gh run cancel', 'POST graphql'] }, /"mutation addStar" and "mutation removeStar"/);
});

const WRAPPED_MUTATIONS: [string, RegExp][] = [
  ['mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }', /ghx pr merge/],
  ['mutation { enablePullRequestAutoMerge(input: {pullRequestId: "x"}) { clientMutationId } }', /ghx pr merge/],
  ['mutation { enqueuePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }', /ghx pr merge/],
  ['mutation { addComment(input: {subjectId: "x", body: "hi"}) { clientMutationId } }', /ghx pr comment/],
  ['mutation { closePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }', /ghx pr comment/],
  ['mutation { createPullRequest(input: {}) { clientMutationId } }', /ghx pr create/],
  ['mutation { updatePullRequest(input: {}) { clientMutationId } }', /ghx pr edit/],
  ['mutation { markPullRequestReadyForReview(input: {}) { clientMutationId } }', /ghx pr ready/],
  ['mutation { convertPullRequestToDraft(input: {}) { clientMutationId } }', /ghx pr ready/],
  ['mutation { addPullRequestReview(input: {}) { clientMutationId } }', /ghx pr review/],
  ['mutation { resolveReviewThread(input: {threadId: "x"}) { clientMutationId } }', /ghx pr resolve/],
  ['mutation { m: mergePullRequest(input: {}) { x } }', /ghx pr merge/],
  ['mutation { addStar(input: {}) { x } mergePullRequest(input: {}) { x } }', /ghx pr merge/],
  ['query { viewer { login } } mutation Merge { mergePullRequest(input: {}) { x } }', /ghx pr merge/],
  ['# merge it\nmutation { mergePullRequest(input: {body: "query { x }"}) { x } }', /ghx pr merge/],
];

test('a GraphQL mutation ghx wraps (mergePullRequest, addComment, …) is denied in every mode, allowlisted or not', () => {
  for (const [doc, re] of WRAPPED_MUTATIONS) {
    for (const c of [
      q(doc),
      q(doc, '-F'),
      `${q(doc)} -f operationName=Merge`,
      `gh api https://api.github.com/graphql -f query='${doc}'`,
      `gh api graphql --allow-escape-sequences=false -f query='${doc}'`,
      `ghx ci wait 1 && ${q(doc)}`,
    ]) {
      assertWrapped(c, { allow: ['mutation mergePullRequest', 'mutation addComment', 'mutation addStar'] }, re);
    }
  }
});

test('a GraphQL request the hook cannot prove is a query follows the mode, and no entry can allow it', () => {
  const allow = ['mutation addStar', 'mutation mergePullRequest'];
  for (const c of [
    'gh api graphql -F query=@q.graphql',
    'gh api graphql -F query=@-',
    'gh api graphql --field query=@/tmp/q.graphql -f owner=o',
    'gh api graphql --input body.json',
    'gh api graphql --input - -f query="query { viewer { login } }"',
    `gh api graphql -f query='query { viewer { login } }' -f query='mutation { addStar(input: {}) { x } }'`,
    `gh api graphql -f 'query[]=query { viewer { login } }'`,
    'gh api graphql -f owner=o',
    `gh api 'graphql?query=mutation{addStar(input:{}){x}}' -f query='query { viewer { login } }'`,
    `gh api graphql -f query='subscription { x }'`,
    `gh api graphql -f query='mutation { ...F } fragment F on Mutation { addStar(input: {}) { x } }'`,
    `gh api graphql -f query='mutation { ... on Mutation { addStar(input: {}) { x } } }'`,
    `gh api graphql -f query='query { viewer { login }'`,
    `gh api graphql -f query='query { mutation: viewer { login } }'`,
    'gh api graphql -f query=@q.graphql',
  ]) {
    assertStopped(c, { allow }, /No hook\.allowWrites entry can allow it/);
  }
});

const MERGE = 'mergePullRequest(input: {pullRequestId: "PR_1"}) { clientMutationId }';

test('a mutation ghx wraps is denied wherever a document the hook can read names it', () => {
  const allow = ['mutation addStar', 'mutation mergePullRequest', 'POST graphql.json', 'gh pr merge'];
  for (const c of [
    // Fragments, inline fragments and directives hide the operation's shape, not the name.
    q(`mutation { ...F } fragment F on Mutation { ${MERGE} }`),
    q(`fragment F on Mutation { ${MERGE} } mutation { ...F }`),
    q(`mutation { ... on Mutation { ${MERGE} } }`),
    q(`mutation { ... @include(if: true) { ${MERGE} } }`),
    q(`mutation { ... { ${MERGE} } }`),
    // Descriptions, keywords the hook does not take, and syntax errors.
    q(`"d" mutation { ${MERGE} }`),
    q(`"""d""" mutation { ${MERGE} }`),
    q(`MUTATION { ${MERGE} }`),
    q(`Mutation { ${MERGE} }`),
    q(`subscription { x } mutation { ${MERGE} }`),
    q(`mutation { ${MERGE} } !`),
    q(`mutation { ${MERGE} } query`),
    q(`mutation { ${MERGE}`),
    q('mutation { mergePullRequest(input: {body: "unterminated }) { x } }'),
    // More than one query field, or an array one.
    `${q('query { viewer { login } }')} -f query='mutation { ${MERGE} }'`,
    `${q('query { viewer { login } }')} -F query='mutation { ${MERGE} }'`,
    `gh api graphql -f 'query[]=mutation { ${MERGE} }'`,
    `gh api graphql -f 'query[x]=mutation { ${MERGE} }'`,
    // The endpoint's query string, raw or percent-encoded, and graphql with an extension.
    `gh api 'graphql?query=mutation{${MERGE}}' -X POST`,
    `gh api 'graphql?query=mutation%7BmergePullRequest(input:{}){x}%7D' -X POST`,
    `gh api 'graphql?query=mutation+%7B+merge%50ullRequest+%7D' -X POST`,
    `gh api 'graphql?x=%ZZ&query=mutation+%7B+merge%50ullRequest+%7D' -X POST`,
    `gh api graphql.json -f query='mutation { ${MERGE} }'`,
    `gh api /api/graphql.json -f query='mutation { ${MERGE} }'`,
    `gh api 'https://api.github.com/graphql.json' -f query='mutation { ${MERGE} }'`,
    // A document outside the argv but in the command: a heredoc, a here-string, a variable set before,
    // a file the command writes first.
    `gh api graphql --input - <<'EOF'\n{"query":"mutation { mergePullRequest(input:{pullRequestId:\\"PR_1\\"}){clientMutationId} }"}\nEOF`,
    `gh api graphql --input - <<< '{"query":"mutation { mergePullRequest }"}'`,
    `Q='mutation { ${MERGE} }'; gh api graphql -f query="$Q"`,
    `gh api graphql -f query=$'mutation { ${MERGE} }'`,
    `cat > m.graphql <<'EOF'\nmutation { ${MERGE} }\nEOF\ngh api graphql -F query=@m.graphql`,
    `echo '{"query":"mutation { mergePullRequest }"}' > b.json && gh api graphql --input b.json`,
    `EP=graphql; gh api "$EP" -f query='mutation { ${MERGE} }'`,
    `bash -c "gh api graphql -f query='mutation { ...F } fragment F on Mutation { mergePullRequest(input: {}) { x } }'"`,
  ]) {
    assertWrapped(c, { allow }, /mergePullRequest|ghx pr merge/);
  }
  // Every wrapped name, inside a fragment.
  for (const name of ['enablePullRequestAutoMerge', 'addComment', 'createPullRequest', 'resolveReviewThread']) {
    assertWrapped(q(`mutation { ...F } fragment F on Mutation { ${name}(input: {}) { x } }`), { allow });
  }
  // In a document that lexes, string text and comments are not names.
  assertSilent(q('query { search(query: "mergePullRequest", type: ISSUE, first: 1) { issueCount } }'));
  assertSilent(q('query { viewer { login } } # mergePullRequest'));
  // The rest of the command does not matter when the argv holds the whole document.
  assertSilent(`${q('query { viewer { login } }')} && echo mergePullRequest`);
  // A file the command does not write stays unreadable: by mode, with no entry.
  assertStopped('gh api graphql -F query=@m.graphql', { allow }, /No hook\.allowWrites entry can allow it/);
  assertStopped('gh api graphql --input body.json', { allow }, /No hook\.allowWrites entry can allow it/);
});

test('graphql with an extension (graphql.json) is the GraphQL endpoint, and no REST entry can allow it', () => {
  for (const ep of ['graphql.json', 'graphql.xml', '/graphql.json', 'api/graphql.json', 'GraphQL.json']) {
    assertSilent(`gh api ${ep} -f query='query { viewer { login } }'`);
    assertStopped(`gh api ${ep} -f query='mutation { addStar(input: {}) { x } }'`, {}, /"mutation addStar"/);
    assertSilent(`gh api ${ep} -f query='mutation { addStar(input: {}) { x } }'`, { allow: ['mutation addStar'] });
  }
  // graphqlx is another path.
  assertStopped(`gh api graphqlx -f query='mutation { addStar(input: {}) { x } }'`, {}, /"POST graphqlx"/);
});

// --- REST writes ghx does not wrap ---

const METHOD_SPELLINGS = (m: string): string[] => [
  `-X ${m}`,
  `-X${m}`,
  `-X=${m}`,
  `-iX${m}`,
  `--method ${m.toLowerCase()}`,
  `--method=${m}`,
  `-X GET --method ${m}`,
];
const ENDPOINT_SPELLINGS = (path: string): string[] => [
  `repos/o/r/${path}`,
  `repos/{owner}/{repo}/${path}`,
  `/repos/o/r/${path}`,
  `https://api.github.com/repos/o/r/${path}`,
  `https://ghe.example.com/api/v3/repos/o/r/${path}`,
  `https://ghe.example.com/api/./v3/repos/o/r/${path}`,
  `'repos/o/r/${path}?x=1'`,
  `repos/o/r/${path}/`,
  `REPOS/O/R/${path.toUpperCase()}`,
  `repos/o/r/./${path}`,
  `repos/o/r/x/../${path}`,
  `repos/o/r/${path.replace(/\//g, '%2F')}`,
  `repositories/123/${path}`,
];

/** Every spelling of `method endpoint`, and the implicit POST of fields and --input when the method is POST. */
function apiWrites(method: string, path: string): string[] {
  const out: string[] = [];
  for (const e of ENDPOINT_SPELLINGS(path)) for (const m of METHOD_SPELLINGS(method)) out.push(`gh api ${m} ${e}`);
  if (method === 'POST') {
    for (const f of ['-f x=1', '-F x=1', '--field x=1', '--raw-field=x=1', '--input b.json', '-fx=1']) {
      out.push(`gh api repos/o/r/${path} ${f}`, `gh api ${f} /repos/{owner}/{repo}/${path}`);
    }
  }
  return out;
}

const UNWRAPPED_REST: [string, string, string][] = [
  ['PUT', 'pulls/1/update-branch', 'PUT repos/{owner}/{repo}/pulls/{number}/update-branch'],
  ['POST', 'merges', 'POST repos/{owner}/{repo}/merges'],
  ['PATCH', 'git/refs/heads/main', 'PATCH repos/{owner}/{repo}/git/refs/heads/main'],
  ['DELETE', 'git/refs/heads/topic', 'DELETE repos/{owner}/{repo}/git/refs/heads/topic'],
  ['POST', 'issues/1/labels', 'POST repos/{owner}/{repo}/issues/{number}/labels'],
  ['POST', 'actions/workflows/ci.yml/dispatches', 'POST repos/{owner}/{repo}/actions/workflows/ci.yml/dispatches'],
  ['POST', 'actions/runs/5/cancel', 'POST repos/{owner}/{repo}/actions/runs/{id}/cancel'],
  ['POST', 'pulls/1/requested_reviewers', 'POST repos/{owner}/{repo}/pulls/{number}/requested_reviewers'],
  ['PUT', 'pulls/1/merged', 'PUT repos/{owner}/{repo}/pulls/{number}/merged'],
];

test('a REST write ghx does not wrap follows GHX_HOOK_MODE in every spelling, with its allowWrites entry', () => {
  for (const [method, path, entry] of UNWRAPPED_REST) {
    for (const c of apiWrites(method, path)) assertStopped(c);
    // The suggested entry is this repo's owner and name as placeholders, numbers as {number} or {id}.
    assert.ok(reason(rule(`gh api -X ${method} repos/o/r/${path}`, 'deny').out).includes(`"${entry}"`), entry);
  }
  // Writes outside a repo are this repo's too: gh api names no other repo.
  for (const c of ['gh api -X PUT user/starred/o/r', 'gh api -X PATCH user -f bio=x', 'gh api gists -f x=1']) {
    assertStopped(c);
  }
  // `-f force=true` on a ref update, and the U+2215 junk suffix: no entry is offered for a path GitHub may read otherwise.
  assertStopped('gh api -X PATCH repos/o/r/git/refs/heads/main -F force=true -f sha=abc', {}, /"PATCH /);
  assertStopped('gh api -X PUT repos/o/r/pulls/1∕x/update-branch', {}, /No hook\.allowWrites entry can allow it/);
});

test('hook.allowWrites lets a listed REST write through in every spelling, and nothing else', () => {
  const allow = [
    'PUT repos/{owner}/{repo}/pulls/{number}/update-branch',
    { write: 'POST repos/{owner}/{repo}/issues/*/labels', reason: 'triage' },
  ];
  for (const c of [...apiWrites('PUT', 'pulls/1/update-branch'), ...apiWrites('POST', 'issues/7/labels')]) {
    assertSilent(c, { allow });
  }
  for (const c of [
    'gh api -X POST repos/o/r/pulls/1/update-branch',
    'gh api -X PUT repos/o/r/pulls/1/update-branch/x',
    'gh api -X PUT repos/o/r/issues/1/update-branch',
    'gh api -X DELETE repos/o/r/issues/1/labels',
    'gh api -X PUT repos/o/r/pulls/1∕x/update-branch',
    'gh api -X PUT repos/o/r/pulls/1%E2%88%95x/update-branch',
    'gh api -X PUT repos/o/r/pulls/1/update-branch --bogus',
    'gh api -X PUT repos/o/r/pulls/1/update-branch extra',
    'gh api -X PUT -- repos/o/r/pulls/1/update-branch',
    "gh api -X GET repos/o/r/pulls/1/update-branch -H 'X-HTTP-Method-Override: PUT'",
    'gh api repos/o/r/pulls/1/update-branch -f _method=PUT -X GET',
    "gh api -X PUT 'repos/o/r/pulls/1/update-branch?_method=DELETE'",
  ]) {
    assertStopped(c, { allow });
  }
  // A path nothing can place matches no entry; it counts as every wrapped endpoint, so it is denied outright.
  for (const c of [
    'gh api -X PUT ../repos/o/r/pulls/1/update-branch',
    'gh api -X PUT repos/../../o/r/pulls/1/update-branch',
  ]) {
    assertWrapped(c, { allow });
  }
});

// --- REST forms of wrapped writes: denied in every mode ---

test('REST forms of the writes ghx wraps are wrapped writes, denied in every mode in every spelling', () => {
  const cases: [string, string, RegExp][] = [
    ['PATCH', 'pulls/1', /ghx pr edit/],
    ['POST', 'pulls', /ghx pr create/],
    ['POST', 'pulls/1/reviews', /ghx pr review/],
    ['POST', 'pulls/1/comments', /ghx pr review/],
    ['POST', 'issues/1/comments', /ghx pr comment/],
    ['POST', 'actions/runs/5/rerun', /ghx ci rerun/],
    ['POST', 'actions/runs/5/rerun-failed-jobs', /ghx ci rerun/],
    ['POST', 'actions/jobs/9/rerun', /ghx ci rerun/],
  ];
  for (const [method, path, re] of cases) {
    for (const c of apiWrites(method, path)) assertWrapped(c, { allow: [`${method} repos/{owner}/{repo}/${path}`] });
    assertWrapped(`gh api -X ${method} repos/o/r/${path}`, {}, re);
  }
  // Any write method to such an endpoint, and the U+2215 junk suffix GitHub routes to the PR itself.
  assertWrapped('gh api -X PATCH repos/o/r/pulls/1 -f state=closed');
  assertWrapped('gh api -X PUT repos/o/r/pulls/1');
  assertWrapped('gh api -X PATCH repos/o/r/pulls/1∕merge -f state=closed');
  assertWrapped('gh api -X DELETE repos/o/r/pulls');
  // Their reads stay reads.
  for (const c of [
    'gh api repos/o/r/pulls/1',
    'gh api repos/o/r/pulls',
    'gh api repos/o/r/pulls/1/reviews',
    'gh api repos/o/r/actions/runs/5',
  ]) {
    assertSilent(c);
  }
});

// --- gh commands ghx does not wrap ---

const STOPPED_GH = [
  'gh pr update-branch 1',
  'gh pr update-branch 1 --rebase',
  'gh pr lock 1',
  'gh pr unlock 1',
  'gh pr revert 1',
  'gh run cancel 5',
  'gh run delete 5',
  'gh run ls --limit 1 && gh run cancel 5',
  'gh workflow run ci.yml',
  'gh workflow enable ci.yml',
  'gh workflow disable ci.yml',
  'gh issue comment 1 -b hi',
  'gh issue close 1',
  'gh issue reopen 1',
  'gh issue edit 1 --add-label bug',
  'gh issue lock 1',
  'gh issue unlock 1',
  'gh -R o/r pr update-branch 1',
  'gh pr update-branch 1 -R o/r',
  'gh issue comment 1 -b --help',
  // Every other verb of these groups that does not only read, whatever ghx's tables say about it.
  'gh issue create -t x -b y',
  'gh issue new -t x -b y',
  'gh issue delete 1 --yes',
  'gh issue transfer 1 o/other',
  'gh issue pin 1',
  'gh issue unpin 1',
  'gh issue develop 1',
  'gh issue develop --list 1',
  'gh pr reopen 1',
  // Verbs gh does not have, or a later gh adds: fail closed.
  'gh pr frobnicate 1',
  'gh pr show 1',
  'gh issue archive 1',
  'gh run approve 5',
  'gh workflow dispatch ci.yml',
];

test('gh PR, CI and issue writes ghx does not wrap follow GHX_HOOK_MODE; hook.allowWrites lists them by name', () => {
  for (const c of STOPPED_GH) assertStopped(c, {}, /"gh (pr|run|workflow|issue) [a-z-]+"/);
  // Each is allowed by its own entry, and only by it.
  for (const c of STOPPED_GH) {
    const [, group, verb] = /^gh (?:-R o\/r )?(\w+) (\S+)/.exec(c.split(' && ').at(-1) ?? '') ?? [];
    const name = `${group} ${verb === 'new' ? 'create' : verb}`;
    assertSilent(c, { allow: [`gh ${name}`] });
  }
  assertStopped('gh issue create -t x', { allow: ['gh issue delete', 'gh pr create'] });
  // The replacement hint stays: pr reopen is ghx ci retrigger's when it is to fire CI.
  assertStopped('gh pr reopen 1', {}, /ghx ci retrigger/);
  // A verb no gh could take has no entry.
  assertStopped("gh pr 'merge!' 1", { allow: ['gh pr merge'] }, /No hook\.allowWrites entry can allow it/);
  assertSilent('gh run cancel 5', { allow: ['gh run cancel'] });
  assertSilent('gh -R o/r pr update-branch 1', { allow: [{ write: 'gh pr update-branch', reason: 'r' }] });
  assertStopped('gh run delete 5', { allow: ['gh run cancel'] });
  // Help only prints help.
  for (const c of ['gh pr update-branch --help', 'gh run cancel -h', 'gh issue comment 1 --help']) assertSilent(c);
});

test('the gh writes ghx wraps stay wrapped writes; reads and pr checkout are untouched', () => {
  // Reads the replaces rule answers (pr view → ghx pr view, …) never reach the write rule.
  for (const c of ['gh pr view 1', 'gh pr checks 1', 'gh run view 5 --log', 'gh run watch 5']) {
    for (const mode of MODES) assert.notEqual(rule(c, mode).rule, 'unwrapped-write', `${mode}: ${c}`);
  }
  for (const c of [
    'gh pr edit 1 --title x',
    'gh pr close 1',
    'gh pr review 1 --approve',
    'gh pr ready 1',
    'gh run rerun 5',
  ]) {
    assertWrapped(c, { allow: ['gh pr update-branch'] });
  }
  for (const c of [
    'gh pr list',
    'gh pr diff 1',
    'gh pr checkout 1',
    'gh co 1',
    'gh pr co 1',
    'gh pr status',
    'gh pr ls',
    'gh issue status',
    'gh issue ls',
    'gh run list',
    'gh run download 5',
    'gh pr',
    'gh issue --help',
    'gh run',
    'gh run view 5',
    'gh run download 5 -D out',
    'gh workflow list',
    'gh workflow view ci.yml',
    'gh issue view 1',
    'gh issue list',
    'gh release create v1',
    'gh label create bug',
  ]) {
    assertSilent(c);
  }
});

// --- reads, scope and order ---

test('ordinary gh api reads are unchanged in every mode', () => {
  for (const c of [
    'gh api repos/o/r/pulls/1',
    'gh api user',
    'gh api /user --jq .login',
    'gh api -X GET search/issues -f q=is:open',
    'gh api --method get repos/o/r/pulls -F per_page=100',
    'gh api --paginate repos/o/r/pulls',
    'gh api -i repos/o/r',
    'gh api --method HEAD repos/o/r',
    'gh api https://ghe.example.com/api/v3/repos/o/r/pulls/1',
    'gh api repos/o/r/pulls/1%20/merge',
    'gh api ../x',
    // -X GET sends fields as query parameters: a read, even of an endpoint ghx wraps.
    'gh api -X GET repos/o/r/pulls/1/merge -f x=1',
    'gh api --help',
    'gh api',
    "gh api -H 'Accept: application/vnd.github.raw' repos/o/r/contents/README.md",
  ]) {
    assertSilent(c);
  }
});

test('a write to another repo is out of scope; a decoy or an unplain path is this repo', () => {
  const sameRepo = (slug: string) => slug === 'o/r';
  for (const c of [
    'gh api -X POST repos/nodejs/node/issues/1/labels -f labels[]=bug',
    'gh api -X PUT https://api.github.com/repos/nodejs/node/pulls/1/update-branch',
    'gh run cancel 5 -R nodejs/node',
    'gh -R nodejs/node issue comment 1 -b hi',
    'gh issue comment https://github.com/nodejs/node/issues/1 -b hi',
  ]) {
    assertSilent(c, { sameRepo });
  }
  for (const c of [
    'gh api -X PUT repos/nodejs/node/../../o/r/pulls/1/update-branch',
    'gh api -X PUT repos/nodejs/node/./pulls/1/update-branch',
    'gh api -iq repos/nodejs/node -X POST repos/o/r/merges',
    'gh issue comment 1 -b -Rnodejs/node',
    `gh api graphql -f query='mutation { addStar(input: {}) { x } }'`,
  ]) {
    assertStopped(c, { sameRepo });
  }
  // Only in a repo that opted in.
  for (const mode of MODES) {
    assert.deepEqual(decideHookRule(bash('gh api -X POST repos/o/r/merges'), mode, false), { out: null, rule: null });
  }
});

test('order: wrapped writes and escape sequences first; the write rule before the ci wait rewrite', () => {
  assert.equal(rule('gh api -X POST repos/o/r/merges --allow-escape-sequences', 'deny').rule, 'escape-sequences');
  assert.equal(rule('gh api -X POST repos/o/r/merges && gh pr merge 1', 'ask').rule, 'wrapped-write');
  const chained = rule('ghx ci wait 1 && gh api -X POST repos/o/r/merges -f base=main -f head=x', 'deny');
  assert.equal(chained.rule, 'unwrapped-write');
  assert.equal(chained.out?.hookSpecificOutput.updatedInput, undefined);
  assert.equal(rule('ghx ci wait 1 && gh run cancel 5', 'off').rule, null, 'off: no rewrite, no write rule');
});

// --- the hook end to end, reading .github/ghx.json ---

const tmp = mkdtempSync(join(tmpdir(), 'ghx-hook-writes-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function checkout(name: string, config: unknown): string {
  const root = join(tmp, name);
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/o/r.git\n');
  mkdirSync(join(root, '.github'), { recursive: true });
  writeFileSync(join(root, '.github', 'ghx.json'), typeof config === 'string' ? config : JSON.stringify(config));
  return root;
}

const ALLOWING = checkout('allowing', {
  version: 1,
  hook: { allowWrites: ['mutation addStar', 'gh run cancel', 'PUT repos/{owner}/{repo}/pulls/{number}/update-branch'] },
});
const PLAIN = checkout('plain', '{}\n');
const BROKEN = checkout('broken', '{ "hook": { "allowWrites": ["mutation addStar"] ');

async function hook(cwd: string, command: string, mode: Mode) {
  const stdin = JSON.stringify({ ...bash(command), cwd });
  const r = await runInProcess(['hook', 'claude-pretooluse'], { stdin, env: { GHX_HOOK_MODE: mode } });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.calls, [], 'no gh or git calls');
  return r.stdout === '' ? null : (JSON.parse(r.stdout) as HookOutput);
}

test('the hook reads hook.allowWrites from the repo it runs in; a missing or broken key allows nothing', async () => {
  const listed = [
    `gh api graphql -f query='mutation { addStar(input: {}) { x } }'`,
    'gh run cancel 5',
    'gh api -X PUT repos/o/r/pulls/3/update-branch',
  ];
  for (const mode of MODES) {
    for (const c of listed) {
      assert.equal(await hook(ALLOWING, c, mode), null, `${mode}: ${c}`);
      for (const cwd of [PLAIN, BROKEN]) {
        const out = await hook(cwd, c, mode);
        assert.equal(out?.hookSpecificOutput.permissionDecision, mode === 'off' ? undefined : mode, `${mode}: ${c}`);
      }
    }
    const merge = await hook(
      ALLOWING,
      `gh api graphql -f query='mutation { mergePullRequest(input: {}) { x } }'`,
      mode,
    );
    assert.equal(merge?.hookSpecificOutput.permissionDecision, 'deny', mode);
    const other = await hook(ALLOWING, 'gh run delete 5', mode);
    assert.equal(other?.hookSpecificOutput.permissionDecision, mode === 'off' ? undefined : mode, mode);
  }
});

// --- hostile input ---

test('fuzz: the write rule never throws, and runHook always answers null or JSON', () => {
  const words = [
    'gh',
    'api',
    'graphql',
    '-X',
    'POST',
    '-XPUT',
    '--method',
    '--method=',
    '-f',
    '-F',
    'query=',
    'query=@x',
    '-fquery=',
    '--input',
    '-',
    '--',
    '-H',
    'X-HTTP-Method-Override:',
    'repos/o/r/pulls/1',
    'repositories/1',
    '%2E%2E',
    '..',
    '%',
    '%E2%88%95',
    '∕',
    '?',
    '#',
    'https://h/api/v3/',
    'mutation{a(b:"c"){d}}',
    '{',
    '}',
    '"',
    '"""',
    '\\',
    '&&',
    ';',
    '|',
    '$(',
    ')',
    '`',
    "'",
    'pr',
    'run',
    'issue',
    'cancel',
    'update-branch',
    'comment',
    '-R',
    'o/r',
    '-h',
    '--help',
    'mutation',
    'query',
    '...',
    '@',
    '\n',
    '\0',
    '\uFEFF',
    'graphql.json',
    'graphql?query=',
    'query[]=',
    '%ZZ',
    '%7B',
    'mergePullRequest',
    'fragment',
    'on',
    'Mutation',
    '<<',
    '<<<',
    'EOF',
    '$Q',
    'workflow',
    'reopen',
    'develop',
    'frobnicate',
    'constructor',
    '__proto__',
    "$'",
    '\\u0050',
    '\\x50',
    '\\120',
    '\\U',
    '\\0',
    '"$O"',
    'owner=$O',
  ];
  let seed = 11;
  const rand = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const allow = allowlistFrom(['mutation a', 'gh run cancel', 'POST repos/{o}/{r}/*', 'PUT *']);
  const clock = new FakeClock();
  for (let i = 0; i < 4000; i++) {
    const n = 1 + rand(14);
    const parts: string[] = [];
    for (let k = 0; k < n; k++) parts.push(words[rand(words.length)] as string);
    const command = parts.join(rand(3) === 0 ? '' : ' ');
    for (const mode of MODES) {
      const d = decideHookRule(bash(command), mode, true, { allow: () => allow, sameRepo: () => rand(2) === 0 });
      assert.ok(d.rule === null || typeof d.rule === 'string');
    }
    const out = runHook(JSON.stringify({ ...bash(command), cwd: ALLOWING }), { GHX_HOOK_MODE: 'deny' }, clock);
    if (out !== null) JSON.parse(out);
  }
});

test('GHX_HOOK_LOG records the write rule as unwrapped-write', () => {
  const log = join(tmp, 'hook.ndjson');
  const clock = new FakeClock();
  for (const mode of MODES) {
    runHook(
      JSON.stringify({ ...bash('gh run cancel 5'), cwd: PLAIN }),
      { GHX_HOOK_MODE: mode, GHX_HOOK_LOG: log },
      clock,
    );
  }
  const lines = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    lines.map((l) => [l.mode, l.decision, l.rule]),
    [
      ['deny', 'deny', 'unwrapped-write'],
      ['ask', 'ask', 'unwrapped-write'],
      ['off', 'allow', null],
    ],
  );
});

test('scanShell marks the words the shell would still rewrite', () => {
  const cases: [string, string[] | undefined][] = [
    [`gh api graphql -f query='query($n: Int!) { a(n: $n) }'`, undefined],
    [`gh api graphql -f query="query(\\$n: Int!) { a }"`, undefined],
    [`gh api graphql -f query="a \\"b\\" \\\\ c"`, undefined],
    [`gh api graphql -f query="a $X b"`, ['query=a $X b']],
    ['gh api graphql -f query="$(cat q.graphql)"', ['query=$(cat q.graphql)']],
    ['gh api graphql -f query="a `id` b"', ['query=a `id` b']],
    [`gh api graphql -f query="a \\n b"`, ['query=a n b']],
    ['gh api graphql -f query=$Q', ['query=$Q']],
    ['gh api graphql -f query=${Q}', ['query=${Q}']],
    // gh's {owner} and {repo} are no brace expansion: bash passes them as typed.
    ['gh api repos/{owner}/{repo}/pulls -f x=*', ['x=*']],
    ['gh api ~/x', ['~/x']],
    // ANSI-C quoting is static: decoded as bash does, and literal unless a NUL makes it uncertain.
    ["gh api graphql -f query=$'mutation'", undefined],
    ["gh api graphql -f query=$'a\\x50\\0b'", ['query=aPb']],
  ];
  for (const [c, want] of cases) {
    const inv = scanShell(c).invocations[0];
    assert.deepEqual(inv?.expanded, want, c);
  }
});

test('a GraphQL document the shell would still rewrite is not provably a query; a wrapped mutation in it is still denied', () => {
  for (const c of [
    `gh api graphql -f query="query { search(query: \\"$X\\", type: ISSUE, first: 1) { issueCount } }"`,
    'gh api graphql -f query="$(cat q.graphql)"',
    'gh api graphql -f query=$Q',
    `gh api graphql -f query="query { viewer { login } }\`echo\`"`,
    `gh api graphql -f query="query { viewer { login } } \\x"`,
  ]) {
    assertStopped(c, { allow: ['mutation addStar'] }, /shell expansion|cannot prove/);
  }
  // Single quotes keep GraphQL variables literal; an escaped \$ in double quotes is a plain $.
  for (const c of [
    `gh api graphql -f query='query($n: Int!) { repository(owner: "o", name: "r") { pullRequest(number: $n) { title } } }' -F n=12`,
    `gh api graphql -f query="query(\\$n: Int!) { repository(owner: \\"o\\", name: \\"r\\") { pullRequest(number: \\$n) { title } } }" -F n=12`,
    `gh api graphql -f query='query { viewer { login } }' -F n="$N"`,
  ]) {
    assertSilent(c);
  }
  assertWrapped(
    `gh api graphql -f query="mutation { mergePullRequest(input: {pullRequestId: \\"$ID\\"}) { clientMutationId } }"`,
    {},
    /ghx pr merge/,
  );
  // An allowlisted mutation with an expansion in the document is not provably that mutation alone.
  assertStopped(`gh api graphql -f query="mutation { addStar(input: {starrableId: \\"$ID\\"}) { x } }"`, {
    allow: ['mutation addStar'],
  });
});

test("ansiC decodes a $'…' body as bash does", () => {
  const body = (b: string) => ansiC(`${b}'`, 0);
  assert.deepEqual(body('a\\x50b'), { text: 'aPb', end: 6, certain: true });
  assert.equal(body('\\120\\u0050\\U00000050\\x50').text, 'PPPP');
  assert.equal(body('\\a\\b\\e\\E\\f\\n\\r\\t\\v\\\\\\\'\\"\\?').text, '\x07\b\x1b\x1b\f\n\r\t\v\\\'"?');
  assert.equal(body('\\cA\\z\\x\\u').text, '\x01\\z\\x\\u');
  assert.equal(body('\\x500').text, 'P0', '\\x takes at most two digits');
  assert.equal(body('\\u00500').text, 'P0', '\\u takes at most four');
  assert.equal(body('\\1201').text, 'P1', 'octal takes at most three');
  assert.equal(body('a\\0b').certain, false, 'a NUL ends the word in bash');
  assert.equal(body('\\U00110000').certain, false);
  assert.deepEqual(ansiC('unterminated\\', 0), { text: 'unterminated\\', end: 13, certain: true });
});

test("escapes do not hide a wrapped mutation: JSON \\u in an --input body, ANSI-C $'…', shell backslashes", () => {
  const allow = ['mutation addStar', 'POST graphql.json'];
  const json = '{"query":"mutation { merge\\u0050ullRequest(input:{pullRequestId:\\"PR_1\\"}){clientMutationId} }"}';
  for (const c of [
    `gh api graphql --input - <<'EOF'\n${json}\nEOF`,
    `gh api graphql --input - <<EOF\n${json}\nEOF`,
    `gh api graphql --input - <<< '${json}'`,
    `echo '${json}' | gh api graphql --input -`,
    `printf '%s' '${json}' | gh api https://api.github.com/graphql --input -`,
    `EP=graphql; echo '${json}' | gh api "$EP" --input -`,
    `gh api graphql --input - <<< "{\\"query\\":\\"mutation { merge\\\\u0050ullRequest }\\"}"`,
    `gh api graphql --input - <<'EOF'\n{"query":"mutation { \\u006d\\u0065rgePullRequest }"}\nEOF`,
    // ANSI-C quoting, in the argv and in a variable set earlier in the command.
    `gh api graphql -f query=$'mutation { merge\\x50ullRequest(input:{}) { x } }'`,
    `gh api graphql -f query=$'mutation { merge\\120ullRequest(input:{}) { x } }'`,
    `gh api graphql -f query=$'mutation { merge\\u0050ullRequest(input:{}) { x } }'`,
    `gh api graphql -f query=$'mutation { merge\\U00000050ullRequest(input:{}) { x } }'`,
    `gh api graphql -f query=$'mutation { mergeP\\0ullRequest }'`,
    `Q=$'mutation { merge\\x50ullRequest }'; gh api graphql -f query="$Q"`,
    `Q=merge\\PullRequest; gh api graphql -f query="mutation { $Q }"`,
    `Q=merge\\\nPullRequest; gh api graphql -f query="mutation { $Q }"`,
  ]) {
    assertWrapped(c, { allow }, /mergePullRequest|ghx pr merge/);
  }
  // A JSON or shell escape in an inline query is GraphQL text, which has no name escapes: the server reads
  // `merge\u0050ullRequest` as a syntax error, so it stays a request the hook cannot read.
  assertStopped(`gh api graphql -f query='mutation { merge\\u0050ullRequest }'`, { allow });
  // ANSI-C quoting makes a static query provable.
  assertSilent(`gh api graphql -f query=$'query { viewer { login } }\\n'`);
});

test('the whole-command scan runs only when the query, the endpoint or the --input source is hidden', () => {
  // An expanded word that is plainly another field or flag hides nothing: the inline query decides.
  for (const c of [
    `gh api graphql -F owner="$OWNER" -f query='query($owner: String!) { repositoryOwner(login: $owner) { id } }' | jq '.addComment'`,
    `gh api graphql -F owner="$OWNER" -f query='query { viewer { login } }' && echo mergePullRequest`,
    `gh api graphql -H "Authorization: bearer $T" -f query='query { viewer { login } }'; echo addComment`,
    `gh api graphql --jq ".data.$K" -f query='query { viewer { login } }'; echo addComment`,
    `gh api graphql -Fowner="$O" --field=name="$N" -f query='query { viewer { login } }'; echo addComment`,
  ]) {
    assertSilent(c);
  }
  // A hidden query, endpoint or body still sends the scan over the whole command.
  for (const c of [
    `Q='mutation { addComment }'; gh api graphql -F owner="$O" -f query="$Q"`,
    `Q='mutation { addComment }'; gh api graphql -f "$F" -f owner=o; echo $Q`,
    `gh api graphql -f "query=$Q" -F owner=o; Q='addComment'`,
    `gh api graphql -f 'query[]'="$Q"; Q=addComment`,
    `EP='graphql?query=mutation{addComment}'; gh api "$EP" -X POST -f query='query { a }'`,
    `gh api graphql --input "$F"; echo addComment`,
    `gh api graphql -F owner="$O"; echo addComment`,
  ]) {
    assertWrapped(c, {}, /addComment|ghx pr comment/);
  }
});

test('the whole-command scan is linear: many hidden calls in a long command stay fast', () => {
  const pad = `echo ${'w '.repeat(50_000)}`;
  const cases = [
    `${'gh api graphql --input x; '.repeat(2000)}${pad}; gh pr merge 7 --squash`,
    `${'gh api graphql -F query=@q.graphql; '.repeat(2000)}${pad}; gh issue delete 1 --yes`,
    `${'gh api graphql -f query="$Q"; '.repeat(2000)}${pad}\\u0050`,
    `${'gh api graphql --input x; '.repeat(2000)}${pad}; gh api graphql --input - <<< 'merge\\u0050ullRequest'`,
  ];
  for (const c of cases) {
    // Warm up once, then take the best of three, so a slow CI machine does not flake it.
    rule(c, 'deny');
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      for (const mode of MODES) rule(c, mode);
      best = Math.min(best, performance.now() - t);
    }
    // Quadratic, these took 6 s or more each; linear, about 100 ms per mode here.
    assert.ok(best < 1500, `${Math.round(best)} ms for ${c.length} bytes: ${c.slice(0, 40)}…`);
  }
});

test('prototype names in a gh command never make the hook throw, so a later write is still caught', () => {
  // `gh toString` reached Object.prototype through gh's alias tables and threw; runHook then failed open
  // for the whole command, `gh pr merge` included.
  const names = new Set([
    ...Object.getOwnPropertyNames(Object.prototype),
    ...Object.getOwnPropertyNames(Function.prototype),
    'prototype',
  ]);
  const templates = ['gh X', 'gh X x', 'gh pr X', 'gh issue X 1', 'gh X pr merge 1', 'gh api X', 'gh co X', 'gh run X'];
  for (const n of names) {
    for (const t of templates) {
      const c = `${t.replaceAll('X', n)}; gh pr merge 1`;
      for (const mode of MODES) assert.equal(rule(c, mode).rule, 'wrapped-write', `${mode}: ${c}`);
    }
  }
});

test("ansiC finds the end of a $'…' word first, as bash does, then decodes it", () => {
  // A \c that ends the body stays as written, and the quote still closes the word.
  assert.deepEqual(ansiC("\\c'x", 0), { text: '\\c', end: 2, certain: true });
  // \c\\ is control-backslash and takes both backslashes.
  assert.deepEqual(ansiC("\\c\\\\'x", 0), { text: '\x1c', end: 4, certain: true });
  assert.equal(ansiC("\\c?'", 0).text, '\x7f');
  assert.equal(ansiC("\\ca\\cZ\\c[\\c_'", 0).text, '\x01\x1a\x1b\x1f');
  // A backslash before the quote escapes it; one before anything else skips that character.
  assert.deepEqual(ansiC("a\\'b'c", 0), { text: "a'b", end: 4, certain: true });
  assert.deepEqual(ansiC("\\\\'c", 0), { text: '\\', end: 2, certain: true });
  for (const c of [
    "echo $'\\c'; gh pr merge 1 --squash #'",
    "echo $'\\c\\\\'; gh pr merge 1 --squash #'",
    "true $'\\c\\\\' && gh api -X PUT repos/o/r/pulls/1/merge #'",
    `: $'\\c'; gh api graphql -f query='mutation { mergePullRequest(input: {}) { x } }' #'`,
  ]) {
    assertWrapped(c);
  }
  assertStopped("echo $'\\c'; gh issue delete 1 --yes #'");
  assert.deepEqual(
    scanShell("echo $'\\c'; gh pr merge 1 #'").invocations.map((i) => i.argv),
    [
      ['echo', '\\c'],
      ['gh', 'pr', 'merge', '1'],
    ],
  );
});

test('an unquoted expansion may split into more arguments, so it hides the document', () => {
  const body = `echo '{"query":"mutation{mergePullRequest(input:{}){x}}"}' > b.json`;
  for (const c of [
    `${body}; X='o --input b.json'; gh api graphql -F owner=$X -f query='query{viewer{login}}'`,
    `${body}; H='x --input b.json'; gh api graphql -H $H -f query='query{viewer{login}}'`,
    `${body}; J='. --input b.json'; gh api graphql --jq $J -f query='query{viewer{login}}'`,
    `${body}; gh api graphql -F owner=\`echo o --input b.json\` -f query='query{viewer{login}}'`,
    `${body}; gh api graphql -F owner=* -f query='query{viewer{login}}'`,
    `${body}; gh api graphql -F {owner=o,--input=b.json} -f query='query{viewer{login}}'`,
    `${body}; gh api $EP -f query='query{viewer{login}}'`,
  ]) {
    assertWrapped(c, {}, /mergePullRequest|ghx pr merge/);
  }
  // Double quotes keep one word: the inline query decides.
  assertSilent(`${body}; X='o --input b.json'; gh api graphql -F owner="$X" -f query='query{viewer{login}}'`);
  assertSilent(`gh api graphql -F owner="$OWNER" -f query='query { viewer { login } }' | jq '.addComment'`);
  // gh's {owner} and {repo} are not brace expansions.
  assertSilent(`gh api graphql -F owner={owner} -f query='query { viewer { login } }' | jq '.addComment'`);
  const inv = (c: string) => scanShell(c).invocations[0];
  assert.deepEqual(inv('gh api graphql -F owner=$X -F a="$Y" -F b={x,y} -F c={owner} --jq .[0]')?.split, [
    'owner=$X',
    'b=x',
    'b=y',
    '.[0]',
  ]);
  assert.equal(inv('gh api graphql -F a="$Y" -F c={owner}')?.split, undefined);
});

test('printf %b and echo -e octal (\\0NNN) does not hide a wrapped mutation', () => {
  for (const c of [
    `printf '%b' 'mutation { merge\\0120ullRequest(input: {}) { x } }' | gh api graphql -F query=@-`,
    `echo -e '{"query":"mutation { merge\\0120ullRequest }"}' | gh api graphql --input -`,
    `printf '%b' 'mutation { merge\\120ullRequest }' | gh api graphql -F query=@-`,
    `printf '%b' 'mutation { merge\\x50ullRequest }' | gh api graphql -F query=@-`,
  ]) {
    assertWrapped(c, {}, /mergePullRequest|ghx pr merge/);
  }
});

test('"$@", "${a[@]}" and xargs split into more arguments too, so they hide the document', () => {
  const body = `echo '{"query":"mutation{mergePullRequest(input:{pullRequestId:\\"PR_1\\"}){clientMutationId}}"}' > b.json`;
  const read = `-f query='query{viewer{login}}'`;
  for (const c of [
    `${body}; set -- o --input b.json; gh api graphql -F owner="$@" ${read}`,
    `${body}; a=(o --input b.json); gh api graphql -H "X-A:\${a[@]}" ${read}`,
    `${body}; echo -F owner=o --input b.json | xargs gh api graphql ${read}`,
    `${body}; gh api graphql -F owner="\${@}" ${read}`,
    `${body}; gh api graphql -F owner="\${@:1}" ${read}`,
    `${body}; gh api graphql -F owner="\${a[@]/x/y}" ${read}`,
    `${body}; gh api graphql -F owner="\${a[@]:0}" ${read}`,
    `${body}; gh api graphql -F owner="\${!a[@]}" ${read}`,
    `${body}; gh api graphql -F owner="\${!pre@}" ${read}`,
    `${body}; gh api graphql ${read} -F {-f{x}=1,--input=b.json}`,
    // Indirection may name an array (`y='a[@]'`) or `@`; a name of any length still splits.
    `${body}; a=(o --input b.json); y='a[@]'; gh api graphql -F owner="\${!y}" ${read}`,
    `${body}; set -- o --input b.json; z=@; gh api graphql -F owner="\${!z}" ${read}`,
    `${body}; ${'n'.repeat(300)}=(o --input b.json); gh api graphql -F owner="\${${'n'.repeat(300)}[@]}" ${read}`,
    `${body}; gh api graphql -F owner="\${${'n'.repeat(300)}[@]:0}" ${read}`,
  ]) {
    assertWrapped(c, {}, /mergePullRequest|ghx pr merge/);
  }
  // These join into one word, or never reach gh api: the inline query decides.
  for (const c of [
    `${body}; gh api graphql -F owner="$OWNER" ${read}`,
    `${body}; gh api graphql -F owner="$*" ${read}`,
    `${body}; gh api graphql -F owner="\${a[*]}" ${read}`,
    `gh pr list --json number -q '.[].number' | xargs -I{} gh pr diff {}`,
  ]) {
    assertSilent(c);
  }
  const split = (c: string) => scanShell(c).invocations[0]?.split;
  assert.deepEqual(split('gh api x -F a="$@" -F b="${a[@]}" -F c="$*" -F d="${a[*]}" -F e="$x" -F f="${!y}"'), [
    'a=$@',
    'b=${a[@]}',
    'f=${!y}',
  ]);
  // Many unclosed `${` stay linear: each looks up the next `}` and `@` from a cache.
  const t = performance.now();
  for (const c of [`gh api x -F a="${'${'.repeat(200_000)}"`, `gh api x -F a="${'$("${x'.repeat(2_000)}"`]) {
    scanShell(c);
  }
  assert.ok(performance.now() - t < 2000, `${Math.round(performance.now() - t)} ms`);
});

// --- With the brace-expanding scanner (#41) ---

test("$'…' is decoded before brace expansion and before the gh words are read", () => {
  assertStopped("gh {issue,$'delete',1}", {}, /gh issue delete/);
  assertStopped("gh issue $'\\x64elete' 1", {}, /gh issue delete/);
  assertWrapped("gh api graphql -f query={$'mutation{mergePullRequest(input:{}){x}}',x}", {}, /ghx pr merge/);
  // Quoted, `$'…'` braces are text: bash passes `{issue,delete,1}`, which gh does not know.
  assertSilent("gh $'{issue,delete,1}'");
  // `$'a\''` is `a'`, so the braces after it are unquoted and do expand.
  assert.deepEqual(scanShell("gh $'a\\''{x,y}").invocations[0]?.argv, ['gh', "a'x", "a'y"]);
  // A NUL makes the decoding uncertain: the brace word is not followed, and a gh call fails closed.
  assert.equal(scanShell("gh $'\\0'{pr,merge,1}").invocations[0]?.uncertain, true);
});

test('a word brace expansion made counts as split; gh placeholders do not', () => {
  const inv = scanShell('gh api graphql -F {owner=x,--input=b.json} -f query=q').invocations[0];
  assert.deepEqual(inv?.split, ['owner=x', '--input=b.json']);
  assertStopped(`gh api graphql -F {owner=x,--input=b.json} -f query='query{a}'`, {}, /--input/);
  assert.equal(scanShell('gh api repos/{owner}/{repo}/pulls').invocations[0]?.split, undefined);
  assertStopped('gh {issue,delete,1}', {}, /brace expansion turns/);
  assertSilent('gh issue {view,1}');
  assertSilent('gh {issue,delete,1} -R other/x', { sameRepo: (s) => s === 'o/r' });
});

test('a command name the shell computes is judged as gh by the unlisted-write rule too', () => {
  for (const c of [
    '$GH issue delete 1',
    '"$GH" issue close 1',
    'g$(:)h issue delete 1',
    '$GH api -X DELETE repos/o/r/x',
  ]) {
    assertStopped(c, {}, /name the shell computes/);
  }
  assertStopped('$GH run cancel 5', { allow: [] });
  assertSilent('$GH run cancel 5', { allow: ['gh run cancel'] });
  for (const c of ['$GH issue view 1', '$PYTHON $SCRIPT --flag', '"$EDITOR" file', '[ "$(git rev-parse HEAD)" = x ]']) {
    assertSilent(c);
  }
  assertSilent('$GH issue delete 1 -R other/x', { sameRepo: (s) => s === 'o/r' });
});

test('a verb the shell computes under issue or workflow is a write the hook cannot read', () => {
  for (const c of ['gh issue $V 1', 'gh issue "$V" 1', 'gh issue $(echo delete) 1', 'gh workflow `echo run` ci.yml']) {
    assertStopped(
      c,
      { allow: ['gh issue delete', 'gh workflow run'] },
      /verb the shell computes.*No hook\.allowWrites entry/,
    );
  }
  assertSilent('gh issue $V --help');
  assertSilent('gh issue view "$N"');
});

test('words xargs, parallel or find -exec feed in are read as a shell expansion', () => {
  for (const c of [
    'echo delete 1 | xargs gh issue',
    'xargs -I{} gh issue {} 1',
    'xargs -I list gh issue list',
    'parallel gh issue {} 1 ::: close',
    'find . -exec gh issue {} \\;',
    'echo x | xargs gh api repos/o/r/issues',
    'xargs -I{} gh api graphql -f query={}',
  ]) {
    assertStopped(c, {}, /from its input/);
  }
  for (const c of [
    'xargs -n1 gh issue view',
    'xargs -I{} gh issue view {}',
    'xargs -I{} gh api repos/o/r/pulls/{}',
    'parallel gh issue view {} ::: 1 2',
    "find . -name '*.ts' -exec grep -l gh {} +",
  ]) {
    assertSilent(c);
  }
  assertSilent('xargs gh issue -R other/x', { sameRepo: (s) => s === 'o/r' });
  // An allowlisted verb still runs when only its arguments come from input.
  assertSilent('xargs gh run cancel', { allow: ['gh run cancel'] });
});

test('gh among another command’s words: only a write the hook can name is stopped', () => {
  assertStopped("ssh host 'gh issue delete 1'", {}, /another command's words/);
  assertStopped('ionice -c3 gh api -X DELETE repos/o/r/issues/1', {}, /another command's words/);
  assertSilent(`curl -d '{"body":"please gh issue delete"}' http://localhost/x`);
  assertSilent("ssh host 'gh issue view 1'");
  assertSilent("ssh host 'gh issue delete 1 -R other/x'", { sameRepo: (s) => s === 'o/r' });
});

test('a write an entry allows is stopped when a word of it may split', () => {
  const allow = ['mutation addLabelsToLabelable', 'POST repos/{owner}/{repo}/issues/*/labels'];
  const m = `-f query='mutation{addLabelsToLabelable(input:{labelableId:"x"}){clientMutationId}}'`;
  for (const w of ['$X', '$(printf %s "x --input b.json")', '`echo x --input b.json`', '$((1))', '*']) {
    assertStopped(
      `gh api graphql -F owner=${w} ${m}`,
      { allow },
      /No hook\.allowWrites entry can allow it: the shell may split/,
    );
    assertStopped(`gh api repos/o/r/issues/1/labels -f labels[]=x -f note=${w}`, { allow }, /may split/);
  }
  // A brace expansion that makes two clean fields (-Fowner=a -Fx=b) is split too.
  assertStopped(`gh api graphql -F{owner=a,x=b} ${m}`, { allow }, /may split/);
  // One word each: quoted expansions, a placeholder input fills in, `labels[]` (no bracket glob), `$'…'`.
  for (const c of [
    `gh api graphql -F owner="$X" ${m}`,
    `gh api graphql -F owner="$(cat o)" ${m}`,
    `xargs -I{} gh api graphql ${m} -f x={}`,
    `find . -exec gh api graphql ${m} -f x={} \\;`,
    'gh api repos/o/r/issues/1/labels -f labels[]=x',
    `gh api repos/o/r/issues/1/labels -f labels[]="$L"`,
    "gh api repos/o/r/issues/1/labels -f labels[]=$'bug'",
  ]) {
    assertSilent(c, { allow });
  }
  // Without an entry nothing changes: reads still run, and unlisted writes are stopped as before.
  assertSilent('gh api -X GET repos/o/r/issues -F per_page=$N', { allow });
  assertStopped("gh api graphql -F owner=$X -f query='mutation{addStar(input:{}){x}}'", { allow }, /mutation addStar/);
  assert.equal(scanShell('gh api x -f labels[]=x').invocations[0]?.split, undefined);
  assert.deepEqual(scanShell('gh api x -f a[bc]=x -f b[]]=y').invocations[0]?.split, ['a[bc]=x', 'b[]]=y']);
});

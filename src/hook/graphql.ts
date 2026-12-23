// What a GraphQL document sent through `gh api graphql` would do, for the PreToolUse hook's write rule
// (src/hook/writes.ts). Conservative by design: the answer is either "only queries", "these mutation
// root fields", or undefined, meaning the hook cannot prove anything and the call counts as a write.
// The lexer follows the GraphQL spec (October 2021): ignored tokens are whitespace, line terminators,
// commas, the BOM and `#` comments to the end of the line; strings and block strings are skipped as one
// token, so a string holding the word "mutation" is data. Anything the spec's lexer would refuse is
// refused here too. Linear time and no recursion, so hostile input cannot blow the stack.

/** One lexical token: a name, a punctuator (`{`, `...`, `@`, …), or a value (string or number). */
interface Token {
  kind: 'name' | 'punct' | 'value';
  text: string;
}

const NAME_START = /[_A-Za-z]/;
const NAME_CONT = /[_0-9A-Za-z]/;
const PUNCT = new Set(['!', '$', '&', '(', ')', ':', '=', '@', '[', ']', '{', '|', '}']);
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;

/** The document's tokens; undefined when the spec's lexer would refuse it (an unterminated string, a stray `.`). */
export function lexGraphql(doc: string): Token[] | undefined {
  const out: Token[] = [];
  let i = 0;
  const n = doc.length;
  while (i < n) {
    const c = doc[i] as string;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ',' || c === '\uFEFF') {
      i++;
      continue;
    }
    if (c === '#') {
      while (i < n && doc[i] !== '\n' && doc[i] !== '\r') i++;
      continue;
    }
    if (doc.startsWith('"""', i)) {
      i += 3;
      for (;;) {
        if (i >= n) return undefined;
        if (doc.startsWith('\\"""', i)) i += 4;
        else if (doc.startsWith('"""', i)) break;
        else i++;
      }
      i += 3;
      out.push({ kind: 'value', text: '""' });
      continue;
    }
    if (c === '"') {
      i++;
      for (;;) {
        if (i >= n || doc[i] === '\n' || doc[i] === '\r') return undefined;
        if (doc[i] === '\\') i += 2;
        else if (doc[i] === '"') break;
        else i++;
      }
      i++;
      out.push({ kind: 'value', text: '""' });
      continue;
    }
    if (doc.startsWith('...', i)) {
      out.push({ kind: 'punct', text: '...' });
      i += 3;
      continue;
    }
    if (PUNCT.has(c)) {
      out.push({ kind: 'punct', text: c });
      i++;
      continue;
    }
    if (NAME_START.test(c)) {
      let j = i + 1;
      while (j < n && NAME_CONT.test(doc[j] as string)) j++;
      out.push({ kind: 'name', text: doc.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      const m = NUMBER.exec(doc.slice(i, i + 400));
      if (!m) return undefined;
      const j = i + m[0].length;
      // The spec forbids a name start, a digit or a `.` straight after a number.
      if (j < n && /[_A-Za-z0-9.]/.test(doc[j] as string)) return undefined;
      out.push({ kind: 'value', text: m[0] });
      i = j;
      continue;
    }
    return undefined;
  }
  return out;
}

/** What the document holds, when the hook can tell. */
export interface GraphqlOps {
  /** Query operations (the `{ … }` shorthand included). */
  queries: number;
  /** Each mutation operation's root fields, by field name (not alias), in order. */
  mutations: string[][];
}

const OPEN: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/**
 * Index just past the group that opens at `i` (`(`, `[` or `{`), or -1 when it never closes or the
 * brackets cross. Iterative, with an explicit stack.
 */
function skipGroup(t: readonly Token[], i: number): number {
  const stack: string[] = [];
  for (let k = i; k < t.length; k++) {
    const tok = t[k] as Token;
    if (tok.kind !== 'punct') continue;
    const close = OPEN[tok.text];
    if (close !== undefined) stack.push(close);
    else if (tok.text === ')' || tok.text === ']' || tok.text === '}') {
      if (stack.pop() !== tok.text) return -1;
      if (stack.length === 0) return k + 1;
    }
  }
  return -1;
}

const isPunct = (t: Token | undefined, text: string): boolean => t?.kind === 'punct' && t.text === text;

/** Directives (`@name`, `@name(args)`), repeated; the index after them, or -1. */
function skipDirectives(t: readonly Token[], i: number): number {
  let k = i;
  while (isPunct(t[k], '@')) {
    if (t[k + 1]?.kind !== 'name') return -1;
    k += 2;
    if (isPunct(t[k], '(')) {
      k = skipGroup(t, k);
      if (k < 0) return -1;
    }
  }
  return k;
}

/**
 * The root fields of a mutation's selection set, which opens at `i`; undefined for anything but plain
 * fields (a fragment spread or inline fragment at the root hides which mutations run). Returns the
 * index past the closing `}` too.
 */
function rootFields(t: readonly Token[], i: number): { fields: string[]; end: number } | undefined {
  if (!isPunct(t[i], '{')) return undefined;
  const fields: string[] = [];
  let k = i + 1;
  for (;;) {
    const tok = t[k];
    if (tok === undefined) return undefined;
    if (isPunct(tok, '}')) break;
    if (tok.kind !== 'name') return undefined;
    let name = tok.text;
    k++;
    if (isPunct(t[k], ':')) {
      const real = t[k + 1];
      if (real?.kind !== 'name') return undefined;
      name = real.text;
      k += 2;
    }
    if (isPunct(t[k], '(')) {
      k = skipGroup(t, k);
      if (k < 0) return undefined;
    }
    k = skipDirectives(t, k);
    if (k < 0) return undefined;
    if (isPunct(t[k], '{')) {
      k = skipGroup(t, k);
      if (k < 0) return undefined;
    }
    fields.push(name);
  }
  if (fields.length === 0) return undefined;
  return { fields, end: k + 1 };
}

/**
 * The operations of a GraphQL document, or undefined when the hook cannot be sure what it does: it does
 * not lex, a definition is anything but a query, mutation or fragment (subscriptions, type system
 * definitions), a mutation's root selects through a fragment, or the document is empty.
 */
export function graphqlOps(doc: string): GraphqlOps | undefined {
  const t = lexGraphql(doc);
  if (t === undefined || t.length === 0) return undefined;
  const ops: GraphqlOps = { queries: 0, mutations: [] };
  let i = 0;
  while (i < t.length) {
    const tok = t[i] as Token;
    if (isPunct(tok, '{')) {
      i = skipGroup(t, i);
      if (i < 0) return undefined;
      ops.queries++;
      continue;
    }
    if (tok.kind !== 'name') return undefined;
    if (tok.text === 'fragment') {
      // fragment Name on Type @dirs { … }
      if (t[i + 1]?.kind !== 'name' || t[i + 2]?.text !== 'on' || t[i + 3]?.kind !== 'name') return undefined;
      i = skipDirectives(t, i + 4);
      if (i < 0 || !isPunct(t[i], '{')) return undefined;
      i = skipGroup(t, i);
      if (i < 0) return undefined;
      continue;
    }
    if (tok.text !== 'query' && tok.text !== 'mutation') return undefined;
    // operationType Name? VariableDefinitions? Directives? SelectionSet
    let k = i + 1;
    if (t[k]?.kind === 'name') k++;
    if (isPunct(t[k], '(')) {
      k = skipGroup(t, k);
      if (k < 0) return undefined;
    }
    k = skipDirectives(t, k);
    if (k < 0 || !isPunct(t[k], '{')) return undefined;
    if (tok.text === 'query') {
      i = skipGroup(t, k);
      if (i < 0) return undefined;
      ops.queries++;
      continue;
    }
    const root = rootFields(t, k);
    if (root === undefined) return undefined;
    ops.mutations.push(root.fields);
    i = root.end;
  }
  return ops;
}

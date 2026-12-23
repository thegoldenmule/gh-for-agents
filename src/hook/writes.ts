// Raw GitHub writes the PreToolUse hook stops in a configured repo beyond the wrapped ones (rules.ts):
// every `gh api` write, every GraphQL request it cannot prove is a query, and every gh pr, issue, run and
// workflow verb that does not only read, unless hook.allowWrites in .github/ghx.json lists them (src/hook/allow.ts).
// A GraphQL mutation ghx has a command for (mergePullRequest → ghx pr merge, …) is a wrapped write, like
// its REST and gh forms. Pure and total: nothing here throws, whatever the argv holds.
import { type ApiCallShape, apiPath, apiShape, isGraphqlMutation, readApiPath } from '../gh/guard.ts';
import { ghCall, ghVerbReads, WRAPPED_WRITES } from '../passthrough/policy.ts';
import { type Allowlist, EMPTY_ALLOWLIST, isGraphqlPath, PLAIN_SEGMENT, STOPPED_GH_GROUPS } from './allow.ts';
import { graphqlOps, lexGraphql } from './graphql.ts';
import { WRAPPED_MUTATIONS } from './wrapped-mutations.ts';

export { WRAPPED_MUTATIONS };

/** A raw write the hook stops. */
export interface WriteFinding {
  /** What it does, for the reason: `PATCH repos/o/r/pulls/1`, `GraphQL mutation addStar`, `gh run cancel`. */
  what: string;
  /** The ghx command that replaces it, for a wrapped GraphQL mutation: denied in every mode. */
  wrapped?: string;
  /** hook.allowWrites entries that would let it through; empty when none can (an unreadable request). */
  entries: string[];
  /** Why no entry can allow it, when `entries` is empty. */
  why?: string;
  /** The hook cannot tell what it does (an unparseable call, a GraphQL body it cannot see): it may be a write. */
  unread?: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD']);

/** Headers some servers read as the real method. GitHub is not known to, but a GET carrying one is not provably a read. */
const METHOD_OVERRIDE = /^\s*x-(http-method-override|http-method|method-override)\s*:/i;

/** A method override header, or a `_method` field or query parameter (Rails reads one on a POST). */
function overridesMethod(shape: ApiCallShape): boolean {
  return (
    shape.headers.some((h) => METHOD_OVERRIDE.test(h)) ||
    shape.fieldList.some((f) => f.key === '_method') ||
    /[?&]_method=/i.test(shape.endpoint ?? '')
  );
}

/**
 * Can a gh api call change anything? Unless it parses cleanly as a GET or HEAD (fields then go in the
 * query string; without -X they make it a POST) with no method override, it counts as a write.
 */
export function isApiWrite(shape: ApiCallShape): boolean {
  return shape.ambiguous || !SAFE_METHODS.has(shape.method) || overridesMethod(shape);
}

/** `repositories/<id>/…` is GitHub's by-id route for `repos/<owner>/<repo>/…`. */
const byId = (path: string): string => path.replace(/^repositories\/([^/]+)(?=\/|$)/i, 'repos/$1/$1');

/** The allowWrites entry suggested for a REST path: this repo's owner and name, and numbers, as placeholders. */
function restEntry(method: string, path: string): string {
  const segs = path.split('/');
  if (/^repos$/i.test(segs[0] ?? '') && segs.length >= 3) segs.splice(1, 2, '{owner}', '{repo}');
  const out = segs.map((s, i) => {
    if (i < 3 || !/^\d+$/.test(s)) return s;
    return /^(pulls|issues)$/i.test(segs[i - 1] ?? '') ? '{number}' : '{id}';
  });
  return `${method} ${out.join('/')}`;
}

/** What the shell scanner knows of an invocation's words (Invocation.expanded, .split and .fed). */
export interface ShellWords {
  /** Words the shell still rewrites. */
  expanded?: readonly string[];
  /** Words the shell may split into several (an unquoted `$X`, `"$@"`, a glob, a brace expansion). */
  split?: readonly string[];
  /** Wrappers in front of it: `xargs` appends words from stdin. */
  wrappers?: readonly string[];
  /** A wrapper (xargs, parallel, find -exec) fills in words from its input. */
  fed?: unknown;
}

/**
 * A `gh api` write in a configured repo, or undefined for a read or an allowed write. `raw` excludes 'gh';
 * `words` says which of its words the shell still rewrites; `script` is the whole command it came from.
 */
export function apiWrite(
  raw: readonly string[],
  allow: Allowlist,
  words: ShellWords = {},
  script = '',
): WriteFinding | undefined {
  const expanded = words.expanded ?? [];
  const shape = apiShape(raw);
  // No endpoint at all (`gh api --help`, a bare `gh api`): gh sends nothing.
  if (shape.positionals.length === 0) return undefined;
  const endpointPath = shape.endpoint === undefined ? undefined : apiPath(shape.endpoint);
  const graphql = endpointPath !== undefined && isGraphqlPath(endpointPath);
  if (graphql || isApiWrite(shape)) {
    const rewritten = new Set(expanded);
    // An endpoint the hook cannot place, or one the shell still rewrites ("$EP"), may be graphql.
    const endpointHidden = shape.endpoint !== undefined && rewritten.has(shape.endpoint);
    const unplaced = shape.ambiguous || endpointPath === undefined || endpointHidden;
    const split =
      (words.split?.length ?? 0) > 0 || words.fed !== undefined || words.wrappers?.includes('xargs') === true;
    const hidden = (graphql || unplaced) && (endpointHidden || split || documentHidden(raw, shape, rewritten));
    const wrapped = wrappedInRequest(shape, hidden ? script : '');
    if (wrapped !== undefined) return wrapped;
  }
  if (shape.ambiguous || shape.endpoint === undefined) {
    return {
      what: 'a gh api call the hook cannot parse',
      entries: [],
      unread: true,
      why: 'an unrecognised flag, a missing value, an extra argument or `--` hides which endpoint and method gh uses',
    };
  }
  const endpoint = shape.endpoint;
  const read = readApiPath(endpoint);
  const path = read.path === undefined ? undefined : byId(read.path);
  // Allowed only by an entry, a word the shell may split could add arguments the entry doesn't cover.
  const splitWords = words.split ?? [];
  if (path !== undefined && isGraphqlPath(path)) return graphqlWrite(raw, shape, allow, expanded, splitWords);
  const override = overridesMethod(shape);
  if (SAFE_METHODS.has(shape.method) && !override) return undefined;
  const what = `${override ? `${shape.method} (with a method override)` : shape.method} ${read.path ?? endpoint}`;
  if (override) return { what, entries: [], why: 'a method override header or _method field' };
  if (path === undefined) return { what, entries: [], why: 'its path cannot be placed (a `..` above the root)' };
  if (allow.rest(shape.method, path)) return splitWords.length === 0 ? undefined : splitPastEntry(what, splitWords);
  if (!path.split('/').every((seg) => PLAIN_SEGMENT.test(seg))) {
    return { what, entries: [], why: 'a path segment holds characters other than letters, digits, `_`, `.` and `-`' };
  }
  return { what, entries: [restEntry(shape.method, path)] };
}

/**
 * A write that a hook.allowWrites entry would allow, but with a word the shell may split (`-F owner=$X`,
 * `$(…)`, a backquote, `$((…))`, a glob, a brace expansion): split, it can add `--input b.json` or another
 * flag, so the request gh sends may not be the one the entry allows. No entry can allow it.
 */
function splitPastEntry(what: string, splitWords: readonly string[]): WriteFinding {
  const shown = splitWords[0] as string;
  return {
    what,
    entries: [],
    unread: true,
    why: `the shell may split \`${shown.length > 80 ? `${shown.slice(0, 79)}…` : shown}\` into more arguments (such as --input), which the entry does not cover; quote it ("$X") or spell it out`,
  };
}

/** The first mutation ghx wraps named in a GraphQL document: any name token, or any word if it does not lex. */
function wrappedName(doc: string): string | undefined {
  const tokens = lexGraphql(doc);
  const names = tokens ? tokens.filter((t) => t.kind === 'name').map((t) => t.text) : doc.match(WORD);
  return names?.find((n) => WRAPPED_MUTATIONS.has(n));
}

const WORD = /[_A-Za-z][_0-9A-Za-z]*/g;

/** gh api flags whose value is never the document: `-H "Authorization: $T"` hides nothing. */
const NOT_DOCUMENT = /^(?:-[HqtpX]|--(?:header|jq|template|preview|hostname|cache|method)(?:=|$))/;
/** A field word whose key is spelled out: `owner=$O`, `-Fowner=$O`, `--field=owner=$O`, `query[]=$Q`. */
const FIELD_KEY = /^(?:-[fF]|--(?:raw-)?field=)?([\w.-]+)(?:\[[^\]$`]*\])*=/;

/**
 * Is the request's GraphQL document out of the argv's sight? Its source is --input (a heredoc, a
 * here-string, a pipe, a file), a -F query=@file, a word the shell still rewrites that is or may be a
 * query field (`query="$Q"`, `"$F"`), or there is no query field at all. A double-quoted expanded word
 * that is plainly another field (`-F owner="$O"`) or another flag's value (`-H "$H"`) hides nothing; one
 * that may split into more arguments (`$X` unquoted, `"$@"`, `"${a[@]}"`, or anything after `xargs`)
 * may add `--input b.json`, so apiWrite counts it as hiding it.
 */
function documentHidden(raw: readonly string[], shape: ApiCallShape, rewritten: ReadonlySet<string>): boolean {
  if (shape.input) return true;
  const queries = shape.fieldList.filter((f) => f.key === 'query' || f.key.startsWith('query['));
  if (queries.length === 0 || queries.some((q) => q.typed && q.value.startsWith('@'))) return true;
  if (rewritten.size === 0) return false;
  return raw.some((w, i) => {
    if (!rewritten.has(w)) return false;
    const prev = raw[i - 1] ?? '';
    if (NOT_DOCUMENT.test(w) || (NOT_DOCUMENT.test(prev) && !prev.includes('='))) return false;
    const key = FIELD_KEY.exec(w)?.[1];
    return key === undefined || key === 'query';
  });
}

/**
 * Text with every backslash escape a shell or JSON could decode replaced by what it may stand for. With
 * `zeroOctal`, `\0NNN` is read first as printf %b and `echo -e` read it (octal NNN), not as `\0` + NNN.
 */
function unescaped(text: string, zeroOctal = false): string {
  const src = zeroOctal
    ? text.replace(/\\+0([0-7]{1,3})/g, (_m, o: string) => {
        const code = Number.parseInt(o, 8) & 0xff;
        return code === 0 ? ' ' : String.fromCharCode(code);
      })
    : text;
  return src.replace(
    /\\+(?:([uU])([0-9A-Fa-f]{1,8})|x([0-9A-Fa-f]{1,2})|([0-7]{1,3})|\n|(.))/g,
    (
      _m,
      u: string | undefined,
      uh: string | undefined,
      xh: string | undefined,
      oct: string | undefined,
      other: string | undefined,
    ) => {
      const code =
        uh !== undefined
          ? Number.parseInt(u === 'u' ? uh.slice(0, 4) : uh, 16)
          : xh !== undefined
            ? Number.parseInt(xh, 16)
            : oct !== undefined
              ? Number.parseInt(oct, 8) & 0xff
              : undefined;
      if (code !== undefined) {
        const rest = u === 'u' && uh !== undefined ? uh.slice(4) : '';
        return (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ') + rest;
      }
      if (other === undefined) return ''; // a line continuation
      return /[abefnrtv]/.test(other) ? ' ' : other;
    },
  );
}

/** The first name of WRAPPED_MUTATIONS among `text`'s words. */
function firstWrappedWord(text: string): string | undefined {
  for (const m of text.matchAll(WORD)) if (WRAPPED_MUTATIONS.has(m[0])) return m[0];
  return undefined;
}

let lastScript: { script: string; hit: string | undefined } | undefined;

/**
 * A mutation ghx wraps named anywhere in the command: as written, or once its escapes are decoded (a JSON
 * `\u0050` in an --input body, which GitHub decodes; a `\x50` in a `$'…'` assigned earlier). Memoized on
 * the last command, so many hidden invocations in one command cost one scan, in both of the hook's passes.
 */
function wrappedInScript(script: string): string | undefined {
  if (lastScript?.script !== script) {
    const escapes = script.includes('\\');
    const hit =
      firstWrappedWord(script) ??
      (escapes ? (firstWrappedWord(unescaped(script)) ?? firstWrappedWord(unescaped(script, true))) : undefined);
    lastScript = { script, hit };
  }
  return lastScript.hit;
}

/**
 * A mutation ghx wraps, named anywhere the request carries GraphQL the hook can see: every `query` or
 * `query[…]` field, and the query string of every positional (an endpoint's `?query=`). Over-matching
 * is fine: a fragment, inline fragment, description or syntax error around `mergePullRequest` hides
 * the operation's shape, not the name, and the server reads such a document however it likes.
 */
function wrappedInRequest(shape: ApiCallShape, elsewhere: string): WriteFinding | undefined {
  const texts = shape.fieldList.filter((f) => f.key === 'query' || f.key.startsWith('query[')).map((f) => f.value);
  for (const p of shape.positionals) {
    const at = p.indexOf('?');
    if (at < 0) continue;
    // Byte by byte, so a malformed escape elsewhere cannot hide one that spells a name.
    const qs = p.slice(at + 1).replace(/\+/g, ' ');
    texts.push(
      qs.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16))),
      qs,
    );
  }
  const names = texts.map(wrappedName);
  if (elsewhere !== '') names.push(wrappedInScript(elsewhere));
  for (const name of names) {
    const command = name === undefined ? undefined : WRAPPED_MUTATIONS.get(name);
    if (name !== undefined && command !== undefined) {
      return { what: `GraphQL mutation ${name}`, wrapped: command, entries: [] };
    }
  }
  return undefined;
}

/**
 * A GraphQL request: a read only when its one `query` field is inline, spelled out (no shell expansion in
 * it), and holds nothing but query operations (and fragments); else a write, allowed when every mutation
 * root field is listed. A mutation ghx wraps never gets here: wrappedInRequest finds it by name first.
 */
function graphqlWrite(
  raw: readonly string[],
  shape: ApiCallShape,
  allow: Allowlist,
  expanded: readonly string[],
  splitWords: readonly string[],
): WriteFinding | undefined {
  const endpoint = shape.endpoint as string;
  const unknown = (why: string): WriteFinding => ({
    what: 'a GraphQL request the hook cannot prove is a query',
    entries: [],
    why,
    unread: true,
  });
  if (/[?#]/.test(endpoint)) return unknown('the endpoint carries a query string, which the server may read too');
  if (shape.input) return unknown('--input sends a body from a file or stdin, which the hook cannot see');
  const queries = shape.fieldList.filter((f) => f.key === 'query' || f.key.startsWith('query['));
  const q = queries[0];
  if (queries.length !== 1 || q === undefined || q.key !== 'query') {
    return unknown(queries.length === 0 ? 'it has no inline query field' : 'it has more than one query field');
  }
  if (q.typed && q.value.startsWith('@')) {
    return unknown(
      '-F query=@file reads the document from a file or stdin, which the hook cannot see; pass it inline with -f query=',
    );
  }
  const ops = graphqlOps(q.value);
  const names = ops === undefined ? [] : [...new Set(ops.mutations.flat())];
  // The word that carries the document: the shell may still rewrite it ($VAR, `…`, "\x"), so what gh sends
  // is not what the hook reads.
  const suffix = `${q.key}=${q.value}`;
  const rewritten = new Set(expanded);
  if (raw.some((w) => rewritten.has(w) && w.endsWith(suffix))) {
    return unknown('the query holds a shell expansion ($VAR, $(…), `…`) whose value the hook cannot see');
  }
  if (ops === undefined) {
    return unknown(
      'the document is not one the hook can read (a subscription, a fragment spread at a mutation root, or a syntax error)',
    );
  }
  if (ops.mutations.length === 0) {
    // Belt and braces: the keyword anywhere outside strings and comments is not provably a query.
    return isGraphqlMutation(q.value) ? unknown('it names `mutation` or `subscription` outside a string') : undefined;
  }
  const missing = names.filter((n) => !allow.mutation(n));
  if (missing.length === 0) {
    if (splitWords.length === 0) return undefined;
    return splitPastEntry(`GraphQL mutation${names.length === 1 ? '' : 's'} ${names.join(', ')}`, splitWords);
  }
  return {
    what: `GraphQL mutation${missing.length === 1 ? '' : 's'} ${missing.join(', ')}`,
    entries: missing.map((n) => `mutation ${n}`),
  };
}

/**
 * Is `--help`/`-h` in a gh argv certainly the flag, not another flag's value (`-b --help`)? Then gh only
 * prints help. Before any `--`.
 */
function asksHelp(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (t === '--') return false;
    if (t !== '--help' && t !== '-h') continue;
    const prev = args[i - 1];
    if (prev === undefined || !prev.startsWith('-') || (prev.startsWith('--') && prev.includes('='))) return true;
  }
  return false;
}

/**
 * A gh command of the pr, issue, run or workflow groups that does not only read (ghVerbReads), unknown
 * verbs included, and that hook.allowWrites does not list; `raw` excludes 'gh'. The verbs ghx wraps (pr
 * merge, …) are the wrapped-write rule's, which runs first. pr reopen is here: its replacement, ghx ci
 * retrigger, closes and reopens to fire CI, which is not every reopen.
 */
export function ghWrite(raw: readonly string[], allow: Allowlist, words: ShellWords = {}): WriteFinding | undefined {
  const call = ghCall(raw);
  if (call === undefined || !STOPPED_GH_GROUPS.has(call.top)) return undefined;
  // A verb the shell computes (`gh issue $V 1`) may be any verb, whatever its text reads as.
  if (words.expanded?.includes(call.sub) === true) {
    if (asksHelp(raw)) return undefined;
    return {
      what: `gh ${call.top} with a verb the shell computes`,
      entries: [],
      why: 'its verb is a shell expansion',
      unread: true,
    };
  }
  const name = `${call.top} ${call.sub}`;
  if (WRAPPED_WRITES.has(name) || ghVerbReads(call.top, call.sub)) return undefined;
  if (asksHelp(raw) || allow.gh(name)) return undefined;
  if (/^[a-z][a-z-]*$/.test(call.sub)) return { what: `gh ${name}`, entries: [`gh ${name}`] };
  return { what: `gh ${call.top} with an unknown verb`, entries: [], why: 'its verb is not a word gh could take' };
}

/** Does hook.allowWrites list this gh command (`gh pr reopen`) by name? `raw` excludes 'gh'. */
export function ghAllowed(raw: readonly string[], allow: Allowlist): boolean {
  const call = ghCall(raw);
  return call !== undefined && STOPPED_GH_GROUPS.has(call.top) && allow.gh(`${call.top} ${call.sub}`);
}

/**
 * A `gh api` request that names a mutation ghx wraps (`wrapped` names the command), or undefined; `script`
 * is the whole command, read when the document is not in the argv (hiddenDocument).
 */
export function wrappedMutation(raw: readonly string[], words: ShellWords = {}, script = ''): WriteFinding | undefined {
  const f = raw[0] === 'api' ? apiWrite(withoutEscapes(raw), EMPTY_ALLOWLIST, words, script) : undefined;
  return f?.wrapped === undefined ? undefined : f;
}

/**
 * A gh api argv (without 'gh') without the tokens pflag reads as --allow-escape-sequences, as decideApi
 * judges writes: the flag changes neither method nor endpoint, and its `=value` form would otherwise make
 * the parse ambiguous. Other argv are returned as they are.
 */
export function withoutEscapes(raw: readonly string[]): readonly string[] {
  if (raw[0] !== 'api') return raw;
  const escapes = apiShape(raw).escapeFlags;
  if (escapes.length === 0) return raw;
  const drop = new Set(escapes);
  return raw.filter((_, i) => !drop.has(i));
}

/** The write rule's finding for one gh invocation's argv (without 'gh'), or undefined. */
export function stoppedWrite(
  raw: readonly string[],
  allow: Allowlist,
  words: ShellWords = {},
  script = '',
): WriteFinding | undefined {
  return raw[0] === 'api' ? apiWrite(withoutEscapes(raw), allow, words, script) : ghWrite(raw, allow, words);
}

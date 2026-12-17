// hook.allowWrites in .github/ghx.json: the raw GitHub writes the PreToolUse hook lets through in a
// configured repo (src/hook/writes.ts). One grammar, three forms, each a string:
//   "<METHOD> <path>"       a gh api REST write: POST, PUT, PATCH or DELETE, and a path relative to the
//                           API root whose segments are literals (case-insensitive) or a placeholder
//                           ({owner}, <n>, *) that stands for one plain segment;
//   "mutation <name>"       a GraphQL mutation, by its root field name (case-sensitive, as in GraphQL);
//   "gh <group> <verb>"     a gh command the hook stops (gh pr update-branch, gh run cancel, …).
// The config schema (src/config/sections/hook.ts) validates the same grammar for ghx doctor and ghx
// schema config; the hook itself reads the file without zod and drops any entry it cannot parse, so a bad
// entry allows nothing (fail closed). Filesystem only, no gh or git spawn.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readApiPath } from '../gh/guard.ts';
import { ghVerb, ghVerbReads, WRAPPED_WRITES } from '../passthrough/policy.ts';
import { repoRoot } from './repo.ts';
import { WRAPPED_MUTATIONS } from './wrapped-mutations.ts';

export type AllowEntry =
  | { kind: 'rest'; method: string; segments: (string | null)[] }
  | { kind: 'mutation'; name: string }
  | { kind: 'gh'; command: string };

/** The write methods a REST entry may name. GET and HEAD are reads, which the hook never stops. */
export const WRITE_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * The gh command groups whose writes the hook stops in a configured repo (besides the wrapped ones, which
 * it always denies): every verb that does not only read (ghVerbReads), unknown ones included. A PR is an
 * issue, so `gh issue comment 12` reaches PR 12.
 */
export const STOPPED_GH_GROUPS: ReadonlySet<string> = new Set(['pr', 'issue', 'run', 'workflow']);

const PLACEHOLDER = /^(\{[^{}/]+\}|<[^<>/]+>|\*)$/;
/** What a placeholder segment matches: one plain segment, or one gh fills in ({owner}, {repo}, {branch}). */
export const PLAIN_SEGMENT = /^(?:[\w.-]+|\{(?:owner|repo|branch)\})$/;
/** A literal segment of an entry's path. */
const LITERAL_SEGMENT = /^[\w.-]+$/;
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

/** Is a normalized API path the GraphQL endpoint (`graphql`, GHES's `api/graphql`, `graphql.json`, …)? */
export function isGraphqlPath(path: string): boolean {
  // `graphql.json` and the like route to GraphQL too (a format suffix), so anything after a non-name character counts.
  return /^(?:api\/)?graphql(?:[^A-Za-z0-9_/][^/]*)?$/i.test(path);
}

/** One allowWrites entry, parsed; a string says why it is invalid. Never throws. */
export function parseAllowEntry(text: string): AllowEntry | string {
  if (typeof text !== 'string') return 'not a string';
  const words = text.trim().split(/\s+/);
  const [head, ...rest] = words;
  if (head === 'mutation') {
    const name = rest[0];
    if (rest.length !== 1 || name === undefined || !GRAPHQL_NAME.test(name)) {
      return 'expected "mutation <name>", e.g. "mutation addLabelsToLabelable"';
    }
    const wrapped = WRAPPED_MUTATIONS.get(name);
    if (wrapped !== undefined)
      return `mutation ${name} is a write ghx wraps (ghx ${wrapped}), which the hook always denies`;
    return { kind: 'mutation', name };
  }
  if (head === 'gh') {
    const [group, typed] = rest as [string, string];
    if (rest.length !== 2 || !STOPPED_GH_GROUPS.has(group) || !/^[a-z][a-z-]*$/.test(typed)) {
      return `expected "gh <group> <verb>" with group one of ${[...STOPPED_GH_GROUPS].join(', ')}, e.g. "gh pr update-branch"`;
    }
    // gh's own aliases (`issue new`, `pr co`) name their verb, which the hook matches by.
    const verb = ghVerb(group, typed);
    const command = `${group} ${verb}`;
    if (WRAPPED_WRITES.has(command)) return `gh ${command} is a write ghx wraps, which the hook always denies`;
    if (ghVerbReads(group, verb)) return `gh ${command} only reads; the hook never stops it`;
    return { kind: 'gh', command };
  }
  const method = head?.toUpperCase() ?? '';
  const path = rest[0];
  if (!WRITE_METHODS.includes(method) || rest.length !== 1 || path === undefined) {
    return `expected "<METHOD> <path>" with METHOD one of ${WRITE_METHODS.join(', ')}, "mutation <name>" or "gh <group> <verb>"`;
  }
  if (/[?#%\\]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) {
    return 'the path is relative to the API root, with no scheme, host, query or escapes, e.g. repos/{owner}/{repo}/pulls/{number}/update-branch';
  }
  const read = readApiPath(path);
  if (read.path === undefined || !read.plain || read.path === '') return 'the path must not have `.` or `..` segments';
  if (isGraphqlPath(read.path)) return 'allow GraphQL by mutation name ("mutation <name>"), not by path';
  if (/^repositories(\/|$)/i.test(read.path)) {
    return 'write repositories/<id>/… as repos/{owner}/{repo}/…: the hook reads a by-id path as repos/<id>/<id>/…, so this entry could never match';
  }
  const segments = read.path.split('/').map((s) => (PLACEHOLDER.test(s) ? null : s.toLowerCase()));
  if (read.path.split('/').some((s, i) => segments[i] !== null && !LITERAL_SEGMENT.test(s))) {
    return 'a literal path segment holds only letters, digits, `_`, `.` and `-`; use {name} or * for any one segment';
  }
  return { kind: 'rest', method, segments };
}

/** The parsed allowlist; matching never throws. */
export interface Allowlist {
  /** A REST write: `method` as apiShape reads it, `path` as apiPath normalizes it (repositories/<id> mapped). */
  rest(method: string, path: string): boolean;
  /** A GraphQL mutation, by root field name. */
  mutation(name: string): boolean;
  /** A gh command of the STOPPED_GH_GROUPS, as 'group verb'. */
  gh(command: string): boolean;
}

export function allowlistOf(entries: readonly AllowEntry[]): Allowlist {
  return {
    rest(method, path) {
      const segs = path.split('/');
      return entries.some(
        (e) =>
          e.kind === 'rest' &&
          e.method === method &&
          e.segments.length === segs.length &&
          e.segments.every((want, i) => {
            const got = segs[i] as string;
            return want === null ? PLAIN_SEGMENT.test(got) : want === got.toLowerCase();
          }),
      );
    },
    mutation: (name) => entries.some((e) => e.kind === 'mutation' && e.name === name),
    gh: (command) => entries.some((e) => e.kind === 'gh' && e.command === command),
  };
}

/** An allowlist read only when first asked: the hook loads .github/ghx.json only for a write it would stop. */
export function lazyAllowlist(load: () => Allowlist): Allowlist {
  let a: Allowlist | undefined;
  const get = (): Allowlist => {
    a ??= load();
    return a;
  };
  return {
    rest: (method, path) => get().rest(method, path),
    mutation: (name) => get().mutation(name),
    gh: (command) => get().gh(command),
  };
}

export const EMPTY_ALLOWLIST: Allowlist = allowlistOf([]);

/** The entries of a raw `hook.allowWrites` value (strings, or `{ write, reason }`), keeping the valid ones. */
export function allowlistFrom(raw: unknown): Allowlist {
  if (!Array.isArray(raw)) return EMPTY_ALLOWLIST;
  const out: AllowEntry[] = [];
  for (const item of raw) {
    const text =
      typeof item === 'string'
        ? item
        : typeof item === 'object' && item !== null && typeof (item as { write?: unknown }).write === 'string'
          ? (item as { write: string }).write
          : undefined;
    if (text === undefined) continue;
    const e = parseAllowEntry(text);
    if (typeof e !== 'string') out.push(e);
  }
  return allowlistOf(out);
}

/**
 * hook.allowWrites from the .github/ghx.json of the checkout above `cwd`. Any doubt (no checkout, an
 * unreadable or invalid file, no such key) is the empty list: nothing extra is allowed.
 */
export function loadAllowlist(cwd: unknown): Allowlist {
  try {
    if (typeof cwd !== 'string' || cwd === '') return EMPTY_ALLOWLIST;
    const root = repoRoot(cwd);
    if (root === null) return EMPTY_ALLOWLIST;
    const config: unknown = JSON.parse(readFileSync(join(root, '.github', 'ghx.json'), 'utf8'));
    const hook = typeof config === 'object' && config !== null ? (config as { hook?: unknown }).hook : undefined;
    const allow =
      typeof hook === 'object' && hook !== null ? (hook as { allowWrites?: unknown }).allowWrites : undefined;
    return allowlistFrom(allow);
  } catch {
    return EMPTY_ALLOWLIST;
  }
}

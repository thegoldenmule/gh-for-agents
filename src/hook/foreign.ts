// Which repo a raw gh invocation targets, for the hook's enforcement scope (04 "enforcement scope"). The
// hook enforces where the event's cwd has .github/ghx.json, but `gh pr view 1 -R nodejs/node` run from
// that checkout is about another repo, which never adopted ghx. An invocation that names a repo
// explicitly (-R/--repo, a github URL selector, or a literal `gh api repos/<o>/<r>/…` endpoint) is judged by
// that repo: when it is not one of the checkout's own remotes it is foreign, and the hook lets it through
// (ghx cannot know a remote repo's config). Filesystem only: the remotes come from the checkout's git
// config file, never a git spawn. Any doubt (unreadable config, no remotes) makes a named repo foreign.
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { apiShape, readApiPath } from '../gh/guard.ts';
import { takeRepoFlag } from '../passthrough/policy.ts';
import { repoRoot } from './repo.ts';
import type { Invocation } from './shell.ts';

const read = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `owner/name`, lowercased, from a remote URL or a -R value (`o/r`, `host/o/r`, a URL); undefined if none. */
export function repoSlugOf(value: string): string | undefined {
  let v = value.trim();
  if (v === '') return undefined;
  // scp-like ssh: git@github.com:o/r.git
  const scp = /^[\w.-]+@[\w.-]+:(.+)$/.exec(v);
  if (scp && !v.includes('://')) v = scp[1] as string;
  else {
    const url = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i.exec(v);
    if (url) v = url[1] as string;
  }
  const segs = v
    .replace(/[?#].*$/, '')
    .split('/')
    .filter((s) => s !== '');
  if (segs.length < 2) return undefined;
  // A URL into a repo (…/o/r/pull/1) keeps its first two path segments; `host/o/r` its last two.
  const pair = /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) || scp ? segs.slice(0, 2) : segs.slice(-2);
  const [owner, name] = pair as [string, string];
  const repo = name.replace(/\.git$/i, '');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return undefined;
  return `${owner}/${repo}`.toLowerCase();
}

/** The git config file of the checkout at `root`: `.git/config`, or a worktree's common dir's config. */
function configPath(root: string): string | undefined {
  const dotGit = join(root, '.git');
  if (isDir(dotGit)) return join(dotGit, 'config');
  const m = /^gitdir:\s*(.+)$/m.exec(read(dotGit) ?? '');
  if (!m) return undefined;
  const raw = (m[1] as string).trim();
  const gitdir = isAbsolute(raw) ? raw : resolve(root, raw);
  const common = read(join(gitdir, 'commondir'))?.trim();
  return join(common ? (isAbsolute(common) ? common : resolve(gitdir, common)) : gitdir, 'config');
}

/** Remote URLs from a git config file's `[remote "x"]` sections. */
export function remoteUrls(config: string): string[] {
  const urls: string[] = [];
  let inRemote = false;
  for (const line of config.split('\n')) {
    const t = line.trim();
    if (t.startsWith('[')) {
      inRemote = /^\[remote\s+"[^"]*"\]$/.test(t);
      continue;
    }
    const m = inRemote ? /^url\s*=\s*(.+)$/.exec(t) : null;
    if (m) urls.push((m[1] as string).trim());
  }
  return urls;
}

/** The `owner/name` slugs of the checkout's remotes above `cwd` (lowercase); empty when unknown. */
export function localRepoSlugs(cwd: unknown): Set<string> {
  const out = new Set<string>();
  if (typeof cwd !== 'string' || cwd === '') return out;
  const root = repoRoot(cwd);
  const path = root === null ? undefined : configPath(root);
  const text = path === undefined ? undefined : read(path);
  for (const url of remoteUrls(text ?? '')) {
    const slug = repoSlugOf(url);
    if (slug) out.add(slug);
  }
  return out;
}

/**
 * Is every -R/--repo in a gh argv (without 'gh', as typed) certainly that flag? pflag gives a string flag
 * the next word as its value even when it starts with `-`, so in `gh pr merge 1 -b -Revil/x` the -R is the
 * body and gh merges in this repo. Without each command's flag table, a -R is certain only when the word
 * before it cannot be a flag still waiting for its value: not a flag at all, or a long flag with its
 * `=value` attached. Before any `--`, where gh stops reading flags.
 */
function repoFlagsCertain(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (t === '--') return true;
    if (!(t === '-R' || t === '--repo' || t.startsWith('--repo=') || (t.startsWith('-R') && t.length > 2))) continue;
    const prev = args[i - 1];
    if (prev?.startsWith('-') && !(prev.startsWith('--') && prev.includes('='))) return false;
    if ((t === '-R' || t === '--repo') && args[i + 1] !== undefined) i++;
  }
  return true;
}

/** A placeholder path segment (`{owner}`, `:owner`, `<o>`) names the current repo, not another one. */
const PLACEHOLDER = /^[{:<]/;

/**
 * The repo a gh invocation targets explicitly (lowercase `owner/name`), or undefined when it names none or
 * the hook cannot be sure which: being sure matters, because a foreign call skips enforcement, wrapped
 * writes included. So it reads the argv the way gh does, and any doubt means "this repo":
 * - gh api: the endpoint as apiShape (the guard's and passthrough's parser) reads it, in any spelling (a
 *   leading /, a full URL), so a flag value (`-iq repos/other/x`) is never taken for it; a parse that is
 *   not clean names nothing. gh api has no -R.
 * - otherwise a URL selector, which gh prefers to -R, but only straight after the command words, the one
 *   place it cannot be a flag's value (`--body https://github.com/other/x/pull/2` names nothing);
 * - else -R/--repo.
 */
export function namedRepo(inv: Invocation): string | undefined {
  if (!repoFlagsCertain(inv.argv.slice(1))) return undefined;
  const { rest, repo } = takeRepoFlag(inv.argv.slice(1));
  if (rest[0] === 'api') {
    const shape = apiShape(rest);
    if (shape.ambiguous || shape.endpoint === undefined) return undefined;
    // Only a plain path names another repo: escapes and dot segments can be read more than one way.
    const path = readApiPath(shape.endpoint);
    const m = path.plain && path.path !== undefined ? /^repos\/([^/]+)\/([^/]+)/.exec(path.path) : null;
    if (m && !PLACEHOLDER.test(m[1] as string) && !PLACEHOLDER.test(m[2] as string)) {
      return repoSlugOf(`${m[1]}/${m[2]}`);
    }
    return undefined;
  }
  const selector = rest[2];
  if (selector !== undefined && /^https?:\/\/[^/]+\/[^/]+\/[^/]+/i.test(selector)) return repoSlugOf(selector);
  return repo !== undefined ? repoSlugOf(repo) : undefined;
}

/**
 * True when the invocation names a repo that is not this checkout's (`sameRepo` answers for a slug).
 * An invocation that names no repo is about the cwd's repo, so never foreign.
 */
export function isForeign(inv: Invocation, sameRepo: (slug: string) => boolean): boolean {
  const slug = namedRepo(inv);
  return slug !== undefined && !sameRepo(slug);
}

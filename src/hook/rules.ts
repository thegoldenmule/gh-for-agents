// Claude Code PreToolUse rules (01 §7, 02 §11.0 "Enforcement", 03 M12.2). Pure: (event, mode) → the
// hook's stdout object, or null for no output. A `ghx ci wait` rewrite carries no permissionDecision, so
// permission rules still apply to the rewritten call (03 §3.6). Replacement argv comes from the
// passthrough refusal table; spec `replaces` entries it doesn't cover come from replaces.generated.json
// (pnpm docs:gen), so both follow the specs. No gh calls; runHook() never throws (fail open).
// A raw gh write that ghx wraps is denied in every mode, wherever -R/--repo sits (04 final review):
// permissions.deny prefix rules cannot match `gh -R o/r pr merge 1`. So is any gh call with
// --allow-escape-sequences, which prints raw terminal escape sequences. GHX_HOOK_MODE governs the rest.
// All of that enforcement applies only in a repo with .github/ghx.json (04 "enforcement scope"); elsewhere
// the hook only places `ghx ci wait`: the main thread's in the background, a subagent's in the foreground
// with --foreground and the 10-minute Bash timeout (src/hook/wait.ts). A gh call that names another repo (-R, a URL, a
// literal gh api repos/o/r path) is judged by that repo, not the cwd: unless it is one of the checkout's
// own remotes, it is out of scope too (src/hook/foreign.ts). Every other raw GitHub write in a configured
// repo (any gh api write, a GraphQL request not provably a query, gh pr update-branch, gh run cancel, …)
// follows GHX_HOOK_MODE unless hook.allowWrites in .github/ghx.json lists it (src/hook/writes.ts).
import type { Clock } from '../core/clock.ts';
import { apiPath, apiShape } from '../gh/guard.ts';
import {
  decide,
  escapeAlternatives,
  firstPositional,
  hasAllowEscapes,
  normalizeGhArgv,
  takeRepoFlag,
  WRAPPED_WRITES,
} from '../passthrough/policy.ts';
import { type Allowlist, EMPTY_ALLOWLIST, lazyAllowlist, loadAllowlist } from './allow.ts';
import { isForeign, localRepoSlugs } from './foreign.ts';
import { logHookEvent } from './log.ts';
import REPLACES from './replaces.generated.json' with { type: 'json' };
import { ghxConfigured } from './repo.ts';
import { type Invocation, isCiWait, isGh, isGhx, mayNameGh, type ShellScan, scanShell } from './shell.ts';
import { isSubagent, runWaitAdvice, waitRewrite } from './wait.ts';
import { ghAllowed, isApiWrite, stoppedWrite, type WriteFinding, withoutEscapes, wrappedMutation } from './writes.ts';

export type HookMode = 'ask' | 'deny' | 'off';

export interface HookOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    updatedInput?: Record<string, unknown>;
    permissionDecision?: 'ask' | 'deny';
    permissionDecisionReason?: string;
  };
}

export interface ReplacesEntry {
  /** A raw gh invocation from a spec's `replaces`, e.g. 'gh run view --log'. */
  pattern: string;
  /** The ghx command that replaces it, e.g. 'ci why'. */
  command: string;
}

export const REPLACES_TABLE: readonly ReplacesEntry[] = REPLACES;

/**
 * The table with `gh api` patterns that name a method first, so `gh api -X POST …/pulls/1/comments` is
 * pointed at ghx pr review (a POST pattern), not ghx pr feedback (the endpoint's read).
 */
const BY_METHOD_FIRST: readonly ReplacesEntry[] = [
  ...REPLACES_TABLE.filter((e) => /^gh api .*(-X|--method)\b/.test(e.pattern)),
  ...REPLACES_TABLE.filter((e) => !/^gh api .*(-X|--method)\b/.test(e.pattern)),
];

export function hookMode(env: Readonly<Record<string, string | undefined>>): HookMode {
  const v = env.GHX_HOOK_MODE?.trim().toLowerCase();
  return v === 'off' || v === 'ask' ? v : 'deny';
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const PR_SELECTOR = /^(#?\d+|[\w.-]+\/[\w.-]+#\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\S*)$/;

/** Flags whose value is a separate word, for picking positionals out of a gh argv. */
const VALUE_FLAGS = new Set([
  '-X',
  '--method',
  '--json',
  '-q',
  '--jq',
  '-H',
  '--header',
  '-t',
  '--template',
  '-R',
  '--repo',
]);

/** A gh invocation with -R/--repo moved behind the command words, so argv[1] and argv[2] are the verb. */
function normalized(inv: Invocation): Invocation {
  return isGh(inv) ? { ...inv, argv: [inv.argv[0] as string, ...normalizeGhArgv(inv.argv.slice(1))] } : inv;
}

/** `ghx ci wait`, or `ghx pr land`, which waits the same way before it merges. */
const isWait = (inv: Invocation): boolean =>
  isCiWait(inv) || (isGhx(inv) && inv.argv[1] === 'pr' && inv.argv[2] === 'land');

/** gh invocations that read CI state, i.e. what a polling loop polls. */
function pollsCi(inv: Invocation): boolean {
  const [, group, verb] = inv.argv;
  if (isGhx(inv)) return isWait(inv) || (group === 'pr' && verb === 'status');
  if (!isGh(inv)) return false;
  if (group === 'pr') return verb === 'checks' || verb === 'view';
  if (group === 'run') return verb === 'watch' || verb === 'list' || verb === 'view' || verb === 'ls';
  if (group === 'api') {
    const endpoint = positionals(inv.argv.slice(2))[0] ?? '';
    return /check-runs|check-suites|\/status(es)?\b|actions\/runs|actions\/jobs/.test(endpoint);
  }
  return false;
}

function positionals(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i] as string;
    if (t.startsWith('-')) {
      if (!t.includes('=') && VALUE_FLAGS.has(t)) i++;
      continue;
    }
    out.push(t);
  }
  return out;
}

/** `ghx ci wait <pr> [-R repo]` from the first PR selector in the polled commands, else `<pr>`. */
function ciWaitCommand(polls: readonly Invocation[]): string {
  for (const inv of polls) {
    const { rest, repo } = takeRepoFlag(inv.argv.slice(3));
    const sel = firstPositional(rest);
    const isPrCommand = inv.argv[1] === 'pr' || isCiWait(inv);
    const runId = inv.argv[1] === 'run' && sel !== undefined && /^\d+$/.test(sel) ? `run:${sel}` : undefined;
    const target = isPrCommand && sel !== undefined && PR_SELECTOR.test(sel) ? sel : runId;
    if (target !== undefined)
      return ['ghx', 'ci', 'wait', target, ...(repo !== undefined ? ['-R', repo] : [])].join(' ');
  }
  return 'ghx ci wait <pr>';
}

const loopReason = (cmd: string, subagent: boolean): string => `Don't poll CI. ${runWaitAdvice(cmd, subagent)}`;

/**
 * Does a raw invocation match a spec `replaces` pattern? Placeholders ({x}, <x>) match one path segment.
 * A `gh api` pattern is matched by meaning, not spelling (callsApiPattern).
 */
export function matchesPattern(pattern: string, argv: readonly string[]): boolean {
  const p = pattern.trim().split(/\s+/);
  if (p[0] !== 'gh' || base0(argv) !== 'gh') return false;
  const patArgs = p.slice(1);
  const args = argv.slice(1);
  if (patArgs[0] === 'api') {
    const pat = apiPattern(patArgs);
    return args[0] === 'api' && pat !== undefined && callsApiPattern(pat, args, false);
  }
  const patPos = positionals(patArgs);
  const argPos = positionals(args).map((a) => a.replace(/^\//, ''));
  if (patPos.length > argPos.length) return false;
  for (const [i, tok] of patPos.entries()) {
    if (!segmentRegex(tok).test(argPos[i] as string)) return false;
  }
  for (let i = 0; i < patArgs.length; i++) {
    const f = patArgs[i] as string;
    if (!f.startsWith('-')) continue;
    const value = VALUE_FLAGS.has(f) ? patArgs[i + 1] : undefined;
    if (value !== undefined) i++;
    const hit = args.some((a, k) => {
      if (value === undefined) return a === f || a.startsWith(`${f}=`);
      return (a === f && args[k + 1]?.toUpperCase() === value.toUpperCase()) || a === `${f}=${value}`;
    });
    if (!hit) return false;
  }
  return true;
}

function base0(argv: readonly string[]): string {
  const h = argv[0] ?? '';
  return h.slice(h.lastIndexOf('/') + 1);
}

function segmentRegex(tok: string, flags = ''): RegExp {
  const src = tok
    .split(/(\{[^}]*\}|<[^>]*>)/)
    .map((part, i) => (i % 2 === 1 ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${src}$`, flags);
}

/** A `gh api` replaces pattern, read by the guard's own parser: its endpoint's segments, and its method if it names one. */
interface ApiPattern {
  segments: RegExp[];
  method?: string;
}

function apiPattern(patArgs: readonly string[]): ApiPattern | undefined {
  const shape = apiShape(patArgs);
  if (shape.endpoint === undefined) return undefined;
  const named = patArgs.some((a) => a === '--method' || a.startsWith('--method=') || /^-X/.test(a));
  const path = apiPath(shape.endpoint);
  if (path === undefined) return undefined;
  return {
    segments: path.split('/').map((t) => segmentRegex(t, 'i')),
    ...(named ? { method: shape.method } : {}),
  };
}

/**
 * Does a `gh api` argv (without 'gh') call the pattern's endpoint, with the pattern's method unless
 * `anyMethod`? Both sides go through apiShape, the parser passthrough's decideApi uses, so every pflag
 * spelling counts (-X PUT, -XPUT, -X=PUT, -iXPUT, --method put, --method=PUT; the last one wins), and so
 * does gh's implicit POST for -f/-F/--field/--raw-field/--input. Endpoints compare by apiPath: a leading
 * /, a full https://api.github.com/… URL, a ?query, a trailing /, an escape, whitespace or a dot segment
 * changes nothing, and a placeholder takes any one segment ({owner}, `1 `). When the parse is ambiguous,
 * every positional is a candidate endpoint. GitHub also routes a repo by id, `repositories/123/…`, which
 * stands for `repos/{owner}/{repo}/…`. `anyMethod` is the wrapped-write check, which fails closed: a path
 * that cannot be placed (a `..` above the root) matches every pattern.
 */
function callsApiPattern(pat: ApiPattern, args: readonly string[], anyMethod: boolean): boolean {
  const shape = apiShape(args);
  const candidates = shape.ambiguous ? shape.positionals : shape.endpoint === undefined ? [] : [shape.endpoint];
  const hit = candidates.some((e) => {
    const path = apiPath(e);
    if (path === undefined) return anyMethod;
    const segs = path.replace(/^repositories\/([^/]+)(?=\/|$)/i, 'repos/$1/$1').split('/');
    return segs.length === pat.segments.length && pat.segments.every((re, i) => re.test(segs[i] as string));
  });
  return hit && (anyMethod || pat.method === undefined || shape.method === pat.method);
}

let apiPatterns: ApiPattern[] | undefined;

/** Every `gh api` endpoint a ghx command replaces (merge, comments, job logs, …), parsed once. */
function wrappedApiPatterns(): ApiPattern[] {
  apiPatterns ??= REPLACES_TABLE.flatMap((e) => {
    const p = e.pattern.trim().split(/\s+/);
    const pat = p[0] === 'gh' && p[1] === 'api' && !e.pattern.includes('&&') ? apiPattern(p.slice(1)) : undefined;
    return pat === undefined ? [] : [pat];
  });
  return apiPatterns;
}

/** A bare `gh <group> <verb>` entry (gh run list) is an allowlisted read; it only counts inside a loop. */
function isBare(pattern: string): boolean {
  return /^gh [a-z-]+ [a-z-]+$/.test(pattern.trim());
}

/**
 * PR writes start from a worked example, not the schema: `ghx pr create --example` prints a valid pr.json
 * for this repo (its components and rules), which is what agents otherwise copy from a sibling's file.
 */
const PR_INPUT_NOTE: Readonly<Record<string, string>> = {
  'pr create':
    'Run `ghx pr create --example` first: it prints a valid pr.json for this repo to edit, then pass it with --input.',
  'pr edit': 'patch.json holds only the fields to change; `ghx pr create --example` shows the shape of each field.',
};

/** The nudge for one gh invocation outside a loop, or undefined. */
function replacementReason(inv: Invocation): string | undefined {
  const raw = inv.argv.slice(1);
  const d = decide(raw);
  const shown = `gh ${raw.join(' ')}`.trim();
  if (d.kind === 'refuse' && d.error.code === 'USAGE_UNKNOWN_COMMAND' && isObject(d.error.details)) {
    const suggestion = d.error.details.suggestion;
    if (Array.isArray(suggestion)) {
      const note = d.wrapped === undefined ? undefined : PR_INPUT_NOTE[d.wrapped];
      if (note !== undefined) return `ghx replaces \`${shown}\`. Use: ${suggestion.join(' ')}. ${note}`;
      return `ghx replaces \`${shown}\`. ${d.error.hint ?? `Use: ${suggestion.join(' ')}.`}`;
    }
  }
  for (const e of BY_METHOD_FIRST) {
    if (e.pattern.includes('&&')) continue;
    if (isBare(e.pattern) && d.kind === 'run') continue;
    if (matchesPattern(e.pattern, inv.argv)) {
      return `ghx replaces \`${shown}\`: use \`ghx ${e.command}\` (it replaces \`${e.pattern}\`; ghx ${e.command} --help lists its arguments).`;
    }
  }
  return undefined;
}

/**
 * Is it a raw gh write that ghx wraps: a wrapped verb (pr merge, …), a gh api write to an endpoint a
 * ghx command replaces, with any method, or a GraphQL mutation ghx has a command for (WRAPPED_MUTATIONS)?
 * A gh api call is a write unless it parses cleanly as a GET or HEAD with no method override (isApiWrite):
 * `-X GET` puts fields in the query string, so `gh api -X GET repos/o/r/pulls -F per_page=100` is a read.
 */
function isWrappedWrite(inv: Invocation, script: string): boolean {
  const raw = withoutEscapes(inv.argv.slice(1));
  if (raw[0] === 'api') {
    const write = isApiWrite(apiShape(raw));
    return (
      (write && wrappedApiPatterns().some((p) => callsApiPattern(p, raw, true))) ||
      wrappedMutation(raw, inv, script) !== undefined
    );
  }
  const d = decide(raw);
  return d.kind === 'refuse' && d.wrapped !== undefined && WRAPPED_WRITES.has(d.wrapped);
}

/** A command for a reason line, shortened. */
const clip = (words: readonly string[]): string => {
  const s = words.join(' ');
  return s.length > 300 ? `${s.slice(0, 299)}…` : s;
};

/** For a gh call whose braces bash expands (`gh {pr,merge,1}`): what was typed and what runs. */
function bracesNote(inv: Invocation): string {
  return inv.typed === undefined
    ? ''
    : `Bash brace expansion turns \`${clip(inv.typed)}\` into \`${clip(inv.argv)}\`. `;
}

/** Why a command whose brace expansion the scanner could not follow (Invocation.uncertain) is denied. */
function uncertainReason(inv: Invocation): string {
  return `\`${clip(inv.typed ?? inv.argv)}\` has a brace expansion the hook can't follow (over 1024 words, or a form it does not model), so it can't tell whether bash runs a raw gh write that ghx wraps; it is denied in every mode. Write the words out without braces.`;
}

const INTERNAL_ERROR =
  'The hook hit an internal error and could not check this command, which could run gh (it mentions gh, or holds $, a backquote, a backslash, a glob or a brace that could spell it), so it cannot tell whether it runs a raw gh write that ghx wraps; it is denied in every mode. Split it into simpler commands, or run the gh step on its own.';

const TOO_DEEP =
  'Part of this command is nested deeper than the hook reads (over 64 "$( inside each other, or a script in a script in a script in a script), and it mentions gh or could spell it ($, a backquote, a backslash, a glob or a brace), so the hook cannot tell whether it runs a raw gh write that ghx wraps; it is denied in every mode. Flatten it: run the inner commands on their own.';

const HEREDOC_UNREADABLE =
  "The command has a heredoc the hook can't read as bash does (a delimiter word with a substitution, a parameter expansion or an odd escape, or a body with no delimiter line), so it can't tell what runs after it; it is denied in every mode. End each heredoc with a line that is exactly its delimiter, such as <<'EOF' … EOF.";

/**
 * The invocation as gh, when its command name is one the shell computes (`$GH`, `g$(:)h`, `` g`:`h ``, a
 * glob) and isn't gh or ghx by its last path segment already. Undefined otherwise.
 */
function computedGh(inv: Invocation): Invocation | undefined {
  const head = inv.argv[0];
  if (head === undefined || isGh(inv) || isGhx(inv) || inv.expanded?.includes(head) !== true) return undefined;
  return { ...inv, argv: ['gh', ...inv.argv.slice(1)] };
}

function computedReason(inv: Invocation): string {
  return `\`${clip(inv.argv)}\` runs a command whose name the shell computes ($…, $(…), a backquote or a glob). If that is gh, it is a raw gh write that ghx wraps, so it is denied in every mode. Name gh or ghx directly.${WRITE_DENIED}`;
}

/** The groups whose verbs ghx wraps (pr, run): which verb runs decides whether it is a wrapped write. */
const WRAPPED_GROUPS = new Set([...WRAPPED_WRITES].map((w) => w.split(' ')[0] as string));

/** A gh call whose group, or verb in a wrapped group, the shell computes (`gh pr $V 1`, `gh $G merge 1`). */
function computedVerb(inv: Invocation): boolean {
  if (inv.expanded === undefined) return false;
  const [group, verb] = positionals(inv.argv.slice(1));
  if (group === undefined) return false;
  if (inv.expanded.includes(group)) return true;
  return WRAPPED_GROUPS.has(group) && verb !== undefined && inv.expanded.includes(verb);
}

function computedVerbReason(inv: Invocation): string {
  return `\`${clip(inv.argv)}\`: the shell computes which gh command runs ($…, $(…) or a backquote), so the hook can't tell whether it is a raw gh write that ghx wraps; it is denied in every mode. Spell the gh command words out.`;
}

/**
 * A gh call whose command words a wrapper fills in from its input (`echo merge 1 | xargs gh pr`,
 * `xargs -I{} gh pr {} 1`, `find … -exec gh {} …`): which command runs is unknown. `--help`/`-h` is not.
 */
function fedCommand(inv: Invocation): boolean {
  const fed = inv.fed;
  if (fed === undefined) return false;
  const args = inv.argv.slice(1);
  if (args.includes('--help') || args.includes('-h')) return false;
  const hole = (w: string): boolean => fed.holes.some((h) => w.includes(h));
  const [group, verb] = positionals(args);
  if (group === undefined) return fed.append;
  if (hole(group)) return true;
  if (group === 'api') {
    // `xargs gh api`: no endpoint yet. With one, the appended words can add -X PUT or fields: any method.
    if (verb === undefined) return fed.append;
    return fed.append && wrappedApiPatterns().some((p) => callsApiPattern(p, args, true));
  }
  if (!WRAPPED_GROUPS.has(group)) return false;
  return verb === undefined ? fed.append : hole(verb);
}

function fedReason(inv: Invocation): string {
  return `\`${clip([...inv.wrappers, ...inv.argv])}\`: ${inv.wrappers.at(-1) ?? 'a wrapper'} supplies gh's command words from its input, so the hook can't tell whether it runs a raw gh write that ghx wraps; it is denied in every mode. Spell the gh command out and pass only its arguments (\`xargs -I{} gh pr view {}\`).`;
}

/**
 * Programs whose arguments are text, not command lines: messages, patterns, output, test-name filters. A
 * gh call quoted inside one is not run by it, so their words are not split (a `gh` word on its own still
 * counts). What echo or printf print only runs when piped to a shell, which the hook does not follow.
 */
const TEXT_PROGRAMS = new Set([
  ...['gh', 'ghx', 'git', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'sed', 'awk', 'gawk', 'jq', 'echo'],
  ...['printf', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'node', 'tsx', 'ts-node', 'vitest', 'jest'],
  ...['mocha', 'ava', 'playwright', 'pytest', 'cargo', 'go'],
]);
/** Where a gh call among other words ends. */
const SEPARATOR = /^(;|\+|&&?|\|\|?|::::?\+?)$/;
/** At most this many gh calls in other commands, of at most this many words each, are checked per command line; past either, fail closed. */
const MAX_EMBEDDED = 256;
const MAX_EMBEDDED_WORDS = 128;

/**
 * gh calls among another program's words, wherever they sit (`nice -n 5 gh …` or `ionice -c3 gh …` where
 * the scanner strips no wrapper, `echo gh pr merge 1`), and inside one of its words that holds a command line
 * (`ssh host 'gh pr merge 1'`, `su -c 'cd x && gh pr merge 1'`), split on blanks and shell operators. The
 * words of gh, ghx, git and text tools (grep 'gh pr merge', git commit -m "…") are not split. Undefined when
 * there are more than MAX_EMBEDDED, or one runs past MAX_EMBEDDED_WORDS.
 */
function embeddedGh(invocations: readonly Invocation[]): Invocation[] | undefined {
  const out: Invocation[] = [];
  let over = false;
  for (const inv of invocations) {
    if (inv.argv.length < 2 || isGh(inv) || isGhx(inv)) continue;
    const program = base0(inv.argv);
    const take = (words: readonly string[]): void => {
      let end = 0;
      for (let k = 0; k < words.length && !over; k++) {
        if (base0([words[k] as string]) !== 'gh') continue;
        if (end <= k) {
          end = k + 1;
          while (end < words.length && end - k <= MAX_EMBEDDED_WORDS && !SEPARATOR.test(words[end] as string)) end++;
        }
        if (end - k > MAX_EMBEDDED_WORDS || out.length >= MAX_EMBEDDED) over = true;
        else out.push({ argv: ['gh', ...words.slice(k + 1, end)], wrappers: [...inv.wrappers, program] });
      }
    };
    const args = inv.argv.slice(1);
    take(args);
    if (!TEXT_PROGRAMS.has(program))
      for (const w of args) {
        if (!over && /\s/.test(w) && w.includes('gh')) take(w.replace(/[;&|()`]+/g, ' ; ').split(/\s+/));
      }
    if (over) return undefined;
  }
  return out;
}

function embeddedReason(inv: Invocation): string {
  return `\`${clip(inv.argv)}\` runs inside another command's words (\`${inv.wrappers.at(-1)} … gh …\`). ${replacementReason(inv) ?? ''}${WRITE_DENIED}`;
}

/** A placeholder for the words a wrapper feeds in from its input, which the hook cannot see. */
const FED_WORD = '$INPUT';

/**
 * A gh call that xargs, parallel or find -exec fill in (Invocation.fed), as the write rule reads it: a word
 * holding a placeholder (`{}`) as one holding a shell expansion (`$INPUT`), and input appended at the end as
 * an unquoted `$INPUT`, which may be any words or none. So `xargs gh issue` has an unknown verb, `xargs -I
 * list gh issue list` too, and `xargs gh api repos/o/r/x` may add `-X DELETE`. Other calls are returned as
 * they are.
 */
function fedAsShell(inv: Invocation): Invocation {
  const fed = inv.fed;
  if (fed === undefined) return inv;
  const holes = fed.holes.filter((h) => h !== '');
  const expanded = [...(inv.expanded ?? [])];
  const split = [...(inv.split ?? [])];
  const argv = inv.argv.map((w, i) => {
    if (i === 0 || !holes.some((h) => w.includes(h))) return w;
    let out = w;
    for (const h of holes) out = out.split(h).join(FED_WORD);
    expanded.push(out);
    return out;
  });
  if (fed.append) {
    argv.push(FED_WORD);
    expanded.push(FED_WORD);
    split.push(FED_WORD);
  }
  return { ...inv, argv, expanded, split };
}

function fedNote(inv: Invocation): string {
  return inv.fed === undefined
    ? ''
    : `${inv.wrappers.at(-1) ?? 'A wrapper'} fills in words of \`${shownCommand(inv)}\` from its input, which the hook reads as a shell expansion it cannot see. `;
}

function computedNote(inv: Invocation): string {
  return `\`${clip(inv.argv)}\` runs a command whose name the shell computes ($…, $(…), a backquote or a glob), read here as gh. `;
}

function embeddedNote(inv: Invocation): string {
  return `\`${shownCommand(inv)}\` runs inside another command's words (\`${inv.wrappers.at(-1)} … gh …\`). `;
}

const TOO_MANY =
  'This command holds more gh calls inside other commands, or longer ones, than the hook checks, so it cannot tell whether it runs a raw gh write that ghx wraps; it is denied in every mode. Split it into simpler commands.';

/** The reason for a wrapped GraphQL mutation (`gh api graphql -f query='mutation { mergePullRequest … }'`). */
function mutationReason(inv: Invocation, script: string): string | undefined {
  const f = wrappedMutation(inv.argv.slice(1), inv, script);
  if (f?.wrapped === undefined) return undefined;
  return `ghx replaces \`${shownCommand(inv)}\`, a ${f.what}: use \`ghx ${f.wrapped}\` (ghx ${f.wrapped} --help lists its arguments).`;
}

/** A gh invocation as the agent wrote it (gh for its path), shortened for a reason line. */
const shownCommand = (inv: Invocation): string => clip(['gh', ...inv.argv.slice(1)]);

/** The reason for a raw write ghx does not wrap, which the hook stops unless hook.allowWrites lists it. */
function stoppedReason(inv: Invocation, f: WriteFinding): string {
  const head = f.unread
    ? `\`${shownCommand(inv)}\` may write to GitHub: it is ${f.what}.`
    : `\`${shownCommand(inv)}\` writes to GitHub (${f.what}), and ghx has no command for it.`;
  const scope =
    ' In a repo with .github/ghx.json the hook stops gh api writes, GraphQL mutations and every gh pr, issue, run and workflow command that does not only read, unless hook.allowWrites in .github/ghx.json lists it.';
  const fix =
    f.entries.length > 0
      ? ` If it is needed, ask the user to run it, or to add ${f.entries.map((e) => `"${e}"`).join(' and ')} to hook.allowWrites.`
      : ` No hook.allowWrites entry can allow it: ${f.why ?? 'the hook cannot read it'}. If it is needed, ask the user to run it.`;
  const instead = f.unread ? undefined : replacementReason(inv);
  return `${head}${scope}${fix}${instead === undefined ? '' : ` ${instead}`}`;
}

const WRITE_DENIED =
  ' Raw gh writes that ghx wraps are always denied: the ghx command checks policy, validates input and pins the head SHA (or the run, for run:<id>).';

/** Compound `replaces` entries (gh pr close <n> && gh pr reopen <n>): every part matches some invocation. */
function compoundReason(gh: readonly Invocation[]): string | undefined {
  for (const e of REPLACES_TABLE) {
    if (!e.pattern.includes('&&')) continue;
    const parts = e.pattern.split('&&').map((s) => s.trim());
    if (parts.every((part) => gh.some((inv) => matchesPattern(part, inv.argv)))) {
      return `ghx replaces \`${e.pattern}\`: use \`ghx ${e.command} <pr>\` (ghx ${e.command} --help lists its arguments).`;
    }
  }
  return undefined;
}

/**
 * Why a gh call with --allow-escape-sequences is denied, and what to run instead. gh 2.97.0+ takes the flag
 * on api, pr diff, gist view and release download; read from argv, not decide(), so gh verbs passthrough
 * does not know (gist view, release download) are caught too.
 */
function escapesReason(inv: Invocation): string {
  const raw = inv.argv.slice(1);
  const [top, sub] = raw;
  const shown = `gh ${raw.join(' ')}`.trim();
  const head = `\`${shown}\` passes --allow-escape-sequences, which prints raw terminal escape sequences (cursor, screen and hyperlink control) into the transcript; it is denied in every mode.`;
  let instead: string;
  if (top === 'pr' && sub === 'diff') {
    const { rest, repo } = takeRepoFlag(raw.slice(2));
    instead = `Use ghx pr diff without the flag. ${escapeAlternatives('pr diff', rest, repo)}`;
  } else if (top === 'api' || (top === 'run' && sub === 'view')) {
    instead = `Run it without the flag (JSON output never needs it). ${escapeAlternatives('api', [])}`;
  } else if (top === 'release' && sub === 'download') {
    instead = 'Download the asset to a file instead, without the flag: --output <file> (not -O -) or -D <dir>.';
  } else {
    instead = 'Run it without the flag.';
  }
  return `${head} ${instead}`;
}

function nudge(mode: 'ask' | 'deny', reason: string): HookOutput {
  return {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: mode, permissionDecisionReason: reason },
  };
}

/** Which branch of decideHook produced the reply; null when there is none. Recorded in GHX_HOOK_LOG. */
export type HookRule =
  | 'wrapped-write'
  | 'unwrapped-write'
  | 'escape-sequences'
  | 'ci-wait-background'
  | 'ci-wait-foreground'
  | 'monitor-ci-wait'
  | 'poll-loop'
  | 'compound-replaces'
  | 'replaces';

export interface HookDecision {
  out: HookOutput | null;
  rule: HookRule | null;
}

const none: HookDecision = { out: null, rule: null };

/** The `ghx ci wait` rewrite (src/hook/wait.ts): updatedInput only, no permission decision. */
function rewriteWait(event: Record<string, unknown>, input: Record<string, unknown>): HookDecision | null {
  const r = waitRewrite(event, input);
  if (r === null) return null;
  return {
    out: { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: r.input } },
    rule: r.kind === 'background' ? 'ci-wait-background' : 'ci-wait-foreground',
  };
}

export interface HookOptions {
  /**
   * Is a repo a gh invocation names explicitly (-R, a URL, `gh api repos/o/r/…`; lowercase owner/name)
   * this checkout's own? A named repo that is not is foreign: enforcement skips it (src/hook/foreign.ts).
   * Default: every named repo is this one.
   */
  sameRepo?: (slug: string) => boolean;
  /**
   * hook.allowWrites from the repo's .github/ghx.json (src/hook/allow.ts), read only when a write the
   * hook would stop comes up. Default: empty, so every such write is stopped.
   */
  allow?: () => Allowlist;
}

/**
 * The hook's reply to one PreToolUse event, or null for no output. `enforce` is whether the event's
 * repo opted into ghx (.github/ghx.json): without it, only the `ghx ci wait` rewrite applies.
 */
export function decideHook(event: unknown, mode: HookMode, enforce = true, opts: HookOptions = {}): HookOutput | null {
  return decideHookRule(event, mode, enforce, opts).out;
}

/** decideHook plus the rule that fired. */
export function decideHookRule(event: unknown, mode: HookMode, enforce = true, opts: HookOptions = {}): HookDecision {
  if (!isObject(event)) return none;
  const tool = event.tool_name;
  const input = event.tool_input;
  if ((tool !== 'Bash' && tool !== 'Monitor') || !isObject(input)) return none;
  const command = input.command;
  if (typeof command !== 'string') return none;

  if (!enforce) return mode === 'off' || tool !== 'Bash' ? none : (rewriteWait(event, input) ?? none);

  let scan: ShellScan;
  try {
    scan = scanShell(command);
  } catch {
    // The scanner failed: deny a command that could be a gh call, as runHook does for any internal error.
    return mayNameGh(command) ? { out: nudge('deny', INTERNAL_ERROR), rule: 'wrapped-write' } : none;
  }
  // A gh call aimed at another repo is judged by that repo, which never opted into ghx here. Judged on the
  // argv as typed: normalizing moves -R, which would hide whether another flag could take it as a value.
  const sameRepo = opts.sameRepo ?? (() => true);
  const invocations = scan.invocations.filter((inv) => !isGh(inv) || !isForeign(inv, sameRepo)).map(normalized);
  const gh = invocations.filter(isGh);
  const compound = compoundReason(gh);
  // Wrapped writes first and in every mode, so neither the rewrite nor GHX_HOOK_MODE=off lets one through.
  const write = gh.find((inv) => isWrappedWrite(inv, command));
  if (write)
    return {
      out: nudge(
        'deny',
        `${bracesNote(write)}${compound ?? replacementReason(write) ?? mutationReason(write, command) ?? ''}${WRITE_DENIED}`.trim(),
      ),
      rule: 'wrapped-write',
    };
  // A brace expansion too large or too odd to follow, where it decides what runs (src/hook/shell.ts): it may
  // be a wrapped write, so it is denied the same way, whichever repo it names.
  const unsure = scan.invocations.find((inv) => inv.uncertain);
  if (unsure) return { out: nudge('deny', uncertainReason(unsure)), rule: 'wrapped-write' };
  // Nesting too deep to read, in a part that names gh (src/hook/shell.ts): what runs there is unknown.
  if (scan.deep) return { out: nudge('deny', TOO_DEEP), rule: 'wrapped-write' };
  // A heredoc the scanner can't read as bash does (src/hook/heredoc.ts): what runs after it is unknown.
  if (scan.uncertain) return { out: nudge('deny', HEREDOC_UNREADABLE), rule: 'wrapped-write' };
  // A command name the shell computes (`$GH`, g$(:)h, a backquote, a glob) may be gh: judged as gh.
  const computed = scan.invocations.find((inv) => {
    const asGh = computedGh(inv);
    return asGh !== undefined && !isForeign(asGh, sameRepo) && isWrappedWrite(normalized(asGh), command);
  });
  if (computed) return { out: nudge('deny', computedReason(computed)), rule: 'wrapped-write' };
  // A gh call whose group or pr/run verb the shell computes (`gh pr $V 1`): which command runs is unknown.
  const verb = gh.find(computedVerb);
  if (verb) return { out: nudge('deny', computedVerbReason(verb)), rule: 'wrapped-write' };
  // A gh call whose group or verb xargs, parallel or find -exec fills in: which command runs is unknown.
  const fed = gh.find(fedCommand);
  if (fed) return { out: nudge('deny', fedReason(fed)), rule: 'wrapped-write' };
  // gh among another command's words (nice -n 5 gh …, ssh host 'gh …'): judged as the gh call it may run.
  const embedded = embeddedGh(scan.invocations);
  if (embedded === undefined) return { out: nudge('deny', TOO_MANY), rule: 'wrapped-write' };
  const inner = embedded.find((e) => !isForeign(e, sameRepo) && isWrappedWrite(normalized(e), command));
  if (inner) return { out: nudge('deny', embeddedReason(normalized(inner))), rule: 'wrapped-write' };
  // Raw terminal escape sequences, in every mode too. After wrapped writes, so a wrapped write that also
  // carries the flag still reports wrapped-write; its own rule, since it is not a write (GHX_HOOK_LOG). Any
  // repo's gh call, foreign ones included: the risk is to this transcript, and hostile content is likelier
  // to come from another repo.
  const escapes = scan.invocations.map(normalized).find((inv) => isGh(inv) && hasAllowEscapes(inv.argv.slice(1)));
  if (escapes) return { out: nudge('deny', escapesReason(escapes)), rule: 'escape-sequences' };
  if (mode === 'off') return none;

  // Every other raw GitHub write, by GHX_HOOK_MODE, unless hook.allowWrites lists it. Before the rewrite,
  // like wrapped writes, so `ghx ci wait 1 && gh api -X PATCH …` is not just moved to the background.
  // What may be gh is judged as the wrapped-write checks above judge it: words a wrapper feeds in as shell
  // expansions (fedAsShell), and a command name the shell computes as gh. gh among another command's words
  // is matched in text (`curl -d '… gh pr merge"}'`), so there only a write the hook can name is stopped.
  const allow = lazyAllowlist(opts.allow ?? (() => EMPTY_ALLOWLIST));
  const stopped = (inv: Invocation): WriteFinding | undefined => {
    const judged = fedAsShell(inv);
    return stoppedWrite(judged.argv.slice(1), allow, judged, command);
  };
  for (const inv of gh) {
    const f = stopped(inv);
    if (f)
      return { out: nudge(mode, `${bracesNote(inv)}${fedNote(inv)}${stoppedReason(inv, f)}`), rule: 'unwrapped-write' };
  }
  for (const inv of scan.invocations) {
    const asGh = computedGh(inv);
    if (asGh === undefined || isForeign(asGh, sameRepo)) continue;
    const f = stopped(normalized(asGh));
    if (f) return { out: nudge(mode, `${computedNote(inv)}${stoppedReason(asGh, f)}`), rule: 'unwrapped-write' };
  }
  for (const e of embedded) {
    if (isForeign(e, sameRepo)) continue;
    const f = stopped(normalized(e));
    if (f && f.entries.length > 0)
      return { out: nudge(mode, `${embeddedNote(e)}${stoppedReason(e, f)}`), rule: 'unwrapped-write' };
  }

  const rewrite = tool === 'Bash' ? rewriteWait(event, input) : null;
  if (rewrite) return rewrite;

  const subagent = isSubagent(event);
  const waits = invocations.filter(isWait);
  if (tool === 'Monitor' && waits.length > 0) {
    return {
      out: nudge(mode, `Don't run ghx ci wait under Monitor. ${runWaitAdvice(ciWaitCommand(waits), subagent)}`),
      rule: 'monitor-ci-wait',
    };
  }

  const polls = invocations.filter(pollsCi);
  if (polls.length > 0 && (scan.loop || scan.sleep))
    return { out: nudge(mode, loopReason(ciWaitCommand(polls), subagent)), rule: 'poll-loop' };

  if (compound) return { out: nudge(mode, compound), rule: 'compound-replaces' };
  for (const inv of gh) {
    // A verb hook.allowWrites lists (gh pr reopen) is the user's call, not a nudge toward ghx's command.
    if (ghAllowed(inv.argv.slice(1), allow)) continue;
    const reason = replacementReason(inv);
    if (reason) return { out: nudge(mode, reason), rule: 'replaces' };
  }
  return none;
}

/**
 * The reply when the hook itself fails: deny a Bash or Monitor command that mentions gh, since it may be a
 * raw gh write that ghx wraps; say nothing otherwise, so a hook bug can't block every command. Never throws.
 */
function internalErrorReply(stdin: string): string | null {
  try {
    const event: unknown = JSON.parse(stdin);
    if (!isObject(event) || (event.tool_name !== 'Bash' && event.tool_name !== 'Monitor')) return null;
    const command = isObject(event.tool_input) ? event.tool_input.command : undefined;
    return typeof command === 'string' && mayNameGh(command) ? JSON.stringify(nudge('deny', INTERNAL_ERROR)) : null;
  } catch {
    return null;
  }
}

/**
 * The protocol entry point: raw stdin in, raw stdout out (or null). Never throws. With GHX_HOOK_LOG set,
 * each Bash or Monitor command is also appended to that file (src/hook/log.ts); a failed write is
 * swallowed there and never changes the reply. An internal error denies a command that mentions gh
 * (internalErrorReply) and allows the rest. `decide` is for tests.
 */
export function runHook(
  stdin: string,
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  decide: typeof decideHookRule = decideHookRule,
): string | null {
  try {
    const event: unknown = JSON.parse(stdin);
    const mode = hookMode(env);
    const enforce = isObject(event) && ghxConfigured(event.cwd);
    let slugs: Set<string> | undefined;
    const sameRepo = (slug: string): boolean => {
      slugs ??= localRepoSlugs(isObject(event) ? event.cwd : undefined);
      return slugs.has(slug);
    };
    const allow = () => loadAllowlist(isObject(event) ? event.cwd : undefined);
    const decision = decide(event, mode, enforce, { sameRepo, allow });
    const logPath = env.GHX_HOOK_LOG;
    if (logPath) logHookEvent(logPath, event, decision, { mode, enforce, clock });
    return decision.out === null ? null : JSON.stringify(decision.out);
  } catch {
    return internalErrorReply(stdin);
  }
}

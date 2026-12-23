// A small, forgiving shell scanner (03 M12.2, M12.4): finds the simple commands inside a Bash or
// Monitor command string, so the PreToolUse hook and the acceptance scorer agree on what counts as a
// gh call, a pipe, a sleep or a loop. It is not a shell parser: it splits on operators outside quotes,
// strips env assignments and common wrappers (timeout, watch, env, nice, stdbuf, nohup, perl alarm, xargs,
// parallel; find -exec's command is listed too), and
// rescans `bash -c '…'` and `eval '…'` scripts and `"$(…)"` inside double quotes. Heredoc bodies are data
// (`cat > x.sh <<'EOF'`) unless a shell reads them as its script (`bash <<'EOF'`). Anything it can't
// follow (`cat <<'EOF' | bash`) is simply not matched. Each command word goes through bash's brace
// expansion (src/hook/braces.ts), so `gh {pr,merge,1}` is the gh pr merge 1 that bash runs.
import { type BraceBudget, braceExpand } from './braces.ts';
import { heredocWord } from './heredoc.ts';

export interface Invocation {
  /** The command words with quotes removed: ['gh', 'pr', 'checks', '3266']. */
  argv: string[];
  /** Wrappers stripped in front of it: ['timeout'], ['watch']. */
  wrappers: string[];
  /** The words as typed, when brace expansion changed them: ['gh', '{pr,merge,1}', '--squash']. */
  typed?: string[];
  /**
   * The words (as in argv) the shell still rewrites: a `$`, backquote or `$(…)` outside single quotes, a `\`
   * inside double quotes that bash keeps, an unquoted glob character or a leading tilde. Their argv text is
   * not what the program receives. Absent when there are none.
   */
  expanded?: string[];
  /**
   * The words (as in argv) the shell may split into several, or into none: an unquoted `$` expansion,
   * `$(…)` or backquote, an unquoted glob (`*`, `?`, `[`), a word brace expansion made (`{a,b}`, `{1..3}`),
   * or `"$@"` and a `"${…}"` that starts with `!` or holds an `@` (`"${a[@]}"`, `"${!y}"`), which may split
   * even in double quotes. `X='o --input b.json'` makes `-F owner=$X` three words. Absent when there are
   * none. Words a wrapper feeds in (`fed`) show in no word here.
   */
  split?: string[];
  /**
   * A brace expansion in it was too large or too odd to follow, and it is a gh call, a shell or eval, or the
   * expansion is in the words that pick its command: argv may not be what bash runs. The hook fails closed.
   */
  uncertain?: true;
  /** Words a wrapper fills in from its input: xargs, parallel, find -exec. */
  fed?: Fed;
}

/**
 * How a wrapper adds words to the command it runs: at the end (`xargs gh pr` with `merge 1` on stdin), or
 * where a placeholder stands (`xargs -I{} gh pr view {}`, find -exec's `{}`). A word containing a hole is
 * not the word that runs.
 */
export interface Fed {
  append: boolean;
  holes: readonly string[];
}

export interface ShellScan {
  invocations: Invocation[];
  /** A `|` or `|&` outside quotes. */
  pipe: boolean;
  /** A while/until loop or a `watch` wrapper: repeats until something changes. A `for` over a fixed list
   * (`for n in 3296 3297`) is not polling on its own; with a `sleep` in it, `sleep` catches it. */
  loop: boolean;
  /** A `sleep` command. */
  sleep: boolean;
  /** A timeout/gtimeout wrapper or command. */
  timeout: boolean;
  /** `perl -e '… alarm …'`. */
  perlAlarm: boolean;
  /**
   * A heredoc it can't read as bash does: a delimiter word it can't read, or a body with no end. What runs
   * after it is unknown, so the hook fails closed.
   */
  uncertain: boolean;
  /**
   * A part that may name gh (mayNameGh) nests deeper than the scanner reads: over MAX_DEPTH rescans (`bash -c` in a
   * `$(…)` in …), or over LEX_DEPTH `"$(` inside each other. Unread, so the hook fails closed.
   */
  deep: boolean;
}

/**
 * Could this text name gh: `gh` anywhere once quotes and backslashes are dropped (`g''h`, `/usr/bin/gh`,
 * `ghx`, `GH_TOKEN` all count). A generous test for text the scanner did not read.
 */
export function mentionsGh(text: string): boolean {
  return text.replace(/["'\\]/g, '').includes('gh');
}

/**
 * Could this text run gh, as far as a quick look can tell: it mentions gh, or holds something that can build
 * a command word (`$`, a backquote, a backslash, a glob character or `{`: `g$'h'`, `g$(:)h`, `/usr/bin/g?`).
 * For text the scanner did not read; deliberately generous.
 */
export function mayNameGh(text: string): boolean {
  return mentionsGh(text) || /[$`\\*?[{]/.test(text);
}

interface Token {
  text: string;
  quoted: boolean;
  /** The text before the first quote: `X=` in `X="$(…)"`, so a quoted assignment is still an assignment. */
  lead: string;
  /** Scripts of the `$(…)` and backquote substitutions inside its double quotes, which the shell runs. */
  subs: string[];
  /** Its source text, quotes included, which brace expansion reads (sliced when read). */
  readonly raw: string;
  /** The length of `raw`. */
  readonly rawSize: number;
  /** Nothing in it is left for the shell to expand: no `$`, backquote, `$(…)` or glob outside single quotes. */
  literal: boolean;
  /** The shell may make several words of it, or none (Invocation.split). */
  splits: boolean;
}

/** A token that slices its source text only when it is read. */
class SourceToken implements Token {
  readonly text: string;
  readonly quoted: boolean;
  readonly lead: string;
  readonly subs: string[];
  readonly literal: boolean;
  readonly splits: boolean;
  readonly #src: string;
  readonly #from: number;
  readonly #to: number;
  constructor(
    text: string,
    quoted: boolean,
    lead: string,
    subs: string[],
    literal: boolean,
    splits: boolean,
    src: string,
    from: number,
    to: number,
  ) {
    this.text = text;
    this.quoted = quoted;
    this.lead = lead;
    this.subs = subs;
    this.literal = literal;
    this.splits = splits;
    this.#src = src;
    this.#from = from;
    this.#to = to;
  }
  get raw(): string {
    return this.#src.slice(this.#from, this.#to);
  }
  get rawSize(): number {
    return this.#to - this.#from;
  }
}

/** A simple command: its words, and the bodies of the heredocs that feed it. */
interface Segment {
  tokens: Token[];
  heredocs: string[];
  /** The bodies the shell expands (no part of the delimiter quoted): their `$(…)` and backquotes run. */
  expands: string[];
  /** Already in the lexer's list (a command waiting on a substitution is listed when it opens). */
  listed?: true;
}

interface Heredoc {
  delim: string;
  /** `<<-`: leading tabs are stripped from body lines and the delimiter line. */
  strip: boolean;
  /** No part of the delimiter word was quoted, so the body is expanded. */
  expands: boolean;
  owner: Segment;
}

const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'while',
  'until',
  'for',
  'in',
  'case',
  'esac',
  'select',
  'function',
  '!',
  '{',
  '}',
  'time',
]);
const LOOP_WORDS = new Set(['while', 'until', 'for', 'select']);
const POLL_WORDS = new Set(['while', 'until']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REDIRECT = /^\d*(>>?|<<?<?|>&|<&|&>>?)(.*)$/;
const MAX_DEPTH = 3;
/** `"$(` inside `"$(` past this many levels is not read: the lexer recurses once per level. */
const LEX_DEPTH = 64;

/**
 * Read the bodies of the pending heredocs from `p`, the start of the line after their operators, onto their
 * segments. A body ends at a line that is exactly its delimiter, as in bash (after leading tabs, for `<<-`),
 * or, inside `$(…)` (`inSub`), at the delimiter followed by the `)` that closes it (`EOF)`). Returns where
 * lexing resumes, and whether a body with text in it ran to the end unterminated.
 */
function heredocBodies(
  src: string,
  p: number,
  pending: readonly Heredoc[],
  inSub: boolean,
): { resume: number; unterminated: boolean } {
  let unterminated = false;
  for (const h of pending) {
    const start = p;
    let body: string | undefined;
    while (p < src.length) {
      const nl = src.indexOf('\n', p);
      const lineEnd = nl === -1 ? src.length : nl;
      const line = src.slice(p, lineEnd);
      const test = h.strip ? line.replace(/^\t+/, '') : line;
      if (test === h.delim) {
        body = src.slice(start, p);
        p = lineEnd + 1;
        break;
      }
      if (inSub && test.startsWith(h.delim) && test.slice(h.delim.length).startsWith(')')) {
        body = src.slice(start, p);
        p += line.length - test.length + h.delim.length;
        break;
      }
      p = lineEnd + 1;
    }
    if (body === undefined && start < src.length) unterminated = true;
    h.owner.heredocs.push(body ?? src.slice(start));
    if (h.expands) h.owner.expands.push(body ?? src.slice(start));
  }
  return { resume: Math.min(p, src.length), unterminated };
}

/**
 * Lexed source: its simple commands, whether any was piped, (nested) the index of the closing `)`, and
 * whether a heredoc could not be read as bash reads it (an unreadable delimiter word, or no end).
 */
interface Lexed {
  segs: Segment[];
  pipe: boolean;
  end: number;
  uncertain: boolean;
  /** Cut short: `"$(` nested past LEX_DEPTH. */
  deep: boolean;
}

/** An open `$(`, backquote or `(`; a substitution keeps the command it is part of until it closes. */
interface Level {
  kind: 'sub' | 'bq' | 'paren';
  /** In `$((…))` or `((…))`, this level or an outer one: `<<` is a shift there, not a heredoc. */
  arith: boolean;
  /** In a `$(…)` or backquote, this level or an outer one. */
  sub: boolean;
  /** Where the substitution starts (its `$` or backquote). */
  start: number;
  /** The enclosing command's state when the substitution opened. */
  outer?: {
    seg: Segment;
    cur: string;
    lead: string;
    subs: string[];
    quoted: boolean;
    inToken: boolean;
    tokStart: number;
  };
}

/** The index of the backquote closing the one at `j`, or src.length. */
function backquoteEnd(src: string, j: number): number {
  let k = j + 1;
  while (k < src.length && src[k] !== '`') k += src[k] === '\\' ? 2 : 1;
  return Math.min(k, src.length);
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/**
 * The body of a bash `$'…'` word from `start` (just past the opening quote) to its closing quote, decoded
 * as bash does. Like bash, it finds the word's end first (a backslash skips the next character; the first
 * other `'` closes it), then decodes that body: \a \b \e \E \f \n \r \t \v \\ \' \" \?, \NNN octal,
 * \xHH, \uHHHH, \UHHHHHHHH and \cX; any other backslash stays. `end` is the closing quote's index (or
 * src.length when there is none). `certain` is false when the result depends on the shell (a NUL, which
 * ends the word in bash, or a code point out of range), so the caller treats the word as one the shell
 * rewrites.
 */
export function ansiC(src: string, start: number): { text: string; end: number; certain: boolean } {
  let end = start;
  while (end < src.length && src[end] !== "'") end += src[end] === '\\' ? 2 : 1;
  end = Math.min(end, src.length);
  const body = src.slice(start, end);
  let text = '';
  let certain = true;
  let i = 0;
  const hex = (from: number, max: number): string => {
    let j = from;
    while (j < from + max && j < body.length && /[0-9A-Fa-f]/.test(body[j] as string)) j++;
    return body.slice(from, j);
  };
  while (i < body.length) {
    const c = body[i] as string;
    if (c !== '\\' || i + 1 >= body.length) {
      text += c;
      i++;
      continue;
    }
    const e = body[i + 1] as string;
    let code: number | undefined;
    let used = 2;
    if (Object.hasOwn(SIMPLE_ESCAPES, e)) {
      text += SIMPLE_ESCAPES[e];
      i += 2;
      continue;
    }
    if (/[0-7]/.test(e)) {
      let j = i + 1;
      while (j < i + 4 && j < body.length && /[0-7]/.test(body[j] as string)) j++;
      code = Number.parseInt(body.slice(i + 1, j), 8) & 0xff;
      used = j - i;
    } else if (e === 'x' || e === 'u' || e === 'U') {
      const digits = hex(i + 2, e === 'x' ? 2 : e === 'u' ? 4 : 8);
      if (digits !== '') {
        code = Number.parseInt(digits, 16);
        used = 2 + digits.length;
      }
    } else if (e === 'c' && i + 2 < body.length) {
      // \cX is control-X; \c? is DEL; \c\\ is control-backslash and takes both backslashes. A \c that
      // ends the body stays as written.
      const x = body[i + 2] as string;
      code = x === '?' ? 0x7f : x.toUpperCase().charCodeAt(0) & 0x1f;
      used = x === '\\' && body[i + 3] === '\\' ? 4 : 3;
    }
    if (code === undefined) {
      text += c + e;
      i += 2;
      continue;
    }
    if (code === 0 || code > 0x10ffff) certain = false;
    else text += String.fromCodePoint(code);
    i += used;
  }
  return { text, end, certain };
}

/**
 * A test for the `$` at `j`, inside double quotes: does it still expand to several words? `"$@"` does, and
 * so may any `${…}` that starts with `!` (indirection: `y='a[@]'; "${!y}"`) or holds an `@` before its
 * closing `}` (`"${@:1}"`, `"${a[@]}"`, `"${!prefix@}"`), whatever the name's length. `"$*"`, `"${a[*]}"`
 * and `"$x"` join into one. Over-matching is fine. The next `}` and `@` are cached, so every `${` in
 * `src` together costs one pass.
 */
function quotedSplitter(src: string): (j: number) => boolean {
  let close = -2;
  let at = -2;
  const next = (cached: number, ch: string, from: number): number => {
    if (cached === -1 || cached >= from) return cached;
    return src.indexOf(ch, from);
  };
  return (j) => {
    if (src[j + 1] === '@') return true;
    if (src[j + 1] !== '{') return false;
    if (src[j + 2] === '!') return true;
    close = next(close, '}', j + 2);
    at = next(at, '@', j + 2);
    return at !== -1 && (close === -1 || at < close);
  };
}

/**
 * Split into simple commands, noting pipes. Heredoc bodies are data on the command they feed, not commands.
 * An unquoted `$(…)` or backquote stays part of the word that holds it (`g$(:)h`), and the commands inside
 * it are listed after the command around it. `nested` lexes the inside of a `$(` from `start` and stops at
 * its unmatched `)`.
 */
function segments(
  src: string,
  start = 0,
  nested = false,
  level = 0,
  splitsInQuotes: (j: number) => boolean = quotedSplitter(src),
): Lexed {
  const segs: Segment[] = [];
  const open: Level[] = [];
  let seg: Segment = { tokens: [], heredocs: [], expands: [] };
  let cur = '';
  let lead = '';
  let subs: string[] = [];
  let quoted = false;
  let literal = true;
  let splits = false;
  let inToken = false;
  let pipe = false;
  /** The last bracket scan: from `scanFrom`, it reached `scanTo`, which closes a bracket when `scanHit`. */
  let scanFrom = -1;
  let scanTo = -1;
  let scanHit = false;
  /**
   * Does the unquoted `[` at `i` start a glob bracket expression: an unquoted `]` after it in the word, past a
   * leading `!`/`^` and a first `]` (which bash reads as a member)? `labels[]=x` and `labels[]="$X"` are not
   * one. A `$` (but `$'…'`) or backquote on the way counts as one (the word splits anyway). Scans are reused while `i`
   * moves forward within one, so every `[` of a word together costs one pass.
   */
  const bracketGlob = (i: number): boolean => {
    let j = i + 1;
    if (src[j] === '!' || src[j] === '^') j++;
    if (src[j] === ']') j++;
    if (j >= scanFrom && j <= scanTo) return scanHit;
    scanFrom = j;
    let k = j;
    for (;;) {
      const ch = src[k];
      if (ch === undefined || /[\s;|&()<>]/.test(ch)) {
        scanHit = false;
        break;
      }
      if (ch === '$' && src[k + 1] === "'") {
        k = ansiC(src, k + 2).end + 1;
        continue;
      }
      if (ch === ']' || ch === '$' || ch === '`') {
        scanHit = true;
        break;
      }
      if (ch === '\\') k += 2;
      else if (ch === "'") {
        const e = src.indexOf("'", k + 1);
        k = e === -1 ? src.length : e + 1;
      } else if (ch === '"') {
        k++;
        while (k < src.length && src[k] !== '"') k += src[k] === '\\' ? 2 : 1;
        k++;
      } else k++;
    }
    scanTo = Math.min(k, src.length);
    return scanHit;
  };
  let uncertain = false;
  let deep = false;
  let pending: Heredoc[] = [];
  let tokStart = start;
  let tokEnd = start;
  const quote = (): void => {
    if (!quoted) lead = cur;
    quoted = true;
    inToken = true;
  };
  const endToken = (): void => {
    if (inToken) {
      seg.tokens.push(new SourceToken(cur, quoted, quoted ? lead : cur, subs, literal, splits, src, tokStart, tokEnd));
    }
    cur = '';
    lead = '';
    subs = [];
    quoted = false;
    literal = true;
    splits = false;
    inToken = false;
  };
  const endSeg = (): void => {
    endToken();
    if (seg.tokens.length > 0 && seg.listed !== true) {
      segs.push(seg);
      seg.listed = true;
    }
    seg = { tokens: [], heredocs: [], expands: [] };
  };
  /** Open a substitution at `at`: the command around it waits, listed first, until it closes. */
  const openSub = (kind: 'sub' | 'bq', arith: boolean, at: number): void => {
    if (seg.listed !== true) {
      segs.push(seg);
      seg.listed = true;
    }
    const top = open.at(-1);
    const outer = { seg, cur, lead, subs, quoted, inToken, tokStart };
    open.push({ kind, arith: arith || top?.arith === true, sub: true, start: at, outer });
    seg = { tokens: [], heredocs: [], expands: [] };
    cur = '';
    lead = '';
    subs = [];
    quoted = false;
    literal = true;
    splits = false;
    inToken = false;
  };
  /** Close the substitution `level` at `at`: back in the word around it, which now holds its text. */
  const closeSub = (level: Level, at: number): void => {
    endSeg();
    const o = level.outer as NonNullable<Level['outer']>;
    seg = o.seg;
    // The word holds the substitution's text, shortened past 64 characters so deep nesting stays linear.
    const text =
      at + 1 - level.start > 64
        ? `${src.slice(level.start, level.start + 32)}…${src.slice(at - 30, at + 1)}`
        : src.slice(level.start, at + 1);
    cur = o.cur + text;
    lead = o.lead;
    subs = o.subs;
    quoted = o.quoted;
    tokStart = o.inToken ? o.tokStart : level.start;
    inToken = true;
    literal = false;
    // Unquoted, its output is split into words (and globbed).
    splits = true;
  };
  const lexed = (end: number): Lexed => ({ segs: segs.filter((x) => x.tokens.length > 0), pipe, end, uncertain, deep });
  for (let i = start; i < src.length; i++) {
    // The token's source runs from the char that started it to the one that ends it.
    if (inToken) tokEnd = i;
    else tokStart = i;
    const c = src[i] as string;
    const next = src[i + 1];
    if (c === '\\') {
      if (next === '\n') {
        i++;
        continue;
      }
      if (next !== undefined) {
        cur += next;
        inToken = true;
        i++;
      }
      continue;
    }
    if (c === '$' && next === "'") {
      // ANSI-C quoting: bash decodes it as it reads the word, so the word stays literal once decoded,
      // unless the decoding is uncertain.
      const q = ansiC(src, i + 2);
      quote();
      cur += q.text;
      if (!q.certain) literal = false;
      i = q.end;
      continue;
    }
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end === -1 ? src.length : end;
      quote();
      cur += src.slice(i + 1, stop);
      i = stop;
      continue;
    }
    if (c === '"') {
      quote();
      let j = i + 1;
      while (j < src.length && src[j] !== '"') {
        if (src[j] === '\\' && j + 1 < src.length) {
          // bash drops the backslash only before $ ` " \ and a newline; this scanner always does.
          if (!'$`"\\\n'.includes(src[j + 1] as string)) literal = false;
          cur += src[j + 1];
          j += 2;
          continue;
        }
        if (src[j] === '$' || src[j] === '`') literal = false;
        if (src[j] === '$' && splitsInQuotes(j)) splits = true;
        // "$(…)" and "`…`" run their script; its quotes and heredocs are its own.
        if (src[j] === '$' && src[j + 1] === '(' && src[j + 2] !== '(') {
          // One stack frame per level: past LEX_DEPTH, stop reading and say so (never a stack overflow).
          // The same splitter: positions only move forward, through the substitution and on past it.
          const inner = level < LEX_DEPTH ? segments(src, j + 2, true, level + 1, splitsInQuotes) : undefined;
          if (inner === undefined || inner.deep) {
            deep = true;
            return lexed(src.length);
          }
          const close = inner.end;
          subs.push(src.slice(j + 2, close));
          cur += src.slice(j, close + 1);
          j = close + 1;
          continue;
        }
        if (src[j] === '`') {
          const close = backquoteEnd(src, j);
          subs.push(src.slice(j + 1, close));
          cur += src.slice(j, close + 1);
          j = close + 1;
          continue;
        }
        cur += src[j];
        j++;
      }
      i = j;
      continue;
    }
    if (c === '#' && !inToken) {
      const nl = src.indexOf('\n', i);
      i = nl === -1 ? src.length : nl - 1;
      continue;
    }
    if (c === ' ' || c === '\t') {
      endToken();
      continue;
    }
    if (c === '<' && next === '<' && src[i + 2] !== '<' && open.at(-1)?.arith !== true) {
      const strip = src[i + 2] === '-';
      const h = heredocWord(src, i + (strip ? 3 : 2));
      if ('unreadable' in h) uncertain = true;
      else {
        if (inToken && !quoted && /^\d+$/.test(cur)) inToken = false; // `0<<EOF`: the fd isn't a word
        endToken();
        pending.push({ delim: h.delim, strip, expands: !h.quoted, owner: seg });
        i = h.end - 1;
        continue;
      }
    }
    if (c === '$' && next === '(') {
      openSub('sub', src[i + 2] === '(', i);
      i++;
      continue;
    }
    if (c === '`') {
      const top = open.at(-1);
      if (top?.kind === 'bq') closeSub(open.pop() as Level, i);
      else openSub('bq', false, i);
      continue;
    }
    if (c === '|') {
      if (next === '|') i++;
      else {
        pipe = true;
        if (next === '&') i++;
      }
      endSeg();
      continue;
    }
    if (c === '&' && next !== '>' && src[i - 1] !== '>' && src[i - 1] !== '<') {
      if (next === '&') i++;
      endSeg();
      continue;
    }
    if (c === '(') {
      const top = open.at(-1);
      open.push({ kind: 'paren', arith: next === '(' || top?.arith === true, sub: top?.sub === true, start: i });
      endSeg();
      continue;
    }
    if (c === ')') {
      const top = open.pop();
      if (top === undefined) {
        endSeg();
        if (nested) return lexed(i);
      } else if (top.kind === 'sub') closeSub(top, i);
      else {
        if (top.kind === 'bq') open.push(top);
        endSeg();
      }
      continue;
    }
    if (c === '\n' && pending.length > 0) {
      endSeg();
      const r = heredocBodies(src, i + 1, pending, nested || open.at(-1)?.sub === true);
      if (r.unterminated) uncertain = true;
      i = r.resume - 1;
      pending = [];
      continue;
    }
    if (c === ';' || c === '\n' || c === '\r') {
      endSeg();
      continue;
    }
    // Unquoted: parameter expansion and globs are the shell's to rewrite and split; a leading tilde, to rewrite.
    if (c === '$' || c === '*' || c === '?' || c === '[') {
      literal = false;
      if (!splits) splits = c !== '[' || bracketGlob(i);
    } else if (c === '~' && !inToken) literal = false;
    cur += c;
    inToken = true;
  }
  tokEnd = src.length;
  // An unclosed substitution: its text still belongs to the word around it.
  for (let level = open.pop(); level !== undefined; level = open.pop()) {
    if (level.kind !== 'paren') closeSub(level, src.length - 1);
    tokEnd = src.length;
  }
  endSeg();
  return lexed(src.length);
}

/** The scripts of the `$(…)` and backquote substitutions in a heredoc body the shell expands. */
function substitutions(body: string): string[] {
  const out: string[] = [];
  for (let j = 0; j < body.length; j++) {
    if (body[j] === '\\') j++;
    else if (body[j] === '$' && body[j + 1] === '(') {
      const close = segments(body, j + 2, true).end;
      out.push(body.slice(j + 2, close));
      j = close;
    } else if (body[j] === '`') {
      const close = backquoteEnd(body, j);
      out.push(body.slice(j + 1, close));
      j = close;
    }
  }
  return out;
}

const NONE: ReadonlySet<Token> = new Set();

const base = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

/** Brace expansion limits: words from one word, words from one scan (scripts included), and steps per scan. */
const BRACE_WORDS = 1024;
const BRACE_SCAN_WORDS = 16_384;
const BRACE_WORK = 4_000_000;

/** What is left of the current scan's brace allowance; each top-level scanShell renews it. */
let braceWords = BRACE_SCAN_WORDS;
let braceBudget: BraceBudget = { work: BRACE_WORK };

/** Lex one word of brace expansion output back into a token, quotes removed: none when empty, undefined when not one word. */
function relex(word: string): Token[] | undefined {
  // `<<` would lex as a heredoc, which bash only reads in the command as typed.
  if (word.includes('<<')) return undefined;
  // `#` starts a comment only where a word starts in the command as typed.
  const lexed = segments(word.startsWith('#') ? `\\${word}` : word);
  if (lexed.uncertain || lexed.segs.some((s) => s.heredocs.length > 0)) return undefined;
  // The word's own command comes first; any after it are the scripts of its substitutions.
  const tokens = lexed.segs[0]?.tokens ?? [];
  return tokens.length > 1 ? undefined : tokens;
}

/**
 * A word's source text with each `$'…'` outside other quotes replaced by the single-quoted text it decodes
 * to, as bash's parser does before any expansion: `$'a\\'{b,c}'` is all quoted, so no brace expands in
 * it. `$(…)` and backquotes are left as they are (brace expansion skips them). Undefined when a decoding
 * is uncertain (ansiC).
 */
function ansiQuoted(raw: string): string | undefined {
  let out = '';
  let from = 0;
  let double = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\') i++;
    else if (c === '"') double = !double;
    else if (c === "'" && !double) {
      const end = raw.indexOf("'", i + 1);
      i = end === -1 ? raw.length : end;
    } else if (c === '`') i = backquoteEnd(raw, i);
    else if (c === '$' && raw[i + 1] === '(') i = segments(raw, i + 2, true).end;
    else if (c === '$' && raw[i + 1] === "'" && !double) {
      const q = ansiC(raw, i + 2);
      if (!q.certain) return undefined;
      out += `${raw.slice(from, i)}'${q.text.replaceAll("'", "'\\''")}'`;
      i = q.end;
      from = i + 1;
    }
  }
  return from === 0 ? raw : out + raw.slice(from);
}

/**
 * A word after bash's brace expansion (src/hook/braces.ts): the word itself when nothing expands, else one
 * token per word bash makes of it (an empty one makes none). `sure` is false when the expansion was cut
 * short or not modeled; the tokens are then the first words, or the word as typed.
 */
function braced(t: Token): { tokens: Token[]; sure: boolean } {
  // Every `{` in the source is in the text too (a long substitution's middle aside, where none expands).
  if (!t.text.includes('{')) return { tokens: [t], sure: true };
  braceBudget.work -= t.rawSize;
  if (braceBudget.work < 0) return { tokens: [t], sure: false };
  // bash removes line continuations first; only trailing ones are modeled.
  const typed = t.raw.replace(/(?:\\\n)+$/, '');
  if (typed.includes('\\\n')) return { tokens: [t], sure: false };
  // `$'…'` is decoded first: bash brace-expands the quoted text it stands for.
  const raw = typed.includes("$'") ? ansiQuoted(typed) : typed;
  if (raw === undefined) return { tokens: [t], sure: false };
  const cap = Math.max(1, Math.min(BRACE_WORDS, braceWords));
  const r = braceExpand(raw, cap, braceBudget, (text, from) => segments(text, from, true).end);
  braceWords -= r.words.length;
  if (r.complete && r.words.length === 1 && r.words[0] === raw) return { tokens: [t], sure: true };
  let sure = r.complete;
  const tokens: Token[] = [];
  for (const w of r.words) {
    const lexed = relex(w);
    if (lexed === undefined) sure = false;
    else tokens.push(...lexed);
  }
  return { tokens: tokens.length === 0 && !sure ? [t] : tokens, sure };
}

/** Skip a wrapper's own flags (and the values of the ones listed), returning the index of the command. */
function skipFlags(words: Token[], i: number, valueFlags: ReadonlySet<string>): number {
  while (i < words.length) {
    const t = (words[i] as Token).text;
    if (t === '--') return i + 1;
    if (!t.startsWith('-') || t === '-') return i;
    i += valueFlags.has(t) ? 2 : 1;
  }
  return i;
}

const TIMEOUT_FLAGS = new Set(['-s', '--signal', '-k', '--kill-after']);
const WATCH_FLAGS = new Set(['-n', '--interval', '-d', '--differences']);
const ENV_FLAGS = new Set(['-u', '--unset', '-C', '--chdir']);
const NICE_FLAGS = new Set(['-n', '--adjustment']);
const STDBUF_FLAGS = new Set(['-i', '-o', '-e', '--input', '--output', '--error']);
const SUDO_FLAGS = new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-p']);
for (const f of ['--prompt', '-r', '--role', '-t', '--type', '-U', '--other-user', '-T', '--command-timeout'])
  SUDO_FLAGS.add(f);
const XARGS_FLAGS = new Set(['-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs']);
for (const f of ['--max-lines', '--delimiter', '--arg-file', '--max-chars', '--process-slot-var']) XARGS_FLAGS.add(f);
const PARALLEL_FLAGS = new Set(['-j', '--jobs', '-P', '--max-procs', '-S', '--sshlogin', '--sshloginfile']);
for (const f of [
  ...['--slf', '-a', '--arg-file', '-d', '--delimiter', '-E', '--colsep', '-C', '-n', '--max-args', '-N', '-L'],
  ...['--max-lines', '-s', '--max-chars', '--tmpdir', '--joblog', '--results', '--res', '--tagstring', '--timeout'],
  ...['--retries', '--delay', '--load', '--memfree', '--basefile', '--bf', '--return', '--workdir', '--wd', '--env'],
  ...['--halt', '--sshdelay', '--arg-sep', '--arg-file-sep', '--termseq', '--nice', '--shebang-wrap'],
])
  PARALLEL_FLAGS.add(f);
/** find's actions that run a command, up to `;` (or `{} +`). */
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
/** How many commands inside commands (find -exec find -exec …) the scanner follows. */
const MAX_INNER = 8;

/**
 * The indexes of a shell's command string: `bash -c 'cmd'`, `bash -lc 'cmd'`, `bash -euo pipefail -c 'cmd'`,
 * `bash -co pipefail 'cmd'`, `bash -c - 'cmd'`: the first operand after options that include `c`, where each
 * `o`/`O` in a cluster takes the next word. Empty when the shell runs a file or stdin. When a `c` is there but
 * the string can't be placed for certain (`bash script.sh -c x`, a `-c` after the operand), every operand is
 * returned, to be read as a script: over-reading is the safe side.
 */
function shellCommandIndexes(argv: readonly string[]): number[] {
  let c = false;
  let k = 1;
  for (; k < argv.length; k++) {
    const w = argv[k] as string;
    if (w === '--' || w === '-') {
      k++;
      break;
    }
    if (w === '--rcfile' || w === '--init-file') k++;
    else if (/^[-+][A-Za-z]+$/.test(w)) {
      if (w.startsWith('-') && w.includes('c')) c = true;
      for (const ch of w.slice(1)) if (ch === 'o' || ch === 'O') k++;
    } else if (!w.startsWith('--')) break;
  }
  if (c) return k < argv.length ? [k] : [];
  // No `c` among the options: a `-c` (or a cluster with one) later on still may be the shell's.
  if (!argv.some((w, j) => j > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(w))) return [];
  const all: number[] = [];
  for (let j = 1; j < argv.length; j++) if (!/^[-+]/.test(argv[j] as string)) all.push(j);
  return all;
}

/** Package runners: some of their forms run a command (npx x, npm exec, pnpm dlx, bun x), others a script. */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn', 'bun']);
/** Their flags that take a separate value, before and after the subcommand, per runner. */
const NPM_VALUE_FLAGS = new Set(['-p', '--package', '-w', '--workspace', '--prefix', '-C', '--userconfig']);
for (const f of ['--globalconfig', '--cache', '--registry', '--loglevel', '--omit', '--include', '--node-options'])
  NPM_VALUE_FLAGS.add(f);
for (const f of ['--script-shell', '--shell', '--before', '--tag']) NPM_VALUE_FLAGS.add(f);
const PNPM_VALUE_FLAGS = new Set(['--filter', '-F', '--filter-prod', '-C', '--dir', '--reporter', '--loglevel']);
for (const f of ['--workspace-concurrency', '--test-pattern', '--changed-files-ignore-pattern', '--store-dir'])
  PNPM_VALUE_FLAGS.add(f);
for (const f of ['--virtual-store-dir', '--package', '--resume-from']) PNPM_VALUE_FLAGS.add(f);
const RUNNER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: NPM_VALUE_FLAGS,
  npx: NPM_VALUE_FLAGS,
  pnpm: PNPM_VALUE_FLAGS,
  pnpx: PNPM_VALUE_FLAGS,
  yarn: new Set(['--cwd', '-p', '--package']),
  bun: new Set(['--cwd', '-c', '--config', '--env-file', '--preload', '-r', '--tsconfig-override']),
  bunx: new Set(['-p', '--package']),
};
/** The subcommands that run a command, per runner; the bare runners (npx, bunx, pnpx) run one directly. */
const RUNNER_EXEC: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(['exec', 'x']),
  pnpm: new Set(['exec', 'dlx']),
  yarn: new Set(['exec', 'dlx']),
  bun: new Set(['x', 'exec']),
};

/**
 * A package runner that runs a command: where the command starts (`npx bash -lc '…'`, `pnpm --filter app
 * exec gh …`), or the shell string it runs (`npx -c '…'`, `npm exec --call='…'`, `pnpm -c exec '…'`,
 * `pnpm exec --shell-mode …`, `bun exec '…'`). Undefined for its other forms (npm test, pnpm run build,
 * bun run x), which run a package script or test, not a command line from these words.
 */
function runnerCommand(words: Token[], i: number, b: string): { next: number } | { script: string } | undefined {
  let k = i + 1;
  let call: string | undefined;
  let shell = false;
  // pnpm and pnpx take -c for --shell-mode; npm and npx take it for --call. bun's -c is its config file.
  const shellFlag = b === 'pnpm' || b === 'pnpx' ? '-c' : '--shell-mode';
  const callFlag = b === 'npm' || b === 'npx' ? '-c' : '--call';
  const valueFlags = RUNNER_VALUE_FLAGS[b] ?? new Set();
  const flags = (): void => {
    while (k < words.length) {
      const t = (words[k] as Token).text;
      if (t === '--') {
        k++;
        return;
      }
      if (!t.startsWith('-') || t === '-') return;
      if (t === callFlag || t === '--call') {
        call = words[k + 1]?.text ?? '';
        k += 2;
      } else if (t.startsWith('--call=')) {
        call = t.slice('--call='.length);
        k++;
      } else if (t === shellFlag || t === '--shell-mode') {
        shell = true;
        k++;
      } else k += valueFlags.has(t) ? 2 : 1;
    }
  };
  flags();
  const subs = RUNNER_EXEC[b];
  if (subs !== undefined && call === undefined) {
    // A flag it doesn't know, or a form like `yarn workspace x exec` or `yarn workspaces foreach -A exec`:
    // run from the first exec or dlx (up to a `--`). Over-reading only affects runner command lines.
    let j = k;
    while (j < words.length && !subs.has((words[j] as Token).text) && (words[j] as Token).text !== '--') j++;
    const sub = words[j]?.text;
    if (sub === undefined || !subs.has(sub) || (j > k && sub !== 'exec' && sub !== 'dlx')) return undefined;
    if (b === 'bun' && sub === 'exec') shell = true;
    k = j + 1;
    flags();
  }
  // npm exec -c 'cmd' still reads any command after it, so both are scanned.
  if (call !== undefined) {
    const after = words.slice(k).map((t) => t.raw);
    return { script: after.length === 0 ? call : `${call} ; ${after.join(' ')}` };
  }
  // In shell mode the words are joined into one command line, as the runner does.
  const line = words.slice(k).map((t) => t.text);
  if (shell) return { script: line.join(' ') };
  return { next: k };
}

/**
 * env's flags from `i`: where its command starts, and the -S/--split-string text, which env splits into
 * words that go in front of the rest (`env -S 'gh pr merge' 1`).
 */
function envFlags(words: Token[], i: number): { next: number; split?: string } {
  while (i < words.length) {
    const t = (words[i] as Token).text;
    if (t === '--') return { next: i + 1 };
    if (!t.startsWith('-') || t === '-') return { next: i };
    if (t === '--split-string') return { next: i + 2, split: words[i + 1]?.text ?? '' };
    if (t.startsWith('--split-string=')) return { next: i + 1, split: t.slice('--split-string='.length) };
    const m = /^-[iv0]*S(.*)$/s.exec(t);
    if (m)
      return m[1] === '' ? { next: i + 2, split: words[i + 1]?.text ?? '' } : { next: i + 1, split: m[1] as string };
    i += ENV_FLAGS.has(t) ? 2 : 1;
  }
  return { next: i };
}

/** xargs's or parallel's flags from `i`: where its command starts, and its -I/-i/--replace string. */
function replaceFlags(
  words: Token[],
  i: number,
  valueFlags: ReadonlySet<string>,
): { next: number; replace: string | undefined } {
  let replace: string | undefined;
  while (i < words.length) {
    const t = (words[i] as Token).text;
    if (t === '--') return { next: i + 1, replace };
    if (!t.startsWith('-') || t === '-') break;
    const big = /^-[0prtx]*I(.*)$/s.exec(t);
    const small = /^-[0prtx]*i(.*)$/s.exec(t);
    if (big) {
      replace = big[1] === '' ? (words[i + 1]?.text ?? '') : big[1];
      i += big[1] === '' ? 2 : 1;
    } else if (small || t === '--replace') {
      replace = small?.[1] || '{}';
      i++;
    } else if (t.startsWith('--replace=')) {
      replace = t.slice('--replace='.length);
      i++;
    } else i += valueFlags.has(t) ? 2 : 1;
  }
  return { next: i, replace };
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** `bash`, `sh -s x`, `bash -e -o pipefail`: no script operand, so the shell runs its stdin. */
function runsStdin(argv: readonly string[]): boolean {
  for (let k = 1; k < argv.length; k++) {
    const w = argv[k] as string;
    if (w === '-s') return true;
    if (w === '-o' || w === '+o') k++;
    else if (!w.startsWith('-') && !w.startsWith('+')) return false;
  }
  return true;
}

export function scanShell(command: string, depth = 0): ShellScan {
  const out: ShellScan = {
    invocations: [],
    pipe: false,
    loop: false,
    sleep: false,
    timeout: false,
    perlAlarm: false,
    uncertain: false,
    deep: false,
  };
  if (depth > MAX_DEPTH) {
    // A script inside too many others (bash -c in $(…) in bash -c …): unread, so fail closed if it may name gh.
    out.deep = mayNameGh(command);
    return out;
  }
  if (depth === 0) {
    braceWords = BRACE_SCAN_WORDS;
    braceBudget = { work: BRACE_WORK };
  }
  /** Brace-expanded words, mapped to the word as typed. */
  const origin = new Map<Token, Token>();
  const { segs, pipe, uncertain, deep } = segments(command);
  out.pipe = pipe;
  out.uncertain = uncertain;
  out.deep = deep && mayNameGh(command);
  const merge = (inner: ShellScan): void => {
    out.invocations.push(...inner.invocations);
    out.pipe ||= inner.pipe;
    out.loop ||= inner.loop;
    out.sleep ||= inner.sleep;
    out.timeout ||= inner.timeout;
    out.perlAlarm ||= inner.perlAlarm;
    out.uncertain ||= inner.uncertain;
    out.deep ||= inner.deep;
  };
  /** Scan one simple command. Returns the words it rescanned as scripts, whose substitutions that covered. */
  const scanSegment = (seg: Segment): ReadonlySet<Token> => {
    const words: Token[] = [];
    /** Words from a brace expansion that was cut short. */
    let unsure: Set<Token> | undefined;
    let command = false;
    for (let k = 0; k < seg.tokens.length; k++) {
      const t = seg.tokens[k] as Token;
      const m = t.quoted ? null : REDIRECT.exec(t.text);
      if (!m) {
        // bash brace-expands every word from the command name on, not the keywords and assignments before it.
        if (!command && (ASSIGNMENT.test(t.lead) || (!t.quoted && KEYWORDS.has(t.text)))) {
          words.push(t);
          continue;
        }
        command = true;
        const e = braced(t);
        for (const w of e.tokens) {
          if (w !== t) origin.set(w, t);
          if (!e.sure) {
            unsure ??= new Set();
            unsure.add(w);
          }
          words.push(w);
        }
        continue;
      }
      if (m[2] === '') k++; // `> file`: the bare operator also takes the next word.
    }
    return scanWords(seg, words, unsure, [], undefined, 0);
  };
  /** Prefix the wrappers (and input) of the command whose script an inner scan read. */
  const mergeUnder = (inner: ShellScan, wrappers: readonly string[], fed: Fed | undefined): void => {
    for (const inv of inner.invocations) {
      inv.wrappers = [...wrappers, ...inv.wrappers];
      if (fed !== undefined) inv.fed ??= fed;
    }
    merge(inner);
  };
  /**
   * Scan the words of one command: strip its wrappers, then list it, or scan the script it runs. `outer`
   * and `fed` come from a command that runs this one with words of its own (find -exec, xargs, parallel).
   */
  const scanWords = (
    seg: Segment,
    all: Token[],
    unsure: ReadonlySet<Token> | undefined,
    outer: readonly string[],
    fedBy: Fed | undefined,
    inner: number,
  ): ReadonlySet<Token> => {
    let words = all;
    const wrappers = [...outer];
    let fed = fedBy;
    let i = 0;
    for (;;) {
      const w = words[i];
      if (!w) break;
      const t = w.text;
      if (!w.quoted && KEYWORDS.has(t)) {
        // `function g { gh "$@"; }`: the name is not a command; the body after it is.
        if (t === 'function') {
          i += 2;
          continue;
        }
        if (LOOP_WORDS.has(t)) {
          if (POLL_WORDS.has(t)) out.loop = true;
          // `for x in a b c`: no command in this segment.
          if (t === 'for' || t === 'select') {
            i = words.length;
            break;
          }
        }
        i++;
        continue;
      }
      if (ASSIGNMENT.test(w.lead)) {
        i++;
        continue;
      }
      const b = base(t);
      if (b === 'command' || b === 'exec' || b === 'nohup' || b === 'builtin') {
        wrappers.push(b);
        i = skipFlags(words, i + 1, new Set());
        continue;
      }
      if (b === 'sudo' || b === 'nice' || b === 'stdbuf') {
        wrappers.push(b);
        i = skipFlags(words, i + 1, b === 'sudo' ? SUDO_FLAGS : b === 'nice' ? NICE_FLAGS : STDBUF_FLAGS);
        continue;
      }
      if (b === 'env') {
        wrappers.push(b);
        const e = envFlags(words, i + 1);
        if (e.split !== undefined) {
          // env -S 'gh pr merge' 1: the string's words, then the rest, read as the command env runs.
          const script = [e.split, ...words.slice(e.next).map((t) => t.raw)].join(' ');
          mergeUnder(scanShell(script, depth + 1), wrappers, fed);
          return new Set(words.slice(i));
        }
        i = e.next;
        continue;
      }
      if (b === 'timeout' || b === 'gtimeout') {
        out.timeout = true;
        wrappers.push(b);
        i = skipFlags(words, i + 1, TIMEOUT_FLAGS) + 1; // + the duration
        continue;
      }
      if (b === 'watch') {
        out.loop = true;
        wrappers.push(b);
        i = skipFlags(words, i + 1, WATCH_FLAGS);
        continue;
      }
      if (b === 'xargs') {
        wrappers.push(b);
        const x = replaceFlags(words, i + 1, XARGS_FLAGS);
        // Without -I, xargs appends its input's words to the command; with it, they replace the string.
        fed = x.replace === undefined ? { append: true, holes: [] } : { append: false, holes: [x.replace] };
        i = x.next;
        continue;
      }
      if (RUNNERS.has(b)) {
        const r = runnerCommand(words, i, b);
        if (r === undefined) break;
        wrappers.push(b);
        if ('script' in r) {
          mergeUnder(scanShell(r.script, depth + 1), wrappers, fed);
          return new Set(words.slice(i));
        }
        i = r.next;
        continue;
      }
      if (b === 'parallel') {
        wrappers.push(b);
        const p = replaceFlags(words, i + 1, PARALLEL_FLAGS);
        // The command runs up to the first ::: (or ::::); the arguments after it fill the command in.
        const stop = words.findIndex((w, k) => k >= p.next && /^::::?\+?$/.test(w.text));
        const args = stop === -1 ? [] : words.slice(stop + 1);
        if (stop !== -1) words = words.slice(0, stop);
        const holes = p.replace === undefined ? ['{'] : ['{', p.replace];
        if (p.next >= words.length) {
          // No command: each argument is one (parallel ::: 'gh pr merge 1').
          for (const a of args) if (!/^::::?\+?$/.test(a.text)) mergeUnder(scanShell(a.text, depth + 1), wrappers, fed);
          return new Set(args);
        }
        // parallel appends the arguments unless the command has a replacement string ({}, {.}, {1}, …).
        const append = !words.slice(p.next).some((w) => holes.some((h) => w.text.includes(h)));
        fed = { append, holes };
        i = p.next;
        continue;
      }
      if (b === 'perl') {
        const e = words.findIndex((x, k) => k > i && (x.text === '-e' || x.text === '-E'));
        const script = e === -1 ? undefined : words[e + 1];
        if (script && /\balarm\b/.test(script.text)) {
          out.perlAlarm = true;
          wrappers.push('perl');
          i = e + 2;
          while (/^\d+$/.test(words[i]?.text ?? '')) i++; // perl -e 'alarm shift; exec @ARGV' 600 cmd
          continue;
        }
      }
      break;
    }
    const rest = words.slice(i);
    /** The words as typed, once each. */
    const typed = (ts: Token[]): string[] => [...new Set(ts.map((t) => origin.get(t) ?? t))].map((t) => t.raw);
    if (unsure !== undefined) {
      // A brace expansion cut short where it can decide what runs (the words up to the command, a gh call, a
      // script): fail closed. Elsewhere (echo {1..5000}) it changes nothing the hook reads.
      const b = base(rest[0]?.text ?? '');
      const head = words.slice(0, i + 1).some((w) => unsure?.has(w));
      if (head || b === 'gh' || b === 'eval' || SHELLS.has(b) || (wrappers.length > 0 && rest.length === 1)) {
        const inv: Invocation = { argv: rest.map((t) => t.text), wrappers, typed: typed(words), uncertain: true };
        if (fed !== undefined) inv.fed = fed;
        out.invocations.push(inv);
        return NONE;
      }
    }
    // One quoted argument left (watch 'gh pr checks 1', parallel 'gh pr view {}'): rescan it as a script.
    if (rest.length === 1 && (rest[0] as Token).quoted && wrappers.length > 0) {
      mergeUnder(scanShell((rest[0] as Token).text, depth + 1), wrappers, fed);
      return new Set(rest);
    }
    const argv = rest.map((t) => t.text);
    const head = argv[0];
    if (head === undefined) return NONE;
    const b = base(head);
    if (b === 'sleep') out.sleep = true;
    if (b === 'timeout' || b === 'gtimeout') out.timeout = true;
    const commands = SHELLS.has(b) ? shellCommandIndexes(argv) : [];
    if (commands.length > 0) {
      const scripts = commands.map((k) => rest[k] as Token);
      for (const script of scripts) merge(scanShell(script.text, depth + 1));
      return new Set(scripts);
    }
    // `bash <<'EOF'` runs its heredoc; any other command (cat > x.sh <<'EOF') only reads it as data.
    if (SHELLS.has(b) && seg.heredocs.length > 0 && runsStdin(argv)) {
      for (const body of seg.heredocs) merge(scanShell(body, depth + 1));
      return NONE;
    }
    if (b === 'eval') {
      merge(scanShell(argv.slice(1).join(' '), depth + 1));
      return new Set(rest);
    }
    const inv: Invocation = { argv, wrappers };
    if (origin.size > 0 && rest.some((t) => origin.has(t))) inv.typed = typed(rest);
    const expanded = rest.filter((t) => !t.literal).map((t) => t.text);
    if (expanded.length > 0) inv.expanded = expanded;
    // A word brace expansion made splits too: the hook reads the words bash passes, but not as typed.
    const split = rest.filter((t) => t.splits || origin.has(t)).map((t) => t.text);
    if (split.length > 0) inv.split = split;
    if (fed !== undefined) inv.fed = fed;
    out.invocations.push(inv);
    let covered = NONE;
    if (b === 'find') {
      // find … -exec cmd … ; (or {} +): each action's command runs, with `{}` standing for a path.
      const scanned = new Set<Token>();
      for (let k = 1; k < rest.length; k++) {
        if (!FIND_EXEC.has(argv[k] as string)) continue;
        let end = k + 1;
        while (end < rest.length && argv[end] !== ';' && !(argv[end] === '+' && argv[end - 1] === '{}')) end++;
        const action = rest.slice(k + 1, end);
        if (inner >= MAX_INNER) out.deep ||= action.some((t) => mayNameGh(t.raw));
        else {
          const sub = scanWords(
            seg,
            action,
            unsure,
            [...wrappers, 'find'],
            { append: false, holes: ['{}'] },
            inner + 1,
          );
          for (const t of sub) scanned.add(t);
        }
        k = end;
      }
      covered = scanned;
    }
    return covered;
  };
  for (const seg of segs) {
    const covered = scanSegment(seg);
    const scripted = covered.size === 0 ? covered : new Set([...covered].map((t) => origin.get(t) ?? t));
    // "$(…)" inside double quotes: listed after the command whose word holds it, in source order.
    for (const t of seg.tokens) if (!scripted.has(t)) for (const sub of t.subs) merge(scanShell(sub, depth + 1));
    // A heredoc body with an unquoted delimiter is expanded first: its $(…) and backquotes run.
    for (const body of seg.expands) for (const sub of substitutions(body)) merge(scanShell(sub, depth + 1));
  }
  return out;
}

/** `gh …` (or a path ending in /gh). */
export function isGh(inv: Invocation): boolean {
  return inv.argv[0] !== undefined && base(inv.argv[0]) === 'gh';
}

/** `ghx …` (or a path ending in /ghx). */
export function isGhx(inv: Invocation): boolean {
  return inv.argv[0] !== undefined && base(inv.argv[0]) === 'ghx';
}

/** `ghx ci wait …` */
export function isCiWait(inv: Invocation): boolean {
  return isGhx(inv) && inv.argv[1] === 'ci' && inv.argv[2] === 'wait';
}

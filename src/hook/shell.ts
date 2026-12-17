// A small, forgiving shell scanner (03 M12.2, M12.4): finds the simple commands inside a Bash or
// Monitor command string, so the PreToolUse hook and the acceptance scorer agree on what counts as a
// gh call, a pipe, a sleep or a loop. It is not a shell parser: it splits on operators outside quotes,
// strips env assignments and common wrappers (timeout, watch, env, nohup, perl alarm, xargs), and
// rescans `bash -c '…'` and `eval '…'` scripts and `"$(…)"` inside double quotes. Heredoc bodies are data
// (`cat > x.sh <<'EOF'`) unless a shell reads them as its script (`bash <<'EOF'`). Anything it can't
// follow (`cat <<'EOF' | bash`) is simply not matched.

export interface Invocation {
  /** The command words with quotes removed: ['gh', 'pr', 'checks', '3266']. */
  argv: string[];
  /** Wrappers stripped in front of it: ['timeout'], ['watch']. */
  wrappers: string[];
  /**
   * The words (as in argv) the shell would still expand or rewrite: a `$` or backquote outside single
   * quotes, a `\` inside double quotes that bash keeps, or an unquoted glob, brace or tilde character.
   * Their argv text is not what the program receives. Absent when there are none.
   */
  expanded?: string[];
  /**
   * The words (as in argv) the shell may split into several, or into none: an unquoted `$` expansion, an
   * unquoted glob (`*`, `?`, `[`), a brace expansion (`{a,b}`, `{1..3}`), or `"$@"` and a `"${…}"` that
   * starts with `!` or holds an `@` (`"${a[@]}"`, `"${!y}"`), which may split even in double quotes. `X='o --input b.json'` makes `-F owner=$X` three
   * words. Absent when there are none; a subset of `expanded`. An `xargs` wrapper (in `wrappers`) adds
   * words from stdin that no word here shows.
   */
  split?: string[];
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
}

interface Token {
  text: string;
  quoted: boolean;
  /** The text before the first quote: `X=` in `X="$(…)"`, so a quoted assignment is still an assignment. */
  lead: string;
  /** Scripts of the `$(…)` and backquote substitutions inside its double quotes, which the shell runs. */
  subs: string[];
  /** The text is what the program receives: nothing in it is left for the shell to expand (Invocation.expanded). */
  literal: boolean;
  /** The shell may make several words of it, or none (Invocation.split). */
  splits: boolean;
}

/** A simple command: its words, and the bodies of the heredocs that feed it. */
interface Segment {
  tokens: Token[];
  heredocs: string[];
}

interface Heredoc {
  delim: string;
  /** `<<-`: leading tabs are stripped from body lines and the delimiter line. */
  strip: boolean;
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

/** The delimiter after a `<<` at `k`, or undefined when it doesn't look like one (`$((1<<2))`). */
function heredocOperator(src: string, k: number): { delim: string; strip: boolean; end: number } | undefined {
  let strip = false;
  if (src[k] === '-') {
    strip = true;
    k++;
  }
  while (src[k] === ' ' || src[k] === '\t') k++;
  let delim = '';
  while (k < src.length && !/[\s;&|()<>]/.test(src[k] as string)) {
    const c = src[k] as string;
    if (c === "'" || c === '"') {
      const e = src.indexOf(c, k + 1);
      if (e === -1) return undefined;
      delim += src.slice(k + 1, e);
      k = e + 1;
      continue;
    }
    if (c === '\\') {
      delim += src[k + 1] ?? '';
      k += 2;
      continue;
    }
    delim += c;
    k++;
  }
  return /^[A-Za-z_][\w.-]*$/.test(delim) ? { delim, strip, end: k } : undefined;
}

/**
 * Read the bodies of the pending heredocs from `p`, the start of the line after their operators, onto their
 * segments. Returns where lexing resumes: after each delimiter line, or at a `)` right after the last
 * delimiter (`EOF)` closing a `$(cat <<EOF …`).
 */
function heredocBodies(src: string, p: number, pending: readonly Heredoc[]): number {
  for (const h of pending) {
    const start = p;
    let body: string | undefined;
    while (p < src.length) {
      const nl = src.indexOf('\n', p);
      const lineEnd = nl === -1 ? src.length : nl;
      const line = src.slice(p, lineEnd);
      const test = h.strip ? line.replace(/^\t+/, '') : line;
      if (test.trimEnd() === h.delim) {
        body = src.slice(start, p);
        p = lineEnd + 1;
        break;
      }
      if (test.startsWith(h.delim) && test.slice(h.delim.length).startsWith(')')) {
        body = src.slice(start, p);
        p += line.length - test.length + h.delim.length;
        break;
      }
      p = lineEnd + 1;
    }
    h.owner.heredocs.push(body ?? src.slice(start));
  }
  return Math.min(p, src.length);
}

/** Lexed source: its simple commands, whether any was piped, and (nested) the index of the closing `)`. */
interface Lexed {
  segs: Segment[];
  pipe: boolean;
  end: number;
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

/** A `{` with a later `,` or `..` and then a `}`: a possible brace expansion. Linear. */
function bracesSplit(word: string): boolean {
  const open = word.indexOf('{');
  const close = word.lastIndexOf('}');
  if (open === -1 || close <= open) return false;
  const inner = word.slice(open + 1, close);
  return inner.includes(',') || inner.includes('..');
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
 * `nested` lexes the inside of a `$(` from `start` and stops at its unmatched `)`.
 */
function segments(
  src: string,
  start = 0,
  nested = false,
  splitsInQuotes: (j: number) => boolean = quotedSplitter(src),
): Lexed {
  const segs: Segment[] = [];
  let seg: Segment = { tokens: [], heredocs: [] };
  let cur = '';
  let lead = '';
  let subs: string[] = [];
  let quoted = false;
  let literal = true;
  let splits = false;
  let brace = false;
  let inToken = false;
  let pipe = false;
  let depth = 0;
  let pending: Heredoc[] = [];
  const quote = (): void => {
    if (!quoted) lead = cur;
    quoted = true;
    inToken = true;
  };
  const endToken = (): void => {
    if (inToken) {
      // Brace expansion needs a comma or `..` inside (nested or not); gh's own {owner} and {repo} are left alone.
      const braces = brace && bracesSplit(cur);
      seg.tokens.push({ text: cur, quoted, lead: quoted ? lead : cur, subs, literal, splits: splits || braces });
    }
    cur = '';
    lead = '';
    subs = [];
    quoted = false;
    literal = true;
    splits = false;
    brace = false;
    inToken = false;
  };
  const endSeg = (): void => {
    endToken();
    if (seg.tokens.length > 0) segs.push(seg);
    seg = { tokens: [], heredocs: [] };
  };
  for (let i = start; i < src.length; i++) {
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
      // ANSI-C quoting: static, so the word stays literal once decoded, unless the decoding is uncertain.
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
          // The same splitter: positions only move forward, through the substitution and on past it.
          const close = segments(src, j + 2, true, splitsInQuotes).end;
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
    if (c === '<' && next === '<' && src[i + 2] !== '<') {
      const h = heredocOperator(src, i + 2);
      if (h) {
        if (inToken && !quoted && /^\d+$/.test(cur)) inToken = false; // `0<<EOF`: the fd isn't a word
        endToken();
        pending.push({ delim: h.delim, strip: h.strip, owner: seg });
        i = h.end - 1;
        continue;
      }
    }
    if (c === '$' && next === '(') {
      endSeg();
      if (nested) depth++;
      i++;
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
    if (nested && c === '(') depth++;
    if (nested && c === ')') {
      if (depth === 0) {
        endSeg();
        return { segs, pipe, end: i };
      }
      depth--;
    }
    // Unquoted: parameter expansion, globs, braces and a leading tilde are the shell's to rewrite.
    if (c === '$' || c === '*' || c === '?' || c === '[' || c === '{' || c === '}' || (c === '~' && !inToken)) {
      literal = false;
      if (c === '{' || c === '}') brace = true;
      else if (c !== '~') splits = true;
    }
    if (c === '\n' && pending.length > 0) {
      endSeg();
      i = heredocBodies(src, i + 1, pending) - 1;
      pending = [];
      continue;
    }
    if (c === ';' || c === '\n' || c === '\r' || c === '(' || c === ')' || c === '`') {
      endSeg();
      continue;
    }
    cur += c;
    inToken = true;
  }
  endSeg();
  return { segs, pipe, end: src.length };
}

const base = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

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
const ENV_FLAGS = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']);
const XARGS_FLAGS = new Set(['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a']);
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
  };
  if (depth > MAX_DEPTH) return out;
  const { segs, pipe } = segments(command);
  out.pipe = pipe;
  const merge = (inner: ShellScan): void => {
    out.invocations.push(...inner.invocations);
    out.pipe ||= inner.pipe;
    out.loop ||= inner.loop;
    out.sleep ||= inner.sleep;
    out.timeout ||= inner.timeout;
    out.perlAlarm ||= inner.perlAlarm;
  };
  /** Scan one simple command. Returns the words it rescanned as scripts, whose substitutions that covered. */
  const scanSegment = (seg: Segment): ReadonlySet<Token> => {
    const words: Token[] = [];
    for (let k = 0; k < seg.tokens.length; k++) {
      const t = seg.tokens[k] as Token;
      const m = t.quoted ? null : REDIRECT.exec(t.text);
      if (!m) {
        words.push(t);
        continue;
      }
      if (m[2] === '') k++; // `> file`: the bare operator also takes the next word.
    }
    const wrappers: string[] = [];
    let i = 0;
    for (;;) {
      const w = words[i];
      if (!w) break;
      const t = w.text;
      if (!w.quoted && KEYWORDS.has(t)) {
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
      if (b === 'command' || b === 'exec' || b === 'nohup' || b === 'builtin' || b === 'sudo' || b === 'nice') {
        wrappers.push(b);
        i = skipFlags(words, i + 1, new Set());
        continue;
      }
      if (b === 'env') {
        wrappers.push(b);
        i = skipFlags(words, i + 1, ENV_FLAGS);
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
        i = skipFlags(words, i + 1, XARGS_FLAGS);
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
    // One quoted argument left (watch 'gh pr checks 1', xargs sh -c '…'): rescan it as a script.
    if (rest.length === 1 && (rest[0] as Token).quoted && wrappers.length > 0) {
      merge(scanShell((rest[0] as Token).text, depth + 1));
      return new Set(rest);
    }
    const argv = rest.map((t) => t.text);
    const expanded = rest.filter((t) => !t.literal).map((t) => t.text);
    const split = rest.filter((t) => t.splits).map((t) => t.text);
    const head = argv[0];
    if (head === undefined) return new Set();
    const b = base(head);
    if (b === 'sleep') out.sleep = true;
    if (b === 'timeout' || b === 'gtimeout') out.timeout = true;
    if (SHELLS.has(b) && argv.includes('-c')) {
      const script = rest[argv.indexOf('-c') + 1];
      if (script !== undefined) merge(scanShell(script.text, depth + 1));
      return new Set(script ? [script] : []);
    }
    // `bash <<'EOF'` runs its heredoc; any other command (cat > x.sh <<'EOF') only reads it as data.
    if (SHELLS.has(b) && seg.heredocs.length > 0 && runsStdin(argv)) {
      for (const body of seg.heredocs) merge(scanShell(body, depth + 1));
      return new Set();
    }
    if (b === 'eval') {
      merge(scanShell(argv.slice(1).join(' '), depth + 1));
      return new Set(rest);
    }
    out.invocations.push({
      argv,
      wrappers,
      ...(expanded.length > 0 ? { expanded } : {}),
      ...(split.length > 0 ? { split } : {}),
    });
    return new Set();
  };
  for (const seg of segs) {
    const scripted = scanSegment(seg);
    // "$(…)" inside double quotes: listed after the command whose word holds it, in source order.
    for (const t of seg.tokens) if (!scripted.has(t)) for (const sub of t.subs) merge(scanShell(sub, depth + 1));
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

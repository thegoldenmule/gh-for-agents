// Bash brace expansion, for the PreToolUse hook's shell scanner (src/hook/shell.ts): bash turns
// `gh {pr,merge,1} --squash` into `gh pr merge 1 --squash` before gh runs, so the hook has to judge the
// words bash passes, not the word as typed. A port of bash 5.2's braces.c (brace_expand, brace_gobbler,
// expand_amble, expand_seqterm, mkseq). Like bash, it works on a word's source text, quotes and backslashes
// included, and returns source text for each word; the scanner then removes the quotes.
//
// It is bounded. Past a cap on words, or a budget on steps (shared by every word of one scan), it stops and
// reports the expansion as incomplete; so does an odd case it does not model (a letter range through `\` or
// a backquote, numbers past 32 bits). The caller then fails closed. It never throws.

export interface BraceBudget {
  /** Steps left for this scan: characters looked at or copied. */
  work: number;
}

export interface BraceResult {
  /** Source text of each word, in bash's order: all of them, or only the first ones when not `complete`. */
  words: string[];
  /** False when a limit was hit or the case is not modeled: `words` may then differ from what bash passes. */
  complete: boolean;
}

/** Ends an expansion that ran past a limit. */
class Stop extends Error {}

interface State {
  budget: BraceBudget;
  /** At most this many words. */
  cap: number;
  complete: boolean;
  depth: number;
  /** The index of the `)` closing a `$(` whose script starts at `from` (the scanner's own lexer). */
  parenEnd: (text: string, from: number) => number;
}

/** Nesting deeper than this (`{a,{b,{c,…}}}`, or many groups in one word) is not followed. */
const MAX_DEPTH = 64;
/** The largest number a sequence may name; bash's own limits and int truncation lie beyond it. */
const MAX_TERM = 2n ** 31n - 1n;

function step(s: State, n = 1): void {
  s.budget.work -= n;
  if (s.budget.work < 0) throw new Stop();
}

/** bash's brace_whitespace: a space, tab or newline, or the end of the text. */
const blank = (c: string | undefined): boolean => c === undefined || c === ' ' || c === '\t' || c === '\n';

/**
 * bash's brace_gobbler: from `start`, the index of the first `satisfy` at brace level 0 outside quotes,
 * escapes, `${…}` and `$(…)`. A `}` counts only after a `,` or a `..` at level 0, and a `{` standing alone
 * (`{}` at the start, or a `{` between blanks) is not an opening brace. `found` is false at the end of text.
 */
function gobble(text: string, start: number, satisfy: '{' | '}' | ',', s: State): { found: boolean; i: number } {
  let level = 0;
  let quoted = '';
  let passNext = false;
  let commas = satisfy === '}' ? 0 : 1;
  let i = start;
  while (i < text.length) {
    step(s);
    const c = text[i] as string;
    if (passNext) {
      passNext = false;
      i++;
      continue;
    }
    if (c === '\\' && (quoted === '' || quoted === '"' || quoted === '`')) {
      passNext = true;
      i++;
      continue;
    }
    // `${…}` is a parameter expansion, not a brace expansion.
    if (c === '$' && text[i + 1] === '{' && quoted !== "'") {
      passNext = true;
      i++;
      if (quoted === '') level++;
      continue;
    }
    if (quoted !== '') {
      if (c === quoted) quoted = '';
      else if (quoted === '"' && c === '$' && text[i + 1] === '(') {
        i = skipSubstitution(text, i, s);
        continue;
      }
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quoted = c;
      i++;
      continue;
    }
    if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(') {
      i = skipSubstitution(text, i, s);
      continue;
    }
    if (c === satisfy && level === 0 && commas > 0) {
      if (c === '{' && (i === 0 || blank(text[i - 1])) && (blank(text[i + 1]) || text[i + 1] === '}')) {
        i++;
        continue;
      }
      return { found: true, i };
    }
    if (c === '{') level++;
    else if (c === '}' && level > 0) level--;
    else if (satisfy === '}' && level === 0 && (c === ',' || (text.startsWith('..', i) && text[i + 2] !== '}')))
      commas++;
    i++;
  }
  return { found: false, i };
}

/** The index after the `)` closing the `$(`, `<(` or `>(` at `i`. */
function skipSubstitution(text: string, i: number, s: State): number {
  const end = s.parenEnd(text, i + 2);
  step(s, end - i + 32);
  return end + 1;
}

/** Every a+b, in bash's order, up to the cap. */
function product(as: readonly string[], bs: readonly string[], s: State): string[] {
  const out: string[] = [];
  for (const a of as) {
    for (const b of bs) {
      if (out.length >= s.cap) {
        s.complete = false;
        return out;
      }
      step(s, a.length + b.length + 1);
      out.push(a + b);
    }
  }
  return out;
}

/** bash's brace_expand. */
function expand(text: string, s: State): string[] {
  if (++s.depth > MAX_DEPTH) throw new Stop();
  try {
    // The preamble ends at the first `{` that has a matching `}`.
    let i = 0;
    let found = false;
    for (;;) {
      const open = gobble(text, i, '{', s);
      i = open.i;
      if (!open.found) break;
      if (gobble(text, i + 1, '}', s).found) {
        found = true;
        break;
      }
      i++;
    }
    if (!found) return [text];
    const preamble = text.slice(0, i);
    const start = i + 1;
    i = gobble(text, start, '}', s).i;
    const amble = text.slice(start, i);
    let tack: string[];
    if (hasComma(amble)) tack = expandAmble(amble, s);
    else {
      const seq = sequence(amble, s);
      if (seq !== undefined) tack = seq;
      else if (i + 1 < text.length) tack = [text.slice(start - 1, i + 1)];
      else return [text];
    }
    const post = text.slice(i + 1);
    step(s, post.length);
    const head = product([preamble], tack, s);
    return post === '' ? head : product(head, expand(post, s), s);
  } finally {
    s.depth--;
  }
}

/** Is there a `,` in the amble that no backslash escapes? (bash checks this before splitting, quotes or not.) */
function hasComma(amble: string): boolean {
  for (let j = 0; j < amble.length; j++) {
    if (amble[j] === '\\') j++;
    else if (amble[j] === ',') return true;
  }
  return false;
}

/** bash's expand_amble: each top-level comma-separated part, expanded, one after another. */
function expandAmble(amble: string, s: State): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  for (;;) {
    const r = gobble(amble, i, ',', s);
    i = r.i;
    for (const w of expand(amble.slice(start, i), s)) {
      if (out.length >= s.cap) {
        s.complete = false;
        return out;
      }
      out.push(w);
    }
    if (!r.found) return out;
    start = ++i;
  }
}

const INT_PREFIX = /^[+-]?\d+/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const inInt64 = (n: bigint): boolean => n >= INT64_MIN && n <= INT64_MAX;
const LETTER = /^[A-Za-z]$/;

/**
 * bash's expand_seqterm and mkseq: `a..b` or `a..b..step` over integers (zero-padded when either end has a
 * leading 0) or single letters. Undefined when it is not a valid sequence, which bash leaves as typed.
 */
function sequence(amble: string, s: State): string[] | undefined {
  const t = amble.indexOf('..');
  if (t === -1) return undefined;
  const lhs = amble.slice(0, t);
  const rhs = amble.slice(t + 2);
  if (lhs === '' || rhs === '') return undefined;

  let lhsType: 'int' | 'char' | 'bad' = 'bad';
  let lhsValue = 0n;
  if (/^[+-]?\d+$/.test(lhs)) {
    lhsValue = BigInt(lhs);
    lhsType = inInt64(lhsValue) ? 'int' : 'bad';
  } else if (LETTER.test(lhs)) lhsType = 'char';

  let rhsType: 'int' | 'char' | 'bad';
  let rhsValue = 0n;
  let rest: string;
  let rhsLength: number;
  const digits = INT_PREFIX.exec(rhs);
  if (/^\d|^[+-]\d/.test(rhs) && digits) {
    rhsValue = BigInt(digits[0]);
    rest = rhs.slice(digits[0].length);
    rhsLength = digits[0].length;
    rhsType = inInt64(rhsValue) && (rest === '' || rest[0] === '.') ? 'int' : 'bad';
  } else if (/^[A-Za-z]/.test(rhs) && (rhs.length === 1 || rhs[1] === '.')) {
    rhsType = 'char';
    rest = rhs.slice(1);
    rhsLength = 1;
  } else return undefined;

  let incr = 1n;
  if (rhsType !== 'bad' && rest !== '') {
    const m = rest.startsWith('..') ? /^[+-]?\d+$/.exec(rest.slice(2)) : null;
    if (m === null) rhsType = 'bad';
    else {
      incr = BigInt(m[0]);
      if (!inInt64(incr)) rhsType = 'bad';
    }
  }
  if (lhsType === 'bad' || rhsType === 'bad' || lhsType !== rhsType) return undefined;

  let start: bigint;
  let end: bigint;
  let width = 0;
  let pad = false;
  if (lhsType === 'char') {
    start = BigInt(lhs.charCodeAt(0));
    end = BigInt(rhs.charCodeAt(0));
  } else {
    start = lhsValue;
    end = rhsValue;
    const lhsLength = lhs.length;
    if ((lhsLength > 1 && lhs[0] === '0') || (lhsLength > 2 && lhs.startsWith('-0'))) {
      width = lhsLength;
      pad = true;
    }
    if (((rhsLength > 1 && rhs[0] === '0') || (rhsLength > 2 && rhs.startsWith('-0'))) && width < rhsLength) {
      width = rhsLength;
      pad = true;
    }
    if (pad) width = Math.max(width, lhsLength, rhsLength);
  }
  const abs = (n: bigint): bigint => (n < 0n ? -n : n);
  // Past 32 bits bash's limits and its int conversions decide; not modeled.
  if (abs(start) > MAX_TERM || abs(end) > MAX_TERM || abs(incr) > MAX_TERM) {
    s.complete = false;
    return undefined;
  }
  if (incr === 0n) incr = 1n;
  if (start > end && incr > 0n) incr = -incr;
  else if (start < end && incr < 0n) incr = -incr;

  const out: string[] = [];
  for (let n = start; incr > 0n ? n <= end : n >= end; n += incr) {
    if (out.length >= s.cap) {
      s.complete = false;
      break;
    }
    step(s, width + 12);
    if (lhsType === 'char') {
      const ch = String.fromCharCode(Number(n));
      // A range through `\` or a backquote (`{Z..a}`): bash's quote removal then treats them specially.
      if (ch === '\\' || ch === '`') s.complete = false;
      out.push(ch);
    } else if (pad) {
      const digits = abs(n).toString();
      out.push(n < 0n ? `-${digits.padStart(width - 1, '0')}` : digits.padStart(width, '0'));
    } else out.push(n.toString());
  }
  return out;
}

/**
 * The words bash's brace expansion makes of one word, given as source text (quotes and backslashes
 * included). `cap` limits the words; `budget` is shared by every word of one scan. Never throws.
 */
export function braceExpand(
  text: string,
  cap: number,
  budget: BraceBudget,
  parenEnd: (text: string, from: number) => number,
): BraceResult {
  if (!text.includes('{')) return { words: [text], complete: true };
  const s: State = { budget, cap: Math.max(0, cap), complete: true, depth: 0, parenEnd };
  try {
    const words = expand(text, s);
    return { words, complete: s.complete };
  } catch {
    return { words: [], complete: false };
  }
}

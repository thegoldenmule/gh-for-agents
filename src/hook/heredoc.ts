// The delimiter word of a heredoc (`<<EOF`, `<<-'E F'`), read as bash reads it, for the hook's shell scanner
// (src/hook/shell.ts). Bash takes any word after `<<` and removes its quotes: `'…'`, `"…"` (where a backslash
// is removed only before $ ` " \ and a newline), `$'…'` (decoded), `$"…"` and backslashes. The body is
// expanded ($(…), backquotes) unless some part of the word was quoted. A word the scanner can't read the
// way bash does (none at all, a substitution or `${…}` in it, an unterminated quote, an odd escape) is
// reported as unreadable, and the caller fails closed.

export type HeredocWord = { delim: string; quoted: boolean; end: number } | { unreadable: true; end: number };

/** bash's metacharacters, which end a word. */
const META = /[ \t\n;&|()<>]/;

const SIMPLE: Readonly<Record<string, string>> = {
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
 * The text of a `$'…'` body from `k` (just past the opening quote): its decoded text and the index after
 * the closing quote, or undefined for an unterminated one or an escape this does not decode exactly (a NUL,
 * a byte past ASCII, `\c`).
 */
function ansiC(src: string, k: number): { text: string; end: number } | undefined {
  let text = '';
  while (k < src.length) {
    const c = src[k] as string;
    if (c === "'") return { text, end: k + 1 };
    if (c !== '\\') {
      text += c;
      k++;
      continue;
    }
    const e = src[k + 1];
    if (e === undefined) return undefined;
    if (Object.hasOwn(SIMPLE, e)) {
      text += SIMPLE[e];
      k += 2;
      continue;
    }
    // \NNN octal, \xHH, \uHHHH, \UHHHHHHHH: how many digits each takes, from where, in what base.
    const form = /[0-7]/.test(e)
      ? { from: k + 1, digits: /^[0-7]{1,3}/, base: 8 }
      : e === 'x'
        ? { from: k + 2, digits: /^[0-9A-Fa-f]{1,2}/, base: 16 }
        : e === 'u'
          ? { from: k + 2, digits: /^[0-9A-Fa-f]{1,4}/, base: 16 }
          : e === 'U'
            ? { from: k + 2, digits: /^[0-9A-Fa-f]{1,8}/, base: 16 }
            : undefined;
    if (e === 'c') return undefined;
    const digits = form === undefined ? null : form.digits.exec(src.slice(form.from, form.from + 8));
    if (form === undefined || digits === null) {
      // Any other escape keeps its backslash.
      text += `\\${e}`;
      k += 2;
      continue;
    }
    const code = Number.parseInt(digits[0], form.base);
    const wide = e === 'u' || e === 'U';
    if (code === 0 || (!wide && code > 0x7f) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined;
    text += String.fromCodePoint(code);
    k = form.from + digits[0].length;
  }
  return undefined;
}

/** The heredoc delimiter word starting at `k`, just after `<<` or `<<-`: blanks first, then the word. */
export function heredocWord(src: string, k: number): HeredocWord {
  while (src[k] === ' ' || src[k] === '\t') k++;
  let delim = '';
  let quoted = false;
  let any = false;
  const unreadable = (): HeredocWord => ({ unreadable: true, end: k });
  while (k < src.length && !META.test(src[k] as string)) {
    const c = src[k] as string;
    any = true;
    if (c === "'") {
      const e = src.indexOf("'", k + 1);
      if (e === -1) return unreadable();
      delim += src.slice(k + 1, e);
      quoted = true;
      k = e + 1;
      continue;
    }
    if (c === '$' && src[k + 1] === "'") {
      const a = ansiC(src, k + 2);
      if (a === undefined) return unreadable();
      delim += a.text;
      quoted = true;
      k = a.end;
      continue;
    }
    if (c === '"' || (c === '$' && src[k + 1] === '"')) {
      let j = c === '"' ? k + 1 : k + 2;
      for (;;) {
        const d = src[j];
        if (d === undefined || d === '`' || (d === '$' && (src[j + 1] === '(' || src[j + 1] === '{')))
          return unreadable();
        if (d === '"') break;
        if (d === '\\' && src[j + 1] !== undefined && '$`"\\\n'.includes(src[j + 1] as string)) {
          if (src[j + 1] !== '\n') delim += src[j + 1];
          j += 2;
          continue;
        }
        delim += d;
        j++;
      }
      quoted = true;
      k = j + 1;
      continue;
    }
    if (c === '\\') {
      const n = src[k + 1];
      if (n === undefined) return unreadable();
      if (n !== '\n') {
        delim += n;
        quoted = true;
      }
      k += 2;
      continue;
    }
    if (c === '`' || (c === '$' && (src[k + 1] === '(' || src[k + 1] === '{'))) return unreadable();
    delim += c;
    k++;
  }
  if (!any || (delim === '' && !quoted)) return unreadable();
  return { delim, quoted, end: k };
}

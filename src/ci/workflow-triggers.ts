// The events a workflow file's top-level `on:` key names: a line scanner, not a YAML parser (zod is the
// only runtime dependency). It reads the trigger keys in the forms GitHub documents: a scalar
// (`on: push`), a flow sequence (`on: [push, merge_group]`), a flow mapping (`on: {push: {}}`), and a
// block mapping or sequence under `on:`. The scalar and flow forms may also start on the line after
// `on:`. Only the keys directly under `on` count, so an `if: github.event_name == 'merge_group'` in a
// job, a job named `merge_group`, or a comment never does.
//
// Not supported (rare in workflow files; each reads as no events, never as a false trigger): an alias
// (`on: *triggers`), an explicit key (`? merge_group`), a tag (`on: !!map …`), a block scalar
// (`on: |`), a top-level mapping that is itself indented, and a document after the first.

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A quote opens only at the start of a token, so the apostrophe in `docs/what's-new.md` is a plain character. */
const opensQuote = (s: string, i: number): boolean => i === 0 || /[\s[{,:]/.test(s[i - 1] ?? '');

/** The characters of `s` outside quoted scalars, with their indices. */
function* unquoted(s: string): Generator<[string, number]> {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = null;
    } else if ((c === '"' || c === "'") && opensQuote(s, i)) {
      quote = c;
    } else {
      yield [c, i];
    }
  }
}

/** Drop a `#` comment: one at the start of the line or after whitespace, outside quotes. */
function stripComment(line: string): string {
  for (const [c, i] of unquoted(line)) {
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

const unquote = (v: string): string => {
  const t = v.trim();
  return t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
    ? t.slice(1, -1)
    : t;
};

/** The key of a `key: value` / `key:` entry (quoted keys allowed), or null when the text is not one. */
function keyOf(entry: string): string | null {
  const m = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'{}[\],:#][^:]*?)\s*:(?:\s|$)/.exec(`${entry.trim()} `);
  return m?.[1] ? unquote(m[1]) : null;
}

const ON_KEY = /^("on"|'on'|on)\s*:(?:\s+(.*))?$/;

/** Split a flow collection's body at its top-level commas (nested brackets and quotes kept whole). */
function splitFlow(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (const [c, i] of unquoted(body)) {
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(body.slice(from));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Whether a flow collection's brackets close (quotes respected). */
function balanced(text: string): boolean {
  let depth = 0;
  for (const [c] of unquoted(text)) {
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
  }
  return depth <= 0;
}

/** The events of an inline `on:` value: a scalar, a flow sequence or a flow mapping. */
function inlineEvents(value: string): string[] {
  const v = value.trim();
  if (v.startsWith('[')) return splitFlow(v.slice(1, v.lastIndexOf(']'))).map(unquote);
  if (v.startsWith('{')) {
    return splitFlow(v.slice(1, v.lastIndexOf('}'))).map((entry) => keyOf(entry) ?? unquote(entry));
  }
  // An alias, explicit key, tag or block scalar is not a trigger name this scanner can resolve.
  if (/^[*?!|>&]/.test(v)) return [];
  return [unquote(v)];
}

/** `lines[from]`, joined with the following lines until its flow collection closes. */
function flowText(lines: readonly string[], from: number, first: string): string {
  let text = first;
  for (let i = from + 1; i < lines.length && /^[[{]/.test(text) && !balanced(text); i++) {
    text += ` ${(lines[i] as string).trim()}`;
  }
  return text;
}

/**
 * The trigger events of a workflow file, in file order: the keys (or items) directly under its top-level
 * `on:`. Empty when there is no `on:` or its value is not one of the documented forms.
 */
export function workflowEvents(yaml: string): string[] {
  const lines = yaml
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(stripComment)
    .filter((l) => l.trim() !== '' && l.trim() !== '---');
  // ON_KEY is anchored at column 0, so only the top-level key matches.
  const start = lines.findIndex((l) => ON_KEY.test(l));
  if (start < 0) return [];
  // An anchor (`on: &triggers …`) names the value without changing it.
  const inline = ON_KEY.exec(lines[start] as string)?.[2]
    ?.trim()
    .replace(/^&\S+\s*/, '');
  if (inline) return inlineEvents(flowText(lines, start, inline));
  // A scalar or flow value may start on the next, indented line (`on:\n  [push, merge_group]`).
  const next = lines[start + 1];
  if (next !== undefined && indentOf(next) > 0) {
    const t = next.trim();
    if (/^[[{]/.test(t)) return inlineEvents(flowText(lines, start + 1, t));
    if (t !== '-' && !t.startsWith('- ') && keyOf(t) === null) return inlineEvents(t);
  }
  const events: string[] = [];
  let childIndent = -1;
  for (const line of lines.slice(start + 1)) {
    const indent = indentOf(line);
    const t = line.trim();
    // A block sequence may sit at the parent key's own indent (`on:\n- push`).
    if (indent === 0 && !(childIndent <= 0 && t.startsWith('- '))) break;
    if (childIndent < 0) childIndent = indent;
    if (indent !== childIndent) continue;
    if (t === '-' || t.startsWith('- ')) {
      const item = t.slice(1).trim();
      if (item) events.push(keyOf(item) ?? unquote(item));
    } else {
      const k = keyOf(t);
      if (k) events.push(k);
    }
  }
  return events;
}

/** Whether a workflow file is triggered by `merge_group` (a key under its top-level `on:`). */
export function hasMergeGroupTrigger(yaml: string): boolean {
  return workflowEvents(yaml).includes('merge_group');
}

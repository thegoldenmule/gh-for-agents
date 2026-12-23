// Heredoc delimiter words (src/hook/heredoc.ts) and unquoted substitutions in words (src/hook/shell.ts).
// The delimiters were checked with GNU bash 5.2 (`cat <<WORD`, a body line, then the delimiter line); the
// tests don't need bash.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell words, where ${…} is a parameter expansion
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heredocWord } from '../../../src/hook/heredoc.ts';
import { scanShell } from '../../../src/hook/shell.ts';

/** Word after `<<` → the delimiter line that ends the body, and whether some part of the word was quoted. */
const WORDS: [string, string, boolean][] = [
  ['EOF', 'EOF', false],
  ["'E F'", 'E F', true],
  ["'EOF!'", 'EOF!', true],
  ['E+F', 'E+F', false],
  ['1', '1', false],
  ["'1'", '1', true],
  ['\\$E', '$E', true],
  ['"$E"', '$E', true],
  ['$E', '$E', false],
  ['E:F', 'E:F', false],
  ['é', 'é', false],
  ["$'E\\x4fF'", 'EOF', true],
  ["$'E\\117F'", 'EOF', true],
  ["$'E\\u004fF'", 'EOF', true],
  ["$'a\\tb'", 'a\tb', true],
  ['"E\\F"', 'E\\F', true],
  ['"E\\$F"', 'E$F', true],
  ['E\\F', 'EF', true],
  ['E"F"', 'EF', true],
  ['$"EOF"', 'EOF', true],
  ["''", '', true],
  ["'EOF'x", 'EOFx', true],
  ["E'O'F", 'EOF', true],
  ['E\\\nF', 'EF', false],
  ['EOF\r', 'EOF\r', false],
];

test('heredoc delimiter words are read as bash reads them', () => {
  for (const [word, delim, quoted] of WORDS) {
    for (const lead of ['', ' ', '\t ']) {
      const src = `<<${lead}${word}; echo`;
      const r = heredocWord(src, 2);
      assert.deepEqual(r, { delim, quoted, end: 2 + lead.length + word.length }, JSON.stringify(src));
    }
  }
  // The word ends at a metacharacter.
  for (const end of [' ', '\t', '\n', ';', '&', '|', '(', ')', '<', '>']) {
    assert.deepEqual(heredocWord(`<<EOF${end}x`, 2), { delim: 'EOF', quoted: false, end: 5 }, JSON.stringify(end));
  }
});

test('a delimiter word the scanner cannot read as bash does is unreadable', () => {
  for (const word of [
    '',
    ' ',
    ';',
    '$(x)',
    'E`x`',
    '${E}',
    '"$(x)"',
    '"`x`"',
    '"${E}"',
    "'EOF",
    '"EOF',
    "$'EOF",
    "$'\\x00'",
    "$'\\xff'",
    "$'\\cA'",
    '\\',
  ]) {
    assert.ok('unreadable' in heredocWord(`<<${word}`, 2), JSON.stringify(word));
  }
});

test('heredoc bodies: data unless a shell reads them; an unquoted one runs its substitutions', () => {
  const argvs = (c: string) => scanShell(c).invocations.map((i) => i.argv);
  assert.deepEqual(argvs("cat <<'E F'\nit's\nE F\ngh pr view 1"), [['cat'], ['gh', 'pr', 'view', '1']]);
  assert.deepEqual(argvs('cat <<-EOF\n\tx\n\tEOF\necho y'), [['cat'], ['echo', 'y']]);
  assert.deepEqual(argvs('cat <<EOF\n$(gh pr view 1) `ls`\nEOF'), [['cat'], ['gh', 'pr', 'view', '1'], ['ls']]);
  assert.deepEqual(argvs("cat <<'EOF'\n$(gh pr view 1)\nEOF"), [['cat']]);
  assert.deepEqual(argvs("bash <<'EOF'\ngh pr view 1\nEOF"), [['gh', 'pr', 'view', '1']]);
  // `<<` in arithmetic is a shift.
  assert.deepEqual(argvs('echo $((1<<2)) x'), [['echo', '$((1<<2))', 'x']]);
  assert.equal(scanShell('echo $((1<<2)); ((x=1<<3))').uncertain, false);
  // Unreadable or unterminated: the scan is uncertain.
  assert.equal(scanShell('cat <<$(x)\nfoo\n$(x)').uncertain, true);
  assert.equal(scanShell("cat <<'EOF'\nno end").uncertain, true);
  assert.equal(scanShell('cat <<EOF').uncertain, false, 'nothing after it to hide');
  assert.equal(scanShell('echo "$(cat <<\'EOF\'\nx\nEOF\n)"').uncertain, false);
});

test('an unquoted $(…) or backquote stays in its word; the commands in it are listed after', () => {
  const invs = (c: string) => scanShell(c).invocations.map((i) => ({ argv: i.argv, expanded: i.expanded }));
  assert.deepEqual(invs('g$(:)h pr merge 1'), [
    { argv: ['g$(:)h', 'pr', 'merge', '1'], expanded: ['g$(:)h'] },
    { argv: [':'], expanded: undefined },
  ]);
  assert.deepEqual(invs('g`:`h pr merge 1')[0], { argv: ['g`:`h', 'pr', 'merge', '1'], expanded: ['g`:`h'] });
  assert.deepEqual(invs('echo $(gh pr view 1) done'), [
    { argv: ['echo', '$(gh pr view 1)', 'done'], expanded: ['$(gh pr view 1)'] },
    { argv: ['gh', 'pr', 'view', '1'], expanded: undefined },
  ]);
  assert.deepEqual(invs('x=$(gh pr view 1)'), [{ argv: ['gh', 'pr', 'view', '1'], expanded: undefined }]);
  assert.deepEqual(invs('echo "$X" $Y ${Z} \'$W\' *.ts plain')[0]?.expanded, ['$X', '$Y', '${Z}', '*.ts']);
  // Nested and unclosed substitutions don't throw, and long ones are shortened in the word.
  const deep = `${'$('.repeat(50_000)}gh pr view 1`;
  assert.doesNotThrow(() => scanShell(deep));
  assert.ok((scanShell(`echo $(${'x'.repeat(500)})`).invocations[0]?.argv[1]?.length ?? 0) < 80);
});

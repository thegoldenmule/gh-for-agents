// Bash brace expansion for the hook's shell scanner (src/hook/braces.ts, src/hook/shell.ts). The expected
// words were generated with GNU bash 5.2 (`f() { printf '%s\0' "$@"; }; f <word>`); the tests don't need bash.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell words, where ${…} is a parameter expansion
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type BraceBudget, braceExpand } from '../../../src/hook/braces.ts';
import { scanShell } from '../../../src/hook/shell.ts';

const budget = (work = 1_000_000): BraceBudget => ({ work });
const noSubstitutions = (text: string): number => text.length;
const expand = (word: string, cap = 1024, b = budget()) => braceExpand(word, cap, b, noSubstitutions);

/** The first invocation a command holds. */
const inv = (command: string) => {
  const first = scanShell(command).invocations[0];
  assert.ok(first, command);
  return first;
};

/** Words without quotes or backslashes: bash's words are the expansion, minus the empty ones it drops. */
const UNQUOTED: [string, string[]][] = [
  ['{a,b}', ['a', 'b']],
  ['a{b,c}d', ['abd', 'acd']],
  ['merg{e,}', ['merge', 'merg']],
  ['pulls/1/{merge,}', ['pulls/1/merge', 'pulls/1/']],
  ['{pr,merge,1}', ['pr', 'merge', '1']],
  ['{a,b}{c,d}', ['ac', 'ad', 'bc', 'bd']],
  ['{a,b}{c,d}{,e}', ['ac', 'ace', 'ad', 'ade', 'bc', 'bce', 'bd', 'bde']],
  ['{1..3}{a..b}', ['1a', '1b', '2a', '2b', '3a', '3b']],
  ['{{a,b},c}', ['a', 'b', 'c']],
  ['{a,{b,{c,d}}}', ['a', 'b', 'c', 'd']],
  ['{a,{b,c}', ['{a,b', '{a,c']],
  ['{a,b}}', ['a}', 'b}']],
  ['{{a,b}', ['{a', '{b']],
  ['{a,,b}', ['a', 'b']],
  ['{,a}', ['a']],
  ['{,}', []],
  ['{,,}', []],
  ['x{,}', ['x', 'x']],
  ['{a,}{,b}', ['a', 'ab', 'b']],
  ['{a}', ['{a}']],
  ['{}', ['{}']],
  ['x{}', ['x{}']],
  ['{}x', ['{}x']],
  ['{a}{b,c}', ['{a}b', '{a}c']],
  ['{a}b,c}', ['a}b', 'c']],
  ['{a,b}c,d}', ['ac,d}', 'bc,d}']],
  ['{},a}', ['{},a}']],
  ['x{},a}', ['x}', 'xa']],
  ['{a..b{c,d}}', ['a..bc', 'a..bd']],
  ['{a,b', ['{a,b']],
  ['a,b}', ['a,b}']],
  ['{a,b}{', ['a{', 'b{']],
  ['}{a,b}', ['}a', '}b']],
  ['{a,b}#{1,2}', ['a#1', 'a#2', 'b#1', 'b#2']],
  ['{1..2}..3', ['1..3', '2..3']],
  ['a..{b,c}', ['a..b', 'a..c']],
  ['{1..3}', ['1', '2', '3']],
  ['{3..1}', ['3', '2', '1']],
  ['{1..10..3}', ['1', '4', '7', '10']],
  ['{10..1..-3}', ['10', '7', '4', '1']],
  ['{1..10..-3}', ['1', '4', '7', '10']],
  ['{1..3..0}', ['1', '2', '3']],
  ['{1..4..10}', ['1']],
  ['{01..3}', ['01', '02', '03']],
  ['{1..010}', ['001', '002', '003', '004', '005', '006', '007', '008', '009', '010']],
  ['{009..11}', ['009', '010', '011']],
  ['{-05..3..4}', ['-05', '-01', '003']],
  ['{-1..1}', ['-1', '0', '1']],
  ['{1..-1}', ['1', '0', '-1']],
  ['{-0..2}', ['0', '1', '2']],
  ['{-01..2}', ['-01', '000', '001', '002']],
  ['{00..10..5}', ['00', '05', '10']],
  ['{0..10..05}', ['0', '5', '10']],
  ['{+1..3}', ['1', '2', '3']],
  ['{1..+3}', ['1', '2', '3']],
  ['{1..3..+1}', ['1', '2', '3']],
  ['{1.5..3}', ['{1.5..3}']],
  ['{x..y..z}', ['{x..y..z}']],
  ['{a..}{b,c}', ['{a..}b', '{a..}c']],
  ['{..a}', ['{..a}']],
  ['{a..e}', ['a', 'b', 'c', 'd', 'e']],
  ['{e..a}', ['e', 'd', 'c', 'b', 'a']],
  ['{a..e..2}', ['a', 'c', 'e']],
  ['{A..C}', ['A', 'B', 'C']],
  ['{a..c}{1..2}', ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']],
  ['{1..5..2}{a,b}', ['1a', '1b', '3a', '3b', '5a', '5b']],
  ['{a,b}{1..2..}', ['a{1..2..}', 'b{1..2..}']],
  ['abc{d,e}fg{h,i}', ['abcdfgh', 'abcdfgi', 'abcefgh', 'abcefgi']],
  ['{1..3}x{a..b}y', ['1xay', '1xby', '2xay', '2xby', '3xay', '3xby']],
  ['X={a,b}', ['X=a', 'X=b']],
  ['-R=o/{r,s}', ['-R=o/r', '-R=o/s']],
  ['--repo={o/r,x/y}', ['--repo=o/r', '--repo=x/y']],
];

/** Words with quotes and backslashes, through the scanner, which removes them as bash does. */
const QUOTED: [string, string[]][] = [
  ["'{a,b}'", ['{a,b}']],
  ['"{a,b}"', ['{a,b}']],
  ['\\{a,b}', ['{a,b}']],
  ['{a,b\\}', ['{a,b}']],
  ['{a\\,b}', ['{a,b}']],
  ['{a,b\\,c}', ['a', 'b,c']],
  ['{a,b}\\}', ['a}', 'b}']],
  ["{'a,b'}", ['{a,b}']],
  ["{'a,b',c}", ['a,b', 'c']],
  ["{'',a}", ['', 'a']],
  ['"a"{,}', ['a', 'a']],
  ['{"1"..3}', ['{1..3}']],
  ["{1..3'x,'}", ['1..3x,']],
  ['{1..3"x"}', ['{1..3x}']],
  ['{a,"b,c"}', ['a', 'b,c']],
  ["{a,'}'}", ['a', '}']],
  ['{"a",b}c', ['ac', 'bc']],
  ["'{a: .b}'", ['{a: .b}']],
  ["query='{ viewer { login } }'", ['query={ viewer { login } }']],
  ['\\${a,b}', ['$a', '$b']],
  // Parameter and command substitutions stay as typed (the scanner doesn't run them); their braces don't expand.
  ['${a}{b,c}', ['${a}b', '${a}c']],
  ['{${a},b}', ['${a}', 'b']],
  ['"${a}"{b,c}', ['${a}b', '${a}c']],
  ['{a,${a:-x,y}}', ['a', '${a:-x,y}']],
  ['"$(echo {a,b})"{c,d}', ['$(echo {a,b})c', '$(echo {a,b})d']],
];

test('brace expansion matches bash on words without quotes', () => {
  for (const [word, words] of UNQUOTED) {
    const r = expand(word);
    assert.equal(r.complete, true, word);
    assert.deepEqual(
      r.words.filter((w) => w !== ''),
      words,
      word,
    );
    assert.deepEqual(inv(`gh ${word}`).argv.slice(1), words, `scanned: ${word}`);
  }
});

test('the scanner expands braces as bash does around quotes, backslashes and ${…}', () => {
  for (const [word, words] of QUOTED) {
    const i = inv(`gh ${word}`);
    assert.deepEqual(i.argv.slice(1), words, word);
    assert.equal(i.uncertain, undefined, word);
  }
});

test('a word that expands keeps what was typed; one that does not is left as it was', () => {
  assert.deepEqual(inv('gh {pr,merge,1} --squash'), {
    argv: ['gh', 'pr', 'merge', '1', '--squash'],
    wrappers: [],
    typed: ['gh', '{pr,merge,1}', '--squash'],
    // Words brace expansion made are words the shell split (Invocation.split).
    split: ['pr', 'merge', '1'],
  });
  assert.deepEqual(inv(`gh 'a b' "c"{d,e}`).typed, ['gh', `'a b'`, '"c"{d,e}']);
  for (const command of [
    `gh api graphql -f query='{ viewer { login } }'`,
    `gh pr view 1 --jq '{a: .b}'`,
    'find . -name x -exec rm {} \\;',
    'echo ${HOME} "${PATH}" {} x{}',
  ]) {
    assert.equal(inv(command).typed, undefined, command);
    assert.equal(inv(command).uncertain, undefined, command);
  }
  assert.deepEqual(inv('find . -exec rm {} \\;').argv, ['find', '.', '-exec', 'rm', '{}', ';']);
});

test('the command word expands, and so do wrapper arguments; leading assignments do not', () => {
  assert.deepEqual(inv('{gh,pr,merge,1}').argv, ['gh', 'pr', 'merge', '1']);
  assert.deepEqual(inv('X={a,b} gh pr view 1').argv, ['gh', 'pr', 'view', '1']);
  assert.deepEqual(inv('X={a,b} Y=1 {gh,pr} view').argv, ['gh', 'pr', 'view']);
  assert.deepEqual(inv('gh pr view X={a,b}').argv, ['gh', 'pr', 'view', 'X=a', 'X=b']);
  assert.deepEqual(inv('env X={a,b} gh pr view').argv, ['gh', 'pr', 'view']);
  assert.deepEqual(inv('timeout {60,gh} pr merge 1').argv, ['gh', 'pr', 'merge', '1']);
  assert.deepEqual(inv('if {gh,pr} view; then :; fi').argv, ['gh', 'pr', 'view']);
  // A redirect's target is not a word of the command.
  assert.deepEqual(inv('gh pr view 1 >{a,b}').argv, ['gh', 'pr', 'view', '1']);
  // Scripts expand when they are scanned: bash -c, eval and "$(…)".
  assert.deepEqual(scanShell(`bash -c 'gh {pr,merge,1}'`).invocations[0]?.argv, ['gh', 'pr', 'merge', '1']);
  assert.deepEqual(scanShell('eval gh {pr,merge,1}').invocations[0]?.argv, ['gh', 'pr', 'merge', '1']);
  assert.deepEqual(
    scanShell('echo "$(gh {pr,merge,1})"').invocations.map((i) => i.argv),
    [
      ['echo', '$(gh {pr,merge,1})'],
      ['gh', 'pr', 'merge', '1'],
    ],
  );
  // A line continuation at the end of the word is fine.
  assert.deepEqual(inv('gh {pr,merge,1}\\\n --squash').argv, ['gh', 'pr', 'merge', '1', '--squash']);
});

test('limits: past 1024 words, or the step budget, the expansion is incomplete and keeps its first words', () => {
  const big = expand('{1..2000}');
  assert.equal(big.complete, false);
  assert.equal(big.words.length, 1024);
  assert.deepEqual(big.words.slice(0, 3), ['1', '2', '3']);
  const product = expand('{a,b}'.repeat(12), 100);
  assert.equal(product.complete, false);
  assert.deepEqual(product.words.slice(0, 2), ['a'.repeat(12), `${'a'.repeat(11)}b`]);
  assert.equal(expand('{a,b}{c,d}', 4).complete, true);
  assert.equal(expand('{a,b}{c,d}', 3).complete, false);
  // Not modeled: a letter range through `\` or a backquote, numbers past 32 bits, deep nesting.
  assert.equal(expand('{Z..a}').complete, false);
  assert.equal(expand('{1..2147483648}').complete, false);
  assert.equal(expand(`${'{a,'.repeat(100)}b${'}'.repeat(100)}`).complete, false);
  // Out of steps: shared by every word of a scan.
  const b = budget(50);
  assert.equal(expand(`{a,b}${'x'.repeat(100)}`, 1024, b).complete, false);
  assert.deepEqual(expand('{a,b}', 1024, b), { words: [], complete: false });
});

test('an incomplete expansion marks the invocation uncertain where it can decide what runs', () => {
  const doubling = '{,}'.repeat(11);
  for (const command of [
    'gh pr view {1..5000}',
    `gh pr${doubling} view 1`,
    `{gh,pr}${doubling} merge 1`,
    `timeout {1..5000} gh pr view 1`,
    `env X={1..5000} gh pr view 1`,
    `bash -c {1..5000}`,
    `eval {1..5000}`,
    'gh {Z..a}',
    'gh {pr,merge,\\\n1}',
  ]) {
    assert.equal(inv(command).uncertain, true, command);
  }
  // Elsewhere it changes nothing the hook reads.
  assert.equal(inv('echo {1..5000}').uncertain, undefined);
  assert.equal(inv('mkdir -p x/{1..5000}').uncertain, undefined);
  // The step budget is per scan: once spent, a later gh call with braces is uncertain.
  const spent = `${'echo {a,b}{c,d}{e,f}{g,h}; '.repeat(1100)}gh pr {view,1}`;
  assert.equal(scanShell(spent).invocations.at(-1)?.uncertain, true);
  // A fresh scan has a fresh budget.
  assert.deepEqual(inv('gh pr {view,1}').argv, ['gh', 'pr', 'view', '1']);
});

test('ordinary commands with braces scan as before', () => {
  for (const [command, argv] of [
    [`gh pr view 1 --jq '{a: .b}'`, ['gh', 'pr', 'view', '1', '--jq', '{a: .b}']],
    [`gh api graphql -f query='{ viewer { login } }'`, ['gh', 'api', 'graphql', '-f', 'query={ viewer { login } }']],
    ['echo ${VAR} ${VAR:-a,b}', ['echo', '${VAR}', '${VAR:-a,b}']],
    ['find . -type f -exec grep -l x {} \\;', ['find', '.', '-type', 'f', '-exec', 'grep', '-l', 'x', '{}', ';']],
    ['find . -exec mv {} {}.bak +', ['find', '.', '-exec', 'mv', '{}', '{}.bak', '+']],
    ['echo {a,b}', ['echo', 'a', 'b']],
    ['mkdir -p x/{a,b}', ['mkdir', '-p', 'x/a', 'x/b']],
    ['awk {print}', ['awk', '{print}']],
  ] as const) {
    assert.deepEqual(inv(command).argv, argv, command);
  }
  // `{ …; }` is a group, not a brace expansion.
  assert.deepEqual(
    scanShell('{ gh pr view 1; echo x; }').invocations.map((i) => i.argv),
    [
      ['gh', 'pr', 'view', '1'],
      ['echo', 'x'],
    ],
  );
});

test('never throws, and stays fast, on random brace-heavy commands', () => {
  let seed = 42;
  const rnd = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const atoms = [
    '{',
    '}',
    ',',
    '..',
    '.',
    '$',
    '${',
    '$(',
    ')',
    '"',
    "'",
    '\\',
    '`',
    ' ',
    'a',
    '1',
    '-0',
    '#',
    '<<',
    '\n',
    '{,}',
  ];
  for (let k = 0; k < 3000; k++) {
    let command = 'gh ';
    const len = rnd(40);
    for (let j = 0; j < len; j++) command += atoms[rnd(atoms.length)];
    assert.doesNotThrow(() => scanShell(command), JSON.stringify(command));
  }
  for (const command of [
    `gh ${'{'.repeat(200_000)}`,
    `gh ${'{a,'.repeat(50_000)}`,
    `gh ${'"$(x)"{'.repeat(30_000)}`,
    `gh ${'{a,b}'.repeat(40_000)}`,
    `${'echo {1..9}{1..9}; '.repeat(10_000)}gh pr view 1`,
  ]) {
    const t0 = performance.now();
    assert.doesNotThrow(() => scanShell(command));
    assert.ok(performance.now() - t0 < 2000, `${command.slice(0, 20)}… took ${performance.now() - t0} ms`);
  }
});

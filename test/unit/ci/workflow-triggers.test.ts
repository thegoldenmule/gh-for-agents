import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasMergeGroupTrigger, workflowEvents } from '../../../src/ci/workflow-triggers.ts';

const yes = (yaml: string, label: string) => assert.equal(hasMergeGroupTrigger(yaml), true, label);
const no = (yaml: string, label: string) => assert.equal(hasMergeGroupTrigger(yaml), false, label);

test('scalar on: names one event', () => {
  yes('name: CI\non: merge_group\njobs:\n  a:\n    runs-on: x\n', 'bare');
  yes('on: "merge_group"\n', 'double-quoted');
  yes("on: 'merge_group'\n", 'single-quoted');
  yes('"on": merge_group\n', 'quoted on key');
  yes('on: merge_group # the queue\n', 'trailing comment');
  no('on: push\n', 'another event');
  no('on: merge_groups\n', 'a longer name');
  assert.deepEqual(workflowEvents('on: push\n'), ['push']);
});

test('flow sequence', () => {
  yes('on: [push, merge_group]\n', 'plain');
  yes('on: [ push , "merge_group" ]\n', 'spaced and quoted');
  yes('on: [push,\n  pull_request,\n  merge_group]\njobs: {}\n', 'over several lines');
  no('on: [push, pull_request]\n', 'absent');
  assert.deepEqual(workflowEvents('on: [push, pull_request, merge_group]'), ['push', 'pull_request', 'merge_group']);
});

test('flow mapping: only its top-level keys', () => {
  yes('on: {push: {branches: [main]}, merge_group: {}}\n', 'with an empty value');
  yes('on: {pull_request: null, merge_group: {types: [checks_requested]}}\n', 'with types');
  yes('on: {push, merge_group}\n', 'keys without values');
  yes('on: {\n  push: {},\n  merge_group: {}\n}\n', 'over several lines');
  no('on: {push: {branches: [merge_group]}}\n', 'merge_group as a nested value');
  no('on: {workflow_dispatch: {inputs: {merge_group: {type: string}}}}\n', 'merge_group as a nested key');
});

test('block mapping under on:, with or without a value', () => {
  yes('on:\n  push:\n    branches: [main]\n  merge_group:\n', 'no value, last');
  yes('on:\n  merge_group:\n  pull_request:\n', 'no value, first');
  yes('on:\n  pull_request:\n  merge_group:\n    types: [checks_requested]\njobs:\n  a: {}\n', 'with types');
  yes('on:\n    merge_group: {}\n', 'flow value, wider indent');
  yes('on:\n  "merge_group":\n', 'quoted key');
  yes('on:  # triggers\n  # merge_group is below\n  merge_group: null # yes\n', 'comments around it');
  yes('on:\r\n  push:\r\n  merge_group:\r\n', 'CRLF');
  yes('---\nname: CI\non:\n  merge_group:\n', 'document marker');
  assert.deepEqual(workflowEvents('on:\n  push:\n    branches:\n      - main\n  pull_request:\n'), [
    'push',
    'pull_request',
  ]);
});

test('block sequence under on:', () => {
  yes('on:\n  - push\n  - merge_group\n', 'indented');
  yes('on:\n- push\n- merge_group\njobs: {}\n', 'at the key indent');
  no('on:\n- push\njobs:\n- merge_group\n', 'a later top-level key is not part of on');
});

test('merge_group outside the on: keys never counts', () => {
  const ifOnly = [
    'name: CI',
    'on:',
    '  pull_request:',
    '  push:',
    '    branches: [main]',
    'jobs:',
    '  test:',
    "    if: github.event_name == 'merge_group'",
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo merge_group',
    '',
  ].join('\n');
  no(ifOnly, 'an if: expression');
  no('on: push\njobs:\n  merge_group:\n    runs-on: x\n', 'a job named merge_group');
  no('# on: merge_group\non: push\n', 'a commented-out on:');
  no('on:\n  push:\n  # merge_group:\n', 'a commented-out key');
  no('on:\n  push:\n    branches:\n      - merge_group\n', 'a nested list item');
  no('on:\n  workflow_dispatch:\n    inputs:\n      merge_group:\n        type: string\n', 'a nested key');
  no('env:\n  on: merge_group\non: push\n', 'an indented on: key elsewhere');
  no("on: push\nenv:\n  EVENT: 'merge_group' # merge_group\n", 'a value elsewhere');
  no('jobs:\n  a:\n    runs-on: x\n', 'no on: at all');
  no('', 'empty file');
});

test('a quoted # is not a comment', () => {
  assert.deepEqual(workflowEvents('on: {"a#b": {}, merge_group: {}}\n'), ['a#b', 'merge_group']);
  assert.deepEqual(workflowEvents('on: {"a\\"#b": {}, merge_group: {}}\n'), ['a\\"#b', 'merge_group']);
  // An escaped quote does not close the scalar, so the ` #` after it is still inside it, not a comment.
  yes('on: {"a\\" #b": {}, merge_group: {}}\n', 'escaped quote before a spaced #');
  assert.deepEqual(workflowEvents('on: {"a\\" #b": {}, merge_group: {}}\n'), ['a\\" #b', 'merge_group']);
});

test('a scalar or flow value on the line after on:', () => {
  yes('on:\n  [push, merge_group]\njobs: {}\n', 'flow sequence');
  yes('on:\n  {push: {}, merge_group: {}}\n', 'flow mapping');
  yes('on:\n  [push,\n   merge_group]\n', 'flow sequence over several lines');
  yes('on:\n  merge_group\njobs: {}\n', 'bare scalar');
  yes("on:\n  'merge_group'\n", 'quoted scalar');
  no('on:\n  [push, pull_request]\njobs:\n  merge_group: {}\n', 'absent from the flow value');
  assert.deepEqual(workflowEvents('on:\n  push\n'), ['push']);
});

test('a UTF-8 byte order mark before on: on the first line', () => {
  yes('\uFEFFon: [push, merge_group]\n', 'flow');
  yes('\uFEFFon:\n  merge_group:\n', 'block');
});

test('an apostrophe inside an unquoted value does not open a quote', () => {
  yes("on:\n  push:\n    paths: [docs/what's-new.md]\n  merge_group:\n", 'block mapping after it');
  yes("on: {push: {paths: [docs/what's-new.md]}, merge_group: {}}\n", 'flow mapping');
  yes("on: [push, merge_group] # it's here\n", 'a comment with an apostrophe');
  assert.deepEqual(workflowEvents("on: {push: {paths: [it's, a#b]}, merge_group: {}} # c\n"), ['push', 'merge_group']);
});

test('an anchor on on: is skipped; an alias or block scalar gives no events', () => {
  yes('on: &t [merge_group]\n', 'anchored flow sequence');
  yes('on: &t\n  merge_group:\n', 'anchored block mapping');
  assert.deepEqual(workflowEvents('on: *triggers\n'), []);
  assert.deepEqual(workflowEvents('on: |\n  merge_group\n'), []);
  assert.deepEqual(workflowEvents('on:\n  ? merge_group\n'), []);
  assert.deepEqual(workflowEvents('on: !!map {merge_group: {}}\n'), []);
});

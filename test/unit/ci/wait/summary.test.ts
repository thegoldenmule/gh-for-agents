import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactTarget, identicalCommand, nextFor } from '../../../../src/ci/wait/summary.ts';
import { TargetSummary } from '../../../../src/schemas/ci.ts';

test('awaiting-approval next keeps the wait flags and offers a through-approval wait', () => {
  const command = {
    targets: ['run:5'],
    until: 'settled',
    any: false,
    diagnose: true,
    compareMain: true,
    stream: false,
    check: ['deploy *'],
  };
  const identical = identicalCommand(command);
  assert.deepEqual(
    nextFor({
      outcome: 'awaiting-approval',
      identical,
      prRef: null,
      headSha: 'a'.repeat(40),
      settled: false,
      flaky: false,
    }),
    [identicalCommand({ ...command, throughApproval: true })],
  );
});

test('red-while-gated offers a flaky rerun before the diagnosis command', () => {
  assert.deepEqual(
    nextFor({
      outcome: 'red',
      prRef: 'o/r#7',
      headSha: 'a'.repeat(40),
      settled: false,
      flaky: true,
      identical: 'ghx ci wait o/r#7 --until settled',
      gatedRedRef: 'o/r#7',
    }),
    ['ghx ci rerun o/r#7 --flaky', 'ghx ci why o/r#7'],
  );
});

test('every compaction level validates and keeps deployment details and a usable run link', () => {
  const a = {
    environment: 'prod',
    runId: 5,
    workflow: 'CI',
    jobs: ['deploy'],
    required: true,
    gate: 'reviewers',
    url: 'https://github.com/o/r/actions/runs/5',
    environmentUrl: null,
    reviewers: [{ type: 'User', name: 'sam' }],
    currentUserCanApprove: false,
    waitTimerMinutes: 0,
    waitingSince: null,
    waitingSec: null,
  };
  const t = TargetSummary.parse({
    target: 'o/r#7',
    outcome: 'awaiting-approval',
    reason: 'deployment-approval',
    headSha: 'a'.repeat(40),
    restarts: 0,
    elapsedSec: 0,
    ci: {
      state: 'pending',
      phase: 'running',
      counts: { pass: 0, fail: 0, pending: 1, skipped: 0, cancelled: 0, neutral: 0, ignored: 0 },
      failing: [],
      expectedMissing: [],
    },
    approvals: Array(5).fill(a),
    diagnosis: null,
    stalled: [],
    rerunCandidates: [],
    merge: null,
    next: [],
  });
  for (const [level, count] of [5, 5, 2, 2, 1].entries()) {
    const approvals = TargetSummary.parse(compactTarget(t, level)).approvals;
    assert.equal(approvals?.length, count);
    assert.equal(approvals[0]?.url, a.url);
    if (level === 2 || level === 3) assert.equal((approvals[0] as typeof a).reviewers, null);
    if (level === 4) assert.deepEqual(approvals[0], { environment: 'prod', url: a.url, currentUserCanApprove: false });
  }
});

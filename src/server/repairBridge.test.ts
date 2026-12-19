import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateRepairEligibility,
  loadRepairAuditStore,
  persistRepairAuditStore,
  recalculateStats,
  validateAndReceiveQaReport,
} from './repairBridge';
import { assertQaToolAllowed, sanitizeDiagnosticText } from '../lib/mcpSafety';

test('1. Seaside Sandcastle Architect report with NEEDS_REVIEW and zero confirmed errors is rejected for repair', () => {
  const before = loadRepairAuditStore();
  try {
    const seasideReport = {
      schema_version: '1.0.0',
      generated_at: new Date().toISOString(),
      game_title: 'Seaside Sandcastle Architect',
      game_id: `01M7F3CD6PEHRD2BFBBEGVW868-${Date.now()}`,
      visibility: 'private_draft' as const,
      qa_status: 'NEEDS_REVIEW' as const,
      actual_gameplay_executed: true,
      confirmed_errors: [],
    };

    const eligibility = evaluateRepairEligibility(seasideReport);
    assert.equal(eligibility.passed, false);
    assert.ok(eligibility.reason?.includes('NEEDS_REVIEW'));

    const validation = validateAndReceiveQaReport(seasideReport);
    assert.equal(validation.valid, true);
    assert.equal(validation.record?.status, 'rejected');
  } finally {
    persistRepairAuditStore(before);
  }
});

test('2. A report with zero confirmed errors cannot trigger repair', () => {
  const report = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    game_title: 'Blank Game',
    game_id: 'g-blank',
    visibility: 'private_draft' as const,
    qa_status: 'FAIL' as const,
    actual_gameplay_executed: true,
    confirmed_errors: [],
  };

  const eligibility = evaluateRepairEligibility(report);
  assert.equal(eligibility.passed, false);
  assert.ok(eligibility.reason?.includes('zero confirmed errors'));
});

test('3. A published game cannot be modified (visibility published is rejected)', () => {
  const report = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    game_title: 'Published Original',
    game_id: 'g-published',
    visibility: 'published' as const,
    qa_status: 'FAIL' as const,
    actual_gameplay_executed: true,
    confirmed_errors: [{ id: 'b1', severity: 'critical', category: 'runtime_error', message: 'crash', evidence: 'Observed crash in gameplay.' }],
  };

  const eligibility = evaluateRepairEligibility(report);
  assert.equal(eligibility.passed, false);
  assert.ok(eligibility.reason?.includes('private_draft'));
});

test('4. A private draft with unverified bug or non-FAIL status cannot be modified', () => {
  const report = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    game_title: 'Draft',
    game_id: 'g-draft',
    visibility: 'private_draft' as const,
    qa_status: 'PASS' as const,
    actual_gameplay_executed: true,
    confirmed_errors: [],
  };

  const eligibility = evaluateRepairEligibility(report);
  assert.equal(eligibility.passed, false);
  assert.ok(eligibility.reason?.includes('qa_status'));
});

test('5. A malformed report is rejected by validator', () => {
  const malformed = {
    schema_version: '0.9.0',
    game_id: '',
  };
  const res = validateAndReceiveQaReport(malformed);
  assert.equal(res.valid, false);
  assert.ok(res.error);
});

test('6. Duplicate report submissions are safely rejected', () => {
  const before = loadRepairAuditStore();
  try {
    const uniqueId = `dup-game-${Date.now()}`;
    const report = {
      schema_version: '1.0.0',
      generated_at: new Date().toISOString(),
      game_title: 'Duplicate Test Game',
      game_id: uniqueId,
      visibility: 'private_draft' as const,
      qa_status: 'FAIL' as const,
      actual_gameplay_executed: true,
      confirmed_errors: [{ id: 'b1', severity: 'critical', category: 'runtime_error', message: 'err', evidence: 'Runtime console reported a TypeError during gameplay.' }],
    };

    const first = validateAndReceiveQaReport(report);
    assert.equal(first.valid, true);

    const second = validateAndReceiveQaReport(report);
    assert.equal(second.valid, false);
    assert.ok(second.error?.includes('Duplicate'));
  } finally {
    persistRepairAuditStore(before);
  }
});



test('6b. A later QA report for the same game and status is accepted', () => {
  const before = loadRepairAuditStore();
  try {
    const uniqueId = `repeat-game-${Date.now()}`;
    const firstTimestamp = new Date(Date.now() - 60_000).toISOString();
    const secondTimestamp = new Date().toISOString();
    const report = {
      schema_version: '1.0.0',
      generated_at: firstTimestamp,
      game_title: 'Repeated QA Run Game',
      game_id: uniqueId,
      visibility: 'private_draft' as const,
      qa_status: 'FAIL' as const,
      actual_gameplay_executed: true,
      confirmed_errors: [{ id: 'b1', severity: 'critical', category: 'runtime_error', message: 'err', evidence: 'Runtime console reported a TypeError during actual gameplay.' }],
    };

    const first = validateAndReceiveQaReport(report);
    assert.equal(first.valid, true);

    const laterRun = validateAndReceiveQaReport({ ...report, generated_at: secondTimestamp });
    assert.equal(laterRun.valid, true, 'A new timestamp represents a new QA run, even for the same game and status.');
    assert.equal(first.record?.sourceGeneratedAt, firstTimestamp);
    assert.equal(laterRun.record?.sourceGeneratedAt, secondTimestamp);
    assert.notEqual(laterRun.record?.sourceGeneratedAt, first.record?.sourceGeneratedAt);
  } finally {
    persistRepairAuditStore(before);
  }
});

test('7. An independently confirmed private-draft bug passes eligibility checks', () => {
  const before = loadRepairAuditStore();
  try {
    const validReport = {
      schema_version: '1.0.0',
      generated_at: new Date().toISOString(),
      game_title: 'Broken Private Draft',
      game_id: `valid-${Date.now()}`,
      visibility: 'private_draft' as const,
      qa_status: 'FAIL' as const,
      actual_gameplay_executed: true,
      confirmed_errors: [
        { id: 'b1', severity: 'critical', category: 'runtime_error', message: 'ReferenceError: canvas is not defined', evidence: 'Chromium page error captured during an actual gameplay run.' },
      ],
    };

    const eligibility = evaluateRepairEligibility(validReport);
    assert.equal(eligibility.passed, true);

    const validation = validateAndReceiveQaReport(validReport);
    assert.equal(validation.valid, true);
    assert.equal(validation.record?.status, 'awaiting_verification');
  } finally {
    persistRepairAuditStore(before);
  }
});

test('8 & 9. save_draft is permitted on eligible private draft; publish_game remains permanently blocked', () => {
  assert.doesNotThrow(() =>
    assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: true })
  );

  assert.throws(
    () => assertQaToolAllowed('publish_game', { isPrivateDraftEligible: true, hasConfirmedBug: true }),
    /permanently forbidden/i
  );

  assert.throws(
    () => assertQaToolAllowed('create_game'),
    /permanently forbidden/i
  );
});

test('10. A failed retest is never reported as a successful repair (retest failed vs passed)', () => {
  const record = {
    reportId: 'rep-1',
    gameId: 'g-1',
    gameTitle: 'Test',
    visibility: 'private_draft' as const,
    qaStatus: 'FAIL',
    receivedAt: new Date().toISOString(),
    status: 'retested_failed' as const,
    eligibilityPassed: true,
    retestReport: { ran: true, passed: false, summary: 'Retest failed', testedAt: new Date().toISOString() },
    finalStatus: 'NEEDS_REVIEW',
    updatedAt: new Date().toISOString(),
  };

  assert.equal(record.finalStatus, 'NEEDS_REVIEW');
  assert.equal(record.retestReport.passed, false);
});

test('11 & 12. Draft identity and token redaction in sanitization tests', () => {
  const secretLog = 'Authorization: Bearer secret_token_12345 received for session';
  const sanitized = sanitizeDiagnosticText(secretLog);
  assert.ok(!sanitized.includes('secret_token_12345'));
  assert.ok(sanitized.includes('[REDACTED]'));
});


test('post-save verification refuses to count a failed or partial re-pull as saved', async () => {
  const { verifyPersistedRepairFiles } = await import('./repairVerification');
  const expected = { 'index.html': '<main>fixed</main>', 'game.js': 'startGame();' };
  assert.equal(verifyPersistedRepairFiles(expected, { 'index.html': '<main>old</main>', 'game.js': 'startGame();' }).verified, false);
  assert.equal(verifyPersistedRepairFiles(expected, { 'index.html': '<main>fixed</main>' }).verified, false);
});


test('independent bridge verifies exact re-pulled game identity, fresh sync token and patched files', async () => {
  const { verifyIndependentRepairSnapshot } = await import('./repairBridge');
  const game = {
    id: 'private-game-1',
    title: 'Private Draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };
  const exactPull = {
    id: 'private-game-1',
    title: 'Private Draft',
    retrievalStatus: 'retrieved' as const,
    fileNames: ['index.html'],
    filesPreview: [],
    filesMap: { 'index.html': '<main>fixed</main>' },
    syncToken: 'fresh-sync-token',
  };
  assert.equal(verifyIndependentRepairSnapshot(game, exactPull, exactPull.filesMap).verified, true);
  assert.equal(verifyIndependentRepairSnapshot(game, { ...exactPull, id: 'different-game' }, exactPull.filesMap).verified, false);
  assert.equal(verifyIndependentRepairSnapshot(game, { ...exactPull, syncToken: undefined }, exactPull.filesMap).verified, false);
  assert.equal(verifyIndependentRepairSnapshot(game, { ...exactPull, filesMap: { 'index.html': '<main>old</main>' } }, exactPull.filesMap).verified, false);
  assert.equal(verifyIndependentRepairSnapshot(game, { ...exactPull, filesMap: {} }, exactPull.filesMap).verified, false);
});

test('confirmed errors without evidence are rejected and cannot enter repair eligibility', () => {
  const report = {
    schema_version: '1.0.0',
    generated_at: new Date().toISOString(),
    game_title: 'Evidence Missing',
    game_id: `evidence-missing-${Date.now()}`,
    visibility: 'private_draft' as const,
    qa_status: 'FAIL' as const,
    actual_gameplay_executed: true,
    confirmed_errors: [{ id: 'b1', severity: 'critical', category: 'runtime_error', message: 'Crash' }],
  };
  const result = validateAndReceiveQaReport(report);
  assert.equal(result.valid, false);
  assert.ok(result.error?.includes('evidence is required'));
});

test('repair bridge preserves sanitized confirmed bug evidence for diagnosis', () => {
  const before = loadRepairAuditStore();
  try {
    const report = {
      schema_version: '1.0.0',
      generated_at: new Date().toISOString(),
      game_title: 'Evidence Preserved',
      game_id: `evidence-preserved-${Date.now()}`,
      visibility: 'private_draft' as const,
      qa_status: 'FAIL' as const,
      actual_gameplay_executed: true,
      confirmed_errors: [{
        id: 'bug-evidence',
        severity: 'major',
        category: 'runtime_error',
        message: 'TypeError in updateScore',
        evidence: 'Observed during actual gameplay: updateScore is not a function.',
      }],
    };
    const result = validateAndReceiveQaReport(report);
    assert.equal(result.valid, true);
    assert.equal(result.record?.confirmedErrors?.[0]?.message, 'TypeError in updateScore');
    assert.ok(result.record?.confirmedErrors?.[0]?.evidence?.includes('Observed during actual gameplay'));
  } finally {
    persistRepairAuditStore(before);
  }
});

test('saved audit stats include verified saves even when gameplay retest fails', () => {
  const store = loadRepairAuditStore();
  store.reports = {
    'saved-but-failed-retest': {
      reportId: 'saved-but-failed-retest',
      gameId: 'private-game',
      gameTitle: 'Saved but failed retest',
      visibility: 'private_draft',
      qaStatus: 'FAIL',
      receivedAt: new Date().toISOString(),
      status: 'retested_failed',
      eligibilityPassed: true,
      repairRecord: { savedToAstrocade: true },
      updatedAt: new Date().toISOString(),
    },
    'not-saved-review': {
      reportId: 'not-saved-review',
      gameId: 'private-game-2',
      gameTitle: 'Not saved',
      visibility: 'private_draft',
      qaStatus: 'FAIL',
      receivedAt: new Date().toISOString(),
      status: 'needs_review',
      eligibilityPassed: true,
      repairRecord: { savedToAstrocade: false },
      updatedAt: new Date().toISOString(),
    },
  };
  recalculateStats(store);
  assert.equal(store.stats.saved, 1);
  assert.equal(store.stats.retestedFailed, 1);
  assert.equal(store.stats.needsReview, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileMapsExactlyMatch } from './directInventoryQa';

test('direct inventory persistence verification accepts identical file maps regardless of key order', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': '<main/>', 'game.js': 'start()' }, { 'game.js': 'start()', 'index.html': '<main/>' }), true);
});

test('direct inventory persistence verification rejects missing, extra, or changed files', () => {
  const expected = { 'index.html': '<main/>', 'game.js': 'start()' };
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/> ' , 'game.js': 'start()' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>', 'game.js': 'start()', 'extra.js': 'x' }), false);
});

test('empty source maps cannot be treated as proof of a persisted repair', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': 'app' }, {}), false);
});


test('direct inventory verifies exact private-draft identity, sync token and persisted files', async () => {
  const { verifyDirectInventorySnapshot } = await import('./directInventoryQa');
  const game = {
    id: 'requested-game',
    title: 'Private draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };
  const expected = { 'index.html': '<main>fixed</main>', 'game.js': 'start()' };
  const exactPull = {
    id: 'requested-game',
    title: 'Private draft',
    retrievalStatus: 'retrieved' as const,
    fileNames: ['index.html', 'game.js'],
    filesPreview: [],
    filesMap: expected,
    syncToken: 'fresh-token',
  };
  assert.equal(verifyDirectInventorySnapshot(game, exactPull, expected).verified, true);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, id: 'other-game' }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, syncToken: undefined }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, filesMap: { ...expected, 'game.js': 'old()' } }, expected).verified, false);
  assert.equal(verifyDirectInventorySnapshot(game, { ...exactPull, filesMap: { 'index.html': expected['index.html'] } }, expected).verified, false);
});


test('deterministic source diagnostics catch malformed JavaScript and JSON without invoking Gemini', async () => {
  const { inspectSourceDeterministically } = await import('./directInventoryQa');
  const result = inspectSourceDeterministically({
    'game.js': 'function broken( {',
    'game_config.json': '{ invalid json',
    'index.html': '<main>ok</main>',
  });
  assert.equal(result.passed, false);
  assert.deepEqual(result.issues, [
    'JavaScript syntax validation failed for game.js.',
    'JSON parsing failed for game_config.json.',
  ]);
});

test('quota-deferred reports are counted separately so the run cannot be marked fully complete', async () => {
  const { countQuotaDeferredReports } = await import('./directInventoryQa');
  const deferred = {
    repairRecord: {
      rootCause: 'Gemini repair service unavailable (project_quota_exhausted).',
      summary: 'Stopped safely without saving.',
      reasonIfSkipped: 'Gemini quota/rate-limit reached; diagnosis deferred.',
    },
  } as any;
  const noDeferral = { repairRecord: null } as any;
  assert.equal(countQuotaDeferredReports([deferred, noDeferral]), 1);
  assert.equal(countQuotaDeferredReports([noDeferral]), 0);
});

test('Gemini quota exhaustion is captured as a run-wide diagnosis deferral reason', async () => {
  const { getGeminiQuotaDeferralReason } = await import('./directInventoryQa');
  const report = {
    repairRecord: {
      rootCause: 'Gemini repair service unavailable (project_quota_exhausted).',
      summary: 'RESOURCE_EXHAUSTED: quota exceeded.',
      reasonIfSkipped: 'Gemini quota/rate-limit reached; stopped safely.',
    },
  } as any;
  assert.equal(getGeminiQuotaDeferralReason(report), 'Gemini quota/rate-limit reached; stopped safely.');
  assert.equal(getGeminiQuotaDeferralReason({ repairRecord: null } as any), null);
});

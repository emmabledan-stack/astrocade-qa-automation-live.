import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenRouterPreflightModels,
  isValidOpenRouterRepairPayload,
  shouldContinueOpenRouterPreflight,
} from './openrouter-preflight-utils.mjs';

test('OpenRouter preflight mirrors runtime primary, configured/default fallback, and free-router order', () => {
  assert.deepEqual(
    buildOpenRouterPreflightModels('model-primary:free', 'model-fallback:free'),
    ['model-primary:free', 'model-fallback:free', 'openrouter/free']
  );
  assert.deepEqual(
    buildOpenRouterPreflightModels('', ''),
    ['openrouter/free', 'google/gemma-4-26b-a4b-it:free']
  );
  assert.deepEqual(
    buildOpenRouterPreflightModels('openrouter/free', 'openrouter/free'),
    ['openrouter/free']
  );
});

test('OpenRouter repair-schema probe accepts a complete game.js source patch, not only an exact snippet', () => {
  const valid = {
    canSafelyRepair: true,
    rootCause: 'Initial score is incorrect.',
    summary: 'Set the initial score to one.',
    patches: [{ fileName: 'game.js', updatedContent: '// Existing game source\nconst score = 1;\nfunction draw() {}' }],
  };
  assert.equal(isValidOpenRouterRepairPayload(valid), true);
  assert.equal(isValidOpenRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'game.js', updatedContent: 'let score = 1; // provider may format the code differently' }],
  }), true);
  assert.equal(isValidOpenRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'game.js', updatedContent: '   ' }],
  }), false);
  assert.equal(isValidOpenRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'index.html', updatedContent: 'const score = 1;' }],
  }), false);
  assert.equal(isValidOpenRouterRepairPayload({
    ...valid,
    canSafelyRepair: false,
  }), false);
  assert.equal(isValidOpenRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'game.js', updatedContent: 'const score = 0;' }],
  }), true); // Connectivity preflight validates response shape, not patch semantics.
});

test('repair preflight validator accepts provider JSON text as well as parsed objects', () => {
  const valid = {
    canSafelyRepair: true,
    rootCause: 'Initial score is incorrect.',
    summary: 'Set the initial score to one.',
    patches: [{ fileName: 'game.js', updatedContent: 'const score = 1;' }],
  };
  assert.equal(isValidOpenRouterRepairPayload(JSON.stringify(valid)), true);
  assert.equal(isValidOpenRouterRepairPayload('not json'), false);
  assert.equal(isValidOpenRouterRepairPayload('{"canSafelyRepair":true}'), false);
});

test('invalid HTTP 200 repair output may continue to the next free model, but a valid response stops', () => {
  assert.equal(shouldContinueOpenRouterPreflight(200, '', false), true);
  assert.equal(shouldContinueOpenRouterPreflight(200, '', true), false);
});

test('OpenRouter payment and generic account quota errors stop without model rotation', () => {
  assert.equal(shouldContinueOpenRouterPreflight(402, 'Insufficient credits for this account.'), false);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Free daily quota exhausted.'), false);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Rate limit exceeded.'), false);
});

test('only an explicitly model-specific 429 permits trying the next free model', () => {
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Per-model rate limit reached for this model.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Model-specific quota exhausted.'), true);
});

test('OpenRouter provider-returned model errors rotate within a bounded model list', () => {
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Provider returned error model'), true);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Insufficient credits: provider returned error model'), false);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Account-wide quota exhausted'), false);
});

test('model-not-found, transient server and unsupported JSON-mode responses can fall through', () => {
  assert.equal(shouldContinueOpenRouterPreflight(404, 'Model not found.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(503, 'Service unavailable.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(400, 'Model does not support response_format json_object.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(400, 'Malformed request payload.'), false);
});

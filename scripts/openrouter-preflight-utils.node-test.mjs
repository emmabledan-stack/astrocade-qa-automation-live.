import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenRouterPreflightModels,
  isValidOpenRouterRepairPayload,
  shouldContinueOpenRouterPreflight,
  shouldRotateOpenRouterAccount,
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

test('generic provider 429 rotates but explicit account-wide quota and payment errors stop', () => {
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Per-model rate limit reached for this model.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Model-specific quota exhausted.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Provider returned error'), true);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Free daily quota exhausted.'), false);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Free model daily quota exceeded.'), false);
  assert.equal(shouldContinueOpenRouterPreflight(429, 'Insufficient balance for this account.'), false);
  assert.equal(shouldContinueOpenRouterPreflight(402, 'Insufficient credits.'), false);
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

test('catalog selection excludes paid routes and retains zero-priced text models only', () => {
  assert.deepEqual(
    buildOpenRouterPreflightModels('paid/primary', 'paid/fallback', [
      { id: 'paid/text', architecture: { modality: 'text->text' }, pricing: { prompt: '0.00001', completion: '0.00002' } },
      { id: 'unknown-price/model', architecture: { modality: 'text->text' }, pricing: { prompt: null, completion: null } },
      { id: 'free/model:free', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'zero-price/model', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'audio/model', architecture: { modality: 'audio->audio' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'image/model', architecture: { modality: 'text->image' }, pricing: { prompt: '0', completion: '0' } },
    ]),
    ['openrouter/free', 'free/model:free', 'zero-price/model'],
  );
});


test('OpenRouter account rotation is limited to auth and account-wide billing/quota failures', () => {
  assert.equal(shouldRotateOpenRouterAccount('HTTP_401; error=Invalid API key'), true);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_403; error=Key is forbidden'), true);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_402; error=Payment required'), true);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_429; error=Insufficient credits for this account'), true);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_429; error=Free daily quota exhausted'), true);
  assert.equal(shouldRotateOpenRouterAccount('openrouter/free:HTTP_429;code=429;error=Rate limit exceeded: free-models-per-day'), true);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_429; error=Per-model rate limit reached'), false);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_429; error=Model-specific quota exhausted'), false);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_404; error=Model not found'), false);
  assert.equal(shouldRotateOpenRouterAccount('HTTP_503; error=Service unavailable'), false);
});

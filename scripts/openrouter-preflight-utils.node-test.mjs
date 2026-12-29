import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOrcaRouterPreflightModels,
  isValidOrcaRouterRepairPayload,
  shouldContinueOrcaRouterPreflight,
  shouldRotateOrcaRouterAccount,
} from './openrouter-preflight-utils.mjs';

test('OrcaRouter preflight mirrors runtime primary, configured/default fallback, and free-router order', () => {
  assert.deepEqual(
    buildOrcaRouterPreflightModels('model-primary-free', 'model-fallback-free'),
    ['model-primary-free', 'model-fallback-free', 'orcarouter/free']
  );
  assert.deepEqual(
    buildOrcaRouterPreflightModels('', ''),
    ['orcarouter/free', 'orcarouter/free']
  );
  assert.deepEqual(
    buildOrcaRouterPreflightModels('orcarouter/free', 'orcarouter/free'),
    ['orcarouter/free']
  );
});

test('OrcaRouter repair-schema probe accepts a complete game.js source patch, not only an exact snippet', () => {
  const valid = {
    canSafelyRepair: true,
    rootCause: 'Initial score is incorrect.',
    summary: 'Set the initial score to one.',
    patches: [{ fileName: 'game.js', updatedContent: '// Existing game source\nconst score = 1;\nfunction draw() {}' }],
  };
  assert.equal(isValidOrcaRouterRepairPayload(valid), true);
  assert.equal(isValidOrcaRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'game.js', updatedContent: 'let score = 1; // provider may format the code differently' }],
  }), true);
  assert.equal(isValidOrcaRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'game.js', updatedContent: '   ' }],
  }), false);
  assert.equal(isValidOrcaRouterRepairPayload({
    ...valid,
    patches: [{ fileName: 'index.html', updatedContent: 'const score = 1;' }],
  }), false);
  assert.equal(isValidOrcaRouterRepairPayload({
    ...valid,
    canSafelyRepair: false,
  }), false);
  assert.equal(isValidOrcaRouterRepairPayload({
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
  assert.equal(isValidOrcaRouterRepairPayload(JSON.stringify(valid)), true);
  assert.equal(isValidOrcaRouterRepairPayload('not json'), false);
  assert.equal(isValidOrcaRouterRepairPayload('{"canSafelyRepair":true}'), false);
});

test('invalid HTTP 200 repair output may continue to the next free model, but a valid response stops', () => {
  assert.equal(shouldContinueOrcaRouterPreflight(200, '', false), true);
  assert.equal(shouldContinueOrcaRouterPreflight(200, '', true), false);
});

test('OrcaRouter payment and generic account quota errors stop without model rotation', () => {
  assert.equal(shouldContinueOrcaRouterPreflight(402, 'Insufficient credits for this account.'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Free daily quota exhausted.'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Rate limit exceeded.'), false);
});

test('generic provider 429 rotates but explicit account-wide quota and payment errors stop', () => {
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Per-model rate limit reached for this model.'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Model-specific quota exhausted.'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Provider returned error'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Free daily quota exhausted.'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Free model daily quota exceeded.'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Insufficient balance for this account.'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(402, 'Insufficient credits.'), false);
});

test('OrcaRouter provider-returned model errors rotate within a bounded model list', () => {
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Provider returned error model'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Insufficient credits: provider returned error model'), false);
  assert.equal(shouldContinueOrcaRouterPreflight(429, 'Account-wide quota exhausted'), false);
});

test('model-not-found, transient server and unsupported JSON-mode responses can fall through', () => {
  assert.equal(shouldContinueOrcaRouterPreflight(404, 'Model not found.'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(503, 'Service unavailable.'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(400, 'Model does not support response_format json_object.'), true);
  assert.equal(shouldContinueOrcaRouterPreflight(400, 'Malformed request payload.'), false);
});

test('catalog selection excludes paid routes and retains zero-priced text models only', () => {
  assert.deepEqual(
    buildOrcaRouterPreflightModels('paid/primary', 'paid/fallback', [
      { id: 'paid/text', architecture: { modality: 'text->text' }, pricing: { prompt: '0.00001', completion: '0.00002' } },
      { id: 'unknown-price/model', architecture: { modality: 'text->text' }, pricing: { prompt: null, completion: null } },
      { id: 'free/model-free', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'zero-price/model', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'audio/model', architecture: { modality: 'audio->audio' }, pricing: { prompt: '0', completion: '0' } },
      { id: 'image/model', architecture: { modality: 'text->image' }, pricing: { prompt: '0', completion: '0' } },
    ]),
    ['orcarouter/free', 'free/model-free', 'zero-price/model'],
  );
});


test('OrcaRouter account rotation is limited to auth and account-wide billing/quota failures', () => {
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_401; error=Invalid API key'), true);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_403; error=Key is forbidden'), true);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_402; error=Payment required'), true);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_429; error=Insufficient credits for this account'), true);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_429; error=Free daily quota exhausted'), true);
  assert.equal(shouldRotateOrcaRouterAccount('orcarouter/free:HTTP_429;code=429;error=Rate limit exceeded: free-models-per-day'), true);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_429; error=Per-model rate limit reached'), false);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_429; error=Model-specific quota exhausted'), false);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_404; error=Model not found'), false);
  assert.equal(shouldRotateOrcaRouterAccount('HTTP_503; error=Service unavailable'), false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOpenRouterPreflightModels,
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

test('model-not-found, transient server and unsupported JSON-mode responses can fall through', () => {
  assert.equal(shouldContinueOpenRouterPreflight(404, 'Model not found.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(503, 'Service unavailable.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(400, 'Model does not support response_format json_object.'), true);
  assert.equal(shouldContinueOpenRouterPreflight(400, 'Malformed request payload.'), false);
});

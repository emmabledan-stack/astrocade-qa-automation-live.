import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGroqPreflightCandidates,
  isModelSpecificGroqRateLimit,
} from './groq-preflight-utils.mjs';

test('Groq named-model daily RPD limit is model-specific and permits rotation', () => {
  const message = 'Rate limit reached for model openai/gpt-oss-120b in organization org-test service tier on requests per day (RPD): Limit 100, Used 100.';
  assert.equal(isModelSpecificGroqRateLimit(429, message), true);
});

test('Groq named-model quota detection normalizes multiline provider diagnostics', () => {
  const message = 'Rate limit reached for model `openai/gpt-oss-120b`\n in organization `org-test` service tier on requests  per day (RPD): Limit 100, Used 100.';
  assert.equal(isModelSpecificGroqRateLimit(429, message), true);
});

test('A generic billing help link does not override a named-model daily RPD limit', () => {
  const message = 'Rate limit reached for model openai/gpt-oss-120b on requests per day (RPD). See https://console.groq.com/settings/billing for account information.';
  assert.equal(isModelSpecificGroqRateLimit(429, message), true);
});

test('Groq account-wide quota and billing limits do not trigger model rotation', () => {
  assert.equal(isModelSpecificGroqRateLimit(429, 'Organization-wide daily quota exhausted.'), false);
  assert.equal(isModelSpecificGroqRateLimit(429, 'Rate limit exceeded: free-models-per-day.'), false);
  assert.equal(isModelSpecificGroqRateLimit(429, 'Rate limit reached for model openai/gpt-oss-120b; organization-wide daily quota exhausted.'), false);
  assert.equal(isModelSpecificGroqRateLimit(402, 'Payment required.'), false);
});

test('Groq preflight rotates to alternatives even if the exhausted model is the only listed active model', () => {
  const candidates = buildGroqPreflightCandidates('openai/gpt-oss-120b', ['openai/gpt-oss-120b']);
  assert.deepEqual(candidates, [
    'openai/gpt-oss-120b',
    'llama-3.3-70b-versatile',
    'qwen/qwen3-32b',
    'llama-3.1-8b-instant',
  ]);
});

test('Groq preflight prefers configured and listed supported models without duplicates', () => {
  const candidates = buildGroqPreflightCandidates('custom-model', [
    'llama-3.3-70b-versatile',
    'custom-model',
    'another-listed-model',
  ]);
  assert.deepEqual(candidates, [
    'custom-model',
    'llama-3.3-70b-versatile',
    'another-listed-model',
    'openai/gpt-oss-120b',
  ]);
});

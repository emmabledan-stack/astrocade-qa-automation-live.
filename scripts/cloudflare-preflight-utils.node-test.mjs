import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCloudflarePreflightModels, CLOUDFLARE_JSON_MODE_MODELS } from './cloudflare-preflight-utils.mjs';

test('Cloudflare preflight skips configured models not documented for Workers AI JSON Mode', () => {
  assert.deepEqual(
    buildCloudflarePreflightModels('@cf/zai-org/glm-4.7-flash', [
      '@cf/google/gemma-4-26b-a4b-it',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    ]),
    ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
  );
});

test('Cloudflare preflight puts a configured JSON Mode model first and uses only catalogued supported fallbacks', () => {
  assert.deepEqual(
    buildCloudflarePreflightModels('@cf/meta/llama-3.1-8b-instruct', [
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/google/gemma-4-26b-a4b-it',
      '@hf/nousresearch/hermes-2-pro-mistral-7b',
    ]),
    [
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@hf/nousresearch/hermes-2-pro-mistral-7b',
    ],
  );
});

test('Cloudflare preflight does not probe undocumented models or invent a fallback when the catalog is empty', () => {
  assert.deepEqual(buildCloudflarePreflightModels('@cf/google/gemma-4-26b-a4b-it', []), []);
  assert.equal(CLOUDFLARE_JSON_MODE_MODELS.includes('@cf/zai-org/glm-4.7-flash'), false);
});

test('Cloudflare preflight deduplicates configured and catalog model entries', () => {
  assert.deepEqual(
    buildCloudflarePreflightModels('@cf/meta/llama-3.3-70b-instruct-fp8-fast', [
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    ]),
    ['@cf/meta/llama-3.3-70b-instruct-fp8-fast'],
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCloudflareCredentialPairs, shouldRotateCloudflareToken, unpairedCloudflareTokenSlots } from './cloudflare-preflight-utils.mjs';

test('Cloudflare preflight only pairs each token with its matching account ID', () => {
  const env = {
    CLOUDFLARE_ACCOUNT_ID: 'base-account',
    CLOUDFLARE_API_TOKEN: 'base-token',
    CLOUDFLARE_API_TOKEN1: 'orphan-token',
    CLOUDFLARE_ACCOUNT_ID2: 'account-two',
    CLOUDFLARE_API_TOKEN2: 'token-two',
  };
  assert.deepEqual(buildCloudflareCredentialPairs(env).map(({ slot, accountId }) => ({ slot, accountId })), [
    { slot: 'CLOUDFLARE_API_TOKEN', accountId: 'base-account' },
    { slot: 'CLOUDFLARE_API_TOKEN2', accountId: 'account-two' },
  ]);
  assert.deepEqual(unpairedCloudflareTokenSlots(env), ['CLOUDFLARE_API_TOKEN1']);
});

test('Cloudflare preflight rotates only for explicit account-level HTTP statuses', () => {
  for (const status of [401, 403, 402, 429]) {
    assert.equal(shouldRotateCloudflareToken('provider error HTTP_' + status + ': account failed'), true);
  }
  assert.equal(shouldRotateCloudflareToken('HTTP_422: repair schema failed with quota wording'), false);
  assert.equal(shouldRotateCloudflareToken('HTTP_503: rate limit wording in a model response'), false);
  assert.equal(shouldRotateCloudflareToken('quota exceeded but no HTTP status'), false);
});

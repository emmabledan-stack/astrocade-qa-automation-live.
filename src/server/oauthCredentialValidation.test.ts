import assert from 'node:assert/strict';
import test from 'node:test';
import { hasRefreshableOAuthTokens } from './storeShared.ts';

test('OAuth readiness requires both non-empty access and refresh tokens', () => {
  assert.equal(hasRefreshableOAuthTokens(undefined), false);
  assert.equal(hasRefreshableOAuthTokens(null), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access-only' }), false);
  assert.equal(hasRefreshableOAuthTokens({ refresh_token: 'refresh-only' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: ' ', refresh_token: 'refresh' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access', refresh_token: ' ' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access', refresh_token: 'refresh' }), true);
});

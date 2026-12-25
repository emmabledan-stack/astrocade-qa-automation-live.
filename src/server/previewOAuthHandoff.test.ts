import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalAtomicDurableStore } from './durableStore.ts';
import { hasRefreshableOAuthTokens } from './storeShared.ts';
import { isPreviewOAuthHandoffEnabled } from './previewOAuthHandoff.ts';

const KEY = '0123456789abcdef0123456789abcdef';
const enabledEnv = {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'true',
  AUTOMATION_TOKEN_KEY: KEY,
};

test('preview OAuth handoff is disabled unless explicitly enabled with a valid encryption key', () => {
  assert.equal(isPreviewOAuthHandoffEnabled({}), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'false' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_TOKEN_KEY: '' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_TOKEN_KEY: 'CHANGE_ME_AUTOMATION_TOKEN_KEY' }), false);
});

test('preview OAuth handoff is unavailable in GitHub Actions and read-only/scheduled modes', () => {
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTIONS: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_PREFLIGHT_READ_ONLY: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_SCHEDULER_ENABLED: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, EXTERNAL_SCHEDULER_CONFIGURED: 'true' }), false);
});

test('preview local OAuth store persists only an encrypted credential envelope', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrocade-preview-oauth-'));
  const snapshot = {
    savedAt: '2026-12-25T00:00:00.000Z',
    redirectUri: 'https://preview.example.test/auth/callback',
    tokens: {
      access_token: 'preview-access-token-secret',
      refresh_token: 'preview-refresh-token-secret',
      token_type: 'Bearer',
    },
  };
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: KEY, isTestDir: true });
    await store.saveEncryptedOAuthCredentials(snapshot);
    const encryptedPath = path.join(dir, 'oauth-credentials.enc.json');
    const encryptedFile = fs.readFileSync(encryptedPath, 'utf8');
    assert.match(encryptedFile, /aes-256-gcm/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(encryptedPath).mode & 0o777, 0o600);
    }
    assert.equal(encryptedFile.includes('preview-access-token-secret'), false);
    assert.equal(encryptedFile.includes('preview-refresh-token-secret'), false);
    const restored = await store.loadEncryptedOAuthCredentials();
    assert.equal(restored?.tokens?.access_token, 'preview-access-token-secret');
    assert.equal(restored?.tokens?.refresh_token, 'preview-refresh-token-secret');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('worker OAuth readiness requires both non-empty access and refresh tokens', () => {
  assert.equal(hasRefreshableOAuthTokens(undefined), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access-only' }), false);
  assert.equal(hasRefreshableOAuthTokens({ refresh_token: 'refresh-only' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: ' ', refresh_token: 'refresh' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access', refresh_token: ' ' }), false);
  assert.equal(hasRefreshableOAuthTokens({ access_token: 'access', refresh_token: 'refresh' }), true);
});

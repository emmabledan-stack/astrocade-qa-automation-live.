import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalAtomicDurableStore } from './durableStore.ts';
import { hasRefreshableOAuthTokens } from './storeShared.ts';
import { isBackgroundAiDiscoveryAllowed, isPreviewOAuthHandoffEnabled, isPreviewOAuthHandoffProtectedPath, isPreviewOAuthHandoffRouteAllowed, isSameOriginOAuthStartRequest } from './previewOAuthHandoff.ts';

const KEY = '0123456789abcdef0123456789abcdef';
const enabledEnv = {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'true',
  AUTOMATION_TOKEN_KEY: KEY,
  NODE_ENV: 'development',
};

test('preview OAuth handoff is disabled unless explicitly enabled with a valid encryption key', () => {
  assert.equal(isPreviewOAuthHandoffEnabled({}), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'false' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_TOKEN_KEY: '' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_TOKEN_KEY: 'CHANGE_ME_AUTOMATION_TOKEN_KEY' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, NODE_ENV: 'production' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, NODE_ENV: undefined }), false);
});

test('preview OAuth handoff is unavailable in GitHub Actions and read-only/scheduled modes', () => {
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTIONS: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_PREFLIGHT_READ_ONLY: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_SCHEDULER_ENABLED: 'true' }), false);
  assert.equal(isPreviewOAuthHandoffEnabled({ ...enabledEnv, EXTERNAL_SCHEDULER_CONFIGURED: 'true' }), false);
});



test('preview OAuth initiation requires an explicit same-origin browser request', () => {
  assert.equal(isSameOriginOAuthStartRequest('https://app.example.test', 'https://app.example.test/', 'https://proxy.example.test'), true);
  assert.equal(isSameOriginOAuthStartRequest('https://evil.example', 'https://app.example.test/', 'https://app.example.test'), false);
  assert.equal(isSameOriginOAuthStartRequest(undefined, 'https://app.example.test/', 'https://app.example.test'), false);
  assert.equal(isSameOriginOAuthStartRequest('not a url', undefined, 'https://app.example.test'), false);
  assert.equal(isSameOriginOAuthStartRequest('https://app.example.test', undefined, 'https://app.example.test/api/oauth/start'), true);
});

test('preview OAuth protects API, auth and sandbox routes while leaving the app shell available', () => {
  assert.equal(isPreviewOAuthHandoffProtectedPath('/api/health'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/auth/callback'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/qa-sandbox/game-1/index.html'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/API/mcp/connect'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/%61pi/mcp/connect'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/api%2fmcp%2fconnect'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/api%252fmcp%252fconnect'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/api/%E0%A4%A'), true);
  const backslash = String.fromCharCode(92);
  assert.equal(isPreviewOAuthHandoffProtectedPath(`${backslash}api${backslash}mcp${backslash}connect`), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath(`/${backslash}api${backslash}mcp${backslash}connect`), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/api'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/auth'), true);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/'), false);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/index.html'), false);
  assert.equal(isPreviewOAuthHandoffProtectedPath('/assets/app.js'), false);
});

test('preview OAuth route allowlist permits only authorization, encrypted handoff and safe readiness endpoints', () => {
  for (const [method, route] of [
    ['POST', '/api/oauth/start'],
    ['GET', '/auth/callback'],
    ['GET', '/auth/callback/'],
    ['GET', '/api/oauth/encrypted-credential-envelope'],
    ['GET', '/api/health'],
    ['GET', '/api/automation/firestore-readiness'],
    ['GET', '/api/automation/db-health'],
  ]) {
    assert.equal(isPreviewOAuthHandoffRouteAllowed(method, route), true, `${method} ${route}`);
  }
});

test('preview OAuth route allowlist blocks MCP, compatibility, inventory, QA, sandbox and worker operations', () => {
  for (const [method, route] of [
    ['GET', '/api/compatibility'],
    ['GET', '/api/status'],
    ['GET', '/api/automation/status'],
    ['GET', '/api/qa/direct-inventory/reports'],
    ['GET', '/api/qa/reports'],
    ['GET', '/api/qa/reports/audit'],
    ['GET', '/api/ai/brain/status'],
    ['POST', '/api/mcp/connect'],
    ['POST', '/API/MCP/CONNECT'],
    ['POST', '/api/mcp/games'],
    ['POST', '/api/disconnect'],
    ['GET', '/qa-sandbox/game-1/index.html'],
    ['POST', '/api/qa/direct-inventory/run'],
    ['POST', '/api/qa/games/game-1/test'],
    ['POST', '/api/qa/games/game-1/repair'],
    ['POST', '/api/automation/resume'],
    ['POST', '/api/automation/scheduler/trigger'],
    ['POST', '/api/ai/brain/run-autonomous'],
  ]) {
    assert.equal(isPreviewOAuthHandoffRouteAllowed(method, route), false, `${method} ${route}`);
  }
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


test('background AI provider discovery is disabled in authentication-only preview mode', () => {
  assert.equal(isBackgroundAiDiscoveryAllowed(true), false);
  assert.equal(isBackgroundAiDiscoveryAllowed(false), true);
});

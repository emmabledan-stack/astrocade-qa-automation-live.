import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isEphemeralOAuthCallbackSessionValid,
  isEphemeralOAuthHandoffEnabled,
  isEphemeralOAuthProtectedPath,
  isEphemeralOAuthRouteAllowed,
  isSameOriginOAuthStartRequest,
} from './ephemeralOAuthHandoff.ts';

const validEnv = {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'true',
  AUTOMATION_TOKEN_KEY: '0123456789abcdef0123456789abcdef',
  NODE_ENV: 'development',
};

test('ephemeral OAuth handoff requires explicit development-only configuration', () => {
  assert.equal(isEphemeralOAuthHandoffEnabled({}), false);
  assert.equal(isEphemeralOAuthHandoffEnabled(validEnv), true);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, ASTROCADE_PREVIEW_OAUTH_HANDOFF: 'false' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, NODE_ENV: 'production' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, NODE_ENV: undefined }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, AUTOMATION_TOKEN_KEY: '' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, AUTOMATION_TOKEN_KEY: 'CHANGE_ME_AUTOMATION_TOKEN_KEY' }), false);
});

test('preview OAuth callback fails closed without the original in-memory PKCE session', () => {
  assert.equal(isEphemeralOAuthCallbackSessionValid(false, undefined, undefined), true);
  assert.equal(isEphemeralOAuthCallbackSessionValid(true, 'state-123', true), true);
  assert.equal(isEphemeralOAuthCallbackSessionValid(true, undefined, true), false);
  assert.equal(isEphemeralOAuthCallbackSessionValid(true, 'state-123', undefined), false);
  assert.equal(isEphemeralOAuthCallbackSessionValid(true, 'state-123', false), false);
});

test('preview OAuth initiation requires an exact same-origin browser request', () => {
  assert.equal(
    isSameOriginOAuthStartRequest('https://preview.example.test', 'https://preview.example.test/auth/callback', 'https://internal:3000'),
    true,
  );
  assert.equal(
    isSameOriginOAuthStartRequest('https://attacker.example', 'https://preview.example.test/auth/callback', 'https://preview.example.test'),
    false,
  );
  assert.equal(
    isSameOriginOAuthStartRequest(undefined, 'https://preview.example.test/auth/callback', 'https://preview.example.test'),
    false,
  );
  assert.equal(
    isSameOriginOAuthStartRequest('not-a-url', undefined, 'https://preview.example.test'),
    false,
  );
});

test('ephemeral OAuth handoff is disabled in CI, preflight and scheduled environments', () => {
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, GITHUB_ACTIONS: 'true' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, AUTOMATION_PREFLIGHT_READ_ONLY: 'true' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, AUTOMATION_SCHEDULER_ENABLED: 'true' }), false);
  assert.equal(isEphemeralOAuthHandoffEnabled({ ...validEnv, EXTERNAL_SCHEDULER_CONFIGURED: 'true' }), false);
});

test('ephemeral OAuth protects API/auth/sandbox paths without blocking the app shell or static assets', () => {
  assert.equal(isEphemeralOAuthProtectedPath('/api/health'), true);
  assert.equal(isEphemeralOAuthProtectedPath('/auth/callback'), true);
  assert.equal(isEphemeralOAuthProtectedPath('/qa-sandbox/game-1/index.html'), true);
  assert.equal(isEphemeralOAuthProtectedPath('/API/mcp/connect'), true);
  assert.equal(isEphemeralOAuthProtectedPath('/AUTH/callback'), true);
  assert.equal(isEphemeralOAuthProtectedPath('/'), false);
  assert.equal(isEphemeralOAuthProtectedPath('/index.html'), false);
  assert.equal(isEphemeralOAuthProtectedPath('/assets/app.js'), false);
});

test('ephemeral OAuth allowlist permits only OAuth handoff and safe read-only endpoints', () => {
  for (const [method, path] of [
    ['POST', '/api/oauth/start'],
    ['GET', '/auth/callback'],
    ['GET', '/auth/callback/'],
    ['GET', '/api/oauth/encrypted-credential-envelope'],
    ['GET', '/api/health'],
    ['GET', '/api/automation/firestore-readiness'],
    ['GET', '/api/automation/db-health'],
  ]) {
    assert.equal(isEphemeralOAuthRouteAllowed(method, path), true, method + ' ' + path);
  }
});

test('ephemeral OAuth allowlist blocks all game, MCP, compatibility, sandbox and mutation surfaces', () => {
  for (const [method, path] of [
    ['GET', '/api/compatibility'],
    ['GET', '/api/status'],
    ['GET', '/api/automation/status'],
    ['GET', '/api/qa/direct-inventory/reports'],
    ['GET', '/api/qa/reports'],
    ['GET', '/api/qa/reports/audit'],
    ['GET', '/api/ai/brain/status'],
    ['GET', '/api/ai/brain/health'],
    ['GET', '/api/ai/brain/models'],
    ['POST', '/api/mcp/connect'],
    ['POST', '/api/mcp/games'],
    ['POST', '/api/mcp/games/game-1/pull'],
    ['POST', '/api/disconnect'],
    ['GET', '/qa-sandbox/game-1/index.html'],
    ['GET', '/api/qa/screenshots/private-shot'],
    ['POST', '/api/qa/direct-inventory/run'],
    ['POST', '/api/qa/games/game-1/test'],
    ['POST', '/api/qa/games/game-1/repair'],
    ['POST', '/api/qa/batch/start'],
    ['POST', '/api/automation/resume'],
    ['POST', '/api/automation/scheduler/trigger'],
    ['GET', '/api/ai/brain/controlled-candidate'],
    ['POST', '/api/ai/brain/run-autonomous'],
    ['POST', '/api/ai/brain/chat/message'],
  ]) {
    assert.equal(isEphemeralOAuthRouteAllowed(method, path), false, method + ' ' + path);
  }
});

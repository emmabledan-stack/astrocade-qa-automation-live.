import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isGitHubOAuthHandoffEnabled,
  isGitHubOAuthHandoffRouteAllowed,
} from './githubOAuthHandoff.ts';

const enabledEnv = {
  GITHUB_ACTIONS: 'true',
  GITHUB_ACTOR: 'emmabledan-stack',
  GITHUB_REPOSITORY: 'emmabledan-stack/astrocade-qa-automation-live.',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: 'emmabledan-stack/astrocade-qa-automation-live./.github/workflows/github-oauth-handoff.yml@refs/heads/main',
  ASTROCADE_GITHUB_OAUTH_HANDOFF: 'true',
  ASTROCADE_GITHUB_OAUTH_HANDOFF_OWNER_APPROVED: 'true',
  NODE_ENV: 'production',
  APP_URL: 'https://quiet-marble-otter.trycloudflare.com',
  DURABLE_STORE_BACKEND: 'firestore',
  FIRESTORE_PROJECT_ID: 'gen-lang-client-0360512290',
  FIRESTORE_DATABASE_ID: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
  FIRESTORE_OAUTH_OWNER_UID: 'firebase-owner-uid-123',
  AUTOMATION_TOKEN_KEY: '0123456789abcdef0123456789abcdef',
  AUTOMATION_PREFLIGHT_READ_ONLY: 'false',
  AUTOMATION_SCHEDULER_ENABLED: 'false',
  EXTERNAL_SCHEDULER_CONFIGURED: 'false',
};

test('GitHub OAuth handoff enables only in the exact owner-controlled main-branch workflow', () => {
  assert.equal(isGitHubOAuthHandoffEnabled(enabledEnv), true);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTIONS: 'false' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTOR: 'collaborator' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTOR: 'github-actions[bot]', ASTROCADE_GITHUB_OAUTH_HANDOFF_OWNER_APPROVED: undefined }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTOR: 'github-actions[bot]' }), true);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_ACTOR: 'github-actions[bot]', ASTROCADE_GITHUB_OAUTH_HANDOFF_OWNER_APPROVED: 'false' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_REPOSITORY: 'someone/else' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_REF: 'refs/heads/feature' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, GITHUB_WORKFLOW_REF: 'other.yml@refs/heads/main' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, ASTROCADE_GITHUB_OAUTH_HANDOFF: 'false' }), false);
});

test('GitHub OAuth handoff requires HTTPS Quick Tunnel, the existing Firestore target and owner UID', () => {
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, APP_URL: 'http://localhost:3000' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, APP_URL: 'https://example.com' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, FIRESTORE_PROJECT_ID: 'other-project' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, FIRESTORE_DATABASE_ID: '(default)' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, FIRESTORE_OAUTH_OWNER_UID: '' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, FIRESTORE_OAUTH_OWNER_UID: 'contains spaces' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, DURABLE_STORE_BACKEND: 'local' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_TOKEN_KEY: 'CHANGE_ME_AUTOMATION_TOKEN_KEY' }), false);
});

test('GitHub OAuth handoff is disabled during read-only preflight or any scheduler mode', () => {
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_PREFLIGHT_READ_ONLY: 'true' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, AUTOMATION_SCHEDULER_ENABLED: 'true' }), false);
  assert.equal(isGitHubOAuthHandoffEnabled({ ...enabledEnv, EXTERNAL_SCHEDULER_CONFIGURED: 'true' }), false);
});

test('GitHub OAuth handoff exposes only health, status, OAuth start and OAuth callback routes', () => {
  for (const [method, path] of [
    ['GET', '/api/health'],
    ['GET', '/api/status'],
    ['POST', '/api/oauth/start'],
    ['GET', '/auth/callback'],
    ['GET', '/auth/callback/'],
  ]) {
    assert.equal(isGitHubOAuthHandoffRouteAllowed(method, path), true, `${method} ${path}`);
  }

  for (const [method, path] of [
    ['GET', '/api/compatibility'],
    ['GET', '/api/oauth/encrypted-credential-envelope'],
    ['POST', '/api/mcp/connect'],
    ['POST', '/api/mcp/games'],
    ['POST', '/api/qa/direct-inventory/run'],
    ['POST', '/api/qa/games/game-1/repair'],
    ['POST', '/api/automation/resume'],
    ['POST', '/api/automation/scheduler/trigger'],
    ['POST', '/api/ai/brain/run-autonomous'],
    ['GET', '/qa-sandbox/game-1/index.html'],
  ]) {
    assert.equal(isGitHubOAuthHandoffRouteAllowed(method, path), false, `${method} ${path}`);
  }
});

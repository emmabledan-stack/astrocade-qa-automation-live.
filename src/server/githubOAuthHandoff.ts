import { isConfiguredEncryptionSecret } from './storeShared.ts';

export interface GitHubOAuthHandoffEnvironment {
  GITHUB_ACTIONS?: string;
  GITHUB_ACTOR?: string;
  GITHUB_REPOSITORY?: string;
  GITHUB_REF?: string;
  GITHUB_WORKFLOW_REF?: string;
  ASTROCADE_GITHUB_OAUTH_HANDOFF?: string;
  ASTROCADE_GITHUB_OAUTH_HANDOFF_OWNER_APPROVED?: string;
  NODE_ENV?: string;
  APP_URL?: string;
  DURABLE_STORE_BACKEND?: string;
  FIRESTORE_PROJECT_ID?: string;
  FIRESTORE_DATABASE_ID?: string;
  FIRESTORE_OAUTH_OWNER_UID?: string;
  AUTOMATION_TOKEN_KEY?: string;
  AUTOMATION_PREFLIGHT_READ_ONLY?: string;
  AUTOMATION_SCHEDULER_ENABLED?: string;
  EXTERNAL_SCHEDULER_CONFIGURED?: string;
}

const APPROVED_REPOSITORY = 'emmabledan-stack/astrocade-qa-automation-live.';
const APPROVED_WORKFLOW_SUFFIX = '/.github/workflows/github-oauth-handoff.yml@refs/heads/main';
const OWNER_UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isGitHubOAuthHandoffEnabled(
  env: GitHubOAuthHandoffEnvironment = process.env,
): boolean {
  // Direct owner dispatches retain the exact actor check. When the owner-only
  // issue-comment router dispatches with GITHUB_TOKEN, GitHub records the
  // workflow actor as github-actions[bot]; only the guarded workflow may set
  // this marker after its owner-router input condition passes.
  const ownerAuthorized = env.GITHUB_ACTOR === 'emmabledan-stack' ||
    (env.GITHUB_ACTOR === 'github-actions[bot]' && env.ASTROCADE_GITHUB_OAUTH_HANDOFF_OWNER_APPROVED === 'true');
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    !ownerAuthorized ||
    env.GITHUB_REPOSITORY !== APPROVED_REPOSITORY ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !env.GITHUB_WORKFLOW_REF?.endsWith(APPROVED_WORKFLOW_SUFFIX) ||
    env.ASTROCADE_GITHUB_OAUTH_HANDOFF !== 'true' ||
    env.NODE_ENV !== 'production' ||
    env.DURABLE_STORE_BACKEND !== 'firestore' ||
    env.FIRESTORE_PROJECT_ID !== 'gen-lang-client-0360512290' ||
    env.FIRESTORE_DATABASE_ID !== 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197' ||
    !OWNER_UID_PATTERN.test(env.FIRESTORE_OAUTH_OWNER_UID?.trim() ?? '') ||
    !isConfiguredEncryptionSecret(env.AUTOMATION_TOKEN_KEY) ||
    env.AUTOMATION_PREFLIGHT_READ_ONLY === 'true' ||
    env.AUTOMATION_SCHEDULER_ENABLED === 'true' ||
    env.EXTERNAL_SCHEDULER_CONFIGURED === 'true'
  ) {
    return false;
  }

  try {
    const appUrl = new URL(env.APP_URL ?? '');
    return appUrl.protocol === 'https:' &&
      appUrl.hostname.endsWith('.trycloudflare.com') &&
      appUrl.pathname === '/';
  } catch {
    return false;
  }
}

/**
 * The temporary public endpoint is an authentication-only surface.
 * Every other API/auth/sandbox route remains default-deny.
 */
export function isGitHubOAuthHandoffRouteAllowed(method: string, path: string): boolean {
  const route = `${method.toUpperCase()} ${path.toLowerCase()}`;
  return new Set([
    'GET /api/health',
    'GET /api/status',
    'POST /api/oauth/start',
    'GET /auth/callback',
    'GET /auth/callback/',
  ]).has(route);
}

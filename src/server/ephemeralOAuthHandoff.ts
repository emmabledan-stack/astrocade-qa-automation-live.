import { isConfiguredEncryptionSecret } from './storeShared.ts';

export interface EphemeralOAuthHandoffEnvironment {
  ASTROCADE_EPHEMERAL_OAUTH_HANDOFF?: string;
  AUTOMATION_TOKEN_KEY?: string;
  NODE_ENV?: string;
  GITHUB_ACTIONS?: string;
  AUTOMATION_PREFLIGHT_READ_ONLY?: string;
  AUTOMATION_SCHEDULER_ENABLED?: string;
  EXTERNAL_SCHEDULER_CONFIGURED?: string;
}

/**
 * Authentication-only bootstrap for a local AI Studio development preview.
 * Never enable this in production, GitHub Actions, preflight, or scheduled runs.
 */
export function isEphemeralOAuthHandoffEnabled(
  env: EphemeralOAuthHandoffEnvironment = process.env,
): boolean {
  return (
    env.ASTROCADE_EPHEMERAL_OAUTH_HANDOFF === 'true' &&
    (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') &&
    env.GITHUB_ACTIONS !== 'true' &&
    env.AUTOMATION_PREFLIGHT_READ_ONLY !== 'true' &&
    env.AUTOMATION_SCHEDULER_ENABLED !== 'true' &&
    env.EXTERNAL_SCHEDULER_CONFIGURED !== 'true' &&
    isConfiguredEncryptionSecret(env.AUTOMATION_TOKEN_KEY)
  );
}

const SAFE_READ_ONLY_ROUTES = new Set([
  'GET /api/health',
  'GET /api/status',
  'GET /api/oauth/encrypted-credential-envelope',
  'POST /api/oauth/start',
  'GET /api/automation/status',
  'GET /api/automation/firestore-readiness',
  'GET /api/automation/db-health',
  'GET /api/qa/direct-inventory/reports',
  'GET /api/qa/reports',
  'GET /api/qa/reports/audit',
  'GET /api/ai/brain/status',
  'GET /api/ai/brain/health',
  'GET /api/ai/brain/models',
  'GET /auth/callback',
  'GET /auth/callback/',
]);

/** Default-deny every other API, compatibility, sandbox, inventory and mutation route. */
export function isEphemeralOAuthRouteAllowed(method: string, path: string): boolean {
  return SAFE_READ_ONLY_ROUTES.has(`${method.toUpperCase()} ${path}`);
}

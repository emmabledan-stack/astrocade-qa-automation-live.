import { isConfiguredEncryptionSecret } from './storeShared.ts';

export interface EphemeralOAuthHandoffEnvironment {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF?: string;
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
    env.ASTROCADE_PREVIEW_OAUTH_HANDOFF === 'true' &&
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
  'GET /api/oauth/encrypted-credential-envelope',
  'POST /api/oauth/start',
  'GET /api/automation/firestore-readiness',
  'GET /api/automation/db-health',
  'GET /auth/callback',
  'GET /auth/callback/',
]);

/** Only API/auth/sandbox surfaces are protected; static app assets must still load. */
export function isEphemeralOAuthProtectedPath(path: string): boolean {
  const normalizedPath = path.toLowerCase();
  return normalizedPath.startsWith('/api/') ||
    normalizedPath.startsWith('/auth/') ||
    normalizedPath.startsWith('/qa-sandbox/');
}

/** Default-deny every protected API, compatibility, sandbox, inventory and mutation route. */
export function isEphemeralOAuthRouteAllowed(method: string, path: string): boolean {
  return SAFE_READ_ONLY_ROUTES.has(`${method.toUpperCase()} ${path}`);
}
/** Require a browser same-origin POST before starting the preview OAuth flow. */
export function isSameOriginOAuthStartRequest(
  origin: string | undefined,
  appUrl: string | undefined,
  requestOrigin: string,
): boolean {
  if (!origin) return false;
  try {
    const expectedOrigin = appUrl ? new URL(appUrl).origin : new URL(requestOrigin).origin;
    return new URL(origin).origin === expectedOrigin;
  } catch {
    return false;
  }
}
/** A preview callback may complete only in the process that still owns its PKCE state. */
export function isEphemeralOAuthCallbackSessionValid(
  enabled: boolean,
  state: string | undefined,
  sessionIsEphemeral: boolean | undefined,
): boolean {
  return !enabled || Boolean(state && sessionIsEphemeral === true);
}

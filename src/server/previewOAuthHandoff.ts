import { isConfiguredEncryptionSecret } from './storeShared.ts';

export interface PreviewOAuthHandoffEnvironment {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF?: string;
  AUTOMATION_TOKEN_KEY?: string;
  NODE_ENV?: string;
  GITHUB_ACTIONS?: string;
  AUTOMATION_PREFLIGHT_READ_ONLY?: string;
  AUTOMATION_SCHEDULER_ENABLED?: string;
  EXTERNAL_SCHEDULER_CONFIGURED?: string;
}

/**
 * Enables only the explicit AI Studio development-preview OAuth bootstrap.
 * It is unavailable in production, GitHub Actions, read-only preflight or
 * while any scheduler is configured.
 */
export function isPreviewOAuthHandoffEnabled(
  env: PreviewOAuthHandoffEnvironment = process.env,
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

const SAFE_PREVIEW_ROUTES = new Set([
  'GET /api/health',
  'GET /api/oauth/encrypted-credential-envelope',
  'POST /api/oauth/start',
  'GET /api/automation/firestore-readiness',
  'GET /api/automation/db-health',
  'GET /auth/callback',
  'GET /auth/callback/',
]);

/** Keep the app shell and static assets available while protecting all API/auth/sandbox surfaces. */
export function isPreviewOAuthHandoffProtectedPath(path: string): boolean {
  let normalizedPath = path;
  try {
    // Decode repeatedly so encoded separators/prefixes cannot evade the
    // default-deny API/auth/sandbox boundary. Malformed paths fail closed.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const decoded = decodeURIComponent(normalizedPath);
      if (decoded === normalizedPath) break;
      normalizedPath = decoded;
    }
  } catch {
    return true;
  }
  normalizedPath = normalizedPath.split(String.fromCharCode(92)).join('/').replace(/\/+/g, '/').toLowerCase();
  return (
    normalizedPath === '/api' ||
    normalizedPath.startsWith('/api/') ||
    normalizedPath === '/auth' ||
    normalizedPath.startsWith('/auth/') ||
    normalizedPath === '/qa-sandbox' ||
    normalizedPath.startsWith('/qa-sandbox/')
  );
}

/** Default-deny every protected route except the minimal OAuth handoff and safe read-only status endpoints. */
export function isPreviewOAuthHandoffRouteAllowed(method: string, path: string): boolean {
  return SAFE_PREVIEW_ROUTES.has(`${method.toUpperCase()} ${path.toLowerCase()}`);
}

/** Provider discovery is a background side effect and stays off in auth-only preview mode. */
export function isBackgroundAiDiscoveryAllowed(previewOAuthHandoffEnabled: boolean): boolean {
  return !previewOAuthHandoffEnabled;
}

/** Require an explicit same-origin browser POST before starting preview OAuth. */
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

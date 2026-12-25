import { isConfiguredEncryptionSecret } from './storeShared.ts';

export interface PreviewOAuthHandoffEnvironment {
  ASTROCADE_PREVIEW_OAUTH_HANDOFF?: string;
  AUTOMATION_TOKEN_KEY?: string;
  GITHUB_ACTIONS?: string;
  AUTOMATION_PREFLIGHT_READ_ONLY?: string;
  AUTOMATION_SCHEDULER_ENABLED?: string;
  EXTERNAL_SCHEDULER_CONFIGURED?: string;
}

/**
 * Enables only the explicit AI Studio preview OAuth bootstrap. It is deliberately
 * unavailable in GitHub Actions, read-only preflight, or while a scheduler is
 * configured. The caller must still keep every game/worker route behind WIF.
 */
export function isPreviewOAuthHandoffEnabled(
  env: PreviewOAuthHandoffEnvironment = process.env,
): boolean {
  return (
    env.ASTROCADE_PREVIEW_OAUTH_HANDOFF === 'true' &&
    env.GITHUB_ACTIONS !== 'true' &&
    env.AUTOMATION_PREFLIGHT_READ_ONLY !== 'true' &&
    env.AUTOMATION_SCHEDULER_ENABLED !== 'true' &&
    env.EXTERNAL_SCHEDULER_CONFIGURED !== 'true' &&
    isConfiguredEncryptionSecret(env.AUTOMATION_TOKEN_KEY)
  );
}

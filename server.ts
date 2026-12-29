import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  completeOAuthCallback,
  createEncryptedOAuthCredentialEnvelope,
  connectAndDiscoverMcp,
  createQaBridge,
  disconnectSession,
  fetchMyGames,
  findLatestAuthenticatedSession,
  flushPendingCredentialSaves,
  getOrCreateSession,
  getSessionByOAuthState,
  pullSelectedGame,
  resolveBrowserSession,
  restorePendingOAuthSession,
  restoreSessionOnStartup,
  runCompatibilityProbe,
  serializeSessionState,
  setCredentialPersistenceHooks,
  startOAuthFlow,
} from './src/server/astrocadeMcp.ts';
import {
  automationWorker,
  defaultDurableStore,
} from './src/server/automationWorker.ts';
import {
  checkBrowserRunnerHealth,
  resolveSandboxAsset,
} from './src/server/browserRunner.ts';
import {
  EXPECTED_NEON_TABLES,
  NeonPostgresDurableStore,
  isConfiguredDatabaseUrl,
} from './src/server/neonStore.ts';
import { FirestoreDurableStore, LocalAtomicDurableStore } from './src/server/durableStore.ts';
import { hasRefreshableOAuthTokens, isConfiguredEncryptionSecret } from './src/server/storeShared.ts';
import { isBackgroundAiDiscoveryAllowed, isPreviewOAuthHandoffEnabled, isPreviewOAuthHandoffProtectedPath, isPreviewOAuthHandoffRouteAllowed, isSameOriginOAuthStartRequest } from './src/server/previewOAuthHandoff.ts';
import { isGitHubOAuthHandoffEnabled, isGitHubOAuthHandoffRouteAllowed } from './src/server/githubOAuthHandoff.ts';
import { qaManager } from './src/server/qaManager.ts';
import {
  getDirectInventoryReports,
  runDirectInventoryTestAndRepair,
  selectUnresolvedBugPriorityGameIds,
  mergeDirectInventoryPriorityGameIds,
  withDirectInventoryWorkerLease,
} from './src/server/directInventoryQa.ts';
import { readScreenshotBuffer } from './src/server/qaStore.ts';
import {
  loadRepairAuditStore,
  processReportIndependentVerificationAndRepair,
  recalculateStats,
  validateAndReceiveQaReport,
  type RepairAuditRecord,
} from './src/server/repairBridge.ts';
import {
  isPrivateDraftEligible,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from './src/lib/mcpSafety.ts';
import { createStructuredApiError } from './src/lib/apiJson.ts';
import { apiJsonErrorHandler, apiNotFoundHandler } from './src/server/apiMiddleware.ts';
import { aiBrainService } from './src/server/aiBrainService.ts';
import {
  aiBrainChatService,
  buildAiBrainChatGroundingContext,
  validateConversationId,
} from './src/server/aiBrainChat.ts';
import {
  authorizeDbHealthRequest,
  extractSchedulerSecretFromHeaders,
} from './src/lib/scheduler.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSION_COOKIE_NAME = 'astrocade_mcp_sid';

// This mode is an explicit, preview-only bridge for AI Studio environments where
// the preview server cannot access Firestore IAM. It stores OAuth/PKCE material
// locally with the existing encryption key, but never enables worker/game access.
const previewOAuthHandoffEnabled = isPreviewOAuthHandoffEnabled();
const githubOAuthHandoffEnabled = isGitHubOAuthHandoffEnabled();
const authenticationOnlyHandoffEnabled = previewOAuthHandoffEnabled || githubOAuthHandoffEnabled;
const previewOAuthCredentialStore = previewOAuthHandoffEnabled
  ? new LocalAtomicDurableStore({
      dir: path.resolve(process.cwd(), '.qa-data', 'preview-oauth'),
      encryptionSecret: process.env.AUTOMATION_TOKEN_KEY,
    })
  : null;

function getOAuthCredentialStore() {
  return previewOAuthCredentialStore ?? defaultDurableStore;
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string' && forwardedProto.includes('https')) {
    return true;
  }
  const appUrl = process.env.APP_URL ?? '';
  return req.secure || appUrl.startsWith('https://');
}

function attachSessionCookie(req: Request, res: Response, sessionId: string): void {
  const secure = isHttpsRequest(req);
  res.cookie(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/',
    maxAge: 1000 * 60 * 60 * 6,
  });
}

async function checkFirestoreFreeTierReadiness(): Promise<{ ready: boolean; reason?: string }> {
  if (!(defaultDurableStore instanceof FirestoreDurableStore)) {
    return { ready: false, reason: 'The existing Firestore backend is not active.' };
  }
  try {
    const connectivity = await defaultDurableStore.verifyReadOnlyConnectivity();
    if (!connectivity.connected) {
      return { ready: false, reason: 'The existing Firestore database is not reachable.' };
    }
    if (connectivity.freeTier !== true && connectivity.freeTierLimited !== true) {
      return {
        ready: false,
        reason: 'The existing Firestore database is neither standard free-tier eligible nor marked free-tier-limited for AI shared quota. Paid database reads/writes and game access remain blocked.',
      };
    }
    if (!isConfiguredEncryptionSecret(process.env.AUTOMATION_TOKEN_KEY)) {
      return { ready: false, reason: 'AUTOMATION_TOKEN_KEY is missing or invalid.' };
    }
    return { ready: true };
  } catch (error) {
    return {
      ready: false,
      reason: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    };
  }
}

function resolveSession(req: Request, res: Response) {
  const headerSid =
    typeof req.headers['x-astrocade-session'] === 'string'
      ? req.headers['x-astrocade-session']
      : undefined;
  const cookieSid =
    typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
      ? req.cookies[SESSION_COOKIE_NAME]
      : undefined;

  const session = resolveBrowserSession(headerSid || cookieSid);
  attachSessionCookie(req, res, session.id);
  return session;
}

async function resolveOrRestoreSession(req: Request, res: Response) {
  let session = resolveSession(req, res);
  if (
    session.oauthStatus !== 'authenticated' &&
    !session.pendingState &&
    !session.oauthExpired
  ) {
    // Startup restoration may already have created an authenticated session
    // under a new server-side ID while the browser still holds its old cookie.
    // Reattach that session instead of creating a fresh unauthenticated one.
    const latestAuthenticated = findLatestAuthenticatedSession();
    if (latestAuthenticated) {
      session = latestAuthenticated;
      attachSessionCookie(req, res, session.id);
      return session;
    }

    if (!previewOAuthHandoffEnabled) {
      const readiness = await checkFirestoreFreeTierReadiness();
      if (!readiness.ready) return session;
    }
    const restored = await restoreSessionOnStartup(() =>
      getOAuthCredentialStore().loadEncryptedOAuthCredentials()
    );
    if (restored.restored && restored.session) {
      session = restored.session;
      attachSessionCookie(req, res, session.id);
    }
  }
  return session;
}

async function guardFirestoreGameAccess(
  res: Response,
  requireOAuthCredentials = true,
): Promise<boolean> {
  const readiness = await checkFirestoreFreeTierReadiness();
  if (!readiness.ready) {
    res.status(503).json({
      error: readiness.reason || 'Firestore infrastructure is not ready.',
      gameAccessStarted: false,
      publishingBlocked: true,
    });
    return false;
  }
  if (requireOAuthCredentials) {
    try {
      const snapshot = await defaultDurableStore.loadEncryptedOAuthCredentials();
      if (!hasRefreshableOAuthTokens(snapshot?.tokens)) {
        res.status(503).json({
          error: 'Game access is blocked because Firestore has no complete refreshable Astrocade OAuth credential (both access and refresh tokens are required).',
          gameAccessStarted: false,
          publishingBlocked: true,
        });
        return false;
      }
    } catch (error) {
      res.status(503).json({
        error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        gameAccessStarted: false,
        publishingBlocked: true,
      });
      return false;
    }
  }
  return true;
}

// OAuth authorization is not game access. In the explicit AI Studio preview
// mode it may use an encrypted local PKCE/token snapshot so the browser can
// hand off ciphertext to Firestore. Every MCP/game route keeps the strict
// Firestore/WIF gate above.
async function guardOAuthAuthorization(res: Response): Promise<boolean> {
  if (process.env.AUTOMATION_PREFLIGHT_READ_ONLY === 'true') {
    res.status(503).json({ error: 'OAuth authorization is disabled during read-only infrastructure preflight.' });
    return false;
  }
  if (!isConfiguredEncryptionSecret(process.env.AUTOMATION_TOKEN_KEY)) {
    res.status(503).json({ error: 'OAuth authorization requires the existing server-side AUTOMATION_TOKEN_KEY.' });
    return false;
  }
  if (previewOAuthHandoffEnabled && previewOAuthCredentialStore) return true;
  const readiness = await checkFirestoreFreeTierReadiness();
  if (!readiness.ready) {
    res.status(503).json({
      error: readiness.reason || 'Firestore infrastructure is not ready for OAuth credential persistence.',
      publishingBlocked: true,
    });
    return false;
  }
  return true;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveCliArgValue(flagName: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === `--${flagName}` && i + 1 < args.length) {
      return args[i + 1];
    }
    if (arg.startsWith(`--${flagName}=`)) {
      return arg.slice(flagName.length + 3);
    }
  }
  return undefined;
}

function resolveServerPort(): number {
  const cliPortRaw = resolveCliArgValue('port');
  if (cliPortRaw && Number(cliPortRaw) > 0) {
    return Number(cliPortRaw);
  }

  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT) || 3000;

  // In nginx-fronted dev containers, PORT may inherit NGINX_PORT (8080); always bind DEFAULT_APP_PORT (3000) cleanly
  if (envPort > 0 && !(nginxPort > 0 && envPort === nginxPort)) {
    return envPort;
  }

  return defaultAppPort;
}

function resolveServerHost(): string {
  return resolveCliArgValue('host') || process.env.HOST || '0.0.0.0';
}

async function startServer(): Promise<void> {
  if (process.env.ASTROCADE_GITHUB_OAUTH_HANDOFF === 'true' && !githubOAuthHandoffEnabled) {
    throw new Error('GitHub OAuth handoff was requested but its owner/repository/WIF/firestore/HTTPS safety gate did not pass. Refusing to start in normal mode.');
  }
  const oauthCredentialStore = getOAuthCredentialStore();
  setCredentialPersistenceHooks({
    onLoad: async () => oauthCredentialStore.loadEncryptedOAuthCredentials(),
    onSave: async (snapshot, expectedSnapshot) => {
      if (!oauthCredentialStore.saveEncryptedOAuthCredentialsIfUnchanged) {
        throw new Error('The configured durable store does not support atomic OAuth credential compare-and-set; refusing to save.');
      }
      await oauthCredentialStore.saveEncryptedOAuthCredentialsIfUnchanged(snapshot, expectedSnapshot);
    },
    onClear: async () => {
      await oauthCredentialStore.clearEncryptedOAuthCredentials();
    },
    onClearIfUnchanged: async (expectedSnapshot) => {
      if (!oauthCredentialStore.clearEncryptedOAuthCredentialsIfUnchanged) {
        throw new Error('The configured durable store does not support atomic OAuth credential compare-and-set; refusing to clear.');
      }
      await oauthCredentialStore.clearEncryptedOAuthCredentialsIfUnchanged(expectedSnapshot);
    },
  });

  const preflightReadOnly = process.env.AUTOMATION_PREFLIGHT_READ_ONLY === 'true';
  if (!preflightReadOnly) {
    if (githubOAuthHandoffEnabled) {
      await restoreSessionOnStartup(() => defaultDurableStore.loadEncryptedOAuthCredentials());
      console.log('[Startup] GitHub-centred OAuth handoff mode is active. Encrypted Firestore/WIF persistence is enabled; worker recovery, game access and publishing remain blocked.');
    } else if (previewOAuthHandoffEnabled && previewOAuthCredentialStore) {
      // Preview-only OAuth bootstrap: restore the local encrypted snapshot, but
      // never recover/start the worker or access game inventory in this mode.
      await restoreSessionOnStartup(() => previewOAuthCredentialStore.loadEncryptedOAuthCredentials());
      console.log('[Startup] Preview OAuth handoff mode is active. OAuth/PKCE uses local encrypted storage; worker recovery and game access remain blocked pending GitHub WIF verification.');
    } else {
      const readiness = await checkFirestoreFreeTierReadiness();
      if (readiness.ready) {
        try {
          await automationWorker.recoverOnStartup();
        } catch (err) {
          console.warn(
            '[Startup] Durable automation store recovery deferred:',
            sanitizeDiagnosticText(err instanceof Error ? err.message : String(err))
          );
        }

        await restoreSessionOnStartup(() => defaultDurableStore.loadEncryptedOAuthCredentials());
      } else {
        console.log(
          '[Startup] Worker recovery and OAuth restoration skipped until Firestore is reachable, documented free-tier eligible, and encryption is configured:',
          readiness.reason
        );
      }
    }
  } else {
    console.log('[Startup] Read-only infrastructure preflight mode: worker recovery and OAuth session restoration are disabled.');
  }

  const app = express();
  const port = resolveServerPort();
  const host = resolveServerHost();

  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(cookieParser());

  // Authentication-only preview is default-deny for every API/auth/sandbox path.
  // The app shell and static assets remain available so the owner can complete
  // OAuth and explicitly sync the encrypted credential envelope.
  app.use((req, res, next) => {
    if (
      authenticationOnlyHandoffEnabled &&
      isPreviewOAuthHandoffProtectedPath(req.path) &&
      !(githubOAuthHandoffEnabled
        ? isGitHubOAuthHandoffRouteAllowed(req.method, req.path)
        : isPreviewOAuthHandoffRouteAllowed(req.method, req.path))
    ) {
      res.status(423).json({
        error: 'This temporary GitHub-centred OAuth handoff server is authentication-only. Only owner-authorized OAuth start/callback and safe read-only status endpoints are available; game inventory, MCP, QA, repairs, worker recovery, scheduler and publishing routes remain blocked.',
        gameAccessStarted: false,
        publishingBlocked: true,
        oauthBootstrapMode: githubOAuthHandoffEnabled ? 'github_oauth_handoff' : 'authentication_only_encrypted_preview',
      });
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    const aiBrain = aiBrainService.getState();
    const authenticatedSession = findLatestAuthenticatedSession();
    res.json({
      ok: true,
      readOnlyEnforced: authenticationOnlyHandoffEnabled,
      publishingBlocked: true,
      oauthBootstrapMode: githubOAuthHandoffEnabled ? 'github_oauth_handoff' : previewOAuthHandoffEnabled ? 'authentication_only_encrypted_preview' : 'durable',
      oauthStatus: authenticatedSession?.oauthStatus ?? 'unauthenticated',
      oauthExpired: authenticatedSession?.oauthExpired === true,
      storageBackend: defaultDurableStore.getStorageStatus().backend,
      geminiConfigured: aiBrain.geminiHealth.configured,
      aiBrainStatus: aiBrain.status,
    });
  });

  app.get('/api/compatibility', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      const report = await runCompatibilityProbe(session);
      res.json({ report, state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.get('/api/status', async (req, res) => {
    const session = await resolveOrRestoreSession(req, res);
    res.json({ state: serializeSessionState(session), sessionId: session.id });
  });

  app.get('/api/oauth/encrypted-credential-envelope', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      if (
        session.oauthStatus !== 'authenticated' ||
        !session.tokens?.access_token ||
        !session.tokens.refresh_token
      ) {
        res.status(409).json({
          error: 'Complete the Astrocade OAuth connection before syncing encrypted credentials.',
        });
        return;
      }

      const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;
      if (!isConfiguredEncryptionSecret(encryptionSecret)) {
        res.status(503).json({
          error: 'Server-side credential encryption is not configured.',
        });
        return;
      }

      const envelope = createEncryptedOAuthCredentialEnvelope(session, encryptionSecret);
      if (!envelope) {
        res.status(409).json({
          error: 'No complete authenticated OAuth credential snapshot is available to encrypt.',
        });
        return;
      }

      // The browser receives only AES-256-GCM ciphertext. Access tokens,
      // refresh tokens, PKCE verifiers and the encryption key stay server-side.
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('Vary', 'Cookie');
      res.status(200).json({
        envelope,
        savedAt: new Date().toISOString(),
        encrypted: true,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.post('/api/oauth/start', async (req, res) => {
    if (
      authenticationOnlyHandoffEnabled &&
      !isSameOriginOAuthStartRequest(
        req.get('origin'),
        process.env.APP_URL,
        `${req.protocol}://${req.get('host')}`,
      )
    ) {
      res.status(403).json({ error: 'OAuth initiation must originate from this temporary handoff application origin.' });
      return;
    }
    if (!(await guardOAuthAuthorization(res))) return;
    const session = await resolveOrRestoreSession(req, res);
    try {
      const { authorizationUrl } = await startOAuthFlow(session);
      res.json({
        authorizationUrl,
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    } catch (err) {
      res.status(502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  // Handle both /auth/callback and /auth/callback/ per OAuth redirect reliability rules
  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    if (!(await guardOAuthAuthorization(res))) return;
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    const error = typeof req.query.error === 'string' ? req.query.error : undefined;
    const errorDescription =
      typeof req.query.error_description === 'string' ? req.query.error_description : undefined;

    const cookieSid =
      typeof req.cookies?.[SESSION_COOKIE_NAME] === 'string'
        ? req.cookies[SESSION_COOKIE_NAME]
        : undefined;
    let matchedByState = state ? getSessionByOAuthState(state) : undefined;
    if (!matchedByState && state) {
      try {
        matchedByState =
          (await restorePendingOAuthSession(state, () =>
            getOAuthCredentialStore().loadEncryptedOAuthCredentials()
          )) ?? undefined;
      } catch (restoreError) {
        console.warn(
          '[OAuthCallback] Encrypted pending-state restoration failed:',
          sanitizeDiagnosticText(restoreError instanceof Error ? restoreError.message : String(restoreError))
        );
      }
    }
    if (authenticationOnlyHandoffEnabled && (!state || !matchedByState)) {
      res.status(400).send('This Astrocade OAuth attempt could not be matched to its encrypted PKCE state. Start a new connection from this temporary handoff.');
      return;
    }
    const session = matchedByState ?? getOrCreateSession(cookieSid);
    attachSessionCookie(req, res, session.id);

    try {
      await completeOAuthCallback({
        session,
        code,
        state,
        error,
        errorDescription,
      });
      if (!authenticationOnlyHandoffEnabled) {
        await automationWorker.notifyOAuthReconnected();
      }

      res.status(200).send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Astrocade Authorization Complete</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { max-width: 420px; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; text-align: center; }
      h1 { font-size: 18px; margin: 0 0 8px; }
      p { font-size: 14px; color: #475569; margin: 0 0 16px; line-height: 1.5; }
      button { background: #0f172a; color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font-size: 14px; font-weight: 500; cursor: pointer; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Astrocade Authentication Successful</h1>
      <p>${escapeHtml(previewOAuthHandoffEnabled
        ? 'OAuth completed and encrypted locally for this preview. Return to the dashboard and upload the encrypted credential envelope to the existing Firestore database. Game access remains blocked until GitHub WIF verifies credential restoration.'
        : 'Tokens are stored securely on the server. Returning to Astrocade Connection Tester…')}</p>
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var payload = { type: 'OAUTH_AUTH_SUCCESS', sessionId: ${JSON.stringify(session.id)}, previewOAuthHandoff: ${JSON.stringify(previewOAuthHandoffEnabled)} };
        if (window.opener) {
          window.opener.postMessage(payload, window.location.origin);
          setTimeout(function () { window.close(); }, 350);
        } else {
          window.location.replace('/');
        }
      })();
    </script>
  </body>
</html>`);
    } catch (err) {
      const safeError = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      res.status(400).send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Astrocade Authorization Error</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #fef2f2; color: #7f1d1d; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { max-width: 440px; background: #fff; border: 1px solid #fecaca; border-radius: 12px; padding: 24px; }
      h1 { font-size: 18px; margin: 0 0 8px; color: #991b1b; }
      p { font-size: 14px; color: #450a0a; margin: 0 0 16px; line-height: 1.5; word-break: break-word; }
      button { background: #991b1b; color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font-size: 14px; font-weight: 500; cursor: pointer; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Astrocade Authorization Failed</h1>
      <p>${escapeHtml(safeError)}</p>
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var payload = {
          type: 'OAUTH_AUTH_ERROR',
          error: ${JSON.stringify(safeError)},
          sessionId: ${JSON.stringify(session.id)}
        };
        if (window.opener) {
          window.opener.postMessage(payload, window.location.origin);
        }
      })();
    </script>
  </body>
</html>`);
    }
  });

  app.post('/api/mcp/connect', async (req, res) => {
    const session = await resolveOrRestoreSession(req, res);
    try {
      await connectAndDiscoverMcp(session);
      await flushPendingCredentialSaves({ throwOnError: true });
      res.json({ state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      await flushPendingCredentialSaves({ throwOnError: false });
      res.status(session.oauthExpired ? 401 : 502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/mcp/games', async (req, res) => {
    const session = await resolveOrRestoreSession(req, res);
    try {
      await fetchMyGames(session);
      await flushPendingCredentialSaves({ throwOnError: true });
      res.json({ state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      await flushPendingCredentialSaves({ throwOnError: false });
      res.status(session.oauthExpired ? 401 : 502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/mcp/games/:gameId/pull', async (req, res) => {
    const session = await resolveOrRestoreSession(req, res);
    const gameId = req.params.gameId;
    try {
      await pullSelectedGame(session, gameId);
      await flushPendingCredentialSaves({ throwOnError: true });
      res.json({ state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      await flushPendingCredentialSaves({ throwOnError: false });
      res.status(session.oauthExpired ? 401 : 502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/disconnect', async (req, res) => {
    const session = resolveSession(req, res);
    await disconnectSession(session);
    res.json({ state: serializeSessionState(session), sessionId: session.id });
  });

  // --- Phase 2: Automated Gameplay QA Routes ---

  // Local isolated HTTP sandbox for running pulled Astrocade game bundles in real Chromium
  app.get('/qa-sandbox/:sandboxId/*', (req, res) => {
    const sandboxId = req.params.sandboxId;
    const wildcardParams = req.params as Record<string, string | undefined>;
    const assetPath = wildcardParams['0'] || 'index.html';
    const asset = resolveSandboxAsset(sandboxId, assetPath);
    if (!asset) {
      res.status(404).send('Game bundle asset not found');
      return;
    }
    res.setHeader('Content-Type', asset.contentType);
    res.send(asset.content);
  });

  app.get('/api/qa/screenshots/:screenshotId', async (req, res) => {
    // QA screenshots can contain private game content and must never be served
    // anonymously or through shared caches.
    const session = await resolveOrRestoreSession(req, res);
    if (session.oauthStatus !== 'authenticated') {
      res.status(401).json(
        createStructuredApiError({
          status: 401,
          errorCode: 'AUTHENTICATION_REQUIRED',
          message: 'Reconnect your Astrocade account to view QA screenshots.',
        })
      );
      return;
    }

    const png = readScreenshotBuffer(req.params.screenshotId);
    if (!png) {
      res.status(404).json(
        createStructuredApiError({
          status: 404,
          errorCode: 'SCREENSHOT_NOT_FOUND',
          message: 'Screenshot not found.',
        })
      );
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(png);
  });

  app.get('/api/qa/browser-health', async (req, res) => {
    const session = await resolveOrRestoreSession(req, res);
    const runner = await checkBrowserRunnerHealth();
    res.json({
      browserRunner: runner,
      state: serializeSessionState(session),
      sessionId: session.id,
    });
  });

  // Direct inventory QA is deliberately separate from qaManager's resumable batch queue.
  app.post('/api/qa/direct-inventory/run', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const session = await resolveOrRestoreSession(req, res);
    try {
      if (session.mcpStatus !== 'connected') {
        await connectAndDiscoverMcp(session);
      }
      // Fresh read-only inventory, explicitly bypassing qaManager.syncInventory and its queue state.
      const games = await fetchMyGames(session, { syncQueue: false });
      await flushPendingCredentialSaves({ throwOnError: true });
      const durableStore = defaultDurableStore;
      if (!durableStore.saveDirectInventoryQaReports || !durableStore.loadDirectInventoryQaReports) {
        return res.status(503).json({
          error: 'The configured durable store does not support Direct Inventory report persistence; no batch was started.',
          batchStarted: false,
          publishingBlocked: true,
          separatePublishingActive: false,
        });
      }
      const leaseHolderId = `direct-inventory:${process.env.GITHUB_RUN_ID || 'local'}:${randomUUID()}`;
      const leaseResult = await withDirectInventoryWorkerLease(durableStore, leaseHolderId, async (assertLease) => {
        assertLease();
        const previousReports = await durableStore.loadDirectInventoryQaReports!();
        const unresolvedPriorityGameIds = selectUnresolvedBugPriorityGameIds(previousReports, Date.now(), games.length);
        const priorityGameIds = mergeDirectInventoryPriorityGameIds(req.body?.priorityGameIds, unresolvedPriorityGameIds, games.length);
        const result = await runDirectInventoryTestAndRepair({
          games,
          bridge: createQaBridge(session),
          localBaseUrl: 'http://127.0.0.1:' + port,
          autoRepair: req.body?.autoRepair === true,
          assertLease,
          maxGames: Number.isFinite(Number(req.body?.maxGames)) ? Number(req.body.maxGames) : 40,
          batchIndex: Number.isInteger(Number(req.body?.batchIndex)) && Number(req.body.batchIndex) >= 0 ? Number(req.body.batchIndex) : undefined,
          batchSize: Number.isInteger(Number(req.body?.batchSize)) && Number(req.body.batchSize) > 0 ? Number(req.body.batchSize) : undefined,
          priorityGameIds,
          persistReports: (reports) => durableStore.saveDirectInventoryQaReports!(reports),
        });
        let durableReportsSaved = false;
        let durableReportsError: string | undefined;
        try {
          await durableStore.saveDirectInventoryQaReports!(getDirectInventoryReports());
          durableReportsSaved = true;
        } catch (storageError) {
          durableReportsError = sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError));
          console.error('[DirectInventory] Durable report persistence failed:', durableReportsError);
        }
        return {
          result,
          durableReportsSaved,
          durableReportsError,
          reports: getDirectInventoryReports(),
        };
      });
      if (!leaseResult.acquired) {
        const lockHolder = await durableStore.getLockHolder().catch(() => null);
        return res.status(409).json({
          error: 'Another worker holds the shared daily_worker lease. Direct Inventory did not start.',
          lockHolder,
          batchStarted: false,
          publishingBlocked: true,
          separatePublishingActive: false,
        });
      }
      res.json({
        ...leaseResult.value,
        queueIndependent: true,
        publishingBlocked: true,
        separatePublishingActive: false,
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    } catch (err) {
      await flushPendingCredentialSaves({ throwOnError: false });
      res.status(session.oauthExpired ? 401 : 502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        queueIndependent: true,
        publishingBlocked: true,
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.get('/api/qa/direct-inventory/reports', async (req, res) => {
    const session = resolveSession(req, res);
    if (
      session.oauthStatus !== 'authenticated' ||
      session.oauthExpired ||
      !session.tokens?.access_token
    ) {
      res.status(401).json({
        error: 'Connect Astrocade before syncing private QA report summaries.',
        reports: {},
        durableReportsAvailable: false,
        publishingBlocked: true,
      });
      return;
    }

    // This endpoint serves a sanitized report snapshot to the authenticated
    // browser. It must remain usable in the AI Studio preview, where the app
    // server may not have Firestore IAM. The browser writes the owner-scoped
    // mirror using Firebase Auth; WIF readiness is reported separately.
    const readiness = await checkFirestoreFreeTierReadiness();
    let reports: Record<string, unknown> = getDirectInventoryReports();
    let durableReportsAvailable = false;
    if (readiness.ready && defaultDurableStore.loadDirectInventoryQaReports) {
      try {
        const durableReports = await defaultDurableStore.loadDirectInventoryQaReports();
        reports = { ...durableReports, ...reports };
        durableReportsAvailable = true;
      } catch (storageError) {
        console.error(
          '[DirectInventory] Durable report read failed:',
          sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError))
        );
      }
    }
    res.json({
      reports,
      durableReportsAvailable,
      storageBackend: defaultDurableStore.getStorageStatus().backend,
      workerBackendReady: readiness.ready,
      workerBackendReason: readiness.reason,
      queueIndependent: true,
      publishingBlocked: true,
    });
  });

  app.post('/api/qa/games/:gameId/test', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const session = resolveSession(req, res);
    const gameId = req.params.gameId;
    const autoRepairPrivateDrafts = Boolean(req.body?.autoRepairPrivateDrafts);
    const game = session.games.find((g) => g.id === gameId);

    if (!game) {
      res.status(404).json({
        error: `Game "${gameId}" not found in current session inventory. Refresh inventory first.`,
        state: serializeSessionState(session),
        sessionId: session.id,
      });
      return;
    }

    try {
      const localBaseUrl = `http://127.0.0.1:${port}`;
      const report = await qaManager.testSingleGame({
        game,
        bridge: createQaBridge(session),
        localBaseUrl,
        autoRepairPrivateDrafts,
      });
      res.json({ report, state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      res.status(502).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/qa/games/:gameId/repair', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const session = resolveSession(req, res);
    const gameId = req.params.gameId;
    const game = session.games.find((g) => g.id === gameId);

    if (!game) {
      res.status(404).json({
        error: `Game "${gameId}" not found in current session inventory.`,
        state: serializeSessionState(session),
        sessionId: session.id,
      });
      return;
    }

    try {
      const localBaseUrl = `http://127.0.0.1:${port}`;
      const report = await qaManager.repairSingleGame({
        game,
        bridge: createQaBridge(session),
        localBaseUrl,
      });
      res.json({ report, state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      res.status(400).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/qa/reports', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const result = validateAndReceiveQaReport(req.body);
    if (!result.valid) {
      res.status(400).json({ error: result.error });
      return;
    }
    if (result.record) {
      if (!defaultDurableStore.saveRepairAuditRecord) {
        res.status(503).json({ success: false, error: 'The configured durable store does not support repair-audit persistence.' });
        return;
      }
      try {
        await defaultDurableStore.saveRepairAuditRecord(result.record);
      } catch (storageError) {
        res.status(503).json({
          success: false,
          error: 'The repair report was accepted locally, but its durable audit record could not be saved.',
          persistenceError: sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError)),
          reportId: result.reportId,
        });
        return;
      }
    }
    res.json({ success: true, reportId: result.reportId, record: result.record });
  });

  app.get('/api/qa/reports/audit', async (_req, res) => {
    const readiness = await checkFirestoreFreeTierReadiness();
    if (!readiness.ready) {
      res.status(503).json({ error: readiness.reason, reports: [], publishingBlocked: true });
      return;
    }
    const store = loadRepairAuditStore();
    if (!defaultDurableStore.loadRepairAuditRecords && defaultDurableStore.getStorageStatus().backend === 'firestore') {
      res.status(503).json({ error: 'Firestore repair-audit history is unavailable from the configured durable store.' });
      return;
    }
    if (defaultDurableStore.loadRepairAuditRecords) {
      try {
        const dbRecords = await defaultDurableStore.loadRepairAuditRecords();
        for (const rec of dbRecords) {
          const typed = rec as unknown as RepairAuditRecord;
          if (typed.reportId && !store.reports[typed.reportId]) {
            store.reports[typed.reportId] = typed;
          }
        }
        recalculateStats(store);
      } catch (storageError) {
        if (defaultDurableStore.getStorageStatus().backend === 'firestore') {
          res.status(503).json({
            error: 'Firestore repair-audit history could not be read; stale local-only results were not presented as complete.',
            persistenceError: sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError)),
          });
          return;
        }
      }
    }
    res.json(store);
  });

  app.post('/api/qa/reports/:reportId/verify-and-repair', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const session = resolveSession(req, res);
    const reportId = req.params.reportId;
    try {
      const localBaseUrl = `http://127.0.0.1:${port}`;
      const record = await processReportIndependentVerificationAndRepair({
        reportId,
        bridge: createQaBridge(session),
        localBaseUrl,
      });
      if (!defaultDurableStore.saveRepairAuditRecord) {
        res.status(503).json({
          success: false,
          error: 'The verification result was produced, but the configured durable store does not support repair-audit persistence.',
          record,
          state: serializeSessionState(session),
          sessionId: session.id,
        });
        return;
      }
      try {
        await defaultDurableStore.saveRepairAuditRecord(record);
      } catch (storageError) {
        res.status(503).json({
          success: false,
          error: 'The verification result was produced, but its durable audit record could not be saved.',
          persistenceError: sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError)),
          record,
          state: serializeSessionState(session),
          sessionId: session.id,
        });
        return;
      }
      res.json({ success: true, record, state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      res.status(400).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  app.post('/api/qa/batch/start', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    const session = resolveSession(req, res);
    if (session.games.length === 0) {
      res.status(400).json({
        error: 'Retrieve your real Astrocade game inventory first before starting batch QA.',
        state: serializeSessionState(session),
        sessionId: session.id,
      });
      return;
    }
    const batchSize =
      typeof req.body?.batchSize === 'number' && req.body.batchSize > 0
        ? Math.min(50, Math.floor(req.body.batchSize))
        : 10;
    const autoRepairPrivateDrafts = Boolean(req.body?.autoRepairPrivateDrafts);
    const localBaseUrl = `http://127.0.0.1:${port}`;

    qaManager.startOrResumeBatch({
      games: session.games,
      bridge: createQaBridge(session),
      localBaseUrl,
      batchSize,
      autoRepairPrivateDrafts,
    });

    res.json({ state: serializeSessionState(session), sessionId: session.id });
  });

  app.post('/api/qa/batch/pause', (req, res) => {
    const session = resolveSession(req, res);
    qaManager.pauseBatch();
    res.json({ state: serializeSessionState(session), sessionId: session.id });
  });

  app.post('/api/qa/batch/stop', (req, res) => {
    const session = resolveSession(req, res);
    qaManager.stopBatch();
    res.json({ state: serializeSessionState(session), sessionId: session.id });
  });

  app.post('/api/qa/batch/reset', async (req, res) => {
    const session = resolveSession(req, res);
    try {
      await qaManager.resetProgress(session.games);
      res.json({ state: serializeSessionState(session), sessionId: session.id });
    } catch (err) {
      res.status(409).json({
        error: err instanceof Error ? err.message : 'Could not safely reset QA progress.',
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    }
  });

  // --- Embedded AI Brain Routes ---
  const buildSystemHealthPayload = (gamesCountSource?: number) => {
    const qaSnap = qaManager.getSnapshot([]);
    return aiBrainService.getHealthReport({
      storageBackend: defaultDurableStore.getStorageStatus().backend,
      browserConnected: qaSnap.browserRunner.connected,
      reportsCount: gamesCountSource ?? Object.keys(qaSnap.qaReports).length,
    });
  };

  app.get('/api/ai/brain/status', (_req, res) => {
    try {
      res.json({
        ok: true,
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'AI_BRAIN_STATUS_FAILED',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.get('/api/ai/brain/health', (_req, res) => {
    try {
      res.json({
        ok: true,
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'AI_BRAIN_HEALTH_FAILED',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.get('/api/ai/brain/models', async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
      if (refresh) {
        await aiBrainService.ensureDiscoveredCandidateModels({ forceRefresh: true });
      }
      const aiBrain = aiBrainService.getState();
      res.json({
        ok: true,
        discoveryStatus: aiBrain.geminiHealth.discoveryStatus,
        discoveredModelsCount: aiBrain.geminiHealth.discoveredModelsCount,
        selectedModel: aiBrain.geminiHealth.selectedModel,
        primaryModel: aiBrain.geminiHealth.primaryModel,
        fallbackModel: aiBrain.geminiHealth.fallbackModel,
        fallbackModels: aiBrain.geminiHealth.fallbackModels,
        discoveredModels: aiBrain.geminiHealth.discoveredModels,
        geminiHealth: aiBrain.geminiHealth,
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'GEMINI_MODELS_LIST_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/verify-connection', async (req, res) => {
    try {
      const forceDiscovery = req.body?.forceDiscovery !== false;
      const geminiHealth = await aiBrainService.verifyGeminiConnection({
        checkFallbackAvailability: true,
        forceDiscovery,
      });
      const healthy =
        geminiHealth.connectionStatus === 'connected' ||
        geminiHealth.connectionStatus === 'degraded_fallback';
      res.status(healthy ? 200 : 503).json({
        ok: healthy,
        geminiHealth,
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
        ...(healthy
          ? {}
          : {
              error:
                geminiHealth.quotaError ||
                geminiHealth.lastError ||
                'Gemini model discovery and verification failed.',
              errorCode:
                geminiHealth.connectionStatus === 'unconfigured'
                  ? 'GEMINI_API_KEY_MISSING'
                  : geminiHealth.connectionStatus === 'quota_limited'
                    ? 'GEMINI_QUOTA_EXCEEDED'
                    : 'GEMINI_CONNECTION_FAILED',
            }),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'GEMINI_VERIFY_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.get('/api/ai/brain/controlled-candidate', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      const candidate = aiBrainService.selectControlledCandidate(session.games);
      res.json({
        ok: true,
        candidate,
        inventoryCount: session.games.length,
        aiBrain: aiBrainService.getState(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CONTROLLED_CANDIDATE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/analyze/:gameId', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      const gameId = req.params.gameId;
      const game = session.games.find((g) => g.id === gameId);
      const report = qaManager.getSnapshot(session.games).qaReports[gameId];
      if (!game || !report) {
        res.status(404).json(
          createStructuredApiError({
            status: 404,
            errorCode: 'QA_REPORT_NOT_FOUND',
            message: 'Game or QA report not found in current session.',
          })
        );
        return;
      }

      const evaluation = await aiBrainService.evaluateGameEvidence({ game, report });
      const status = evaluation.analysisSucceeded ? 200 : 502;
      res.status(status).json({
        ok: evaluation.analysisSucceeded,
        evaluation,
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
        ...(evaluation.analysisSucceeded
          ? {}
          : {
              error: evaluation.error || evaluation.diagnosis,
              errorCode: 'GEMINI_ANALYSIS_FAILED',
            }),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'AI_ANALYZE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/run-autonomous', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      const snapshot = qaManager.getSnapshot(session.games);
      const reports = snapshot.qaReports;
      const bridge = createQaBridge(session);
      const localBaseUrl = `http://127.0.0.1:${port}`;

      let evaluatedCount = 0;
      let repairedCount = 0;

      for (const game of session.games) {
        if (!isPrivateDraftEligible(game) || !verifyStrictPrivateUnpublishedDraft(game).eligible) {
          continue;
        }
        if (aiBrainService.hasAlreadyRepaired(game.id)) {
          continue;
        }
        const report = reports[game.id];
        if (!report || report.finalStatus !== 'FAIL' || report.bugsDiscovered.length === 0) {
          continue;
        }

        evaluatedCount++;
        const pulled = await bridge.pullGameForQa(game.id).catch(() => null);
        const filesMap = pulled?.filesMap;

        const evaluation = await aiBrainService.evaluateGameEvidence({ game, report, filesMap });
        if (!evaluation.analysisSucceeded) {
          res.status(502).json({
            ok: false,
            error: evaluation.error || 'Gemini analysis failed; autonomous cycle stopped safely.',
            errorCode: 'GEMINI_ANALYSIS_FAILED',
            evaluatedCount,
            repairedCount,
            aiBrain: aiBrainService.getState(),
            systemHealth: buildSystemHealthPayload(),
          });
          return;
        }

        if (evaluation.recommendedAction === 'repair' && filesMap) {
          const repairResult = await qaManager
            .repairSingleGame({
              game,
              bridge,
              localBaseUrl,
            })
            .catch(() => null);

          if (
            repairResult &&
            (repairResult.finalStatus === 'REPAIRED_RETEST_PASSED' ||
              repairResult.repairRecord?.savedToAstrocade)
          ) {
            repairedCount++;
          }
        } else if (evaluation.recommendedAction === 'review') {
          aiBrainService.recordAwaitingInvestigation(game.id, game.title);
        }
      }

      res.json({
        ok: true,
        success: true,
        evaluatedCount,
        repairedCount,
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
        state: serializeSessionState(session),
        sessionId: session.id,
      });
    } catch (err) {
      res.status(500).json({
        ...createStructuredApiError({
          status: 500,
          errorCode: 'AUTONOMOUS_CYCLE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        }),
        aiBrain: aiBrainService.getState(),
      });
    }
  });

  // --- Embedded AI Brain Interactive Chat Routes (Strictly Read-Only) ---

  const loadMergedAuditData = async () => {
    const store = loadRepairAuditStore();
    if (defaultDurableStore.loadRepairAuditRecords) {
      try {
        const dbRecords = await defaultDurableStore.loadRepairAuditRecords();
        for (const rec of dbRecords) {
          const typed = rec as unknown as RepairAuditRecord;
          if (typed.reportId && !store.reports[typed.reportId]) {
            store.reports[typed.reportId] = typed;
          }
        }
        recalculateStats(store);
      } catch (storageError) {
        if (defaultDurableStore.getStorageStatus().backend === 'firestore') {
          throw new Error(
            'Firestore repair-audit history could not be loaded for AI Brain context: ' +
            sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError))
          );
        }
        // Neon may be temporarily unavailable; retain the existing local view only for that legacy backend.
      }
    } else if (defaultDurableStore.getStorageStatus().backend === 'firestore') {
      throw new Error('Firestore repair-audit history is unavailable from the configured durable store.');
    }
    return {
      stats: store.stats,
      records: Object.values(store.reports).sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      ),
    };
  };

  app.get('/api/ai/brain/chat/conversations', async (req, res) => {
    try {
      const session = resolveSession(req, res);
      const conversations = await aiBrainChatService.listConversations(50, session.id);
      res.json({
        ok: true,
        conversations,
        storageBackend: aiBrainChatService.getStorageBackendLabel(),
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CHAT_CONVERSATIONS_LIST_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/chat/conversations', async (req, res) => {
    try {
      const session = resolveSession(req, res);
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      const conversation = await aiBrainChatService.createConversation(title, session.id);
      res.status(201).json({
        ok: true,
        conversation: {
          ...conversation,
          messages: [],
        },
        storageBackend: aiBrainChatService.getStorageBackendLabel(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CHAT_CONVERSATION_CREATE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.get('/api/ai/brain/chat/conversations/:conversationId', async (req, res) => {
    try {
      const session = resolveSession(req, res);
      const validId = validateConversationId(req.params.conversationId);
      if (!validId) {
        res.status(400).json(
          createStructuredApiError({
            status: 400,
            errorCode: 'INVALID_CONVERSATION_ID',
            message: 'Invalid conversationId parameter.',
          })
        );
        return;
      }

      const conversation = await aiBrainChatService.getConversation(validId, session.id);
      if (!conversation) {
        res.status(404).json(
          createStructuredApiError({
            status: 404,
            errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
            message: 'Chat conversation not found.',
          })
        );
        return;
      }

      res.json({
        ok: true,
        conversation,
        storageBackend: aiBrainChatService.getStorageBackendLabel(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CHAT_CONVERSATION_LOAD_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/chat/conversations/:conversationId/clear', async (req, res) => {
    try {
      const session = resolveSession(req, res);
      const validId = validateConversationId(req.params.conversationId);
      if (!validId) {
        res.status(400).json(
          createStructuredApiError({
            status: 400,
            errorCode: 'INVALID_CONVERSATION_ID',
            message: 'Invalid conversationId parameter.',
          })
        );
        return;
      }

      const cleared = await aiBrainChatService.clearConversation(validId, session.id);
      if (!cleared) {
        res.status(404).json(
          createStructuredApiError({
            status: 404,
            errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
            message: 'Chat conversation not found.',
          })
        );
        return;
      }

      res.json({
        ok: true,
        conversation: cleared,
        storageBackend: aiBrainChatService.getStorageBackendLabel(),
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CHAT_CONVERSATION_CLEAR_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.delete('/api/ai/brain/chat/conversations/:conversationId', async (req, res) => {
    try {
      const session = resolveSession(req, res);
      const validId = validateConversationId(req.params.conversationId);
      if (!validId) {
        res.status(400).json(
          createStructuredApiError({
            status: 400,
            errorCode: 'INVALID_CONVERSATION_ID',
            message: 'Invalid conversationId parameter.',
          })
        );
        return;
      }

      const deleted = await aiBrainChatService.deleteConversation(validId, session.id);
      if (!deleted) {
        res.status(404).json(
          createStructuredApiError({
            status: 404,
            errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
            message: 'Chat conversation not found.',
          })
        );
        return;
      }

      res.json({
        ok: true,
        deleted: true,
        conversationId: validId,
      });
    } catch (err) {
      res.status(500).json(
        createStructuredApiError({
          status: 500,
          errorCode: 'CHAT_CONVERSATION_DELETE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        })
      );
    }
  });

  app.post('/api/ai/brain/chat/message', async (req, res) => {
    try {
      const session = await resolveOrRestoreSession(req, res);
      const serialized = serializeSessionState(session);
      const qaSnapshot = qaManager.getSnapshot(session.games);
      const [repairAudit, automation] = await Promise.all([
        loadMergedAuditData(),
        automationWorker.getDashboardState().catch(() => null),
      ]);
      const systemHealth = buildSystemHealthPayload(Object.keys(qaSnapshot.qaReports).length);

      const groundingContextText = buildAiBrainChatGroundingContext({
        connectionStatus: serialized.connectionStatus,
        oauthStatus: serialized.oauthStatus,
        mcpStatus: serialized.mcpStatus,
        inventoryLoaded: Boolean(serialized.inventoryLoaded),
        games: session.games,
        qaSummary: qaSnapshot.qaSummary,
        qaReports: qaSnapshot.qaReports,
        repairAudit,
        automation,
        systemHealth,
      });

      const result = await aiBrainChatService.sendMessage({
        conversationId: req.body?.conversationId,
        message: req.body?.message,
        clientMessageId: req.body?.clientMessageId,
        ownerSessionId: session.id,
        groundingContextText,
      });

      const latestAiBrain = aiBrainService.getState();
      const latestSystemHealth = buildSystemHealthPayload(
        Object.keys(qaSnapshot.qaReports).length
      );

      if (!result.ok) {
        res.status(result.httpStatus).json({
          ...createStructuredApiError({
            status: result.httpStatus,
            errorCode: result.errorCode || 'GEMINI_CHAT_FAILED',
            message: result.error || 'Failed to generate AI Brain chat reply.',
          }),
          aiBrain: latestAiBrain,
          systemHealth: latestSystemHealth,
        });
        return;
      }

      const conversations = await aiBrainChatService.listConversations();
      res.json({
        ok: true,
        conversation: result.conversation,
        conversations,
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        deduplicated: Boolean(result.deduplicated),
        storageBackend: aiBrainChatService.getStorageBackendLabel(),
        aiBrain: latestAiBrain,
        systemHealth: latestSystemHealth,
      });
    } catch (err) {
      res.status(500).json({
        ...createStructuredApiError({
          status: 500,
          errorCode: 'AI_BRAIN_CHAT_ENDPOINT_ERROR',
          message: err instanceof Error ? err.message : String(err),
        }),
        aiBrain: aiBrainService.getState(),
        systemHealth: buildSystemHealthPayload(),
      });
    }
  });

  // --- Stage 4: Daily Scheduled Automation & Durable Worker Routes ---

  app.get('/api/automation/status', async (_req, res) => {
    const readiness = await checkFirestoreFreeTierReadiness();
    if (!readiness.ready) {
      res.status(503).json({ error: readiness.reason, storageBackend: defaultDurableStore.getStorageStatus().backend, publishingBlocked: true });
      return;
    }
    try {
      const automation = await automationWorker.getDashboardState();
      res.json({ automation });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.post('/api/automation/scheduler/trigger', async (req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    try {
      const providedSecret = extractSchedulerSecretFromHeaders(req.headers);
      const result = await automationWorker.triggerScheduledRun({
        providedSecret,
        waitForCompletion: false,
      });
      res.status(result.httpStatus).json({
        accepted: result.accepted,
        reason: result.reason,
        slotKey: result.slotKey,
        automation: result.state,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.post('/api/automation/pause', async (_req, res) => {
    try {
      const automation = await automationWorker.pauseWorker();
      res.json({ automation });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.post('/api/automation/resume', async (_req, res) => {
    if (!(await guardFirestoreGameAccess(res, true))) return;
    try {
      const result = await automationWorker.resumeWorker({ waitForCompletion: false });
      res.status(result.resumed ? 202 : 409).json({
        ok: result.resumed,
        resumed: result.resumed,
        reason: result.reason,
        ...(result.resumed ? {} : { error: result.reason, errorCode: 'AUTOMATION_RESUME_CONFLICT' }),
        automation: result.state,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.post('/api/automation/stop', async (_req, res) => {
    try {
      const automation = await automationWorker.stopWorker();
      res.json({ automation });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.get('/api/automation/ready-to-publish', async (_req, res) => {
    const readiness = await checkFirestoreFreeTierReadiness();
    if (!readiness.ready) {
      res.status(503).json({ error: readiness.reason, publishingBlocked: true, count: 0, items: [] });
      return;
    }
    try {
      const items = (await defaultDurableStore.listReadyToPublishQueue?.()) ?? [];
      res.json({
        publishingBlocked: true,
        separatePublishingActive: false,
        count: items.length,
        items,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  // Read-only gate for the optional browser dashboard mirror. Do not permit
  // client writes unless the selected database is explicitly marked free-tier
  // eligible by the documented Firestore metadata field.
  app.get('/api/automation/firestore-readiness', async (_req, res) => {
    if (!(defaultDurableStore instanceof FirestoreDurableStore)) {
      res.status(503).json({
        storageBackend: defaultDurableStore.getStorageStatus().backend,
        connected: false,
        freeTier: false,
        writeAllowed: false,
      });
      return;
    }
    try {
      const connectivity = await defaultDurableStore.verifyReadOnlyConnectivity();
      const freeTier = connectivity.freeTier === true;
      const freeTierLimited = connectivity.freeTierLimited === true;
      const writeAllowed = connectivity.connected === true && (freeTier || freeTierLimited);
      res.status(writeAllowed ? 200 : 503).json({
        storageBackend: 'firestore',
        connected: connectivity.connected === true,
        freeTier,
        freeTierLimited,
        databaseId: connectivity.databaseId,
        writeAllowed,
        reason: writeAllowed
          ? null
          : 'Firestore dashboard writes are disabled until standard free-tier or AI shared-quota eligibility is confirmed.',
      });
    } catch (err) {
      res.status(503).json({
        storageBackend: 'firestore',
        connected: false,
        freeTier: false,
        writeAllowed: false,
        reason: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      });
    }
  });

  app.get('/api/automation/db-health', async (req, res) => {
    const auth = authorizeDbHealthRequest({
      headers: req.headers,
      expectedSecret: process.env.SCHEDULER_SECRET,
      remoteAddress: req.socket.remoteAddress,
      nodeEnv: process.env.NODE_ENV,
    });

    if (!auth.authorized) {
      res.status(401).json({
        ok: false,
        error: auth.reason,
      });
      return;
    }

    const dbUrlRaw = process.env.DATABASE_URL?.trim() ?? '';
    const tokenKeyRaw = process.env.AUTOMATION_TOKEN_KEY?.trim() ?? '';
    const schedSecretRaw = process.env.SCHEDULER_SECRET?.trim() ?? '';

    const secrets = {
      DATABASE_URL: {
        present: dbUrlRaw.length > 0,
        validPostgresUrl: isConfiguredDatabaseUrl(dbUrlRaw),
        length: dbUrlRaw.length,
      },
      AUTOMATION_TOKEN_KEY: {
        present: tokenKeyRaw.length > 0,
        meetsMinLength16: isConfiguredEncryptionSecret(tokenKeyRaw),
        isHex64: /^[0-9a-fA-F]{64}$/.test(tokenKeyRaw),
        length: tokenKeyRaw.length,
      },
      SCHEDULER_SECRET: {
        present: schedSecretRaw.length > 0,
        meetsMinLength8: schedSecretRaw.length >= 8,
        isHex64: /^[0-9a-fA-F]{64}$/.test(schedSecretRaw),
        length: schedSecretRaw.length,
      },
    };

    const storageBackend = defaultDurableStore.getStorageStatus().backend;

    if (defaultDurableStore instanceof FirestoreDurableStore) {
      const connectivity = await defaultDurableStore.verifyReadOnlyConnectivity();
      const keyConfigured = secrets.AUTOMATION_TOKEN_KEY.meetsMinLength16;
      const freeTierEligible = connectivity.freeTier === true || connectivity.freeTierLimited === true;
      const oauthSnapshot = connectivity.connected && freeTierEligible && keyConfigured
        ? await defaultDurableStore.loadEncryptedOAuthCredentials().catch(() => null)
        : null;
      const oauthCredentialsPresent = hasRefreshableOAuthTokens(oauthSnapshot?.tokens);
      const ok = connectivity.connected && freeTierEligible && keyConfigured && oauthCredentialsPresent;
      res.status(ok ? 200 : 503).json({
        ok,
        authMethod: auth.method,
        secrets,
        storageBackend,
        firestoreConnection: connectivity.connected ? 'PASS' : 'FAIL',
        projectId: connectivity.projectId,
        databaseId: connectivity.databaseId,
        locationId: connectivity.locationId,
        databaseType: connectivity.databaseType,
        databaseEdition: connectivity.databaseEdition,
        firestoreDataAccessMode: connectivity.firestoreDataAccessMode,
        freeTier: connectivity.freeTier,
        freeTierLimited: connectivity.freeTierLimited,
        oauthCredentialsPresent,
        oauthCredentialsReadOnlyCheck: oauthCredentialsPresent ? 'PASS' : 'FAIL',
        neonConnection: 'NOT_USED',
        error: !freeTierEligible
          ? 'The selected Firestore database is neither standard free-tier nor AI shared-quota eligible; encrypted OAuth credentials were not read and no writes were attempted.'
          : !keyConfigured
            ? 'AUTOMATION_TOKEN_KEY is missing or invalid; encrypted OAuth credentials cannot be safely decrypted.'
            : connectivity.error ?? (!oauthCredentialsPresent
              ? 'Firestore is reachable, but no decryptable encrypted Astrocade OAuth session was found. Existing credentials were not replaced.'
              : null),
      });
      return;
    }

    if (!(defaultDurableStore instanceof NeonPostgresDurableStore)) {
      const reasons: string[] = [];
      if (!secrets.AUTOMATION_TOKEN_KEY.present || !secrets.AUTOMATION_TOKEN_KEY.meetsMinLength16) {
        reasons.push('AUTOMATION_TOKEN_KEY is missing or invalid.');
      }
      res.status(503).json({
        ok: false,
        authMethod: auth.method,
        secrets,
        storageBackend,
        neonConnection: 'FAIL',
        firestoreConnection: 'NOT_CONFIGURED',
        select1: 'FAIL',
        existingTables: 'UNCHECKED',
        expectedTables: [...EXPECTED_NEON_TABLES],
        presentTables: [],
        missingTables: [...EXPECTED_NEON_TABLES],
        error: reasons.join(' ') || `No shared durable database is active (current storageBackend: ${storageBackend}).`,
      });
      return;
    }

    const connectivity = await defaultDurableStore.verifyReadOnlyConnectivity();
    res.status(connectivity.connected ? 200 : 503).json({
      ok: connectivity.connected,
      authMethod: auth.method,
      secrets,
      storageBackend,
      neonConnection: connectivity.connected ? 'PASS' : 'FAIL',
      select1: connectivity.select1Passed ? 'PASS' : 'FAIL',
      existingTables: connectivity.tablesStatus,
      expectedTables: connectivity.expectedTables,
      presentTables: connectivity.presentTables,
      missingTables: connectivity.missingTables,
      error: connectivity.error ?? null,
    });
  });

  // Guarantee every unmatched /api/* route returns structured JSON (never SPA HTML)
  app.use('/api', apiNotFoundHandler);
  // Guarantee Express / body-parser errors on /api/* return sanitized JSON (never HTML or stack traces)
  app.use(apiJsonErrorHandler);

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const viteServerPromise = (async () => {
      const { createServer: createViteServer } = await import('vite');
      return createViteServer({
        server: disableHmr
          ? { middlewareMode: true, hmr: false, ws: false }
          : {
              middlewareMode: true,
              ws: { server: httpServer },
            },
        appType: 'spa',
      });
    })();

    app.use((req, res, next) => {
      viteServerPromise
        .then((vite) => vite.middlewares(req, res, next))
        .catch(next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.on('error', (err) => {
    console.error(
      `Astrocade Connection Tester failed to bind http://${host}:${port}:`,
      sanitizeDiagnosticText(err.message)
    );
  });

  httpServer.listen(port, host, () => {
    console.log(`Astrocade Connection Tester listening on http://${host}:${port}`);
    if (isBackgroundAiDiscoveryAllowed(authenticationOnlyHandoffEnabled)) {
      // Normal dashboard mode may discover providers in the background. The
      // authentication-only OAuth preview must not make provider API calls.
      void aiBrainService
        .verifyGeminiConnection({ checkFallbackAvailability: true, forceDiscovery: true })
        .catch(() => undefined);

      // Periodic cached model list refresh every 15 minutes (unref so CLI/process exits cleanly)
      const refreshInterval = setInterval(() => {
        void aiBrainService
          .ensureDiscoveredCandidateModels({ forceRefresh: false })
          .catch(() => undefined);
      }, 15 * 60 * 1000);
      refreshInterval.unref();
    }
  });
}

void startServer();

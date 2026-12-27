import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  auth,
  discoverOAuthServerInfo,
  UnauthorizedError,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  assertQaToolAllowed,
  assertReadOnlyTool,
  ASTROCADE_MCP_ENDPOINT,
  classifyDiscoveredTool,
  evaluateAcceptanceCriteria,
  extractPullGameFileDownloads,
  isPrivateDraftEligible,
  parseGamesInventoryResponse,
  parsePaginatedGamesInventoryResponse,
  parsePullGameResponse,
  extractPullGameDownloadUrls,
  pickGameIdArgKey,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from '../lib/mcpSafety.ts';
import type { OAuthCredentialSnapshot } from './durableStore.ts';
import { encryptCredentialSnapshot, hasRefreshableOAuthTokens, type EncryptedCredentialEnvelope } from './storeShared.ts';
import type {
  CompatibilityProbeItem,
  CompatibilityReport,
  ConnectionStatus,
  DiagnosticError,
  DiscoveredMcpTool,
  GameInventoryItem,
  McpStatus,
  OAuthStatus,
  PulledGameDetails,
  TestCheckResult,
  TesterStateResponse,
} from '../types/astrocade.ts';
import { qaManager, type QaMcpBridge } from './qaManager.ts';

const MCP_CONNECT_TIMEOUT_MS = 30_000;
const MCP_TOOL_TIMEOUT_MS = 30_000;
const MCP_INVENTORY_TOTAL_TIMEOUT_MS = 90_000;

/** A bounded wait: a stalled MCP operation must fail rather than leave the worker running forever. */
export async function withMcpOperationTimeout<T>(
  operation: Promise<T>,
  label: string,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`MCP_TIMEOUT: ${label} exceeded ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ServerSession {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  connectionStatus: ConnectionStatus;
  oauthStatus: OAuthStatus;
  oauthExpired?: boolean;
  /** Exact encrypted snapshot last loaded or successfully saved by this session; used for compare-and-set clears. */
  persistedCredentialSnapshot?: OAuthCredentialSnapshot | null;
  mcpStatus: McpStatus;
  // Server-side OAuth secrets & tokens — NEVER exposed to the browser
  clientInformation?: OAuthClientInformationMixed;
  restoredRedirectUri?: string;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  pendingState?: string;
  pendingAuthUrl?: string;
  discoveryState?: OAuthDiscoveryState;
  // Active MCP transport/client
  mcpClient?: Client;
  mcpTransport?: StreamableHTTPClientTransport;
  mcpSessionId?: string;
  // Discovered read-only state
  discoveredTools: DiscoveredMcpTool[];
  games: GameInventoryItem[];
  hasFetchedInventory: boolean;
  selectedGame: PulledGameDetails | null;
  syncTokensByGameId: Map<string, string>;
  checks: Record<string, TestCheckResult>;
  lastError: DiagnosticError | null;
  lastCredentialSaveError?: string | null;
}

const sessions = new Map<string, ServerSession>();
const stateToSessionId = new Map<string, string>();

export function removeOAuthStateMapping(session: ServerSession): void {
  if (session.pendingState) {
    stateToSessionId.delete(session.pendingState);
  }
}
const cachedClientByRedirectUri = new Map<string, OAuthClientInformationMixed>();
const connectInFlightBySessionId = new Map<string, Promise<DiscoveredMcpTool[]>>();
let latestCompatibilityReport: CompatibilityReport | null = null;

type CredentialPersistenceHooks = {
  onLoad?: () => Promise<OAuthCredentialSnapshot | null>;
  onSave?: (snapshot: OAuthCredentialSnapshot, expectedSnapshot: OAuthCredentialSnapshot | null) => Promise<void>;
  onClear?: () => Promise<void>;
  onClearIfUnchanged?: (expectedSnapshot: OAuthCredentialSnapshot) => Promise<void>;
};

export interface CredentialFlushResult {
  attemptedCount: number;
  savedCount: number;
  failedCount: number;
  errors: string[];
}

let credentialHooks: CredentialPersistenceHooks = {};
let startupRestorePromise: Promise<{ restored: boolean; session: ServerSession | null; error?: string }> | null =
  null;

interface TrackedCredentialSave {
  promise: Promise<{ ok: boolean; error?: string }>;
}
const pendingCredentialSaves = new Set<TrackedCredentialSave>();

export function setCredentialPersistenceHooks(hooks: CredentialPersistenceHooks): void {
  credentialHooks = hooks;
}

export function resetOAuthSessionStateForTesting(): void {
  sessions.clear();
  stateToSessionId.clear();
  cachedClientByRedirectUri.clear();
  connectInFlightBySessionId.clear();
  pendingCredentialSaves.clear();
  credentialHooks = {};
  startupRestorePromise = null;
  latestCompatibilityReport = null;
}

async function persistSessionSnapshot(
  session: ServerSession,
  context: 'oauth_initiation' | 'oauth_callback' | 'token_refresh',
  expectedPendingState?: string,
): Promise<{ ok: boolean; error?: string }> {
  const snap = exportSessionCredentialSnapshot(session);
  if (!snap) {
    return context === 'oauth_initiation'
      ? { ok: false, error: 'pending OAuth state and PKCE verifier are missing' }
      : { ok: true };
  }
  if (!credentialHooks.onSave) {
    return context === 'oauth_initiation'
      ? { ok: false, error: 'encrypted durable credential persistence is not configured' }
      : { ok: true };
  }

  const entry: TrackedCredentialSave = {
    promise: Promise.resolve({ ok: true }),
  };
  const runPromise = (async (): Promise<{ ok: boolean; error?: string }> => {
    try {
      if (!credentialHooks.onLoad) {
        throw new Error('Encrypted OAuth credential read hook is not configured; refusing to overwrite an unknown pending state.');
      }
      const currentSnapshot = await credentialHooks.onLoad();
      const currentPendingState = currentSnapshot?.pendingState ?? undefined;
      const expectedStoredPendingState = context === 'token_refresh'
        ? session.pendingState
        : expectedPendingState;
      if (currentPendingState !== expectedStoredPendingState) {
        throw new Error(`Persisted OAuth pending state changed during ${context}; refusing to overwrite a newer authorization flow.`);
      }
      if (currentSnapshot) {
        const savedAt = Date.parse(currentSnapshot.savedAt);
        if (!Number.isFinite(savedAt) || savedAt > Date.now() + 60_000) {
          throw new Error('Existing encrypted OAuth snapshot has an invalid savedAt timestamp; refusing to overwrite it.');
        }
        if (
          (context === 'token_refresh' || context === 'oauth_callback') &&
          expectedStoredPendingState &&
          Date.now() - savedAt > 15 * 60 * 1000
        ) {
          throw new Error('Pending OAuth authorization expired before token persistence; refusing to save stale callback credentials.');
        }
      } else if (expectedStoredPendingState) {
        throw new Error('The expected pending OAuth snapshot is missing; refusing to persist tokens for a stale authorization flow.');
      }

      await credentialHooks.onSave!(snap, currentSnapshot);
      session.persistedCredentialSnapshot = snap;
      session.lastCredentialSaveError = null;
      return { ok: true };
    } catch (err) {
      const safeError = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      session.lastCredentialSaveError = safeError;
      session.lastError = {
        stage: 'OAuth Credential Persistence',
        message: `Failed to persist encrypted OAuth credentials (${context}): ${safeError}`,
        nextRequirement:
          'Verify the configured durable-store connectivity and AUTOMATION_TOKEN_KEY so updated OAuth tokens are saved across restarts.',
        timestamp: new Date().toISOString(),
      };
      console.error(
        `[OAuthCredentialPersistence] Failed saving credentials during ${context}:`,
        safeError
      );
      return { ok: false, error: safeError };
    } finally {
      pendingCredentialSaves.delete(entry);
    }
  })();

  entry.promise = runPromise;
  pendingCredentialSaves.add(entry);
  return runPromise;
}

async function clearStoredOAuthCredentialsForExpiredSession(
  expectedSnapshot: OAuthCredentialSnapshot | null | undefined,
): Promise<void> {
  if (!expectedSnapshot) return;
  if (!credentialHooks.onClearIfUnchanged) {
    throw new Error('Conditional OAuth credential clear hook is not configured; refusing to clear a snapshot without its expected version.');
  }
  await credentialHooks.onClearIfUnchanged(expectedSnapshot);
}

async function persistClearedPendingOAuthState(
  session: ServerSession,
  expectedPendingState?: string,
): Promise<void> {
  // There is nothing to clear when this initiation failed before creating PKCE state.
  // Do not turn a no-state cleanup into a write over a completed credential snapshot.
  if (!expectedPendingState) return;
  // Re-read the canonical encrypted snapshot before cleanup. A fresh browser
  // session may be tokenless even though an older valid credential exists.
  const existingSnapshot = await restoreStoredOAuthCredentialsIntoSession(session);
  // A different tab may have replaced the stored pending flow. Never let an
  // older callback erase or overwrite that newer PKCE state.
  if ((existingSnapshot?.pendingState ?? undefined) !== expectedPendingState) {
    return;
  }
  if (session.tokens?.access_token || session.tokens?.refresh_token) {
    const result = await persistSessionSnapshot(session, 'oauth_callback', expectedPendingState);
    if (!result.ok) {
      throw new Error(`Could not clear pending OAuth state from encrypted storage: ${result.error ?? 'storage unavailable'}`);
    }
    return;
  }
  // Only delete a snapshot that contains no existing OAuth tokens. If there
  // was no stored snapshot, there is nothing to clear.
  if (existingSnapshot) {
    if (!credentialHooks.onClearIfUnchanged) {
      throw new Error('Conditional OAuth credential clear hook is not configured; refusing stale callback cleanup.');
    }
    await credentialHooks.onClearIfUnchanged(existingSnapshot);
    session.persistedCredentialSnapshot = null;
  }
}

export async function flushPendingCredentialSaves(options?: {
  throwOnError?: boolean;
}): Promise<CredentialFlushResult> {
  if (pendingCredentialSaves.size === 0) {
    return { attemptedCount: 0, savedCount: 0, failedCount: 0, errors: [] };
  }
  const tracked = Array.from(pendingCredentialSaves);
  const settled = await Promise.all(tracked.map((item) => item.promise));
  const errors = settled.filter((r) => !r.ok && r.error).map((r) => r.error!);
  const savedCount = settled.filter((r) => r.ok).length;
  const failedCount = settled.length - savedCount;
  const result: CredentialFlushResult = {
    attemptedCount: settled.length,
    savedCount,
    failedCount,
    errors,
  };
  if (options?.throwOnError && failedCount > 0) {
    throw new Error(
      sanitizeDiagnosticText(`Failed to persist refreshed OAuth credentials: ${errors.join('; ')}`)
    );
  }
  return result;
}

/**
 * Load the durable credential snapshot before starting/replacing OAuth state.
 * A browser may arrive with a fresh session cookie while a valid credential
 * already exists in Firestore (or the preview encrypted file). Preserve that
 * stored token/client context before writing a new pending PKCE snapshot.
 */
export async function restoreStoredOAuthCredentialsIntoSession(
  session: ServerSession
): Promise<OAuthCredentialSnapshot | null> {
  if (!credentialHooks.onLoad) {
    if (credentialHooks.onSave) {
      throw new Error('Cannot safely start or clear OAuth state without a durable credential read hook; refusing a destructive credential overwrite.');
    }
    return null;
  }

  const previouslyOwnedSnapshot = session.persistedCredentialSnapshot ?? null;
  const snapshot = await credentialHooks.onLoad();
  if (!snapshot) {
    session.persistedCredentialSnapshot = null;
    return null;
  }
  const savedAt = Date.parse(snapshot.savedAt);
  if (!Number.isFinite(savedAt) || savedAt > Date.now() + 60_000) {
    throw new Error('Existing encrypted OAuth credential snapshot has an invalid savedAt timestamp; refusing to replace it.');
  }

  const storedHasTokens = Boolean(snapshot.tokens?.access_token || snapshot.tokens?.refresh_token);
  if (!session.oauthExpired && storedHasTokens && !hasRefreshableOAuthTokens(session.tokens)) {
    session.tokens = snapshot.tokens;
  }
  if (snapshot.redirectUri) session.restoredRedirectUri = snapshot.redirectUri;
  if (snapshot.clientInformation) {
    session.clientInformation = snapshot.clientInformation;
    cachedClientByRedirectUri.set(snapshot.redirectUri || getRedirectUri(), snapshot.clientInformation);
  }
  if (snapshot.discoveryState) session.discoveryState = snapshot.discoveryState;

  // Do not let an older session adopt a newer durable snapshot merely because it
  // re-read storage. Only retain it as this session's expected CAS version when
  // the hydrated in-memory state matches and no different snapshot was already owned.
  const sessionMatchesSnapshot =
    (session.restoredRedirectUri || getRedirectUri()) === snapshot.redirectUri &&
    JSON.stringify(session.clientInformation ?? null) === JSON.stringify(snapshot.clientInformation ?? null) &&
    JSON.stringify(session.tokens ?? null) === JSON.stringify(snapshot.tokens ?? null) &&
    JSON.stringify(session.discoveryState ?? null) === JSON.stringify(snapshot.discoveryState ?? null) &&
    (session.pendingState ?? undefined) === (snapshot.pendingState ?? undefined) &&
    (session.codeVerifier ?? undefined) === (snapshot.codeVerifier ?? undefined) &&
    (session.pendingAuthUrl ?? undefined) === (snapshot.pendingAuthUrl ?? undefined);
  const previouslyOwnedMatches =
    !previouslyOwnedSnapshot || JSON.stringify(previouslyOwnedSnapshot) === JSON.stringify(snapshot);
  if (sessionMatchesSnapshot && previouslyOwnedMatches) {
    session.persistedCredentialSnapshot = snapshot;
  }
  return snapshot;
}

export async function prepareOAuthInitiation(
  session: ServerSession,
): Promise<OAuthCredentialSnapshot | null> {
  const existingSnapshot = await restoreStoredOAuthCredentialsIntoSession(session);
  const savedAtMs = existingSnapshot ? Date.parse(existingSnapshot.savedAt) : Number.NaN;
  const pendingAgeMs = Number.isFinite(savedAtMs) ? Date.now() - savedAtMs : Number.NaN;
  const hasPendingAuthorization = Boolean(
    existingSnapshot?.pendingState ||
    existingSnapshot?.codeVerifier ||
    existingSnapshot?.pendingAuthUrl
  );
  if (
    existingSnapshot?.pendingState &&
    existingSnapshot.pendingState !== session.pendingState &&
    existingSnapshot.codeVerifier &&
    pendingAgeMs <= 15 * 60 * 1000
  ) {
    throw new Error('Another Astrocade OAuth authorization is already pending. Complete it in the original tab before starting another flow.');
  }

  // A timed-out handoff leaves encrypted PKCE state behind after its 15-minute
  // validity window. Reuse is unsafe because its callback URL belongs to the
  // closed tunnel. For a tokenless expired attempt, retain the snapshot as the
  // expected CAS version but discard its old redirect/client registration in
  // memory so the next flow registers against the new temporary tunnel URL.
  // The subsequent save is still conditional on the exact snapshot read above.
  if (
    existingSnapshot &&
    hasPendingAuthorization &&
    Number.isFinite(pendingAgeMs) &&
    pendingAgeMs > 15 * 60 * 1000 &&
    !hasRefreshableOAuthTokens(existingSnapshot.tokens)
  ) {
    if (
      existingSnapshot.pendingState &&
      stateToSessionId.get(existingSnapshot.pendingState) === session.id
    ) {
      stateToSessionId.delete(existingSnapshot.pendingState);
    }
    if (session.restoredRedirectUri === existingSnapshot.redirectUri) {
      session.restoredRedirectUri = undefined;
    }
    if (
      JSON.stringify(session.clientInformation ?? null) ===
      JSON.stringify(existingSnapshot.clientInformation ?? null)
    ) {
      session.clientInformation = undefined;
    }
    if (
      JSON.stringify(session.tokens ?? null) ===
      JSON.stringify(existingSnapshot.tokens ?? null)
    ) {
      session.tokens = undefined;
    }
    session.pendingState = undefined;
    session.codeVerifier = undefined;
    session.pendingAuthUrl = undefined;
  }
  return existingSnapshot;
}

export function exportSessionCredentialSnapshot(
  session: ServerSession
): OAuthCredentialSnapshot | null {
  const hasTokens = Boolean(session.tokens?.access_token || session.tokens?.refresh_token);
  const hasPendingPkce = Boolean(session.pendingState && session.codeVerifier);
  if (!hasTokens && !hasPendingPkce) return null;
  return {
    savedAt: new Date().toISOString(),
    redirectUri: session.restoredRedirectUri || getRedirectUri(),
    clientInformation: session.clientInformation,
    tokens: session.tokens,
    discoveryState: session.discoveryState,
    ...(hasPendingPkce
      ? {
          pendingState: session.pendingState,
          codeVerifier: session.codeVerifier,
          ...(session.pendingAuthUrl ? { pendingAuthUrl: session.pendingAuthUrl } : {}),
        }
      : {}),
  };
}

export function createEncryptedOAuthCredentialEnvelope(
  session: Parameters<typeof exportSessionCredentialSnapshot>[0],
  rawSecret: string | undefined = process.env.AUTOMATION_TOKEN_KEY
): EncryptedCredentialEnvelope | null {
  if (
    session.oauthStatus !== 'authenticated' ||
    !hasRefreshableOAuthTokens(session.tokens) ||
    session.pendingState ||
    session.codeVerifier
  ) {
    return null;
  }
  const snapshot = exportSessionCredentialSnapshot(session);
  if (!snapshot || !hasRefreshableOAuthTokens(snapshot.tokens)) return null;
  return encryptCredentialSnapshot(snapshot, rawSecret, { strictKeyRequired: true });
}

export function createRestoredSessionFromSnapshot(
  snapshot: OAuthCredentialSnapshot
): ServerSession {
  const session = getOrCreateSession();
  session.persistedCredentialSnapshot = snapshot;
  session.restoredRedirectUri = snapshot.redirectUri;
  session.clientInformation = snapshot.clientInformation;
  session.tokens = snapshot.tokens;
  session.discoveryState = snapshot.discoveryState;
  if (snapshot.pendingState && snapshot.codeVerifier) {
    session.pendingState = snapshot.pendingState;
    session.codeVerifier = snapshot.codeVerifier;
    session.pendingAuthUrl = snapshot.pendingAuthUrl;
    session.oauthStatus = 'authorizing';
    session.connectionStatus = 'connecting';
    stateToSessionId.set(snapshot.pendingState, session.id);
  }
  if (snapshot.tokens?.access_token && !snapshot.pendingState) {
    session.oauthStatus = 'authenticated';
    session.oauthExpired = false;
    session.lastError = null;
    session.lastCredentialSaveError = null;
    setCheck(
      session,
      'oauth_auth',
      'passed',
      'Restored Astrocade OAuth session from encrypted durable storage; tokens remain server-side only.'
    );
  }
  if (snapshot.clientInformation) {
    cachedClientByRedirectUri.set(snapshot.redirectUri || getRedirectUri(), snapshot.clientInformation);
  }
  return session;
}

export async function restorePendingOAuthSession(
  receivedState: string,
  loadSnapshot: () => Promise<OAuthCredentialSnapshot | null>,
): Promise<ServerSession | null> {
  const existing = getSessionByOAuthState(receivedState);
  if (existing) return existing;
  if (!receivedState) return null;

  const snapshot = await loadSnapshot();
  if (
    !snapshot ||
    snapshot.pendingState !== receivedState ||
    !snapshot.codeVerifier ||
    !Number.isFinite(Date.parse(snapshot.savedAt)) ||
    Date.now() - Date.parse(snapshot.savedAt) > 15 * 60 * 1000 ||
    Date.parse(snapshot.savedAt) > Date.now() + 60 * 1000
  ) {
    return null;
  }

  return createRestoredSessionFromSnapshot(snapshot);
}

export function findLatestAuthenticatedSession(): ServerSession | null {
  let latest: ServerSession | null = null;
  for (const s of sessions.values()) {
    if (s.oauthStatus === 'authenticated' && s.tokens?.access_token) {
      if (!latest || s.lastActiveAt > latest.lastActiveAt) {
        latest = s;
      }
    }
  }
  return latest;
}

/**
 * Resolves a browser request's session without letting a missing or stale/unauthenticated
 * browser cookie hide or overwrite an active restored/authenticated server session.
 */
export function resolveBrowserSession(requestedSessionId?: string): ServerSession {
  if (requestedSessionId && sessions.has(requestedSessionId)) {
    const existing = sessions.get(requestedSessionId)!;
    const isIdleUnauthenticated =
      existing.oauthStatus === 'unauthenticated' &&
      !existing.pendingState &&
      !existing.hasFetchedInventory;
    if (isIdleUnauthenticated) {
      const authenticated = findLatestAuthenticatedSession();
      if (authenticated) {
        authenticated.lastActiveAt = Date.now();
        return authenticated;
      }
    }
    existing.lastActiveAt = Date.now();
    return existing;
  }

  const authenticated = findLatestAuthenticatedSession();
  if (authenticated) {
    authenticated.lastActiveAt = Date.now();
    return authenticated;
  }

  return getOrCreateSession();
}

export async function restoreSessionOnStartup(
  loadSnapshot: () => Promise<OAuthCredentialSnapshot | null>
): Promise<{ restored: boolean; session: ServerSession | null; error?: string }> {
  const existing = findLatestAuthenticatedSession();
  if (existing) {
    return { restored: true, session: existing };
  }

  if (startupRestorePromise) {
    return startupRestorePromise;
  }

  startupRestorePromise = (async () => {
    try {
      const snapshot = await loadSnapshot();
      if (!snapshot?.tokens?.access_token) {
        return { restored: false, session: null };
      }
      const restoredSession = createRestoredSessionFromSnapshot(snapshot);
      return { restored: true, session: restoredSession };
    } catch (err) {
      const safeErr = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      console.warn('[Startup] Encrypted OAuth session restoration skipped:', safeErr);
      return { restored: false, session: null, error: safeErr };
    } finally {
      startupRestorePromise = null;
    }
  })();

  return startupRestorePromise;
}

const SESSION_TTL_MS = 1000 * 60 * 60 * 6; // 6 hours

setInterval(() => {
  const now = Date.now();
  for (const [sid, session] of sessions.entries()) {
    if (now - session.lastActiveAt > SESSION_TTL_MS) {
      removeOAuthStateMapping(session);
      void closeMcpConnection(session);
      sessions.delete(sid);
    }
  }
}, 1000 * 60 * 15).unref();

export function getAppBaseUrl(): string {
  const configured = process.env.APP_URL?.trim();
  if (configured && configured.length > 0 && configured !== 'MY_APP_URL') {
    return configured.replace(/\/+$/, '');
  }
  return 'http://localhost:3000';
}

export function getRedirectUri(): string {
  return `${getAppBaseUrl()}/auth/callback`;
}

function createInitialChecks(): Record<string, TestCheckResult> {
  return {
    compatibility: {
      id: 'compatibility',
      label: 'Phase 1: HTTP MCP & OAuth Metadata Discovery',
      phase: 'phase1',
      status: latestCompatibilityReport?.overallCompatible ? 'passed' : 'pending',
      detail: latestCompatibilityReport?.overallCompatible
        ? `Verified RFC 9728 / RFC 8414 discovery for ${ASTROCADE_MCP_ENDPOINT}`
        : 'Pending compatibility probe against mcp.astrocade.com.',
      updatedAt: latestCompatibilityReport?.checkedAt,
    },
    oauth_auth: {
      id: 'oauth_auth',
      label: 'Phase 2: Astrocade OAuth 2.0 + PKCE Authentication',
      phase: 'phase2',
      status: 'pending',
      detail: 'Awaiting user sign-in and authorization via Astrocade OAuth.',
    },
    mcp_connect: {
      id: 'mcp_connect',
      label: 'Phase 3a: Streamable HTTP MCP Session & Tool Discovery',
      phase: 'phase3',
      status: 'pending',
      detail: 'Connects to mcp.astrocade.com/mcp and verifies read-only tools.',
    },
    list_my_games: {
      id: 'list_my_games',
      label: 'Phase 3b: Retrieve Real Game Inventory (list_my_games)',
      phase: 'phase3',
      status: 'pending',
      detail: 'Awaiting execution of read-only list_my_games tool.',
    },
    pull_game: {
      id: 'pull_game',
      label: 'Phase 3c: Retrieve Selected Game Details (pull_game)',
      phase: 'phase3',
      status: 'pending',
      detail: 'Select one game from inventory to retrieve its files.',
    },
    save_draft: {
      id: 'save_draft',
      label: 'Phase 3d: Verify guarded save_draft tool availability',
      phase: 'phase3',
      status: 'pending',
      detail: 'Checks whether the MCP server exposes save_draft; execution remains restricted to confirmed private unpublished draft repairs.',
    },
  };
}

export function getOrCreateSession(sessionId?: string): ServerSession {
  if (sessionId && sessions.has(sessionId)) {
    const existing = sessions.get(sessionId)!;
    existing.lastActiveAt = Date.now();
    return existing;
  }

  const id = crypto.randomUUID();
  const session: ServerSession = {
    id,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    connectionStatus: 'disconnected',
    oauthStatus: 'unauthenticated',
    persistedCredentialSnapshot: null,
    mcpStatus: 'disconnected',
    discoveredTools: [],
    games: [],
    hasFetchedInventory: false,
    selectedGame: null,
    syncTokensByGameId: new Map<string, string>(),
    checks: createInitialChecks(),
    lastError: null,
  };
  sessions.set(id, session);
  return session;
}

export function getSessionByOAuthState(state: string): ServerSession | undefined {
  const sid = stateToSessionId.get(state);
  if (!sid) return undefined;
  return sessions.get(sid);
}

function setCheck(
  session: ServerSession,
  id: string,
  status: TestCheckResult['status'],
  detail: string
): void {
  const existing = session.checks[id];
  if (!existing) return;
  session.checks[id] = {
    ...existing,
    status,
    detail: sanitizeDiagnosticText(detail),
    updatedAt: new Date().toISOString(),
  };
}

function recordError(
  session: ServerSession,
  stage: string,
  err: unknown,
  nextRequirement: string
): DiagnosticError {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = sanitizeDiagnosticText(rawMessage);
  const diag: DiagnosticError = {
    stage,
    message,
    nextRequirement,
    timestamp: new Date().toISOString(),
  };
  session.lastError = diag;
  session.connectionStatus = 'error';
  return diag;
}

export function buildOAuthProvider(session: ServerSession): OAuthClientProvider {
  const redirectUri = session.restoredRedirectUri || getRedirectUri();
  const metadata: OAuthClientMetadata = {
    client_name: 'Astrocade Connection Tester',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'creator',
  };

  return {
    get redirectUrl() {
      return redirectUri;
    },
    get clientMetadata() {
      return metadata;
    },
    state() {
      if (!session.pendingState) {
        session.pendingState = crypto.randomBytes(24).toString('base64url');
      }
      stateToSessionId.set(session.pendingState, session.id);
      return session.pendingState;
    },
    clientInformation() {
      if (!session.clientInformation) {
        const cached = cachedClientByRedirectUri.get(redirectUri);
        if (cached) {
          session.clientInformation = cached;
        }
      }
      return session.clientInformation;
    },
    saveClientInformation(info) {
      session.clientInformation = info;
      cachedClientByRedirectUri.set(redirectUri, info);
    },
    tokens() {
      return session.tokens;
    },
    async saveTokens(tokens) {
      session.tokens = tokens;
      if (tokens?.access_token) {
        session.oauthStatus = 'authenticated';
      }
      const res = await persistSessionSnapshot(session, 'token_refresh');
      if (!res.ok) {
        throw new Error(`Failed to persist refreshed OAuth tokens: ${res.error ?? 'Unknown error'}`);
      }
    },
    redirectToAuthorization(authorizationUrl) {
      session.pendingAuthUrl = authorizationUrl.toString();
    },
    saveCodeVerifier(codeVerifier) {
      session.codeVerifier = codeVerifier;
    },
    codeVerifier() {
      if (!session.codeVerifier) {
        throw new Error('Missing server-side PKCE code_verifier for this OAuth session.');
      }
      return session.codeVerifier;
    },
    discoveryState() {
      return session.discoveryState;
    },
    saveDiscoveryState(state) {
      session.discoveryState = state;
    },
    async invalidateCredentials(scope) {
      if (scope === 'all' || scope === 'tokens') {
        const snapshotBeforeInvalidation = session.persistedCredentialSnapshot ?? null;
        session.tokens = undefined;
        session.oauthStatus = 'unauthenticated';
        session.oauthExpired = true;
        setCheck(
          session,
          'oauth_auth',
          'failed',
          'Astrocade OAuth session expired or was revoked. Click "Connect to Astrocade" to reconnect.'
        );
        try {
          await clearStoredOAuthCredentialsForExpiredSession(snapshotBeforeInvalidation);
          session.persistedCredentialSnapshot = null;
        } catch (err) {
          const safeErr = sanitizeDiagnosticText(
            err instanceof Error ? err.message : String(err)
          );
          console.warn('[OAuthCredentialPersistence] Failed conditionally clearing expired credentials:', safeErr);
        }
      }
      if (scope === 'all' || scope === 'client') {
        session.clientInformation = undefined;
        cachedClientByRedirectUri.delete(redirectUri);
      }
      if (scope === 'all' || scope === 'verifier') {
        session.codeVerifier = undefined;
      }
      if (scope === 'all' || scope === 'discovery') {
        session.discoveryState = undefined;
      }
    },
  };
}

export async function runCompatibilityProbe(session?: ServerSession): Promise<CompatibilityReport> {
  const checkedAt = new Date().toISOString();
  const redirectUri = getRedirectUri();
  const items: CompatibilityProbeItem[] = [];

  let oauthIssuer: string | undefined;
  let authorizationEndpoint: string | undefined;
  let tokenEndpoint: string | undefined;
  let registrationEndpoint: string | undefined;
  let scopesSupported: string[] = [];
  let pkceMethodsSupported: string[] = [];
  let blockerReason: string | undefined;

  // 1. Check MCP endpoint reachability & WWW-Authenticate challenge
  try {
    const probeRes = await fetch(ASTROCADE_MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'Astrocade Connection Tester Probe', version: '1.0.0' },
        },
      }),
      signal: AbortSignal.timeout(10000),
    });

    const wwwAuth = probeRes.headers.get('www-authenticate') ?? '';
    const hasResourceMetadataChallenge =
      probeRes.status === 401 && wwwAuth.toLowerCase().includes('resource_metadata');

    items.push({
      id: 'mcp_http_probe',
      label: 'MCP Streamable HTTP Endpoint Reachability',
      endpoint: ASTROCADE_MCP_ENDPOINT,
      supported: probeRes.status === 401 || probeRes.ok,
      detail: hasResourceMetadataChallenge
        ? 'HTTP 401 challenge returned with RFC 9728 resource_metadata header.'
        : `HTTP ${probeRes.status} responded from MCP endpoint.`,
    });
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    blockerReason = `Unable to reach ${ASTROCADE_MCP_ENDPOINT}: ${msg}`;
    items.push({
      id: 'mcp_http_probe',
      label: 'MCP Streamable HTTP Endpoint Reachability',
      endpoint: ASTROCADE_MCP_ENDPOINT,
      supported: false,
      detail: blockerReason,
    });
  }

  // 2. Discover OAuth Protected Resource + Authorization Server Metadata via official MCP SDK
  try {
    const info = await discoverOAuthServerInfo(ASTROCADE_MCP_ENDPOINT);
    const meta = info.authorizationServerMetadata;
    oauthIssuer = meta?.issuer ?? String(info.authorizationServerUrl);
    authorizationEndpoint = meta?.authorization_endpoint;
    tokenEndpoint = meta?.token_endpoint;
    registrationEndpoint = meta?.registration_endpoint;
    scopesSupported = info.resourceMetadata?.scopes_supported ?? meta?.scopes_supported ?? [];
    pkceMethodsSupported = meta?.code_challenge_methods_supported ?? [];

    const hasPkceS256 = pkceMethodsSupported.includes('S256');
    const hasAuthCode = (meta?.grant_types_supported ?? ['authorization_code']).includes(
      'authorization_code'
    );

    items.push({
      id: 'oauth_resource_metadata',
      label: 'RFC 9728 Protected Resource Metadata',
      endpoint: 'https://mcp.astrocade.com/.well-known/oauth-protected-resource/mcp',
      supported: Boolean(info.resourceMetadata?.authorization_servers?.length),
      detail: `Authorization server: ${oauthIssuer}; scopes: ${scopesSupported.join(', ') || 'creator'}.`,
    });

    items.push({
      id: 'oauth_server_metadata',
      label: 'RFC 8414 OAuth Server & PKCE Support',
      endpoint: `${oauthIssuer}/.well-known/oauth-authorization-server`,
      supported: Boolean(authorizationEndpoint && tokenEndpoint && hasPkceS256 && hasAuthCode),
      detail: `Auth code + PKCE (${pkceMethodsSupported.join(', ')}) supported; token endpoint: ${tokenEndpoint}.`,
    });

    items.push({
      id: 'oauth_dcr',
      label: 'RFC 7591 Dynamic Client Registration',
      endpoint: registrationEndpoint,
      supported: Boolean(registrationEndpoint),
      detail: registrationEndpoint
        ? `Public PKCE client registration available (${meta?.token_endpoint_auth_methods_supported?.join(', ') || 'none'}).`
        : 'Dynamic client registration endpoint not advertised.',
    });
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    blockerReason = blockerReason ?? `OAuth metadata discovery failed: ${msg}`;
    items.push({
      id: 'oauth_server_metadata',
      label: 'OAuth 2.0 Metadata Discovery',
      supported: false,
      detail: msg,
    });
  }

  // 3. Verify AI Studio server-side SDK & callback URI readiness
  const redirectValid =
    redirectUri.startsWith('https://') || redirectUri.startsWith('http://localhost:');
  items.push({
    id: 'server_sdk_callback',
    label: 'Server-Side MCP SDK & OAuth Callback Route',
    endpoint: redirectUri,
    supported: redirectValid,
    detail: redirectValid
      ? `@modelcontextprotocol/sdk StreamableHTTPClientTransport ready; callback at ${redirectUri}.`
      : `Invalid callback URI: ${redirectUri}`,
  });

  const overallCompatible = items.length >= 4 && items.every((item) => item.supported);

  const report: CompatibilityReport = {
    checkedAt,
    overallCompatible,
    mcpEndpoint: ASTROCADE_MCP_ENDPOINT,
    redirectUri,
    oauthIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    scopesSupported,
    pkceMethodsSupported,
    items,
    blockerReason,
  };

  latestCompatibilityReport = report;
  if (session) {
    setCheck(
      session,
      'compatibility',
      overallCompatible ? 'passed' : 'failed',
      overallCompatible
        ? `Compatible: Streamable HTTP + OAuth 2.0 PKCE (${pkceMethodsSupported.join('/')}) + DCR verified.`
        : blockerReason || 'One or more compatibility probes failed.'
    );
  }

  return report;
}

export async function startOAuthFlow(
  session: ServerSession
): Promise<{ authorizationUrl: string; state: string }> {
  try {
    // Read-before-write prevents a fresh/tokenless browser session from
    // replacing an existing refreshable Firestore credential with PKCE-only data.
    const previousSnapshot = await prepareOAuthInitiation(session);
    session.lastError = null;
    session.oauthExpired = false;
    session.oauthStatus = 'authorizing';
    session.connectionStatus = 'connecting';
    removeOAuthStateMapping(session);
    session.pendingState = crypto.randomBytes(24).toString('base64url');
    session.pendingAuthUrl = undefined;

    const provider = buildOAuthProvider(session);
    const result = await auth(provider, {
      serverUrl: ASTROCADE_MCP_ENDPOINT,
      scope: 'creator',
    });

    if (result === 'AUTHORIZED' && session.tokens) {
      // No redirect is needed. Remove the temporary state created for this
      // attempt so encrypted credential handoff is not blocked by stale PKCE.
      const authorizedPendingState = session.pendingState;
      const latestSnapshot = await credentialHooks.onLoad?.();
      const latestPendingState = latestSnapshot?.pendingState ?? undefined;
      const previousPendingState = previousSnapshot?.pendingState ?? undefined;
      let expectedStoredPendingState: string | undefined;
      if (latestPendingState === authorizedPendingState) {
        expectedStoredPendingState = authorizedPendingState;
      } else if (latestPendingState === previousPendingState) {
        // The SDK reused the already-authorized in-memory token pair without
        // persisting the temporary state generated for this attempt. It is
        // safe to replace only the exact snapshot observed before initiation.
        expectedStoredPendingState = previousPendingState;
      } else {
        throw new Error('Another Astrocade OAuth authorization replaced this session; refusing to overwrite its credentials.');
      }
      removeOAuthStateMapping(session);
      session.pendingState = undefined;
      session.pendingAuthUrl = undefined;
      session.codeVerifier = undefined;
      session.oauthStatus = 'authenticated';
      session.oauthExpired = false;
      const saved = await persistSessionSnapshot(session, 'oauth_initiation', expectedStoredPendingState);
      if (!saved.ok) {
        throw new Error(`Existing Astrocade OAuth session is active but its cleared state could not be persisted: ${saved.error ?? 'storage unavailable'}`);
      }
      setCheck(session, 'oauth_auth', 'passed', 'Server-side OAuth access token active.');
      return { authorizationUrl: '', state: '' };
    }

    if (!session.pendingAuthUrl) {
      throw new Error('OAuth SDK did not yield an Astrocade authorization URL.');
    }

    // The SDK must have generated and saved the PKCE verifier before redirect.
    if (!session.pendingState || !session.codeVerifier) {
      throw new Error('The OAuth SDK did not provide both state and PKCE code_verifier; refusing to redirect.');
    }

    // Persist state and PKCE verifier in the encrypted durable credential
    // envelope before sending the user to Astrocade. This allows a callback
    // handled by a different Cloud Run instance to restore the same flow.
    const pendingSave = await persistSessionSnapshot(session, 'oauth_initiation', previousSnapshot?.pendingState);
    if (!pendingSave.ok) {
      throw new Error(
        `Could not persist the pending OAuth state and PKCE verifier: ${pendingSave.error ?? 'durable storage unavailable'}`
      );
    }

    setCheck(
      session,
      'oauth_auth',
      'pending',
      'Waiting for user to sign in and approve access in the Astrocade OAuth popup.'
    );

    return {
      authorizationUrl: session.pendingAuthUrl,
      state: session.pendingState,
    };
  } catch (err) {
    const failedPendingState = session.pendingState;
    removeOAuthStateMapping(session);
    session.pendingState = undefined;
    session.pendingAuthUrl = undefined;
    session.codeVerifier = undefined;
    try {
      await persistClearedPendingOAuthState(session, failedPendingState);
    } catch (cleanupError) {
      console.warn(
        '[OAuthCredentialPersistence] Could not clear transient PKCE state after OAuth initiation failed:',
        sanitizeDiagnosticText(cleanupError instanceof Error ? cleanupError.message : String(cleanupError))
      );
    }
    session.oauthStatus = 'error';
    const diag = recordError(
      session,
      'OAuth Initiation',
      err,
      'Verify dynamic client registration and network reachability to www.astrocade.com and astrocade-api-prod.com.'
    );
    setCheck(session, 'oauth_auth', 'failed', diag.message);
    throw err;
  }
}

export function isOAuthCallbackStateValid(
  pendingState: string | undefined,
  receivedState: string | undefined
): boolean {
  return Boolean(pendingState && receivedState && pendingState === receivedState);
}

export async function completeOAuthCallback(params: {
  session: ServerSession;
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}): Promise<void> {
  const { session, code, state, error, errorDescription } = params;

  // Validate state before processing either success or error callbacks. A forged
  // error callback must not be able to cancel another browser's pending sign-in.
  if (!isOAuthCallbackStateValid(session.pendingState, state)) {
    // Do not mutate the legitimate in-flight session for an untrusted callback.
    throw new Error('OAuth state parameter mismatch or expired authorization attempt.');
  }

  const callbackPendingState = session.pendingState;
  const persistedSnapshot = await restoreStoredOAuthCredentialsIntoSession(session);
  if (credentialHooks.onLoad && persistedSnapshot?.pendingState !== callbackPendingState) {
    throw new Error('Persisted OAuth state no longer matches this callback; refusing a stale or superseded authorization response.');
  }
  removeOAuthStateMapping(session);

  if (error) {
    session.pendingState = undefined;
    session.pendingAuthUrl = undefined;
    session.codeVerifier = undefined;
    session.oauthStatus = 'error';
    const msg = errorDescription ? `${error}: ${errorDescription}` : error;
    const diag = recordError(
      session,
      'OAuth Authorization Callback',
      new Error(msg),
      'Click "Connect to Astrocade" and approve creator access when prompted.'
    );
    setCheck(session, 'oauth_auth', 'failed', diag.message);
    await persistClearedPendingOAuthState(session, callbackPendingState);
    throw new Error(diag.message);
  }

  if (!code) {
    session.pendingState = undefined;
    session.pendingAuthUrl = undefined;
    session.codeVerifier = undefined;
    session.oauthStatus = 'error';
    const diag = recordError(
      session,
      'OAuth Authorization Callback',
      new Error('Missing authorization code in Astrocade callback.'),
      'Restart the OAuth sign-in flow using "Connect to Astrocade".'
    );
    setCheck(session, 'oauth_auth', 'failed', diag.message);
    await persistClearedPendingOAuthState(session, callbackPendingState);
    throw new Error(diag.message);
  }

  try {
    const provider = buildOAuthProvider(session);
    const result = await auth(provider, {
      serverUrl: ASTROCADE_MCP_ENDPOINT,
      authorizationCode: code,
      scope: 'creator',
    });

    if (result !== 'AUTHORIZED' || !session.tokens?.access_token) {
      throw new Error('Token exchange did not return an access token.');
    }

    session.pendingState = undefined;
    session.pendingAuthUrl = undefined;
    session.codeVerifier = undefined;
    session.oauthStatus = 'authenticated';
    session.oauthExpired = false;
    session.lastError = null;
    session.lastCredentialSaveError = null;

    await flushPendingCredentialSaves({ throwOnError: true });
    // Always persist once more after clearing state/verifier so a token-refresh
    // save performed during the code exchange cannot leave stale PKCE material.
    const saveRes = await persistSessionSnapshot(session, 'oauth_callback', callbackPendingState);
    if (!saveRes.ok) {
      throw new Error(
        `Authenticated with Astrocade, but failed to persist encrypted OAuth credentials: ${saveRes.error ?? 'Unknown error'}`
      );
    }

    setCheck(
      session,
      'oauth_auth',
      'passed',
      'Authenticated with Astrocade; access & refresh tokens encrypted and stored server-side only.'
    );
  } catch (err) {
    session.pendingState = undefined;
    session.pendingAuthUrl = undefined;
    session.codeVerifier = undefined;
    session.oauthStatus = 'error';
    const diag = recordError(
      session,
      'OAuth Token Exchange',
      err,
      'Ensure the authorization code has not expired and retry "Connect to Astrocade".'
    );
    setCheck(session, 'oauth_auth', 'failed', diag.message);
    await persistClearedPendingOAuthState(session, callbackPendingState);
    throw err;
  }
}

async function closeMcpConnection(session: ServerSession): Promise<void> {
  try {
    if (session.mcpClient) {
      await withMcpOperationTimeout(session.mcpClient.close(), 'close_session', 5_000);
    } else if (session.mcpTransport) {
      await withMcpOperationTimeout(session.mcpTransport.close(), 'close_transport', 5_000);
    }
  } catch {
    // Cleanup is best-effort and bounded; a stalled remote DELETE must not block the worker.
  } finally {
    session.mcpClient = undefined;
    session.mcpTransport = undefined;
    session.mcpSessionId = undefined;
  }
}

export function isTransientNetworkError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const name = err instanceof Error ? err.name : '';

  if (
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(code) ||
    name === 'TimeoutError' ||
    name === 'AbortError'
  ) {
    return true;
  }

  return /failed to persist refreshed oauth tokens|timeout|timed out|econnreset|econnrefused|etimedout|enotfound|eai_again|fetch failed|network|socket hang up|neon|postgres|connection terminated|http 50[0234]|http 429|\b50[0234]\b/i.test(
    message
  );
}

export function isConfirmedOAuthExpirationError(err: unknown): boolean {
  if (isTransientNetworkError(err)) {
    return false;
  }

  if (err instanceof UnauthorizedError) {
    return true;
  }

  const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const name = err instanceof Error ? err.name : '';
  const errorCode = typeof errObj?.errorCode === 'string' ? errObj.errorCode : '';
  const numericCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
  const numericStatus = typeof errObj?.status === 'number' ? errObj.status : undefined;

  if (
    ['UnauthorizedError', 'InvalidGrantError', 'InvalidClientError', 'UnauthorizedClientError'].includes(
      name
    ) ||
    ['invalid_grant', 'invalid_token', 'invalid_client', 'unauthorized_client'].includes(errorCode) ||
    numericCode === 401 ||
    numericStatus === 401
  ) {
    return true;
  }

  const message = err instanceof Error ? err.message : String(err ?? '');
  return /\b(401|unauthorized|invalid_grant|invalid_token|invalid_client|unauthorized_client)\b|server returned 401|token.*(expired|revoked)|refresh token.*(expired|invalid|revoked)/i.test(
    message
  );
}

async function handleConfirmedOAuthExpiration(
  session: ServerSession,
  rawError?: unknown
): Promise<void> {
  await closeMcpConnection(session);
  const snapshotBeforeExpiration = session.persistedCredentialSnapshot ?? null;
  session.tokens = undefined;
  session.oauthStatus = 'unauthenticated';
  session.oauthExpired = true;
  session.mcpStatus = 'disconnected';
  session.discoveredTools = [];
  session.connectionStatus = 'error';

  const detailSuffix = rawError
    ? ` (${sanitizeDiagnosticText(rawError instanceof Error ? rawError.message : String(rawError))})`
    : '';
  const message = `Your Astrocade OAuth session has expired or been revoked${detailSuffix}.`;
  const nextRequirement = 'Click "Connect to Astrocade" to sign in and reconnect.';

  session.lastError = {
    stage: 'OAuth Session Expired',
    message,
    nextRequirement,
    timestamp: new Date().toISOString(),
  };

  setCheck(
    session,
    'oauth_auth',
    'failed',
    'Astrocade OAuth session expired or was revoked. Click "Connect to Astrocade" to reconnect.'
  );

  try {
    await clearStoredOAuthCredentialsForExpiredSession(snapshotBeforeExpiration);
    session.persistedCredentialSnapshot = null;
  } catch (err) {
    const safeErr = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    console.warn('[OAuthCredentialPersistence] Failed conditionally clearing expired credentials:', safeErr);
  }
}

export interface ConnectMcpOptions {
  forceReconnect?: boolean;
  connectTransport?: (session: ServerSession) => Promise<{
    client: Client;
    transport?: StreamableHTTPClientTransport;
    mcpSessionId?: string;
    tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  }>;
}

export async function connectAndDiscoverMcp(
  session: ServerSession,
  options?: ConnectMcpOptions
): Promise<DiscoveredMcpTool[]> {
  if (!session.tokens?.access_token) {
    const err = new Error(
      session.oauthExpired
        ? 'Your Astrocade OAuth session has expired or been revoked. Reconnect Astrocade OAuth to continue.'
        : 'Not authenticated with Astrocade. Complete OAuth sign-in first.'
    );
    recordError(
      session,
      session.oauthExpired ? 'OAuth Session Expired' : 'MCP Connection',
      err,
      'Click "Connect to Astrocade" to authenticate.'
    );
    setCheck(session, 'mcp_connect', 'failed', err.message);
    throw err;
  }

  // Safe to repeat: reuse an already active connection instead of closing it
  if (!options?.forceReconnect && session.mcpClient && session.mcpStatus === 'connected') {
    session.connectionStatus = 'connected';
    return session.discoveredTools;
  }

  // Per-session in-flight deduplication: concurrent callers await the same handshake
  const existingInFlight = connectInFlightBySessionId.get(session.id);
  if (existingInFlight) {
    return existingInFlight;
  }

  const connectPromise = (async (): Promise<DiscoveredMcpTool[]> => {
    session.mcpStatus = 'connecting';
    session.connectionStatus = 'connecting';
    session.lastError = null;

    if (options?.forceReconnect || session.mcpClient || session.mcpTransport) {
      await closeMcpConnection(session);
    }

    try {
      let client: Client;
      let transport: StreamableHTTPClientTransport | undefined;
      let mcpSessionId: string | undefined;
      let rawTools: Array<{ name: string; description?: string; inputSchema?: unknown }>;

      if (options?.connectTransport) {
        const custom = await withMcpOperationTimeout(
          options.connectTransport(session),
          'custom_connect_transport',
          MCP_CONNECT_TIMEOUT_MS
        );
        client = custom.client;
        transport = custom.transport;
        mcpSessionId = custom.mcpSessionId ?? transport?.sessionId;
        rawTools = custom.tools;
      } else {
        const provider = buildOAuthProvider(session);
        transport = new StreamableHTTPClientTransport(new URL(ASTROCADE_MCP_ENDPOINT), {
          authProvider: provider,
        });
        client = new Client(
          {
            name: 'Astrocade Connection Tester',
            version: '1.0.0',
          },
          {
            capabilities: {},
          }
        );

        // Retain the in-flight transport so timeout cleanup can close it.
        session.mcpClient = client;
        session.mcpTransport = transport;
        await withMcpOperationTimeout(client.connect(transport), 'connect', MCP_CONNECT_TIMEOUT_MS);
        const toolsResult = await withMcpOperationTimeout(
          client.listTools(),
          'list_tools',
          MCP_TOOL_TIMEOUT_MS
        );
        mcpSessionId = transport.sessionId;
        rawTools = toolsResult.tools ?? [];
      }

      const discovered = rawTools.map((tool) => {
        const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
        const props = schema?.properties ? Object.keys(schema.properties) : undefined;
        return classifyDiscoveredTool(tool.name, tool.description, props);
      });

      session.mcpClient = client;
      session.mcpTransport = transport;
      session.mcpSessionId = mcpSessionId;
      session.discoveredTools = discovered;
      session.mcpStatus = 'connected';
      session.connectionStatus = 'connected';
      session.oauthExpired = false;

      const hasList = discovered.some((t) => t.name === 'list_my_games');
      const hasPull = discovered.some((t) => t.name === 'pull_game');
      const hasSaveDraft = discovered.some((t) => t.name === 'save_draft');
      setCheck(
        session,
        'mcp_connect',
        hasList && hasPull ? 'passed' : 'failed',
        hasList && hasPull
          ? `Connected to ${ASTROCADE_MCP_ENDPOINT}. Discovered ${discovered.length} tools; read-only guard active.`
          : `Connected to MCP server, but expected tools (list_my_games, pull_game) were incomplete. Found: ${discovered.map((t) => t.name).join(', ') || 'none'}.`
      );
      setCheck(
        session,
        'save_draft',
        hasSaveDraft ? 'passed' : 'failed',
        hasSaveDraft
          ? 'MCP server exposes save_draft. Execution remains restricted to confirmed strict private unpublished draft repairs.'
          : 'MCP server did not expose save_draft. Inventory and pull may work, but repair persistence is unavailable for this session.'
      );

      return discovered;
    } catch (err) {
      await closeMcpConnection(session);
      if (isConfirmedOAuthExpirationError(err)) {
        await handleConfirmedOAuthExpiration(session, err);
        setCheck(
          session,
          'mcp_connect',
          'failed',
          'Astrocade OAuth session expired or was revoked. Reconnect required.'
        );
      } else {
        session.mcpStatus = 'error';
        const diag = recordError(
          session,
          'MCP Streamable HTTP Connection',
          err,
          'Verify network reachability to https://mcp.astrocade.com/mcp and retry connecting.'
        );
        setCheck(session, 'mcp_connect', 'failed', diag.message);
      }
      throw err;
    }
  })();

  connectInFlightBySessionId.set(session.id, connectPromise);
  try {
    return await connectPromise;
  } finally {
    if (connectInFlightBySessionId.get(session.id) === connectPromise) {
      connectInFlightBySessionId.delete(session.id);
    }
  }
}

async function ensureConnectedClient(session: ServerSession): Promise<Client> {
  if (session.mcpClient && session.mcpStatus === 'connected') {
    return session.mcpClient;
  }
  await connectAndDiscoverMcp(session);
  if (!session.mcpClient) {
    throw new Error('MCP client failed to initialize.');
  }
  return session.mcpClient;
}

export async function fetchMyGames(
  session: ServerSession,
  options: { syncQueue?: boolean } = {}
): Promise<GameInventoryItem[]> {
  assertReadOnlyTool('list_my_games');

  try {
    const client = await ensureConnectedClient(session);
    const listToolMeta = session.discoveredTools.find((t) => t.name === 'list_my_games');
    const supportedProps = listToolMeta?.inputProperties ?? [];

    const allGames: GameInventoryItem[] = [];
    const seenGameIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    const maxPages = 50;
    const paginationArgKey = supportedProps.length === 0
      ? 'pagination_token'
      : ['pagination_token', 'paginationToken', 'cursor', 'page_token', 'pageToken'].find((key) => supportedProps.includes(key)) ?? null;
    const inventoryStartedAt = Date.now();
    let inventoryExhausted = false;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const args: Record<string, unknown> = {};
      if (supportedProps.length === 0 || supportedProps.includes('page_size')) {
        args.page_size = 100;
      }
      if (cursor) {
        if (!paginationArgKey) {
          throw new Error('MCP_INVENTORY_INCOMPLETE: list_my_games returned a continuation token but did not advertise a supported pagination argument.');
        }
        args[paginationArgKey] = cursor;
      }

      const inventoryRemainingMs = MCP_INVENTORY_TOTAL_TIMEOUT_MS - (Date.now() - inventoryStartedAt);
      if (inventoryRemainingMs <= 0) {
        await closeMcpConnection(session);
        throw new Error(`MCP_TIMEOUT: list_my_games inventory exceeded ${MCP_INVENTORY_TOTAL_TIMEOUT_MS}ms.`);
      }
      const rawResult = await withMcpOperationTimeout(
        client.callTool({ name: 'list_my_games', arguments: args }),
        `list_my_games page ${pageIndex + 1}`,
        Math.min(MCP_TOOL_TIMEOUT_MS, inventoryRemainingMs)
      ).catch(async (error) => {
        if (error instanceof Error && error.message.startsWith('MCP_TIMEOUT:')) {
          await closeMcpConnection(session);
          session.mcpStatus = 'error';
        }
        throw error;
      });

      const parsed = parsePaginatedGamesInventoryResponse(rawResult);
      for (const item of parsed.games) {
        if (!seenGameIds.has(item.id)) {
          seenGameIds.add(item.id);
          allGames.push(item);
        }
      }

      if (!parsed.nextPaginationToken) {
        inventoryExhausted = true;
        break;
      }
      if (seenCursors.has(parsed.nextPaginationToken)) {
        throw new Error('MCP_INVENTORY_INCOMPLETE: list_my_games repeated a pagination cursor; the full inventory could not be verified.');
      }
      seenCursors.add(parsed.nextPaginationToken);
      cursor = parsed.nextPaginationToken;
    }

    if (!inventoryExhausted) {
      throw new Error(`MCP_INVENTORY_INCOMPLETE: list_my_games exceeded the ${maxPages}-page safety limit before the inventory was exhausted.`);
    }

    session.games = allGames;
    session.hasFetchedInventory = true;
    session.lastError = null;
    session.connectionStatus = 'connected';
    session.mcpStatus = 'connected';
    if (options.syncQueue !== false) {
      qaManager.syncInventory(allGames);
    }

    setCheck(
      session,
      'list_my_games',
      'passed',
      `Retrieved ${allGames.length} real ${allGames.length === 1 ? 'game' : 'games'} from Astrocade via paginated list_my_games.`
    );

    return allGames;
  } catch (err) {
    if (isConfirmedOAuthExpirationError(err)) {
      await handleConfirmedOAuthExpiration(session, err);
      setCheck(
        session,
        'list_my_games',
        'failed',
        'Astrocade OAuth session expired or was revoked. Reconnect required.'
      );
    } else {
      const diag = recordError(
        session,
        'Read Inventory (list_my_games)',
        err,
        'Ensure your Astrocade account has creator scope access and retry retrieving the inventory.'
      );
      setCheck(session, 'list_my_games', 'failed', diag.message);
    }
    throw err;
  }
}

async function readResponseBytesWithinLimit(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Astrocade large-file download did not provide a readable response body.');
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Astrocade large-file downloads exceeded the bounded QA size limit.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function hydrateDownloadedPullGameFiles(
  details: PulledGameDetails,
  downloads: Array<{ path: string; url: string; sizeBytes?: number }>,
  fetcher: typeof fetch = fetch
): Promise<PulledGameDetails> {
  if (downloads.length === 0) return details;

  const filesMap = { ...(details.filesMap ?? {}) };
  const filesPreview = [...details.filesPreview];
  const fileNames = new Set(details.fileNames);
  let totalBytes = 0;
  const maxFileBytes = 12 * 1024 * 1024;
  const maxTotalBytes = 32 * 1024 * 1024;

  for (const item of downloads) {
    const normalizedPath = item.path.replace(/\\/g, '/');
    if (!normalizedPath || normalizedPath.startsWith('/') ||
        normalizedPath.split('/').some((part) => part === '..' || part === '')) {
      throw new Error('Astrocade returned an unsafe large-file path; pull_game hydration was stopped.');
    }
    if (item.sizeBytes !== undefined && item.sizeBytes > maxFileBytes) {
      throw new Error(`Astrocade large file "${normalizedPath}" exceeds the 12 MB QA download limit.`);
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(item.url);
    } catch {
      throw new Error(`Astrocade large file "${normalizedPath}" returned an invalid download URL.`);
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password ||
        !/^astro-gaming-creator-mcp-[a-z0-9-]+\.s3\.us-west-2\.amazonaws\.com$/i.test(parsedUrl.hostname)) {
      throw new Error(`Astrocade large file "${normalizedPath}" returned a download host outside the approved S3 location.`);
    }

    let response: Response;
    try {
      response = await fetcher(parsedUrl, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
    } catch {
      throw new Error(`Could not download Astrocade large file "${normalizedPath}" within the allowed time.`);
    }
    if (!response.ok) {
      throw new Error(`Astrocade large file "${normalizedPath}" download returned HTTP ${response.status}.`);
    }
    const remainingTotalBytes = maxTotalBytes - totalBytes;
    const maxAllowedBytes = Math.min(maxFileBytes, remainingTotalBytes);
    const declaredLengthHeader = response.headers.get('content-length');
    if (declaredLengthHeader !== null) {
      if (!/^\d+$/.test(declaredLengthHeader.trim()) || Number(declaredLengthHeader) > maxAllowedBytes) {
        throw new Error('Astrocade large-file downloads exceeded the bounded QA size limit.');
      }
    }
    const bytes = await readResponseBytesWithinLimit(response, maxAllowedBytes);
    totalBytes += bytes.byteLength;

    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(`Astrocade large file "${normalizedPath}" is not UTF-8 text; it was not silently omitted from QA.`);
    }
    if (content.includes('\u0000')) {
      throw new Error(`Astrocade large file "${normalizedPath}" contains binary data and cannot safely enter the text-only QA bundle.`);
    }

    filesMap[normalizedPath] = content;
    fileNames.add(normalizedPath);
    filesPreview.push({
      name: normalizedPath,
      sizeBytes: bytes.byteLength,
      lineCount: content.split(/\r?\n/).length,
      preview: content.slice(0, 1000),
    });
  }

  return {
    ...details,
    filesMap,
    fileNames: Array.from(fileNames),
    filesPreview,
  };
}

export async function pullSelectedGame(
  session: ServerSession,
  gameId: string
): Promise<PulledGameDetails> {
  assertReadOnlyTool('pull_game');

  const trimmedId = gameId.trim();
  if (!trimmedId) {
    throw new Error('A valid game ID is required to call pull_game.');
  }

  const matchedGame = session.games.find((g) => g.id === trimmedId);

  try {
    const client = await ensureConnectedClient(session);
    const pullToolMeta = session.discoveredTools.find((t) => t.name === 'pull_game');
    const idParamKey = pickGameIdArgKey(pullToolMeta?.inputProperties);

    const rawResult = await withMcpOperationTimeout(
      client.callTool({ name: 'pull_game', arguments: { [idParamKey]: trimmedId } }),
      'pull_game',
      MCP_TOOL_TIMEOUT_MS
    ).catch(async (error) => {
      if (error instanceof Error && error.message.startsWith('MCP_TIMEOUT:')) {
        await closeMcpConnection(session);
        session.mcpStatus = 'error';
      }
      throw error;
    });

    const details = await hydrateDownloadedGameFiles(
      parsePullGameResponse(rawResult, trimmedId, matchedGame?.title),
      rawResult
    );

    if (details.syncToken) {
      session.syncTokensByGameId.set(details.id, details.syncToken);
    }
    session.selectedGame = details;
    session.lastError = null;

    setCheck(
      session,
      'pull_game',
      'passed',
      `Retrieved "${details.title}" (${details.id}) with ${details.fileNames.length} file(s) via pull_game.`
    );

    return details;
  } catch (err) {
    if (isConfirmedOAuthExpirationError(err)) {
      await handleConfirmedOAuthExpiration(session, err);
    }
    const diag = isConfirmedOAuthExpirationError(err)
      ? session.lastError!
      : recordError(
          session,
          'Pull Selected Game (pull_game)',
          err,
          'Confirm the selected game ID exists in your inventory and retry pulling its details.'
        );
    session.selectedGame = {
      id: trimmedId,
      title: matchedGame?.title ?? trimmedId,
      retrievalStatus: 'error',
      fileNames: [],
      filesPreview: [],
      errorMessage: diag.message,
    };
    setCheck(session, 'pull_game', 'failed', diag.message);
    throw err;
  }
}

const ASTROCADE_DOWNLOAD_HOSTS = new Set([
  'astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com',
]);
const MAX_GAME_SOURCE_FILE_BYTES = 12 * 1024 * 1024;
const MAX_GAME_SOURCE_TOTAL_BYTES = 40 * 1024 * 1024;

export async function hydrateDownloadedGameFiles(
  details: PulledGameDetails,
  rawResult: unknown,
  fetcher: typeof fetch = fetch
): Promise<PulledGameDetails> {
  const downloads = extractPullGameDownloadUrls(rawResult);
  if (Object.keys(downloads).length === 0) return details;

  const filesMap = { ...(details.filesMap ?? {}) };
  let totalBytes = Object.values(filesMap).reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0);
  const previews = new Map(details.filesPreview.map((file) => [file.name, file]));

  for (const [fileName, rawUrl] of Object.entries(downloads)) {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid download URL for Astrocade source file "${fileName}".`);
    }
    if (url.protocol !== 'https:' || !ASTROCADE_DOWNLOAD_HOSTS.has(url.hostname)) {
      throw new Error(`Blocked untrusted download host for Astrocade source file "${fileName}".`);
    }
    const response = await fetcher(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!response.ok) {
      throw new Error(`Astrocade source download failed for "${fileName}" (HTTP ${response.status}).`);
    }
    const remainingTotalBytes = MAX_GAME_SOURCE_TOTAL_BYTES - totalBytes;
    const maxAllowedBytes = Math.min(MAX_GAME_SOURCE_FILE_BYTES, remainingTotalBytes);
    const declaredLengthHeader = response.headers.get('content-length');
    if (declaredLengthHeader !== null &&
        (!/^\d+$/.test(declaredLengthHeader.trim()) || Number(declaredLengthHeader) > maxAllowedBytes)) {
      throw new Error(`Astrocade source bundle exceeds the configured download size limit at "${fileName}".`);
    }
    const bytes = await readResponseBytesWithinLimit(response, maxAllowedBytes);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    filesMap[fileName] = content;
    totalBytes += bytes.byteLength;
    previews.set(fileName, {
      name: fileName,
      sizeBytes: bytes.byteLength,
      lineCount: content.split('\\n').length,
      preview: content.split('\\n').slice(0, 24).join('\\n'),
    });
  }

  return {
    ...details,
    filesMap,
    fileNames: Array.from(new Set([...details.fileNames, ...Object.keys(downloads)])),
    filesPreview: Array.from(previews.values()),
  };
}

export async function pullGameForQa(
  session: ServerSession,
  gameId: string
): Promise<PulledGameDetails> {
  assertQaToolAllowed('pull_game');
  const trimmedId = gameId.trim();
  const matchedGame = session.games.find((g) => g.id === trimmedId);
  const client = await ensureConnectedClient(session);
  const pullToolMeta = session.discoveredTools.find((t) => t.name === 'pull_game');
  const idParamKey = pickGameIdArgKey(pullToolMeta?.inputProperties);

  const rawResult = await withMcpOperationTimeout(
    client.callTool({ name: 'pull_game', arguments: { [idParamKey]: trimmedId } }),
    'pull_game_for_qa',
    MCP_TOOL_TIMEOUT_MS
  ).catch(async (error) => {
    if (error instanceof Error && error.message.startsWith('MCP_TIMEOUT:')) {
      await closeMcpConnection(session);
      session.mcpStatus = 'error';
    }
    throw error;
  });

  const details = await hydrateDownloadedGameFiles(
    parsePullGameResponse(rawResult, trimmedId, matchedGame?.title),
    rawResult
  );

  if (details.syncToken) {
    session.syncTokensByGameId.set(details.id, details.syncToken);
  }
  if (!session.selectedGame || session.selectedGame.id === details.id) {
    session.selectedGame = details;
  }
  return details;
}

export async function saveDraftForQa(
  session: ServerSession,
  params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    summary: string;
    syncToken?: string;
    confirmedBugEvidence: string[];
  }
): Promise<void> {
  const { game, filesMap, summary } = params;
  const confirmedBugEvidence = (params.confirmedBugEvidence ?? [])
    .filter((item) => typeof item === 'string' && item.trim().length > 0);
  if (confirmedBugEvidence.length === 0) {
    throw new Error('Safety violation: save_draft requires explicit confirmed bug or failed-diagnostic evidence.');
  }
  const strictCheck = verifyStrictPrivateUnpublishedDraft(game);
  if (!strictCheck.eligible) {
    throw new Error(`Safety violation: ${strictCheck.reason}`);
  }
  const eligible = isPrivateDraftEligible(game);

  // Enforces private-draft-only + confirmed-bug safety gate and permanently blocks publish_game
  assertQaToolAllowed('save_draft', {
    isPrivateDraftEligible: eligible,
    hasConfirmedBug: confirmedBugEvidence.length > 0,
  });

  // Re-read the live inventory immediately before the write. The earlier QA
  // scan/pull may be stale if the owner published, deleted, or changed visibility
  // while the repair was being generated. Fail closed unless the same ID is still
  // explicitly verified as an unpublished private draft right now.
  const latestInventory = await fetchMyGames(session, { syncQueue: false });
  const latestGame = latestInventory.find((item) => item.id === game.id);
  if (!latestGame) {
    throw new Error(
      `Safety violation: game "${game.id}" is no longer present in the latest Astrocade inventory; repair was not saved.`
    );
  }
  const latestStrictCheck = verifyStrictPrivateUnpublishedDraft(latestGame);
  if (!latestStrictCheck.eligible || !isPrivateDraftEligible(latestGame)) {
    throw new Error(
      `Safety violation: latest inventory no longer confirms "${game.id}" as an unpublished private draft; repair was not saved. ${latestStrictCheck.reason}`
    );
  }

  const client = await ensureConnectedClient(session);
  const saveToolMeta = session.discoveredTools.find((t) => t.name === 'save_draft');
  if (!saveToolMeta) {
    throw new Error('The Astrocade MCP server did not expose save_draft for this session.');
  }

  const props = saveToolMeta.inputProperties ?? [];
  const idParamKey = pickGameIdArgKey(props);
  const args: Record<string, unknown> = {
    [idParamKey]: game.id,
  };

  const syncToken = params.syncToken ?? session.syncTokensByGameId.get(game.id);
  if (props.includes('sync_token') && !syncToken) {
    throw new Error(`Safety violation: fresh syncToken is required for save_draft on "${game.id}".`);
  }
  if (props.includes('sync_token') && syncToken) {
    args.sync_token = syncToken;
  }
  if (props.includes('change_summary')) {
    args.change_summary = summary;
  }
  if (props.includes('reason')) {
    args.reason = summary;
  }
  if (props.includes('change_details')) {
    args.change_details = summary;
  }

  if (props.includes('title')) {
    args.title = latestGame.title;
  }
  if (props.includes('files')) {
    args.files = filesMap;
  } else if (props.includes('sourceFiles')) {
    args.sourceFiles = filesMap;
  } else if (props.includes('source_files')) {
    args.source_files = filesMap;
  } else if (props.includes('html') && filesMap['index.html']) {
    args.html = filesMap['index.html'];
  } else if (props.includes('code')) {
    args.code = filesMap['index.html'] ?? Object.values(filesMap)[0] ?? '';
  } else {
    args.files = filesMap;
  }

  if (props.includes('message')) {
    args.message = summary;
  } else if (props.includes('description') && game.rawMetadata?.description) {
    args.description = game.rawMetadata.description;
  }

  const res = (await withMcpOperationTimeout(
    client.callTool({ name: 'save_draft', arguments: args }),
    'save_draft',
    MCP_TOOL_TIMEOUT_MS
  ).catch(async (error) => {
    if (error instanceof Error && error.message.startsWith('MCP_TIMEOUT:')) {
      await closeMcpConnection(session);
      session.mcpStatus = 'error';
    }
    throw error;
  })) as { isError?: boolean; content?: Array<{ text?: string }> };

  if (res?.isError) {
    const errText = res.content?.map((c) => c.text).filter(Boolean).join('\n') || 'save_draft returned an error.';
    throw new Error(errText);
  }

  const savedText = res?.content?.map((c) => c.text).filter(Boolean).join('\n');
  if (savedText) {
    try {
      const parsed = JSON.parse(savedText) as { sync_token?: unknown; session?: { sync_token?: unknown } };
      const nextSyncToken =
        typeof parsed?.sync_token === 'string'
          ? parsed.sync_token
          : typeof parsed?.session?.sync_token === 'string'
            ? parsed.session.sync_token
            : undefined;
      if (nextSyncToken) {
        session.syncTokensByGameId.set(game.id, nextSyncToken);
      }
    } catch {
      // Non-JSON save_draft acknowledgement
    }
  }
}

export function createQaBridge(session: ServerSession): QaMcpBridge {
  return {
    pullGameForQa: (gameId: string) => pullGameForQa(session, gameId),
    saveDraftForQa: (params) => saveDraftForQa(session, params),
  };
}

export function getSafeOAuthRevocationEndpoint(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const candidate = (metadata as Record<string, unknown>).revocation_endpoint;
  if (typeof candidate !== 'string') return undefined;
  try {
    const endpoint = new URL(candidate);
    // Revocation sends the user's refresh/access token. Never send it over cleartext HTTP.
    if (endpoint.protocol !== 'https:') return undefined;
    return endpoint.toString();
  } catch {
    return undefined;
  }
}

export async function disconnectSession(session: ServerSession): Promise<void> {
  // Best-effort token revocation if Astrocade revocation endpoint & token exist
  const tokenToRevoke = session.tokens?.refresh_token ?? session.tokens?.access_token;
  const clientId = session.clientInformation?.client_id;
  const authServerMeta = session.discoveryState?.authorizationServerMetadata as
    | (Record<string, unknown> & { revocation_endpoint?: string })
    | undefined;
  const revocationEndpoint = getSafeOAuthRevocationEndpoint(authServerMeta);

  if (tokenToRevoke && clientId && revocationEndpoint) {
    try {
      const body = new URLSearchParams({
        token: tokenToRevoke,
        client_id: clientId,
      });
      await fetch(revocationEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Best-effort revocation only
    }
  }

  await closeMcpConnection(session);
  connectInFlightBySessionId.delete(session.id);

  removeOAuthStateMapping(session);

  session.tokens = undefined;
  session.codeVerifier = undefined;
  session.pendingState = undefined;
  session.pendingAuthUrl = undefined;
  session.connectionStatus = 'disconnected';
  session.oauthStatus = 'unauthenticated';
  session.oauthExpired = false;
  session.mcpStatus = 'disconnected';
  session.discoveredTools = [];
  session.games = [];
  session.hasFetchedInventory = false;
  session.selectedGame = null;
  session.syncTokensByGameId.clear();
  session.lastError = null;
  session.checks = createInitialChecks();

  if (credentialHooks.onClear) {
    await credentialHooks.onClear().catch(() => undefined);
    session.persistedCredentialSnapshot = null;
  }
}

export function serializeSessionState(session: ServerSession): TesterStateResponse {
  const clientId = session.clientInformation?.client_id;
  const clientIdPreview = clientId
    ? `${clientId.slice(0, 6)}...${clientId.slice(-4)}`
    : undefined;
  const mcpSessionIdPreview = session.mcpSessionId
    ? `${session.mcpSessionId.slice(0, 8)}...`
    : undefined;

  const acceptance = evaluateAcceptanceCriteria({
    isAuthenticated: session.oauthStatus === 'authenticated' && Boolean(session.tokens?.access_token),
    hasRealInventory: session.hasFetchedInventory,
    hasRealPulledGame: session.selectedGame?.retrievalStatus === 'retrieved',
    isSimulated: false,
  });

  const qaSnapshot = qaManager.getSnapshot(session.games);
  const sanitizedSelectedGame = session.selectedGame
    ? { ...session.selectedGame, filesMap: undefined, syncToken: undefined }
    : null;

  return {
    connectionStatus: session.connectionStatus,
    oauthStatus: session.oauthStatus,
    oauthExpired: Boolean(session.oauthExpired),
    mcpStatus: session.mcpStatus,
    readOnlyEnforced: false,
    publishingBlocked: true,
    mcpEndpoint: ASTROCADE_MCP_ENDPOINT,
    redirectUri: getRedirectUri(),
    clientRegistered: Boolean(clientId),
    clientIdPreview,
    mcpSessionIdPreview,
    discoveredTools: session.discoveredTools,
    games: session.games,
    inventoryLoaded: session.hasFetchedInventory,
    selectedGame: sanitizedSelectedGame,
    checks: Object.values(session.checks),
    acceptance,
    lastError: session.lastError,
    browserRunner: qaSnapshot.browserRunner,
    qaReports: qaSnapshot.qaReports,
    batchState: qaSnapshot.batchState,
    qaSummary: qaSnapshot.qaSummary,
  };
}

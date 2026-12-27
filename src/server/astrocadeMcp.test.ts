import test from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  buildOAuthProvider,
  createEncryptedOAuthCredentialEnvelope,
  completeOAuthCallback,
  connectAndDiscoverMcp,
  fetchMyGames,
  hydrateDownloadedGameFiles,
  flushPendingCredentialSaves,
  getOrCreateSession,
  getSessionByOAuthState,
  isOAuthCallbackStateValid,
  removeOAuthStateMapping,
  getSafeOAuthRevocationEndpoint,
  hydrateDownloadedPullGameFiles,
  resetOAuthSessionStateForTesting,
  resolveBrowserSession,
  restorePendingOAuthSession,
  prepareOAuthInitiation,
  startOAuthFlow,
  exportSessionCredentialSnapshot,
  restoreSessionOnStartup,
  restoreStoredOAuthCredentialsIntoSession,
  serializeSessionState,
  setCredentialPersistenceHooks,
  withMcpOperationTimeout,
} from './astrocadeMcp.ts';
import { decryptCredentialSnapshot, type OAuthCredentialSnapshot } from './storeShared.ts';
import {
  NeonPostgresDurableStore,
  type PostgresQueryExecutor,
  type PostgresQueryResult,
} from './neonStore.ts';

function createOAuthTableMockExecutor(): PostgresQueryExecutor {
  const oauthRows = new Map<string, { alg: string; iv: string; tag: string; ciphertext: string }>();

  return {
    query: async <Row = Record<string, unknown>>(
      sql: string,
      params: unknown[] = []
    ): Promise<PostgresQueryResult<Row>> => {
      const norm = sql.replace(/\s+/g, ' ').trim();
      if (norm.startsWith('CREATE TABLE') || norm.includes('CREATE INDEX')) {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('INSERT INTO automation_state') && norm.includes('ON CONFLICT (id) DO NOTHING')) {
        return { rows: [], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO worker_locks') && norm.includes('ON CONFLICT (lock_name) DO NOTHING')) {
        return { rows: [], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO oauth_credentials')) {
        oauthRows.set('astrocade_default', {
          alg: String(params[0]),
          iv: String(params[1]),
          tag: String(params[2]),
          ciphertext: String(params[3]),
        });
        return { rows: [], rowCount: 1 };
      }
      if (norm.startsWith('SELECT alg, iv, tag, ciphertext FROM oauth_credentials')) {
        const row = oauthRows.get('astrocade_default');
        return {
          rows: row ? ([row] as unknown as Row[]) : [],
          rowCount: row ? 1 : 0,
        };
      }
      if (norm.startsWith('DELETE FROM oauth_credentials')) {
        oauthRows.delete('astrocade_default');
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in astrocadeMcp.test: ${norm}`);
    },
  };
}

const TEST_HEX_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

test('hydrateDownloadedPullGameFiles restores the real large index.html into the QA bundle', async () => {
  const details = {
    id: 'large-game',
    title: 'Large Game',
    retrievalStatus: 'retrieved' as const,
    fileNames: ['game.js'],
    filesPreview: [],
    filesMap: { 'game.js': '// placeholder only' },
  };
  let requestedHost = '';
  const hydrated = await hydrateDownloadedPullGameFiles(details, [{
    path: 'index.html',
    url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/index.html?signature=redacted',
    sizeBytes: 124,
  }], async (input) => {
    requestedHost = new URL(String(input)).hostname;
    return new Response('<!doctype html>\\n<canvas id="real-game"></canvas>', { status: 200 });
  });
  assert.equal(requestedHost, 'astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com');
  assert.match(hydrated.filesMap?.['index.html'] ?? '', /real-game/);
  assert.deepEqual(hydrated.fileNames.sort(), ['game.js', 'index.html']);
  assert.equal(hydrated.filesPreview[0]?.name, 'index.html');
});

test('hydrateDownloadedPullGameFiles rejects untrusted download hosts and binary data', async () => {
  const details = {
    id: 'large-game',
    title: 'Large Game',
    retrievalStatus: 'retrieved' as const,
    fileNames: [],
    filesPreview: [],
    filesMap: {},
  };
  await assert.rejects(
    () => hydrateDownloadedPullGameFiles(details, [{
      path: 'index.html',
      url: 'https://example.com/index.html',
    }], async () => new Response('ignored')),
    /outside the approved S3 location/
  );
  await assert.rejects(
    () => hydrateDownloadedPullGameFiles(details, [{
      path: 'asset.bin',
      url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/asset.bin',
    }], async () => new Response(new Uint8Array([0xff, 0xfe, 0xfd]))),
    /not UTF-8 text/
  );
});

test('hydrateDownloadedPullGameFiles blocks redirects and rejects oversized declared lengths before reading', async () => {
  const details = {
    id: 'large-game',
    title: 'Large Game',
    retrievalStatus: 'retrieved' as const,
    fileNames: [],
    filesPreview: [],
    filesMap: {},
  };
  let fetchOptions: RequestInit | undefined;
  let bodyReads = 0;
  const oversizedBody = new ReadableStream<Uint8Array>({
    pull() {
      bodyReads++;
      return new Promise<void>(() => undefined);
    },
  }, { highWaterMark: 0 });
  await assert.rejects(
    () => hydrateDownloadedPullGameFiles(details, [{
      path: 'oversized.html',
      url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/oversized.html',
    }], async (_input, init) => {
      fetchOptions = init;
      return new Response(oversizedBody, {
        status: 200,
        headers: { 'content-length': String(12 * 1024 * 1024 + 1) },
      });
    }),
    /bounded QA size limit/
  );
  assert.equal(fetchOptions?.redirect, 'error');
  assert.equal(bodyReads, 0);
});

test('hydrateDownloadedPullGameFiles stops streaming when actual bytes exceed the per-file cap', async () => {
  const details = {
    id: 'large-game',
    title: 'Large Game',
    retrievalStatus: 'retrieved' as const,
    fileNames: [],
    filesPreview: [],
    filesMap: {},
  };
  let cancelled = false;
  const oversizedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(12 * 1024 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    () => hydrateDownloadedPullGameFiles(details, [{
      path: 'oversized.html',
      url: 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/oversized.html',
    }], async () => new Response(oversizedBody, { status: 200 })),
    /bounded QA size limit/
  );
  assert.equal(cancelled, true);
});

test('restores encrypted OAuth session on server restart with oauth_auth check passed and no exposed tokens', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });

  await store.saveEncryptedOAuthCredentials({
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-1234567890' },
    tokens: {
      access_token: 'astro-access-secret-xyz',
      refresh_token: 'astro-refresh-secret-abc',
      token_type: 'bearer',
      expires_in: 3600,
    },
  });

  // Simulate fresh server restart by wiping all in-memory sessions
  resetOAuthSessionStateForTesting();

  const restoreResult = await restoreSessionOnStartup(() => store.loadEncryptedOAuthCredentials());
  assert.equal(restoreResult.restored, true);
  assert.ok(restoreResult.session);
  assert.equal(restoreResult.session.oauthStatus, 'authenticated');

  const oauthCheck = restoreResult.session.checks.oauth_auth;
  assert.equal(oauthCheck.status, 'passed');

  const serialized = serializeSessionState(restoreResult.session);
  assert.equal(serialized.oauthStatus, 'authenticated');
  assert.equal(serialized.acceptance.authenticated, true);
  assert.equal(serialized.clientRegistered, true);
  assert.equal(JSON.stringify(serialized).includes('astro-access-secret-xyz'), false);
  assert.equal(JSON.stringify(serialized).includes('astro-refresh-secret-abc'), false);
});

test('unauthenticated or stale browser cookies resolve to restored session and never overwrite Neon credentials', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });

  await store.saveEncryptedOAuthCredentials({
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-restored-999' },
    tokens: {
      access_token: 'initial-access-token',
      refresh_token: 'initial-refresh-token',
      token_type: 'bearer',
    },
  });

  let clearCount = 0;
  setCredentialPersistenceHooks({
    onSave: (snap) => store.saveEncryptedOAuthCredentials(snap),
    onClear: async () => {
      clearCount++;
      await store.clearEncryptedOAuthCredentials();
    },
  });

  // Create an idle unauthenticated session first (e.g. tab opened prior to restore)
  const idleUnauth = getOrCreateSession();
  assert.equal(idleUnauth.oauthStatus, 'unauthenticated');

  // Startup restoration restores the encrypted OAuth session
  const restored = await restoreSessionOnStartup(() => store.loadEncryptedOAuthCredentials());
  assert.equal(restored.restored, true);
  assert.ok(restored.session);

  // 1. Request with no cookie/header gets restored session
  const noCookieSession = resolveBrowserSession(undefined);
  assert.equal(noCookieSession.id, restored.session.id);
  assert.equal(noCookieSession.oauthStatus, 'authenticated');

  // 2. Request with stale pre-restart cookie gets restored session
  const staleCookieSession = resolveBrowserSession('pre-restart-dead-session-id');
  assert.equal(staleCookieSession.id, restored.session.id);
  assert.equal(staleCookieSession.oauthStatus, 'authenticated');

  // 3. Request with idle unauthenticated cookie resolves to restored session instead of masking it
  const idleCookieSession = resolveBrowserSession(idleUnauth.id);
  assert.equal(idleCookieSession.id, restored.session.id);
  assert.equal(idleCookieSession.oauthStatus, 'authenticated');

  // 4. An explicitly mid-OAuth authorizing session stays isolated when requested by ID
  const authInProgress = getOrCreateSession();
  authInProgress.oauthStatus = 'authorizing';
  authInProgress.pendingState = 'csrf-state-123';
  const resolvedAuthorizing = resolveBrowserSession(authInProgress.id);
  assert.equal(resolvedAuthorizing.id, authInProgress.id);
  assert.equal(resolvedAuthorizing.oauthStatus, 'authorizing');

  // Stored encrypted credentials remain completely intact and are never cleared
  assert.equal(clearCount, 0);
  const persisted = await store.loadEncryptedOAuthCredentials();
  assert.equal(persisted?.tokens?.access_token, 'initial-access-token');
  assert.equal(persisted?.tokens?.refresh_token, 'initial-refresh-token');
});

test('token refresh persists rotated tokens to Neon and surfaces sanitized save failures without swallowing errors', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });

  await store.saveEncryptedOAuthCredentials({
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-refresh-1' },
    tokens: {
      access_token: 'old-access-token',
      refresh_token: 'old-refresh-token',
      token_type: 'bearer',
    },
  });

  let shouldFailSave = false;
  setCredentialPersistenceHooks({
    onLoad: () => store.loadEncryptedOAuthCredentials(),
    onSave: async (snap) => {
      if (shouldFailSave) {
        throw new Error(
          'Neon write failed for postgresql://neon_user:superSecretDbPass@ep-cool.neon.tech/neondb?sslmode=require access_token=leakedToken123'
        );
      }
      await store.saveEncryptedOAuthCredentials(snap);
    },
    onClear: () => store.clearEncryptedOAuthCredentials(),
  });

  const restored = await restoreSessionOnStartup(() => store.loadEncryptedOAuthCredentials());
  assert.ok(restored.session);
  const provider = buildOAuthProvider(restored.session);

  // 1. Successful refresh persists new encrypted tokens to Neon
  await provider.saveTokens({
    access_token: 'rotated-access-token-2',
    refresh_token: 'rotated-refresh-token-2',
    token_type: 'bearer',
    expires_in: 3600,
  });

  const flushedOk = await flushPendingCredentialSaves({ throwOnError: true });
  assert.equal(flushedOk.failedCount, 0);

  const reloaded = await store.loadEncryptedOAuthCredentials();
  assert.equal(reloaded?.tokens?.access_token, 'rotated-access-token-2');
  assert.equal(reloaded?.tokens?.refresh_token, 'rotated-refresh-token-2');

  // 2. Persistence error during token refresh is surfaced cleanly and sanitized (never silently swallowed)
  shouldFailSave = true;
  await assert.rejects(
    async () => {
      await provider.saveTokens({
        access_token: 'rotated-access-token-3',
        refresh_token: 'rotated-refresh-token-3',
        token_type: 'bearer',
      });
    },
    /Failed to persist refreshed OAuth tokens/i
  );

  assert.ok(restored.session.lastCredentialSaveError);
  assert.equal(restored.session.lastCredentialSaveError.includes('superSecretDbPass'), false);
  assert.equal(restored.session.lastCredentialSaveError.includes('leakedToken123'), false);
  assert.equal(restored.session.lastCredentialSaveError.includes('postgresql://[REDACTED]'), true);
  assert.ok(restored.session.lastError);
  assert.equal(restored.session.lastError.stage, 'OAuth Credential Persistence');
  assert.match(restored.session.lastError.nextRequirement ?? '', /configured durable-store connectivity/i);
  assert.doesNotMatch(restored.session.lastError.nextRequirement ?? '', /Neon|Postgres/i);
  assert.equal(restored.session.lastError.message.includes('superSecretDbPass'), false);
});

test('restoreSessionOnStartup handles DB errors gracefully without crashing and sanitizes errors', async () => {
  resetOAuthSessionStateForTesting();
  const res = await restoreSessionOnStartup(async () => {
    throw new Error('connect timeout postgresql://user:dbSecret88@ep.neon.tech/neondb?sslmode=require');
  });
  assert.equal(res.restored, false);
  assert.equal(res.session, null);
  assert.ok(res.error);
  assert.equal(res.error.includes('dbSecret88'), false);
  assert.equal(res.error.includes('postgresql://[REDACTED]'), true);
});

test('concurrent connectAndDiscoverMcp deduplicates handshakes and preserves active connection on repeat calls', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });

  await store.saveEncryptedOAuthCredentials({
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-mcp-dedup' },
    tokens: {
      access_token: 'valid-access-token',
      refresh_token: 'valid-refresh-token',
      token_type: 'bearer',
    },
  });

  const restored = await restoreSessionOnStartup(() => store.loadEncryptedOAuthCredentials());
  assert.ok(restored.session);

  let connectCalls = 0;
  let closeCalls = 0;
  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });

  const inventoryCalls: Array<Record<string, unknown>> = [];
  let repeatCursor = false;
  const fakeClient = {
    close: async () => {
      closeCalls++;
    },
    callTool: async (request: { name: string; arguments?: Record<string, unknown> }) => {
      if (request.name !== 'list_my_games') return { content: [{ type: 'text', text: '{}' }] };
      const args = request.arguments ?? {};
      inventoryCalls.push(args);
      const firstPage = !args.pagination_token;
      const payload = firstPage
        ? { games: [
            { id: 'g-1', title: 'Restored Arcade', publishedStatus: 'draft', draftStatus: 'private' },
            { id: 'g-2', title: 'Second Arcade', publishedStatus: 'draft', draftStatus: 'private' },
          ], pagination_token: 'page-two' }
        : { games: [
            { id: 'g-2', title: 'Second Arcade', publishedStatus: 'draft', draftStatus: 'private' },
            { id: 'g-3', title: 'Third Arcade', publishedStatus: 'draft', draftStatus: 'private' },
          ], ...(repeatCursor ? { pagination_token: 'page-two' } : {}) };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    },
  } as unknown as Client;

  const connectTransport = async () => {
    connectCalls++;
    await gate;
    return {
      client: fakeClient,
      mcpSessionId: 'mcp-sess-abc12345',
      tools: [
        { name: 'list_my_games', description: 'List games', inputSchema: { properties: { page_size: {}, pagination_token: {} } } },
        { name: 'pull_game', description: 'Pull game', inputSchema: { properties: { game_id: {} } } },
        { name: 'save_draft', description: 'Save an eligible private draft', inputSchema: { properties: { game_id: {}, files: {}, sync_token: {} } } },
      ],
    };
  };

  // Fire two concurrent connection attempts before handshake completes
  const p1 = connectAndDiscoverMcp(restored.session, { connectTransport });
  const p2 = connectAndDiscoverMcp(restored.session, { connectTransport });
  resolveGate();

  const [tools1, tools2] = await Promise.all([p1, p2]);
  assert.equal(connectCalls, 1);
  assert.equal(closeCalls, 0);
  assert.equal(tools1.length, 3);
  assert.equal(tools2.length, 3);
  assert.equal(restored.session.mcpStatus, 'connected');
  assert.equal(restored.session.connectionStatus, 'connected');
  assert.equal(restored.session.checks.save_draft.status, 'passed');
  assert.match(restored.session.checks.save_draft.detail, /restricted to confirmed strict private unpublished draft repairs/i);

  // Repeating connectAndDiscoverMcp reuses active connection without closing or reconnecting
  const tools3 = await connectAndDiscoverMcp(restored.session, { connectTransport });
  assert.equal(connectCalls, 1);
  assert.equal(closeCalls, 0);
  assert.equal(tools3.length, 3);

  // Inventory loads automatically using the connected MCP client
  const games = await fetchMyGames(restored.session);
  assert.equal(games.length, 3, 'all pages should be loaded and duplicate game IDs deduplicated');
  assert.equal(games[0].title, 'Restored Arcade');
  assert.equal(games[2].title, 'Third Arcade');
  assert.equal(inventoryCalls.length, 2);
  assert.equal(inventoryCalls[0]?.page_size, 100);
  assert.equal(inventoryCalls[1]?.page_size, 100);
  assert.equal(inventoryCalls[1]?.pagination_token, 'page-two');
  const serialized = serializeSessionState(restored.session);
  assert.equal(serialized.inventoryLoaded, true);
  assert.equal(serialized.mcpStatus, 'connected');
  assert.equal(serialized.oauthExpired, false);

  // A repeated cursor must not make a partial inventory look complete.
  repeatCursor = true;
  restored.session.games = [];
  restored.session.hasFetchedInventory = false;
  await assert.rejects(() => fetchMyGames(restored.session!), /repeated a pagination cursor/);
  assert.equal(restored.session.hasFetchedInventory, false);
  assert.deepEqual(restored.session.games, []);
  repeatCursor = false;

  // A connected MCP session without save_draft must explicitly show repair persistence as unavailable.
  await connectAndDiscoverMcp(restored.session, {
    forceReconnect: true,
    connectTransport: async () => ({
      client: fakeClient,
      mcpSessionId: 'mcp-sess-no-save',
      tools: [
        { name: 'list_my_games', description: 'List games', inputSchema: { properties: { page_size: {} } } },
        { name: 'pull_game', description: 'Pull game', inputSchema: { properties: { game_id: {} } } },
      ],
    }),
  });
  assert.equal(restored.session.checks.mcp_connect.status, 'passed');
  assert.equal(restored.session.checks.save_draft.status, 'failed');
  assert.match(restored.session.checks.save_draft.detail, /did not expose save_draft/i);

  // If Astrocade supplies a continuation token but the discovered schema does not expose a cursor argument,
  // do not silently accept the first page as a complete inventory.
  restored.session.games = [];
  restored.session.hasFetchedInventory = false;
  await assert.rejects(() => fetchMyGames(restored.session!), /did not advertise a supported pagination argument/);
  assert.equal(restored.session.hasFetchedInventory, false);
  assert.deepEqual(restored.session.games, []);
});

test('hydrateDownloadedGameFiles replaces placeholder entrypoint with downloaded Astrocade source', async () => {
  const details = {
    id: 'source-test',
    title: 'Source Test',
    retrievalStatus: 'retrieved' as const,
    fileNames: ['game.js'],
    filesPreview: [],
    filesMap: { 'game.js': '// placeholder only' },
  };
  let requestedHost = '';
  const rawResult = {
    structuredContent: {
      files: { 'game.js': '// placeholder only' },
      file_downloads: {
        'index.html': 'https://astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com/signed/index.html?signature=redacted',
      },
    },
  };
  const hydrated = await hydrateDownloadedGameFiles(details, rawResult, async (input) => {
    requestedHost = new URL(String(input)).hostname;
    return new Response('<canvas id="actual-game"></canvas><script>canvas.addEventListener("pointerdown", startGame)</script>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  });
  assert.equal(requestedHost, 'astro-gaming-creator-mcp-staging-prod.s3.us-west-2.amazonaws.com');
  assert.match(hydrated.filesMap?.['index.html'] ?? '', /actual-game/);
  assert.deepEqual(hydrated.fileNames.sort(), ['game.js', 'index.html']);
  assert.equal(hydrated.filesMap?.['game.js'], '// placeholder only');
});

test('hydrateDownloadedGameFiles rejects untrusted download hosts', async () => {
  const details = {
    id: 'source-test',
    title: 'Source Test',
    retrievalStatus: 'retrieved' as const,
    fileNames: [],
    filesPreview: [],
    filesMap: {},
  };
  await assert.rejects(
    hydrateDownloadedGameFiles(details, {
      structuredContent: { file_downloads: { 'index.html': 'https://example.com/game.html' } },
    }, async () => new Response('unsafe')),
    /Blocked untrusted download host/
  );
});

test('genuine OAuth expiration (401 / invalid_grant) clears only the exact stored credential snapshot and sets reconnect state', async () => {
  resetOAuthSessionStateForTesting();
  const original: OAuthCredentialSnapshot = {
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-expired-1' },
    tokens: {
      access_token: 'expired-access-token',
      refresh_token: 'revoked-refresh-token',
      token_type: 'bearer',
    },
  };
  let persisted: OAuthCredentialSnapshot | null = original;
  let clearCount = 0;
  const sameSnapshot = (a: OAuthCredentialSnapshot | null, b: OAuthCredentialSnapshot | null) =>
    JSON.stringify(a) === JSON.stringify(b);
  setCredentialPersistenceHooks({
    onLoad: async () => persisted,
    onSave: async (snapshot, expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Snapshot changed before test save.');
      persisted = snapshot;
    },
    onClearIfUnchanged: async (expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Snapshot changed before test clear.');
      clearCount++;
      persisted = null;
    },
  });

  const restored = await restoreSessionOnStartup(async () => persisted);
  assert.ok(restored.session);

  await assert.rejects(
    async () => {
      await connectAndDiscoverMcp(restored.session!, {
        connectTransport: async () => {
          throw new UnauthorizedError('HTTP 401 invalid_grant: refresh token revoked');
        },
      });
    },
    /401|invalid_grant|unauthorized/i
  );

  assert.equal(clearCount, 1);
  assert.equal(persisted, null);
  assert.equal(restored.session.oauthStatus, 'unauthenticated');
  assert.equal(restored.session.oauthExpired, true);
  assert.equal(restored.session.mcpStatus, 'disconnected');
  assert.equal(restored.session.checks.oauth_auth.status, 'failed');
  assert.match(restored.session.checks.oauth_auth.detail, /reconnect/i);
  assert.equal(restored.session.lastError?.stage, 'OAuth Session Expired');
  assert.match(restored.session.lastError?.nextRequirement ?? '', /Connect to Astrocade/i);

  const serialized = serializeSessionState(restored.session);
  assert.equal(serialized.oauthExpired, true);
  assert.equal(serialized.oauthStatus, 'unauthenticated');
  assert.equal('persistedCredentialSnapshot' in serialized, false, 'the internal expected snapshot must never be exposed in the browser session payload');
});

test('stale OAuth provider invalidation cannot clear a newer encrypted credential snapshot', async () => {
  resetOAuthSessionStateForTesting();
  const original: OAuthCredentialSnapshot = {
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-stale-session' },
    tokens: { access_token: 'old-access', refresh_token: 'old-refresh', token_type: 'bearer' },
  };
  const newer: OAuthCredentialSnapshot = {
    savedAt: '2026-11-20T17:40:00.000Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-new-session' },
    tokens: { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer' },
  };
  let persisted: OAuthCredentialSnapshot | null = original;
  const sameSnapshot = (a: OAuthCredentialSnapshot | null, b: OAuthCredentialSnapshot | null) =>
    JSON.stringify(a) === JSON.stringify(b);
  setCredentialPersistenceHooks({
    onLoad: async () => persisted,
    onSave: async (snapshot, expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Snapshot changed before test save.');
      persisted = snapshot;
    },
    onClearIfUnchanged: async (expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Newer credential snapshot must be preserved.');
      persisted = null;
    },
  });

  const restored = await restoreSessionOnStartup(async () => persisted);
  assert.ok(restored.session);
  assert.deepEqual(restored.session.persistedCredentialSnapshot, original);
  persisted = newer;
  await restoreStoredOAuthCredentialsIntoSession(restored.session);
  assert.deepEqual(restored.session.persistedCredentialSnapshot, original);

  await buildOAuthProvider(restored.session).invalidateCredentials?.('tokens');

  assert.equal(restored.session.oauthExpired, true);
  assert.deepEqual(persisted, newer);
});

test('stale confirmed OAuth expiration cannot clear a newer encrypted credential snapshot', async () => {
  resetOAuthSessionStateForTesting();
  const original: OAuthCredentialSnapshot = {
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-stale-expiration' },
    tokens: { access_token: 'old-access', refresh_token: 'old-refresh', token_type: 'bearer' },
  };
  const newer: OAuthCredentialSnapshot = {
    savedAt: '2026-11-20T17:40:00.000Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-new-expiration' },
    tokens: { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer' },
  };
  let persisted: OAuthCredentialSnapshot | null = original;
  const sameSnapshot = (a: OAuthCredentialSnapshot | null, b: OAuthCredentialSnapshot | null) =>
    JSON.stringify(a) === JSON.stringify(b);
  setCredentialPersistenceHooks({
    onLoad: async () => persisted,
    onSave: async (snapshot, expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Snapshot changed before test save.');
      persisted = snapshot;
    },
    onClearIfUnchanged: async (expected) => {
      if (!sameSnapshot(persisted, expected)) throw new Error('Newer credential snapshot must be preserved.');
      persisted = null;
    },
  });

  const restored = await restoreSessionOnStartup(async () => persisted);
  assert.ok(restored.session);
  assert.deepEqual(restored.session.persistedCredentialSnapshot, original);
  persisted = newer;
  await restoreStoredOAuthCredentialsIntoSession(restored.session);
  assert.deepEqual(restored.session.persistedCredentialSnapshot, original);

  await assert.rejects(
    async () => {
      await connectAndDiscoverMcp(restored.session!, {
        connectTransport: async () => {
          throw new UnauthorizedError('HTTP 401 invalid_grant: stale session expired');
        },
      });
    },
    /401|invalid_grant|unauthorized/i
  );

  assert.equal(restored.session.oauthExpired, true);
  assert.deepEqual(persisted, newer);
});

test('temporary network and Astrocade outage errors preserve valid persisted OAuth credentials', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });

  await store.saveEncryptedOAuthCredentials({
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-transient-1' },
    tokens: {
      access_token: 'good-access-token',
      refresh_token: 'good-refresh-token',
      token_type: 'bearer',
    },
  });

  let clearCount = 0;
  setCredentialPersistenceHooks({
    onSave: (snap) => store.saveEncryptedOAuthCredentials(snap),
    onClear: async () => {
      clearCount++;
      await store.clearEncryptedOAuthCredentials();
    },
  });

  const restored = await restoreSessionOnStartup(() => store.loadEncryptedOAuthCredentials());
  assert.ok(restored.session);

  await assert.rejects(
    async () => {
      await connectAndDiscoverMcp(restored.session!, {
        connectTransport: async () => {
          const err = new Error('HTTP 503 Service Unavailable: upstream timeout');
          throw err;
        },
      });
    },
    /503|timeout/i
  );

  // Persisted credentials & authenticated OAuth state MUST remain intact
  assert.equal(clearCount, 0);
  assert.equal(restored.session.oauthStatus, 'authenticated');
  assert.equal(Boolean(restored.session.oauthExpired), false);
  assert.equal(restored.session.checks.oauth_auth.status, 'passed');
  assert.equal(restored.session.mcpStatus, 'error');

  const stillPersisted = await store.loadEncryptedOAuthCredentials();
  assert.equal(stillPersisted?.tokens?.access_token, 'good-access-token');
  assert.equal(stillPersisted?.tokens?.refresh_token, 'good-refresh-token');
});



test('MCP operations reject on timeout instead of remaining pending indefinitely', async () => {
  await assert.rejects(
    withMcpOperationTimeout(new Promise<never>(() => undefined), 'test_stall', 5),
    /MCP_TIMEOUT: test_stall exceeded 5ms/
  );
  assert.equal(
    await withMcpOperationTimeout(Promise.resolve('ok'), 'test_success', 100),
    'ok'
  );
});


test('OAuth revocation endpoint must be HTTPS and cannot redirect token-bearing requests', () => {
  assert.equal(
    getSafeOAuthRevocationEndpoint({ revocation_endpoint: 'https://auth.astrocade.example/revoke' }),
    'https://auth.astrocade.example/revoke'
  );
  assert.equal(
    getSafeOAuthRevocationEndpoint({ revocation_endpoint: 'http://auth.astrocade.example/revoke' }),
    undefined
  );
  assert.equal(
    getSafeOAuthRevocationEndpoint({ revocation_endpoint: 'javascript:alert(1)' }),
    undefined
  );
  assert.equal(getSafeOAuthRevocationEndpoint({ revocation_endpoint: 'not a URL' }), undefined);
  assert.equal(getSafeOAuthRevocationEndpoint(null), undefined);
});


test('OAuth callback state must match before either success or error callbacks are processed', () => {
  assert.equal(isOAuthCallbackStateValid('expected-state', 'expected-state'), true);
  assert.equal(isOAuthCallbackStateValid('expected-state', 'attacker-state'), false);
  assert.equal(isOAuthCallbackStateValid('expected-state', undefined), false);
  assert.equal(isOAuthCallbackStateValid(undefined, 'expected-state'), false);
  assert.equal(isOAuthCallbackStateValid(undefined, undefined), false);
});


test('encrypted pending OAuth state restores the PKCE verifier after a server restart', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });
  const pendingState = 'persisted-csrf-state-123456';
  const codeVerifier = 'pkce-secret-verifier-1234567890';
  await store.saveEncryptedOAuthCredentials({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'client-pkce-restore-1234' },
    pendingState,
    codeVerifier,
    pendingAuthUrl: 'https://www.astrocade.com/oauth/authorize?state=persisted-csrf-state-123456',
  });

  // A different server instance has no in-memory state map or PKCE verifier.
  resetOAuthSessionStateForTesting();
  const restored = await restorePendingOAuthSession(
    pendingState,
    () => store.loadEncryptedOAuthCredentials(),
  );

  assert.ok(restored);
  assert.equal(restored.oauthStatus, 'authorizing');
  assert.equal(restored.pendingState, pendingState);
  assert.equal(getSessionByOAuthState(pendingState)?.id, restored.id);
  const provider = buildOAuthProvider(restored);
  assert.equal(provider.state?.(), pendingState);
  assert.equal(provider.codeVerifier?.(), codeVerifier);
  assert.equal(JSON.stringify(serializeSessionState(restored)).includes(codeVerifier), false);

  const wrongState = await restorePendingOAuthSession(
    'attacker-supplied-state',
    () => store.loadEncryptedOAuthCredentials(),
  );
  assert.equal(wrongState, null);
});

test('OAuth initiation restores an existing refreshable snapshot before a tokenless session can persist PKCE', async () => {
  resetOAuthSessionStateForTesting();
  const stored = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'existing-astrocade-client' },
    tokens: {
      access_token: 'existing-access-token',
      refresh_token: 'existing-refresh-token',
      token_type: 'bearer',
    },
  };
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => {},
  });

  const session = getOrCreateSession();
  await prepareOAuthInitiation(session);

  assert.equal(session.tokens?.access_token, 'existing-access-token');
  assert.equal(session.tokens?.refresh_token, 'existing-refresh-token');
  assert.equal(session.clientInformation?.client_id, 'existing-astrocade-client');
  assert.equal(session.restoredRedirectUri, 'https://example.run.app/auth/callback');

  session.pendingState = 'new-pending-state-123456';
  session.codeVerifier = 'new-pkce-verifier-1234567890';
  const nextSnapshot = exportSessionCredentialSnapshot(session);
  assert.equal(nextSnapshot?.tokens?.access_token, 'existing-access-token');
  assert.equal(nextSnapshot?.tokens?.refresh_token, 'existing-refresh-token');
  assert.equal(nextSnapshot?.pendingState, 'new-pending-state-123456');
});


test('OAuth initiation does not replace an already authenticated in-memory token pair with an older stored snapshot', async () => {
  resetOAuthSessionStateForTesting();
  const stored = {
    savedAt: new Date(Date.now() - 60_000).toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'older-access-token', refresh_token: 'older-refresh-token', token_type: 'bearer' },
  };
  setCredentialPersistenceHooks({ onLoad: async () => structuredClone(stored), onSave: async () => {} });
  const session = getOrCreateSession();
  session.tokens = { access_token: 'newer-access-token', refresh_token: 'newer-refresh-token', token_type: 'bearer' };
  await prepareOAuthInitiation(session);
  assert.equal(session.tokens?.access_token, 'newer-access-token');
  assert.equal(session.tokens?.refresh_token, 'newer-refresh-token');
});

test('OAuth initiation refuses read-before-write when durable loading is not configured', async () => {
  resetOAuthSessionStateForTesting();
  setCredentialPersistenceHooks({ onSave: async () => {} });
  const session = getOrCreateSession();
  await assert.rejects(
    prepareOAuthInitiation(session),
    /durable credential read hook.*refusing a destructive credential overwrite/i,
  );
});

test('OAuth initiation refuses to replace another active PKCE flow', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: {
      access_token: 'existing-access-token',
      refresh_token: 'existing-refresh-token',
      token_type: 'bearer',
    },
    pendingState: 'another-tab-pending-state',
    codeVerifier: 'another-tab-pkce-verifier',
  };
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => {},
  });
  const session = getOrCreateSession();
  await assert.rejects(
    prepareOAuthInitiation(session),
    /another Astrocade OAuth authorization is already pending/i,
  );
});

test('OAuth initiation replaces expired tokenless PKCE state using the current tunnel redirect and a fresh client registration', async () => {
  resetOAuthSessionStateForTesting();
  const previousAppUrl = process.env.APP_URL;
  process.env.APP_URL = 'https://fresh-handoff.trycloudflare.com';
  const stored = {
    savedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    redirectUri: 'https://closed-handoff.trycloudflare.com/auth/callback',
    clientInformation: { client_id: 'stale-tunnel-client' },
    pendingState: 'expired-pending-state',
    codeVerifier: 'expired-pkce-verifier',
    pendingAuthUrl: 'https://www.astrocade.com/oauth/authorize?state=expired',
  };
  let clearCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => {},
    onClear: async () => { clearCalls += 1; },
    onClearIfUnchanged: async () => { clearCalls += 1; },
  });

  try {
    const session = getOrCreateSession();
    await prepareOAuthInitiation(session);

    assert.equal(session.restoredRedirectUri, undefined);
    assert.equal(session.clientInformation, undefined);
    assert.equal(session.tokens, undefined);
    assert.equal(session.pendingState, undefined);
    assert.equal(session.codeVerifier, undefined);
    assert.equal(session.pendingAuthUrl, undefined);

    const provider = buildOAuthProvider(session);
    assert.equal(provider.redirectUrl, 'https://fresh-handoff.trycloudflare.com/auth/callback');
    assert.equal(provider.clientInformation?.(), undefined);
    assert.equal(clearCalls, 0, 'expired PKCE recovery must not delete the stored snapshot');
  } finally {
    if (previousAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previousAppUrl;
    resetOAuthSessionStateForTesting();
  }
});

test('OAuth initiation fails closed when the existing credential snapshot cannot be read', async () => {
  resetOAuthSessionStateForTesting();
  let saveCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => { throw new Error('encrypted credential read unavailable'); },
    onSave: async () => { saveCalls += 1; },
  });
  const session = getOrCreateSession();
  await assert.rejects(
    prepareOAuthInitiation(session),
    /encrypted credential read unavailable/i,
  );
  assert.equal(saveCalls, 0);
  assert.equal(session.tokens, undefined);
});

test('denied OAuth callback preserves existing encrypted tokens when the browser session is tokenless', async () => {
  resetOAuthSessionStateForTesting();
  const storedRef: { current: OAuthCredentialSnapshot | null } = { current: {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    clientInformation: { client_id: 'existing-astrocade-client' },
    tokens: {
      access_token: 'preserved-access-token',
      refresh_token: 'preserved-refresh-token',
      token_type: 'bearer',
    },
    pendingState: 'denied-callback-existing-state',
    codeVerifier: 'old-pkce-verifier',
  } };
  let clearCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => storedRef.current ? structuredClone(storedRef.current) : null,
    onSave: async (snapshot) => { storedRef.current = structuredClone(snapshot); },
    onClear: async () => { clearCalls += 1; storedRef.current = null; },
  });

  const session = getOrCreateSession();
  session.pendingState = 'denied-callback-existing-state';
  session.codeVerifier = 'old-pkce-verifier';
  await assert.rejects(
    completeOAuthCallback({
      session,
      state: 'denied-callback-existing-state',
      error: 'access_denied',
      errorDescription: 'User cancelled authorization',
    }),
    /access_denied/i,
  );

  assert.equal(storedRef.current?.tokens?.access_token, 'preserved-access-token');
  assert.equal(storedRef.current?.tokens?.refresh_token, 'preserved-refresh-token');
  assert.equal(storedRef.current?.pendingState, undefined);
  assert.equal(storedRef.current?.codeVerifier, undefined);
  assert.equal(clearCalls, 0);
});

test('stale denied callback cannot clear a newer pending OAuth flow', async () => {
  resetOAuthSessionStateForTesting();
  const storedRef: { current: OAuthCredentialSnapshot | null } = { current: {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: {
      access_token: 'preserved-access-token',
      refresh_token: 'preserved-refresh-token',
      token_type: 'bearer',
    },
    pendingState: 'newer-tab-pending-state',
    codeVerifier: 'newer-tab-pkce-verifier',
  } };
  let saveCalls = 0;
  let clearCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => storedRef.current ? structuredClone(storedRef.current) : null,
    onSave: async (snapshot) => { saveCalls += 1; storedRef.current = structuredClone(snapshot); },
    onClear: async () => { clearCalls += 1; storedRef.current = null; },
  });

  const session = getOrCreateSession();
  session.pendingState = 'older-tab-pending-state';
  session.codeVerifier = 'older-tab-pkce-verifier';
  await assert.rejects(
    completeOAuthCallback({
      session,
      state: 'older-tab-pending-state',
      error: 'access_denied',
    }),
    /persisted OAuth state no longer matches this callback/i,
  );

  assert.equal(storedRef.current?.pendingState, 'newer-tab-pending-state');
  assert.equal(storedRef.current?.codeVerifier, 'newer-tab-pkce-verifier');
  assert.equal(storedRef.current?.tokens?.access_token, 'preserved-access-token');
  assert.equal(saveCalls, 0);
  assert.equal(clearCalls, 0);
});

test('stale denied callback cannot overwrite a newer completed OAuth snapshot', async () => {
  resetOAuthSessionStateForTesting();
  const oldPending: OAuthCredentialSnapshot = {
    savedAt: new Date(Date.now() - 30_000).toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'old-access-token', refresh_token: 'old-refresh-token', token_type: 'bearer' },
    pendingState: 'old-pending-state',
    codeVerifier: 'old-pkce-verifier',
  };
  const completed: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'new-access-token', refresh_token: 'new-refresh-token', token_type: 'bearer' },
  };
  let loadCount = 0;
  let saveCount = 0;
  let clearCount = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(++loadCount === 1 ? oldPending : completed),
    onSave: async () => { saveCount++; },
    onClear: async () => { clearCount++; },
  });
  const session = getOrCreateSession();
  session.pendingState = 'old-pending-state';
  session.codeVerifier = 'old-pkce-verifier';

  await assert.rejects(
    completeOAuthCallback({
      session,
      state: 'old-pending-state',
      error: 'access_denied',
      errorDescription: 'An older tab returned after a newer flow completed',
    }),
    /access_denied/i,
  );

  assert.equal(loadCount, 2);
  assert.equal(saveCount, 0);
  assert.equal(clearCount, 0);
  assert.equal(completed.tokens?.access_token, 'new-access-token');
  assert.equal(completed.tokens?.refresh_token, 'new-refresh-token');
  assert.equal(completed.pendingState, undefined);
  resetOAuthSessionStateForTesting();
});

test('failed OAuth initiation cannot erase another tab pending flow before generating its own state', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    pendingState: 'other-tab-pending-state',
    codeVerifier: 'other-tab-pkce-verifier',
  };
  let loadCount = 0;
  let saveCount = 0;
  let clearCount = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => { loadCount++; return structuredClone(stored); },
    onSave: async () => { saveCount++; },
    onClear: async () => { clearCount++; },
  });
  const session = getOrCreateSession();
  await assert.rejects(startOAuthFlow(session), /another Astrocade OAuth authorization is already pending/i);
  // Initiation reads the canonical snapshot once and refuses before generating or saving new PKCE state.
  assert.equal(loadCount, 1);
  assert.equal(saveCount, 0);
  assert.equal(clearCount, 0);
  assert.equal(stored.pendingState, 'other-tab-pending-state');
  assert.equal(stored.codeVerifier, 'other-tab-pkce-verifier');
  resetOAuthSessionStateForTesting();
});

test('OAuth initiation does not revive stored tokens after the session is confirmed expired', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'expired-access-token', refresh_token: 'expired-refresh-token', token_type: 'bearer' },
  };
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => {},
  });
  const session = getOrCreateSession();
  session.oauthExpired = true;
  await prepareOAuthInitiation(session);
  assert.equal(session.tokens, undefined);
  assert.equal(session.oauthExpired, true);
  resetOAuthSessionStateForTesting();
});

test('OAuth token persistence refuses to overwrite a different tab pending PKCE flow', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'stored-access', refresh_token: 'stored-refresh', token_type: 'bearer' },
    pendingState: 'newer-tab-pending-state',
    codeVerifier: 'newer-tab-verifier',
  };
  let saveCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => { saveCalls += 1; },
  });
  const session = getOrCreateSession();
  session.pendingState = 'older-session-pending-state';
  session.codeVerifier = 'older-session-verifier';
  const provider = buildOAuthProvider(session);
  await assert.rejects(
    async () => {
      await provider.saveTokens({
        access_token: 'stale-callback-access',
        refresh_token: 'stale-callback-refresh',
        token_type: 'bearer',
      });
    },
    /pending state changed.*refusing to overwrite/i,
  );
  assert.equal(saveCalls, 0);
  assert.equal(stored.pendingState, 'newer-tab-pending-state');
});

test('OAuth token persistence refuses to save after the pending authorization expires', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date(Date.now() - 16 * 60 * 1000).toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    pendingState: 'expired-pending-state',
    codeVerifier: 'expired-pkce-verifier',
  };
  let saveCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => { saveCalls += 1; },
  });
  const session = getOrCreateSession();
  session.pendingState = 'expired-pending-state';
  session.codeVerifier = 'expired-pkce-verifier';
  const provider = buildOAuthProvider(session);
  await assert.rejects(
    async () => {
      await provider.saveTokens({
        access_token: 'late-access-token',
        refresh_token: 'late-refresh-token',
        token_type: 'bearer',
      });
    },
    /authorization expired before token persistence/i,
  );
  assert.equal(saveCalls, 0);
  assert.equal(stored.pendingState, 'expired-pending-state');
});

test('normal token refresh cannot erase another tab pending OAuth flow', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    pendingState: 'other-tab-pending-state',
    codeVerifier: 'other-tab-verifier',
  };
  let saveCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => structuredClone(stored),
    onSave: async () => { saveCalls += 1; },
  });
  const session = getOrCreateSession();
  const provider = buildOAuthProvider(session);
  await assert.rejects(
    async () => {
      await provider.saveTokens({
        access_token: 'normal-refresh-access',
        refresh_token: 'normal-refresh-token',
        token_type: 'bearer',
      });
    },
    /pending state changed.*refusing to overwrite/i,
  );
  assert.equal(saveCalls, 0);
  assert.equal(stored.pendingState, 'other-tab-pending-state');
});

test('failed OAuth preparation with no new PKCE state does not overwrite a completed credential snapshot', async () => {
  resetOAuthSessionStateForTesting();
  const stored: OAuthCredentialSnapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    tokens: { access_token: 'newer-access-token', refresh_token: 'newer-refresh-token', token_type: 'bearer' },
  };
  let readCalls = 0;
  let saveCalls = 0;
  let clearCalls = 0;
  setCredentialPersistenceHooks({
    onLoad: async () => {
      readCalls += 1;
      if (readCalls === 1) throw new Error('temporary encrypted snapshot read failure');
      return structuredClone(stored);
    },
    onSave: async () => { saveCalls += 1; },
    onClear: async () => { clearCalls += 1; },
  });
  const session = getOrCreateSession();
  session.tokens = {
    access_token: 'stale-in-memory-access-token',
    refresh_token: 'stale-in-memory-refresh-token',
    token_type: 'bearer',
  };
  await assert.rejects(startOAuthFlow(session), /temporary encrypted snapshot read failure/i);
  assert.equal(readCalls, 1);
  assert.equal(saveCalls, 0);
  assert.equal(clearCalls, 0);
  assert.equal(stored.tokens?.access_token, 'newer-access-token');
  assert.equal(stored.tokens?.refresh_token, 'newer-refresh-token');
});

test('denied OAuth callback clears encrypted pending PKCE state', async () => {
  resetOAuthSessionStateForTesting();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: TEST_HEX_KEY,
    queryExecutor: createOAuthTableMockExecutor(),
    retryBaseDelayMs: 1,
  });
  const pendingState = 'denied-callback-state-123456';
  await store.saveEncryptedOAuthCredentials({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.run.app/auth/callback',
    pendingState,
    codeVerifier: 'denied-callback-pkce-verifier',
  });
  setCredentialPersistenceHooks({
    onLoad: () => store.loadEncryptedOAuthCredentials(),
    onSave: (snapshot) => store.saveEncryptedOAuthCredentials(snapshot),
    onClear: () => store.clearEncryptedOAuthCredentials(),
    onClearIfUnchanged: async (expectedSnapshot) => {
      const currentSnapshot = await store.loadEncryptedOAuthCredentials();
      if (JSON.stringify(currentSnapshot) !== JSON.stringify(expectedSnapshot)) {
        throw new Error('Test OAuth snapshot changed before conditional clear.');
      }
      await store.clearEncryptedOAuthCredentials();
    },
  });

  const restored = await restorePendingOAuthSession(
    pendingState,
    () => store.loadEncryptedOAuthCredentials(),
  );
  assert.ok(restored);
  await assert.rejects(
    completeOAuthCallback({
      session: restored,
      state: pendingState,
      error: 'access_denied',
      errorDescription: 'User cancelled authorization',
    }),
    /access_denied/i,
  );
  assert.equal(await store.loadEncryptedOAuthCredentials(), null);
});

test('replacing or expiring an OAuth flow removes its old state lookup', () => {
  const session = getOrCreateSession();
  session.pendingState = 'old-pending-state';
  const provider = buildOAuthProvider(session);
  assert.ok(provider.state);
  assert.equal(provider.state(), 'old-pending-state');
  assert.equal(getSessionByOAuthState('old-pending-state')?.id, session.id);

  removeOAuthStateMapping(session);
  assert.equal(getSessionByOAuthState('old-pending-state'), undefined);
});

test('encrypted OAuth browser handoff contains ciphertext only and decrypts server-side', () => {
  resetOAuthSessionStateForTesting();
  const session = getOrCreateSession();
  session.oauthStatus = 'authenticated';
  session.tokens = {
    access_token: 'plain-access-token-never-returned',
    refresh_token: 'plain-refresh-token-never-returned',
    token_type: 'Bearer',
  };

  const envelope = createEncryptedOAuthCredentialEnvelope(session, TEST_HEX_KEY);
  assert.ok(envelope);
  assert.equal(envelope.alg, 'aes-256-gcm');
  assert.doesNotMatch(
    JSON.stringify(envelope),
    /plain-access-token-never-returned|plain-refresh-token-never-returned/
  );

  const restored = decryptCredentialSnapshot(envelope, TEST_HEX_KEY, { strictKeyRequired: true });
  assert.equal(restored?.tokens?.access_token, 'plain-access-token-never-returned');
  assert.equal(restored?.tokens?.refresh_token, 'plain-refresh-token-never-returned');
  resetOAuthSessionStateForTesting();
});

test('encrypted OAuth browser handoff refuses unauthenticated or pending-PKCE sessions', () => {
  resetOAuthSessionStateForTesting();
  const session = getOrCreateSession();
  session.tokens = {
    access_token: 'plain-access-token',
    refresh_token: 'plain-refresh-token',
    token_type: 'Bearer',
  };
  session.oauthStatus = 'authorizing';
  assert.equal(createEncryptedOAuthCredentialEnvelope(session, TEST_HEX_KEY), null);

  session.oauthStatus = 'authenticated';
  session.pendingState = 'pending-state';
  session.codeVerifier = 'pending-verifier';
  assert.equal(createEncryptedOAuthCredentialEnvelope(session, TEST_HEX_KEY), null);
  resetOAuthSessionStateForTesting();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { LocalAtomicDurableStore, FirestoreDurableStore, createDefaultDurableStore } from './durableStore';
import { createEmptyPersistedAutomationState, encryptCredentialSnapshot, isGoogleServiceAccountEmail } from './storeShared';


test('Firestore WIF service-account email validation rejects malformed identities', () => {
  assert.equal(isGoogleServiceAccountEmail('astrocade-qa@gen-lang-client-0360512290.iam.gserviceaccount.com'), true);
  assert.equal(isGoogleServiceAccountEmail('not-an-email'), false);
  assert.equal(isGoogleServiceAccountEmail('astrocade-qa@gen-lang-client-0360512290.iam.gserviceaccount.com.evil.test'), false);
  assert.equal(isGoogleServiceAccountEmail('astrocade-qa@gen-lang-client-0360512290.iam.gserviceaccount.com '), true);
  assert.equal(isGoogleServiceAccountEmail(''), false);
});

test('createDefaultDurableStore refuses local fallback when Firestore is explicitly requested without a project ID', () => {
  const names = ['DURABLE_STORE_BACKEND', 'FIRESTORE_PROJECT_ID', 'FIREBASE_PROJECT_ID'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    process.env.DURABLE_STORE_BACKEND = 'firestore';
    delete process.env.FIRESTORE_PROJECT_ID;
    delete process.env.FIREBASE_PROJECT_ID;
    assert.throws(
      () => createDefaultDurableStore(),
      /Firestore was explicitly requested or required.*Refusing to fall back/
    );
  } finally {
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('LocalAtomicDurableStore enforces lock ownership on saveState', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrocade-store-test-'));
  const store = new LocalAtomicDurableStore({ dir: tmpDir, isTestDir: true });

  const state = createEmptyPersistedAutomationState();

  // 1. Unlocked state save works without expectedLockHolderId
  await store.saveState(state);

  // 2. Acquire lock for worker-1
  const acquired = await store.acquireLock('worker-1', 60_000);
  assert.equal(acquired, true);

  // 3. worker-1 saves state successfully with expectedLockHolderId
  await store.saveState(state, 'worker-1');

  // 4. worker-2 attempting to save state with its own ID or no ID fails because worker-1 holds live lock
  await assert.rejects(
    async () => store.saveState(state, 'worker-2'),
    /State save rejected/
  );

  await assert.rejects(
    async () => store.saveState(state),
    /another worker owns the live durable lock/
  );

  // 5. Release lock, then test expired lease / missing lock scenario
  await store.releaseLock('worker-1');

  // Acquire lock with 1ms TTL so it expires immediately
  await store.acquireLock('worker-1', 1);
  await new Promise((resolve) => setTimeout(resolve, 15));

  // worker-1 trying to save with expired lease fails safely
  await assert.rejects(
    async () => store.saveState(state, 'worker-1'),
    /no longer owns the live durable lock/
  );

  // Cleanup
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

test('LocalAtomicDurableStore uses compare-and-set for OAuth save and cleanup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrocade-oauth-cas-test-'));
  const store = new LocalAtomicDurableStore({
    dir: tmpDir,
    isTestDir: true,
    encryptionSecret: '0123456789abcdef0123456789abcdef',
  });
  const first = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'first-access', refresh_token: 'first-refresh', token_type: 'Bearer' },
    pendingState: 'first-pending-state',
    codeVerifier: 'first-pkce-verifier',
  };
  const second = {
    ...first,
    savedAt: new Date(Date.now() + 1).toISOString(),
    tokens: { access_token: 'second-access', refresh_token: 'second-refresh', token_type: 'Bearer' },
  };

  try {
    await store.saveEncryptedOAuthCredentials(first);
    const expected = await store.loadEncryptedOAuthCredentials();
    assert.deepEqual(expected, first);

    await store.saveEncryptedOAuthCredentialsIfUnchanged(second, expected);
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), second);

    await assert.rejects(
      store.saveEncryptedOAuthCredentialsIfUnchanged(first, expected),
      /changed before conditional save; refusing stale credential overwrite/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), second);

    await assert.rejects(
      store.clearEncryptedOAuthCredentialsIfUnchanged(expected!),
      /changed before conditional clear; refusing stale credential deletion/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), second);

    // The explicit disconnect wrapper must also use the conditional clear path.
    await store.clearEncryptedOAuthCredentials();
    assert.equal(await store.loadEncryptedOAuthCredentials(), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LocalAtomicDurableStore unconditional clear uses compare-and-set and preserves a newer snapshot', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrocade-oauth-clear-wrapper-test-'));
  const store = new LocalAtomicDurableStore({
    dir: tmpDir,
    isTestDir: true,
    encryptionSecret: '0123456789abcdef0123456789abcdef',
  });
  const first = {
    savedAt: '2026-11-20T17:33:35.328Z',
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'first-access', refresh_token: 'first-refresh', token_type: 'Bearer' },
  };
  const newer = {
    ...first,
    savedAt: '2026-11-20T17:40:00.000Z',
    tokens: { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer' },
  };
  try {
    await store.saveEncryptedOAuthCredentials(first);
    const originalClear = store.clearEncryptedOAuthCredentialsIfUnchanged.bind(store);
    store.clearEncryptedOAuthCredentialsIfUnchanged = async (expected) => {
      await store.saveEncryptedOAuthCredentials(newer);
      await originalClear(expected);
    };
    await assert.rejects(
      store.clearEncryptedOAuthCredentials(),
      /changed before conditional clear; refusing stale credential deletion/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), newer);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FirestoreDurableStore transactional lock and state save safety (mocked fetch)', async () => {
  let storedDocs = new Map<string, any>();
  let txCounter = 0;
  let activeTransactions = new Map<string, any>();
  let replaceLockBeforeNextCommit = false;

  const originalFetch = global.fetch;

  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = String(input);

    if (urlStr.includes('/instance/service-accounts/default/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), { status: 200 });
    }

    if (urlStr.endsWith(':beginTransaction')) {
      const txId = `tx-${++txCounter}`;
      activeTransactions.set(txId, { docsAtStart: new Map(storedDocs), readPaths: new Set<string>() });
      return new Response(JSON.stringify({ transaction: txId }), { status: 200 });
    }

    if (urlStr.endsWith(':rollback')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      activeTransactions.delete(body.transaction);
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (urlStr.endsWith(':commit')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const txId = body.transaction;
      const writes = body.writes || [];
      const tx = activeTransactions.get(txId);
      if (!tx) {
        return new Response(JSON.stringify({ error: 'Transaction not found' }), { status: 400 });
      }
      if (replaceLockBeforeNextCommit) {
        replaceLockBeforeNextCommit = false;
        storedDocs.set('astrocade_qa_automation/lock', {
          fields: {
            jsonPayload: {
              stringValue: JSON.stringify({
                holderId: 'worker-beta',
                acquiredAtMs: Date.now(),
                expiresAtMs: Date.now() + 60_000,
              }),
            },
          },
          updateTime: new Date().toISOString(),
        });
      }
      for (const readPath of tx.readPaths as Set<string>) {
        if (JSON.stringify(tx.docsAtStart.get(readPath) ?? null) !== JSON.stringify(storedDocs.get(readPath) ?? null)) {
          activeTransactions.delete(txId);
          return new Response(JSON.stringify({ error: 'Transaction conflict' }), { status: 409 });
        }
      }
      for (const w of writes) {
        if (w.update) {
          const docName = w.update.name;
          const docPath = docName.split('/documents/')[1];
          storedDocs.set(docPath, {
            fields: w.update.fields,
            updateTime: new Date().toISOString(),
          });
        }
        if (w.delete) {
          const docPath = w.delete.split('/documents/')[1];
          storedDocs.delete(docPath);
        }
      }
      activeTransactions.delete(txId);
      return new Response(JSON.stringify({ commitTime: new Date().toISOString() }), { status: 200 });
    }

    const urlObj = new URL(urlStr);
    const pathParts = urlObj.pathname.split('/documents/');
    const docPath = pathParts[1];

    if (init?.method === 'PATCH' && docPath) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      storedDocs.set(docPath, { fields: body.fields, updateTime: new Date().toISOString() });
      return new Response(JSON.stringify(storedDocs.get(docPath)), { status: 200 });
    }

    if (init?.method === 'DELETE' && docPath) {
      storedDocs.delete(docPath);
      return new Response(JSON.stringify({}), { status: 200 });
    }

    // Transaction reads must observe the snapshot captured at beginTransaction.
    const txId = urlObj.searchParams.get('transaction');
    const txState = txId ? activeTransactions.get(txId) : null;
    if (txState) (txState.readPaths as Set<string>).add(docPath);
    const txSnapshot = txState?.docsAtStart;
    const docsForRead = txSnapshot ?? storedDocs;
    if (!docPath || !docsForRead.has(docPath)) {
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }

    const doc = docsForRead.get(docPath);
    return new Response(JSON.stringify(doc), { status: 200 });
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: '(default)',
    });

    const state = createEmptyPersistedAutomationState();

    // Two simultaneous first-time acquisitions must not both own the missing lock document.
    const competing = await Promise.all([
      store.acquireLock('worker-race-alpha', 60_000),
      store.acquireLock('worker-race-beta', 60_000),
    ]);
    assert.equal(competing.filter(Boolean).length, 1);
    const raceHolder = await store.getLockHolder();
    assert.ok(raceHolder === 'worker-race-alpha' || raceHolder === 'worker-race-beta');
    await store.releaseLock(raceHolder);

    // 1. Acquire lock
    const acquired = await store.acquireLock('worker-alpha', 60_000);
    assert.equal(acquired, true);

    // 2. Another worker fails to acquire lock
    const acquiredBeta = await store.acquireLock('worker-beta', 60_000);
    assert.equal(acquiredBeta, false);

    // 3. worker-alpha saves state successfully
    await store.saveState(state, 'worker-alpha');

    // 4. worker-beta fails to save state (does not own lock)
    await assert.rejects(
      async () => store.saveState(state, 'worker-beta'),
      /State save rejected/
    );

    // A lease replaced after the transaction read must invalidate the state commit.
    replaceLockBeforeNextCommit = true;
    await assert.rejects(
      async () => store.saveState(state, 'worker-alpha'),
      /Firestore transactional state save failed \(409\)/
    );
    assert.equal(await store.getLockHolder(), 'worker-beta');
    await store.releaseLock('worker-beta');
    assert.equal(await store.acquireLock('worker-alpha', 60_000), true);

    // 5. A non-owner cannot release the active worker's lease.
    await store.releaseLock('worker-beta');
    assert.equal(await store.getLockHolder(), 'worker-alpha');

    // 6. Renew lock works for worker-alpha.
    const renewed = await store.renewLock('worker-alpha', 60_000);
    assert.equal(renewed, true);

    // 7. Release lock, then verify a stale owner cannot delete a replacement lease.
    await store.releaseLock('worker-alpha');
    const holder = await store.getLockHolder();
    assert.equal(holder, null);

    assert.equal(await store.acquireLock('worker-alpha', 1), true);
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(await store.renewLock('worker-alpha', 60_000), false);

    assert.equal(await store.acquireLock('worker-beta', 60_000), true);
    await store.releaseLock('worker-alpha');
    assert.equal(await store.getLockHolder(), 'worker-beta');

  } finally {
    global.fetch = originalFetch;
  }
});

test('Firestore OAuth credential saves use atomic update-time preconditions and fail closed on conflicts', async () => {
  const originalFetch = global.fetch;
  const previousAccessToken = process.env.FIRESTORE_ACCESS_TOKEN;
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  const docPath = '/documents/astrocade_qa_automation/oauth_credentials';
  const initialUpdateTime = '2026-12-25T18:00:00.000000Z';
  const concurrentUpdateTime = '2026-12-25T18:00:03.000000Z';
  let currentDocument: { fields: Record<string, unknown>; updateTime: string } = {
    fields: {
      jsonPayload: {
        stringValue: JSON.stringify({
          alg: 'aes-256-gcm',
          iv: 'AAAAAAAAAAAAAAAA',
          tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
          ciphertext: 'existing-encrypted-snapshot',
        }),
      },
    },
    updateTime: initialUpdateTime,
  };
  let conflictNextWrite = false;
  let observedPreconditions: Array<string | null> = [];

  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith(docPath)) {
      throw new Error('Unexpected mocked Firestore request: ' + url.pathname);
    }
    if (init?.method === 'PATCH') {
      const expectedUpdateTime = url.searchParams.get('currentDocument.updateTime');
      observedPreconditions.push(expectedUpdateTime);
      if (conflictNextWrite) {
        conflictNextWrite = false;
        currentDocument.updateTime = concurrentUpdateTime;
        return new Response(JSON.stringify({ error: { message: 'Document changed concurrently' } }), { status: 409 });
      }
      assert.equal(expectedUpdateTime, currentDocument.updateTime);
      const body = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
      currentDocument = { fields: body.fields, updateTime: '2026-12-25T18:00:02.000000Z' };
      return new Response(JSON.stringify({ name: docPath }), { status: 200 });
    }
    if (init?.method === 'GET' || init?.method === undefined) {
      return new Response(JSON.stringify(currentDocument), { status: 200 });
    }
    throw new Error('Unexpected mocked Firestore method: ' + String(init?.method));
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: 'test-db',
      encryptionSecret: 'test-automation-token-key-32-chars',
    });
    const snapshot = {
      savedAt: new Date().toISOString(),
      redirectUri: 'https://example.test/oauth/callback',
      tokens: { access_token: 'new-access-token', refresh_token: 'new-refresh-token', token_type: 'Bearer' } as any,
    };

    await store.saveEncryptedOAuthCredentials(snapshot);
    assert.deepEqual(observedPreconditions, [initialUpdateTime]);
    const savedFieldsBeforeConflict = JSON.stringify(currentDocument.fields);

    conflictNextWrite = true;
    await assert.rejects(
      () => store.saveEncryptedOAuthCredentials({ ...snapshot, savedAt: new Date(Date.now() + 1000).toISOString() }),
      /Firestore write failed \(409\)/,
    );
    assert.deepEqual(observedPreconditions, [initialUpdateTime, '2026-12-25T18:00:02.000000Z']);
    assert.equal(currentDocument.updateTime, concurrentUpdateTime);
    assert.equal(
      JSON.stringify(currentDocument.fields),
      savedFieldsBeforeConflict,
      'the failed compare-and-set must leave the concurrent writer\'s persisted envelope untouched',
    );
  } finally {
    global.fetch = originalFetch;
    if (previousAccessToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = previousAccessToken;
  }
});

test('FirestoreDurableStore persists and reads Direct Inventory reports and repair audit records', async () => {
  const originalFetch = global.fetch;
  const originalAuthEnv = {
    oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
    oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    provider: process.env.FIRESTORE_WIF_PROVIDER,
    providerAlias: process.env.GCP_WORKLOAD_IDENTITY_PROVIDER,
    serviceAccount: process.env.FIRESTORE_SERVICE_ACCOUNT,
    serviceAccountAlias: process.env.GCP_SERVICE_ACCOUNT,
    accessToken: process.env.FIRESTORE_ACCESS_TOKEN,
    googleAccessToken: process.env.GOOGLE_OAUTH_ACCESS_TOKEN,
  };
  // This test intentionally exercises the metadata-token mock. Keep runner OIDC
  // variables isolated; the dedicated WIF test below covers STS and impersonation.
  for (const key of ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'FIRESTORE_WIF_PROVIDER', 'GCP_WORKLOAD_IDENTITY_PROVIDER', 'FIRESTORE_SERVICE_ACCOUNT', 'GCP_SERVICE_ACCOUNT', 'FIRESTORE_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN']) delete process.env[key];
  const stored = new Map<string, any>();
  let patchCount = 0;
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname === 'metadata.google.internal') {
      return new Response(JSON.stringify({ access_token: 'mock-firestore-token', expires_in: 3600 }), { status: 200 });
    }
    const marker = '/documents/';
    const index = url.pathname.indexOf(marker);
    const docPath = index >= 0 ? decodeURIComponent(url.pathname.slice(index + marker.length)) : '';
    if (init?.method === 'PATCH') {
      patchCount++;
      if (url.searchParams.get('currentDocument.exists') === 'false' && stored.has(docPath)) {
        return new Response(JSON.stringify({ error: { message: 'Document already exists' } }), { status: 409 });
      }
      const body = JSON.parse(String(init.body));
      stored.set(docPath, { name: `projects/test-project/databases/test-db/documents/${docPath}`, fields: body.fields });
      return new Response(JSON.stringify({ name: docPath }), { status: 200 });
    }
    if (init?.method === 'DELETE') {
      stored.delete(docPath);
      return new Response('{}', { status: 200 });
    }
    if ((init?.method === 'GET' || init?.method === undefined) && (docPath === 'direct_inventory_qa_reports' || docPath === 'repair_audit_records' || docPath === 'ready_to_publish_queue' || docPath === 'ai_brain_chat_conversations')) {
      const prefix = docPath + '/';
      const documents = [...stored.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => value);
      return new Response(JSON.stringify({ documents }), { status: 200 });
    }
    if ((init?.method === 'GET' || init?.method === undefined) && stored.has(docPath)) {
      return new Response(JSON.stringify(stored.get(docPath)), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: 'test-db',
      encryptionSecret: 'test-automation-token-key-32-chars',
    });
    const oauthSnapshot = {
      savedAt: new Date().toISOString(),
      redirectUri: 'https://example.test/oauth/callback',
      tokens: { access_token: 'test-access-token', token_type: 'Bearer' } as any,
    };
    await store.saveEncryptedOAuthCredentialsIfMissing(oauthSnapshot);
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), oauthSnapshot);
    await assert.rejects(
      () => store.saveEncryptedOAuthCredentialsIfMissing(oauthSnapshot),
      /Firestore write failed \(409\)/
    );

    const report = { gameId: 'game-123', finalStatus: 'NEEDS_REVIEW', realGameplayExecuted: true };
    await store.saveDirectInventoryQaReports({ 'game-123': report });
    const patchCountAfterFirstSave = patchCount;
    await store.saveDirectInventoryQaReports({ 'game-123': report });
    assert.equal(patchCount, patchCountAfterFirstSave, 'unchanged reports should not be rewritten');
    const reports = await store.loadDirectInventoryQaReports();
    assert.deepEqual(reports['game-123'], report);

    const chat = await store.createChatConversation({
      id: 'chat-123',
      title: 'Game QA',
      ownerSessionId: 'session-a',
    });
    assert.equal(chat.title, 'Game QA');
    const message = {
      id: 'message-123',
      conversationId: 'chat-123',
      role: 'user' as const,
      content: 'Please inspect this private draft.',
      modelUsed: null,
      usedFallback: false,
      createdAt: new Date().toISOString(),
    };
    const appendedChat = await store.appendChatMessages({
      conversationId: 'chat-123',
      messages: [message],
      ownerSessionId: 'session-a',
    });
    assert.equal(appendedChat.messageCount, 1);
    assert.equal((await store.getChatConversation('chat-123', 'session-b')), null);
    assert.equal((await store.listChatConversations(10, 'session-b')).length, 0);
    assert.equal((await store.clearChatConversation('chat-123', 'session-a'))?.messageCount, 0);
    assert.equal(await store.deleteChatConversation('chat-123', 'session-a'), true);

    await store.setControlSignal('pause');
    assert.equal(await store.getControlSignal(), 'pause');
    await store.setControlSignal('none');
    assert.equal(await store.getControlSignal(), 'none');

    const readyItem = {
      gameId: 'ready-game-123',
      runId: 'run-123',
      orderIndex: 1,
      title: 'Ready Draft',
      verifiedVisibility: 'private_draft',
      finalQaStatus: 'PASS',
      passedAllQaChecks: true,
      repaired: false,
      verifiedAt: new Date().toISOString(),
      publishState: 'ready_to_publish',
    } as any;
    await store.upsertReadyToPublishItem(readyItem);
    assert.deepEqual(await store.listReadyToPublishQueue(), [readyItem]);
    await assert.rejects(
      () => store.upsertReadyToPublishItem({ ...readyItem, verifiedVisibility: 'public' }),
      /Safety violation/
    );
    await store.holdFromReadyToPublish('ready-game-123', 'manual hold');
    assert.deepEqual(await store.listReadyToPublishQueue(), []);
    await store.markReadyToPublishPublished('ready-game-123', 'confirmed by publisher');

    const audit = {
      reportId: 'audit-123',
      gameId: 'game-123',
      visibility: 'private_draft',
      qaStatus: 'NEEDS_REVIEW',
    };
    await store.saveRepairAuditRecord(audit);
    const audits = await store.loadRepairAuditRecords();
    assert.ok(audits.some((item) => (item as { reportId?: string }).reportId === 'audit-123'));

    await store.deleteDirectInventoryQaReport('game-123');
    await store.deleteRepairAuditRecord('audit-123');
    assert.deepEqual(await store.loadDirectInventoryQaReports(), {});
    assert.deepEqual(await store.loadRepairAuditRecords(), []);
  } finally {
    global.fetch = originalFetch;
    const restoreEnv = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    };
    restoreEnv('ACTIONS_ID_TOKEN_REQUEST_URL', originalAuthEnv.oidcUrl);
    restoreEnv('ACTIONS_ID_TOKEN_REQUEST_TOKEN', originalAuthEnv.oidcToken);
    restoreEnv('FIRESTORE_WIF_PROVIDER', originalAuthEnv.provider);
    restoreEnv('GCP_WORKLOAD_IDENTITY_PROVIDER', originalAuthEnv.providerAlias);
    restoreEnv('FIRESTORE_SERVICE_ACCOUNT', originalAuthEnv.serviceAccount);
    restoreEnv('GCP_SERVICE_ACCOUNT', originalAuthEnv.serviceAccountAlias);
    restoreEnv('FIRESTORE_ACCESS_TOKEN', originalAuthEnv.accessToken);
    restoreEnv('GOOGLE_OAUTH_ACCESS_TOKEN', originalAuthEnv.googleAccessToken);
  }
});

test('FirestoreDurableStore exchanges GitHub OIDC through STS and service-account impersonation', async () => {
  const originalFetch = global.fetch;
  const originalEnv = {
    url: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
    token: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    provider: process.env.FIRESTORE_WIF_PROVIDER,
    account: process.env.FIRESTORE_SERVICE_ACCOUNT,
  };
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://token.actions.githubusercontent.com/oidc';
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'mock-github-request-token';
  process.env.FIRESTORE_WIF_PROVIDER = 'projects/123456789/locations/global/workloadIdentityPools/astrocade/providers/github';
  process.env.FIRESTORE_SERVICE_ACCOUNT = 'astrocade-qa@test-project.iam.gserviceaccount.com';
  const calls: string[] = [];
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://token.actions.githubusercontent.com/')) {
      const oidcUrl = new URL(url);
      assert.equal(
        oidcUrl.searchParams.get('audience'),
        '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/astrocade/providers/github'
      );
      return new Response(JSON.stringify({ value: 'mock-github-oidc-assertion' }), { status: 200 });
    }
    if (url === 'https://sts.googleapis.com/v1/token') {
      const form = new URLSearchParams(String(init?.body || ''));
      assert.equal(form.get('subject_token'), 'mock-github-oidc-assertion');
      assert.equal(form.get('audience'), '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/astrocade/providers/github');
      return new Response(JSON.stringify({ access_token: 'mock-federated-token' }), { status: 200 });
    }
    if (url.includes('iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/')) {
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer mock-federated-token');
      return new Response(JSON.stringify({
        accessToken: 'mock-impersonated-firestore-token',
        expireTime: new Date(Date.now() + 3_600_000).toISOString(),
      }), { status: 200 });
    }
    if (url === 'https://firestore.googleapis.com/v1/projects/test-project/databases/test-db') {
      return new Response(JSON.stringify({
        locationId: 'europe-west2',
        type: 'FIRESTORE_NATIVE',
        databaseEdition: 'ENTERPRISE',
        firestoreDataAccessMode: 'DATA_ACCESS_MODE_ENABLED',
        freeTier: false,
        freeTierLimited: true,
      }), { status: 200 });
    }
    if (url.includes('firestore.googleapis.com') && url.includes('/documents/astrocade_qa_automation/state')) {
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer mock-impersonated-firestore-token');
      return new Response(JSON.stringify({ error: { message: 'Document not found' } }), { status: 404 });
    }
    return new Response(JSON.stringify({ error: 'Unexpected request' }), { status: 500 });
  };

  try {
    const store = new FirestoreDurableStore({ projectId: 'test-project', databaseId: 'test-db' });
    const result = await store.verifyReadOnlyConnectivity();
    assert.equal(result.connected, true);
    assert.equal(result.locationId, 'europe-west2');
    assert.equal(result.databaseType, 'FIRESTORE_NATIVE');
    assert.equal(result.databaseEdition, 'ENTERPRISE');
    assert.equal(result.firestoreDataAccessMode, 'DATA_ACCESS_MODE_ENABLED');
    assert.equal(result.freeTier, false);
    assert.equal(result.freeTierLimited, true);
    assert.ok(calls.some((url) => url === 'https://sts.googleapis.com/v1/token'));
    assert.ok(calls.some((url) => url.includes('iamcredentials.googleapis.com')));
  } finally {
    global.fetch = originalFetch;
    if (originalEnv.url === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL; else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = originalEnv.url;
    if (originalEnv.token === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN; else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = originalEnv.token;
    if (originalEnv.provider === undefined) delete process.env.FIRESTORE_WIF_PROVIDER; else process.env.FIRESTORE_WIF_PROVIDER = originalEnv.provider;
    if (originalEnv.account === undefined) delete process.env.FIRESTORE_SERVICE_ACCOUNT; else process.env.FIRESTORE_SERVICE_ACCOUNT = originalEnv.account;
  }
});

test('Firestore read-only preflight refuses a database without standard free tier or AI shared quota and with the wrong configuration', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  process.env.GOOGLE_OAUTH_ACCESS_TOKEN = 'mock-firestore-access-token';
  const calls: string[] = [];
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === 'https://firestore.googleapis.com/v1/projects/test-project/databases/test-db') {
      return new Response(JSON.stringify({
        locationId: 'us-central1',
        type: 'FIRESTORE_NATIVE',
        databaseEdition: 'ENTERPRISE',
        firestoreDataAccessMode: 'DATA_ACCESS_MODE_DISABLED',
        freeTier: false,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'Unexpected request' }), { status: 500 });
  }) as typeof fetch;
  try {
    const store = new FirestoreDurableStore({ projectId: 'test-project', databaseId: 'test-db' });
    const result = await store.verifyReadOnlyConnectivity();
    assert.equal(result.connected, false);
    assert.match(result.error || '', /locationId must be europe-west2/);
    assert.match(result.error || '', /Firestore API data access must be enabled/);
    assert.match(result.error || '', /neither standard free-tier eligible nor marked free-tier-limited/);
    assert.equal(calls.some((url) => url.includes('/documents/astrocade_qa_automation/state')), false);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
    else process.env.GOOGLE_OAUTH_ACCESS_TOKEN = originalToken;
  }
});

test('createDefaultDurableStore selects the configured Firestore database ahead of an exhausted Neon URL', () => {
  const keys = [
    'FIRESTORE_PROJECT_ID',
    'FIREBASE_PROJECT_ID',
    'FIRESTORE_DATABASE_ID',
    'DURABLE_STORE_BACKEND',
    'DATABASE_URL',
    'AUTOMATION_TOKEN_KEY',
    'FIRESTORE_WIF_PROVIDER',
    'FIRESTORE_SERVICE_ACCOUNT',
    'GCP_WORKLOAD_IDENTITY_PROVIDER',
    'GCP_SERVICE_ACCOUNT',
    'K_SERVICE',
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.FIRESTORE_PROJECT_ID = 'gen-lang-client-0360512290';
    process.env.FIRESTORE_DATABASE_ID = 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197';
    process.env.DURABLE_STORE_BACKEND = 'firestore';
    process.env.DATABASE_URL = 'postgresql://quota-exhausted.invalid/legacy';
    process.env.AUTOMATION_TOKEN_KEY = 'test-automation-token-key-32-chars';
    process.env.FIRESTORE_WIF_PROVIDER = 'projects/123456789/locations/global/workloadIdentityPools/astrocade/providers/github';
    process.env.FIRESTORE_SERVICE_ACCOUNT = 'astrocade-qa@test-project.iam.gserviceaccount.com';
    delete process.env.K_SERVICE;

    const store = createDefaultDurableStore();
    assert.equal(store.getStorageStatus().backend, 'firestore');
    assert.match(store.getStorageStatus().label, /gen-lang-client-0360512290/);
    assert.match(store.getStorageStatus().label, /ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/);
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});



test('Firestore OAuth credential migration uses an atomic create-only document precondition', async () => {
  const originalFetch = global.fetch;
  const originalAuth = {
    oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
    oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    provider: process.env.FIRESTORE_WIF_PROVIDER,
    account: process.env.FIRESTORE_SERVICE_ACCOUNT,
    token: process.env.FIRESTORE_ACCESS_TOKEN,
    googleToken: process.env.GOOGLE_OAUTH_ACCESS_TOKEN,
  };
  for (const key of ['ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'FIRESTORE_WIF_PROVIDER', 'FIRESTORE_SERVICE_ACCOUNT', 'FIRESTORE_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN']) delete process.env[key];
  const patchUrls: URL[] = [];
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname === 'metadata.google.internal') {
      return new Response(JSON.stringify({ access_token: 'mock-firestore-token', expires_in: 3600 }), { status: 200 });
    }
    if (init?.method === 'PATCH') {
      patchUrls.push(url);
      return new Response(JSON.stringify({ name: 'oauth_credentials' }), { status: 200 });
    }
    throw new Error('Unexpected request in create-only credential test: ' + url.toString());
  };
  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: 'test-db',
      encryptionSecret: 'test-automation-token-key-32-chars',
    });
    await store.saveEncryptedOAuthCredentialsIfMissing({
      savedAt: new Date().toISOString(),
      redirectUri: 'https://example.test/oauth/callback',
      tokens: { access_token: 'do-not-log', token_type: 'Bearer' },
    } as any);
    assert.equal(patchUrls.length, 1);
    const capturedPatchUrl = patchUrls[0]!;
    assert.equal(capturedPatchUrl.searchParams.get('currentDocument.exists'), 'false');
  } finally {
    global.fetch = originalFetch;
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    };
    restore('ACTIONS_ID_TOKEN_REQUEST_URL', originalAuth.oidcUrl);
    restore('ACTIONS_ID_TOKEN_REQUEST_TOKEN', originalAuth.oidcToken);
    restore('FIRESTORE_WIF_PROVIDER', originalAuth.provider);
    restore('FIRESTORE_SERVICE_ACCOUNT', originalAuth.account);
    restore('FIRESTORE_ACCESS_TOKEN', originalAuth.token);
    restore('GOOGLE_OAUTH_ACCESS_TOKEN', originalAuth.googleToken);
  }
});


test('createDefaultDurableStore treats Firebase browser config as non-server config and never reactivates Neon', () => {
  const names = [
    'DURABLE_STORE_BACKEND', 'FIRESTORE_PROJECT_ID', 'FIREBASE_PROJECT_ID',
    'FIRESTORE_DATABASE_ID', 'DATABASE_URL', 'AUTOMATION_TOKEN_KEY',
    'GITHUB_ACTIONS', 'FIRESTORE_WIF_PROVIDER', 'GCP_WORKLOAD_IDENTITY_PROVIDER',
    'FIRESTORE_SERVICE_ACCOUNT', 'GCP_SERVICE_ACCOUNT', 'K_SERVICE',
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    delete process.env.DURABLE_STORE_BACKEND;
    delete process.env.FIRESTORE_PROJECT_ID;
    process.env.FIREBASE_PROJECT_ID = 'gen-lang-client-0360512290';
    process.env.FIRESTORE_DATABASE_ID = 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197';
    process.env.DATABASE_URL = 'postgresql://legacy-user:legacy-password@localhost:5432/legacy_db';
    process.env.AUTOMATION_TOKEN_KEY = 'a'.repeat(64);
    delete process.env.GITHUB_ACTIONS;
    delete process.env.FIRESTORE_WIF_PROVIDER;
    delete process.env.GCP_WORKLOAD_IDENTITY_PROVIDER;
    delete process.env.FIRESTORE_SERVICE_ACCOUNT;
    delete process.env.GCP_SERVICE_ACCOUNT;
    delete process.env.K_SERVICE;

    const store = createDefaultDurableStore();
    assert.ok(store instanceof LocalAtomicDurableStore);
    assert.equal(store.getStorageStatus().backend, 'local_ephemeral_dev_only');
  } finally {
    for (const name of names) {
      const value = previous.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('FirestoreDurableStore restores and clears a write-only owner-scoped encrypted OAuth mirror', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const originalOwnerUid = process.env.FIRESTORE_OAUTH_OWNER_UID;
  const secret = '0123456789abcdef0123456789abcdef';
  const ownerId = 'firebase-owner-uid';
  const snapshot = {
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: {
      access_token: 'mirror-access-token',
      refresh_token: 'mirror-refresh-token',
      token_type: 'Bearer',
    },
  };
  const envelope = encryptCredentialSnapshot(snapshot, secret, { strictKeyRequired: true });
  const deletedPaths: string[] = [];
  let transactionCounter = 0;
  const mirrorUrlSuffix = '/documents/astrocade_oauth_credentials';

  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  process.env.FIRESTORE_OAUTH_OWNER_UID = ownerId;
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith(':beginTransaction') && method === 'POST') {
      transactionCounter++;
      return new Response(JSON.stringify({ transaction: `tx-${transactionCounter}` }), { status: 200 });
    }
    if (url.endsWith(':rollback') && method === 'POST') return new Response('', { status: 200 });
    if (url.endsWith(':commit') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { writes?: Array<{ delete?: string }> };
      for (const write of body.writes ?? []) {
        if (write.delete) deletedPaths.push(write.delete.split('/documents/')[1]);
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    if (url.includes('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response('', { status: 404 });
    }
    if (url.includes(mirrorUrlSuffix) && url.includes('pageSize=100')) {
      if (method === 'DELETE') throw new Error('Unexpected collection delete request.');
      return new Response(JSON.stringify({
        documents: [{
          name: `projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/${ownerId}`,
          fields: {
            ownerId: { stringValue: ownerId },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: envelope.alg },
            iv: { stringValue: envelope.iv },
            tag: { stringValue: envelope.tag },
            ciphertext: { stringValue: envelope.ciphertext },
          },
        }],
      }), { status: 200 });
    }
    if (url.endsWith(`/documents/astrocade_oauth_credentials/${ownerId}`) && method === 'DELETE') {
      deletedPaths.push(`astrocade_oauth_credentials/${ownerId}`);
      return new Response('', { status: 200 });
    }
    throw new Error(`Unexpected mocked Firestore request: ${method} ${url}`);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    assert.equal(await store.hasEncryptedOAuthCredentialDocument(), true);
    const restored = await store.loadEncryptedOAuthCredentials();
    assert.equal(restored?.tokens?.access_token, 'mirror-access-token');
    assert.equal(restored?.tokens?.refresh_token, 'mirror-refresh-token');

    await store.clearEncryptedOAuthCredentials();
    assert.deepEqual(deletedPaths.sort(), [
      'astrocade_oauth_credentials/firebase-owner-uid',
    ]);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
    if (originalOwnerUid === undefined) delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    else process.env.FIRESTORE_OAUTH_OWNER_UID = originalOwnerUid;
  }
});

test('Firestore OAuth credential CAS rejects stale primary and owner-mirror writes and deletes', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const originalOwnerUid = process.env.FIRESTORE_OAUTH_OWNER_UID;
  const secret = '0123456789abcdef0123456789abcdef';
  const ownerId = 'oauth-cas-owner';
  const projectId = 'gen-lang-client-0360512290';
  const databaseId = 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197';
  const primaryPath = 'astrocade_qa_automation/oauth_credentials';
  const mirrorPath = `astrocade_oauth_credentials/${ownerId}`;
  const documents = new Map<string, any>();
  const transactions = new Map<string, { snapshot: Map<string, any>; readPaths: Set<string> }>();
  let transactionCounter = 0;
  let commitCalls = 0;
  let rollbackCalls = 0;
  let mutateBeforeNextCommit: (() => void) | null = null;

  const snapshot = (name: string) => ({
    savedAt: new Date(Date.now() + name.length).toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: `${name}-access`, refresh_token: `${name}-refresh`, token_type: 'Bearer' },
    pendingState: `${name}-pending-state`,
    codeVerifier: `${name}-pkce-verifier`,
  });
  const primaryDocument = (value: ReturnType<typeof snapshot>) => {
    const envelope = encryptCredentialSnapshot(value, secret, { strictKeyRequired: true });
    return {
      fields: { jsonPayload: { stringValue: JSON.stringify(envelope) } },
      updateTime: new Date().toISOString(),
    };
  };
  const mirrorDocument = (value: ReturnType<typeof snapshot>) => {
    const envelope = encryptCredentialSnapshot(value, secret, { strictKeyRequired: true });
    return {
      fields: {
        ownerId: { stringValue: ownerId },
        provider: { stringValue: 'astrocade' },
        alg: { stringValue: envelope.alg },
        iv: { stringValue: envelope.iv },
        tag: { stringValue: envelope.tag },
        ciphertext: { stringValue: envelope.ciphertext },
      },
      updateTime: new Date().toISOString(),
    };
  };
  const fullName = (docPath: string) =>
    `projects/${projectId}/databases/${databaseId}/documents/${docPath}`;
  const collectionSnapshot = (source: Map<string, any>) =>
    JSON.stringify([...source.entries()]
      .filter(([key]) => key.startsWith('astrocade_oauth_credentials/'))
      .sort(([a], [b]) => a.localeCompare(b)));

  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  process.env.FIRESTORE_OAUTH_OWNER_UID = ownerId;
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.pathname.endsWith(':beginTransaction')) {
      const id = `oauth-cas-tx-${++transactionCounter}`;
      transactions.set(id, { snapshot: new Map(documents), readPaths: new Set() });
      return new Response(JSON.stringify({ transaction: id }), { status: 200 });
    }
    if (url.pathname.endsWith(':rollback')) {
      rollbackCalls++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { transaction?: string };
      if (body.transaction) transactions.delete(body.transaction);
      return new Response('', { status: 200 });
    }
    if (url.pathname.endsWith(':commit')) {
      commitCalls++;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        transaction?: string;
        writes?: Array<{ update?: { name: string; fields: Record<string, unknown> }; delete?: string }>;
      };
      const tx = body.transaction ? transactions.get(body.transaction) : undefined;
      if (!tx) return new Response('transaction not found', { status: 404 });
      if (mutateBeforeNextCommit) {
        const mutate = mutateBeforeNextCommit;
        mutateBeforeNextCommit = null;
        mutate();
      }
      for (const readPath of tx.readPaths) {
        if (readPath.startsWith('__collection:')) {
          if (collectionSnapshot(tx.snapshot) !== collectionSnapshot(documents)) {
            return new Response('transaction conflict', { status: 409 });
          }
        } else if (JSON.stringify(tx.snapshot.get(readPath)) !== JSON.stringify(documents.get(readPath))) {
          return new Response('transaction conflict', { status: 409 });
        }
      }
      for (const write of body.writes ?? []) {
        if (write.update) {
          const path = write.update.name.split('/documents/')[1];
          documents.set(path, { fields: write.update.fields, updateTime: new Date().toISOString() });
        } else if (write.delete) {
          documents.delete(write.delete.split('/documents/')[1]);
        }
      }
      transactions.delete(body.transaction!);
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }

    const documentsMarker = '/documents/';
    const markerIndex = url.pathname.indexOf(documentsMarker);
    const docPath = markerIndex >= 0 ? url.pathname.slice(markerIndex + documentsMarker.length) : '';
    const transactionId = url.searchParams.get('transaction');
    const tx = transactionId ? transactions.get(transactionId) : undefined;
    const source = tx?.snapshot ?? documents;

    if (method === 'GET' && docPath === 'astrocade_oauth_credentials') {
      if (tx) tx.readPaths.add('__collection:astrocade_oauth_credentials');
      const docs = [...source.entries()]
        .filter(([key]) => key.startsWith('astrocade_oauth_credentials/'))
        .map(([key, value]) => ({ name: fullName(key), ...value }));
      return new Response(JSON.stringify({ documents: docs }), { status: 200 });
    }
    if (method === 'GET' && docPath) {
      if (tx) tx.readPaths.add(docPath);
      const doc = source.get(docPath);
      if (!doc) return new Response('', { status: 404 });
      return new Response(JSON.stringify({ name: fullName(docPath), ...doc }), { status: 200 });
    }
    throw new Error(`Unexpected mocked Firestore request: ${method} ${url}`);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId,
      databaseId,
      encryptionSecret: secret,
    });

    await store.verifyOAuthCredentialTransactionReadiness();
    assert.equal(commitCalls, 0, 'readiness probe must not commit writes');
    assert.equal(rollbackCalls, 1, 'readiness probe must roll back its read-only transaction');

    const first = snapshot('first');
    await store.saveEncryptedOAuthCredentialsIfUnchanged(first, null);
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), first);

    const concurrentPrimary = snapshot('concurrent-primary');
    mutateBeforeNextCommit = () => documents.set(primaryPath, primaryDocument(concurrentPrimary));
    await assert.rejects(
      store.saveEncryptedOAuthCredentialsIfUnchanged(snapshot('stale-primary-write'), first),
      /transactional OAuth credential save failed \(409\)/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), concurrentPrimary);

    const second = snapshot('second');
    await store.saveEncryptedOAuthCredentialsIfUnchanged(second, concurrentPrimary);
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), second);
    await assert.rejects(
      store.clearEncryptedOAuthCredentialsIfUnchanged(concurrentPrimary),
      /changed before transactional clear; refusing stale credential deletion/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), second);

    const concurrentClear = snapshot('concurrent-clear');
    mutateBeforeNextCommit = () => documents.set(primaryPath, primaryDocument(concurrentClear));
    await assert.rejects(
      store.clearEncryptedOAuthCredentialsIfUnchanged(second),
      /transactional OAuth credential clear failed \(409\)/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), concurrentClear);

    // A browser mirror is also part of the transaction read set; a newer mirror
    // written after the transaction's collection read must block a stale save.
    documents.delete(primaryPath);
    const mirrorFirst = snapshot('mirror-first');
    documents.set(mirrorPath, mirrorDocument(mirrorFirst));
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), mirrorFirst);

    const mirrorConcurrent = snapshot('mirror-concurrent');
    mutateBeforeNextCommit = () => documents.set(mirrorPath, mirrorDocument(mirrorConcurrent));
    await assert.rejects(
      store.saveEncryptedOAuthCredentialsIfUnchanged(snapshot('stale-mirror-write'), mirrorFirst),
      /transactional OAuth credential save failed \(409\)/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), mirrorConcurrent);

    const mirrorNewest = snapshot('mirror-newest');
    mutateBeforeNextCommit = () => documents.set(mirrorPath, mirrorDocument(mirrorNewest));
    await assert.rejects(
      store.clearEncryptedOAuthCredentialsIfUnchanged(mirrorConcurrent),
      /transactional OAuth credential clear failed \(409\)/i,
    );
    assert.deepEqual(await store.loadEncryptedOAuthCredentials(), mirrorNewest);

    // Explicit disconnect clears both possible credential sources atomically.
    await store.clearEncryptedOAuthCredentials();
    assert.equal(await store.loadEncryptedOAuthCredentials(), null);

    const primaryWithMirror = snapshot('primary-with-mirror');
    const mirrorWithPrimary = snapshot('mirror-with-primary');
    documents.set(primaryPath, primaryDocument(primaryWithMirror));
    documents.set(mirrorPath, mirrorDocument(mirrorWithPrimary));
    assert.ok(await store.loadEncryptedOAuthCredentials());
    await store.clearEncryptedOAuthCredentials();
    assert.equal(documents.has(primaryPath), false);
    assert.equal(documents.has(mirrorPath), false);
    assert.equal(await store.loadEncryptedOAuthCredentials(), null);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
    if (originalOwnerUid === undefined) delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    else process.env.FIRESTORE_OAUTH_OWNER_UID = originalOwnerUid;
  }
});

test('Firestore OAuth mirror restoration fails closed when more than one owner mirror exists', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const secret = '0123456789abcdef0123456789abcdef';
  const envelope = encryptCredentialSnapshot({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' },
  }, secret, { strictKeyRequired: true });
  const mirrorIds = ['owner-one', 'owner-two'];
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  global.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response('', { status: 404 });
    }
    if (url.includes('/documents/astrocade_oauth_credentials') && url.includes('pageSize=100')) {
      return new Response(JSON.stringify({
        documents: mirrorIds.map((ownerId) => ({
          name: `projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/${ownerId}`,
          fields: {
            ownerId: { stringValue: ownerId },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: envelope.alg },
            iv: { stringValue: envelope.iv },
            tag: { stringValue: envelope.tag },
            ciphertext: { stringValue: envelope.ciphertext },
          },
        })),
      }), { status: 200 });
    }
    throw new Error('Unexpected mocked Firestore request: ' + url);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      store.loadEncryptedOAuthCredentials(),
      /Multiple owner-scoped encrypted OAuth mirrors exist; refusing ambiguous credential restoration/,
    );
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
  }
});

test('Firestore OAuth mirror restoration rejects an owner ID mismatch before decrypting', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const secret = '0123456789abcdef0123456789abcdef';
  const envelope = encryptCredentialSnapshot({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' },
  }, secret, { strictKeyRequired: true });
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  global.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response('', { status: 404 });
    }
    if (url.includes('/documents/astrocade_oauth_credentials') && url.includes('pageSize=100')) {
      return new Response(JSON.stringify({
        documents: [{
          name: 'projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/owner-one',
          fields: {
            ownerId: { stringValue: 'different-owner' },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: 'aes-256-gcm' },
            iv: { stringValue: envelope.iv },
            tag: { stringValue: envelope.tag },
            ciphertext: { stringValue: envelope.ciphertext },
          },
        }],
      }), { status: 200 });
    }
    throw new Error('Unexpected mocked Firestore request: ' + url);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      store.loadEncryptedOAuthCredentials(),
      /invalid owner-scoped encrypted OAuth mirror; refusing restore/,
    );
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
  }
});

test('Firestore credential restore chooses the newest valid snapshot across primary and browser mirror', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const originalOwnerUid = process.env.FIRESTORE_OAUTH_OWNER_UID;
  const secret = '0123456789abcdef0123456789abcdef';
  const makeEnvelope = (savedAt: string, accessToken: string) => encryptCredentialSnapshot({
    savedAt,
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: accessToken, refresh_token: accessToken + '-refresh', token_type: 'Bearer' },
  }, secret, { strictKeyRequired: true });

  let primaryEnvelope = makeEnvelope('2026-12-25T15:00:00.000Z', 'primary-old-access');
  const newerMirrorEnvelope = makeEnvelope('2026-12-25T15:05:00.000Z', 'browser-new-access');
  const olderMirrorEnvelope = makeEnvelope('2026-12-25T14:55:00.000Z', 'browser-old-access');
  let mirrorEnvelope = newerMirrorEnvelope;
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  process.env.FIRESTORE_OAUTH_OWNER_UID = 'firebase-owner-uid';

  global.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response(JSON.stringify({
        fields: { jsonPayload: { stringValue: JSON.stringify(primaryEnvelope) } },
        updateTime: '2026-12-25T15:00:00.000Z',
      }), { status: 200 });
    }
    if (url.includes('/documents/astrocade_oauth_credentials') && url.includes('pageSize=100')) {
      return new Response(JSON.stringify({
        documents: [{
          name: 'projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/firebase-owner-uid',
          fields: {
            ownerId: { stringValue: 'firebase-owner-uid' },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: mirrorEnvelope.alg },
            iv: { stringValue: mirrorEnvelope.iv },
            tag: { stringValue: mirrorEnvelope.tag },
            ciphertext: { stringValue: mirrorEnvelope.ciphertext },
          },
        }],
      }), { status: 200 });
    }
    throw new Error('Unexpected mocked Firestore request: ' + url);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });

    const newest = await store.loadEncryptedOAuthCredentials();
    assert.equal(newest?.tokens?.access_token, 'browser-new-access');

    mirrorEnvelope = olderMirrorEnvelope;
    const primaryWins = await store.loadEncryptedOAuthCredentials();
    assert.equal(primaryWins?.tokens?.access_token, 'primary-old-access');

    primaryEnvelope = makeEnvelope('not-a-valid-timestamp', 'invalid-timestamp-access');
    await assert.rejects(
      store.loadEncryptedOAuthCredentials(),
      /invalid savedAt timestamp/i,
    );
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
    if (originalOwnerUid === undefined) delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    else process.env.FIRESTORE_OAUTH_OWNER_UID = originalOwnerUid;
  }
});

test('Firestore OAuth mirror restoration requires the configured Firebase owner UID', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const originalOwnerUid = process.env.FIRESTORE_OAUTH_OWNER_UID;
  const secret = '0123456789abcdef0123456789abcdef';
  const envelope = encryptCredentialSnapshot({
    savedAt: '2026-12-25T15:05:00.000Z',
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'owner-bound-access', refresh_token: 'owner-bound-refresh', token_type: 'Bearer' },
  }, secret, { strictKeyRequired: true });
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  const ownerId = 'firebase-owner-uid';
  global.fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (url.endsWith('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response('', { status: 404 });
    }
    if (url.includes('/documents/astrocade_oauth_credentials') && url.includes('pageSize=100')) {
      return new Response(JSON.stringify({
        documents: [{
          name: `projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/${ownerId}`,
          fields: {
            ownerId: { stringValue: ownerId },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: envelope.alg },
            iv: { stringValue: envelope.iv },
            tag: { stringValue: envelope.tag },
            ciphertext: { stringValue: envelope.ciphertext },
          },
        }],
      }), { status: 200 });
    }
    throw new Error('Unexpected mocked Firestore request: ' + url);
  };
  try {
    delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    const missingOwnerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      missingOwnerStore.loadEncryptedOAuthCredentials(),
      /FIRESTORE_OAUTH_OWNER_UID is required/i,
    );

    process.env.FIRESTORE_OAUTH_OWNER_UID = 'another-firebase-owner';
    const mismatchedOwnerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      mismatchedOwnerStore.loadEncryptedOAuthCredentials(),
      /does not match configured FIRESTORE_OAUTH_OWNER_UID/i,
    );

    process.env.FIRESTORE_OAUTH_OWNER_UID = ownerId;
    const ownerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    const restored = await ownerStore.loadEncryptedOAuthCredentials();
    assert.equal(restored?.tokens?.access_token, 'owner-bound-access');
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
    if (originalOwnerUid === undefined) delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    else process.env.FIRESTORE_OAUTH_OWNER_UID = originalOwnerUid;
  }
});

test('Firestore OAuth mirror deletion requires the configured owner and never deletes another owner', async () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.FIRESTORE_ACCESS_TOKEN;
  const originalOwnerUid = process.env.FIRESTORE_OAUTH_OWNER_UID;
  const secret = '0123456789abcdef0123456789abcdef';
  const ownerId = 'firebase-owner-uid';
  const envelope = encryptCredentialSnapshot({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.test/auth/callback',
    tokens: { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer' },
  }, secret, { strictKeyRequired: true });
  const deletedPaths: string[] = [];
  let transactionCounter = 0;
  process.env.FIRESTORE_ACCESS_TOKEN = 'mock-firestore-token';
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith(':beginTransaction') && method === 'POST') {
      transactionCounter++;
      return new Response(JSON.stringify({ transaction: `tx-${transactionCounter}` }), { status: 200 });
    }
    if (url.endsWith(':rollback') && method === 'POST') return new Response('', { status: 200 });
    if (url.endsWith(':commit') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { writes?: Array<{ delete?: string }> };
      for (const write of body.writes ?? []) {
        if (write.delete) deletedPaths.push(write.delete.split('/documents/')[1]);
      }
      return new Response(JSON.stringify({ writeResults: [] }), { status: 200 });
    }
    if (url.includes('/documents/astrocade_qa_automation/oauth_credentials')) {
      return new Response(JSON.stringify({ fields: { jsonPayload: { stringValue: JSON.stringify(envelope) } } }), { status: 200 });
    }
    if (url.includes('/documents/astrocade_oauth_credentials') && url.includes('pageSize=100')) {
      return new Response(JSON.stringify({
        documents: [{
          name: `projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/astrocade_oauth_credentials/${ownerId}`,
          fields: {
            ownerId: { stringValue: ownerId },
            provider: { stringValue: 'astrocade' },
            alg: { stringValue: envelope.alg },
            iv: { stringValue: envelope.iv },
            tag: { stringValue: envelope.tag },
            ciphertext: { stringValue: envelope.ciphertext },
          },
        }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected mocked Firestore request: ${method} ${url}`);
  };

  try {
    delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    const missingOwnerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      missingOwnerStore.clearEncryptedOAuthCredentials(),
      /FIRESTORE_OAUTH_OWNER_UID is required/i,
    );
    process.env.FIRESTORE_OAUTH_OWNER_UID = 'another-firebase-owner';
    const mismatchedOwnerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await assert.rejects(
      mismatchedOwnerStore.clearEncryptedOAuthCredentials(),
      /does not match configured FIRESTORE_OAUTH_OWNER_UID/i,
    );
    assert.deepEqual(deletedPaths, []);

    process.env.FIRESTORE_OAUTH_OWNER_UID = ownerId;
    const ownerStore = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: secret,
    });
    await ownerStore.clearEncryptedOAuthCredentials();
    assert.deepEqual(deletedPaths.sort(), [
      'astrocade_oauth_credentials/firebase-owner-uid',
      'astrocade_qa_automation/oauth_credentials',
    ]);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.FIRESTORE_ACCESS_TOKEN;
    else process.env.FIRESTORE_ACCESS_TOKEN = originalToken;
    if (originalOwnerUid === undefined) delete process.env.FIRESTORE_OAUTH_OWNER_UID;
    else process.env.FIRESTORE_OAUTH_OWNER_UID = originalOwnerUid;
  }
});

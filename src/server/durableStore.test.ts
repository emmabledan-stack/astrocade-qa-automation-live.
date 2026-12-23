import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { LocalAtomicDurableStore, FirestoreDurableStore } from './durableStore';
import { createEmptyPersistedAutomationState } from './storeShared';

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


test('FirestoreDurableStore exchanges GitHub Actions OIDC for short-lived Firestore access without metadata credentials', async () => {
  const originalFetch = global.fetch;
  const originalEnv = {
    provider: process.env.FIRESTORE_WIF_PROVIDER,
    serviceAccount: process.env.FIRESTORE_SERVICE_ACCOUNT,
    oidcUrl: process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
    oidcToken: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  };
  process.env.FIRESTORE_WIF_PROVIDER = 'projects/123456789/locations/global/workloadIdentityPools/qa-pool/providers/github';
  process.env.FIRESTORE_SERVICE_ACCOUNT = 'qa-runner@example.iam.gserviceaccount.com';
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://token.actions.githubusercontent.com/oidc';
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'mock-runner-request-token';
  const calls: string[] = [];

  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://token.actions.githubusercontent.com/oidc?')) {
      assert.equal(new URL(url).searchParams.get('audience'),
        '//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/qa-pool/providers/github');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer mock-runner-request-token');
      return new Response(JSON.stringify({ value: 'mock-github-oidc-jwt' }), { status: 200 });
    }
    if (url === 'https://sts.googleapis.com/v1/token') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.subjectToken, 'mock-github-oidc-jwt');
      return new Response(JSON.stringify({ access_token: 'mock-federated-token', expires_in: 3600 }), { status: 200 });
    }
    if (url.includes('iamcredentials.googleapis.com')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer mock-federated-token');
      return new Response(JSON.stringify({
        accessToken: 'mock-firestore-access-token',
        expireTime: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200 });
    }
    if (url.includes('firestore.googleapis.com')) {
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer mock-firestore-access-token');
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }
    throw new Error('Unexpected network request in WIF test: ' + url);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: 'test-automation-token-key-32-characters',
    });
    await store.loadState();
    assert.ok(calls.some((url) => url === 'https://sts.googleapis.com/v1/token'));
    assert.ok(calls.some((url) => url.includes('iamcredentials.googleapis.com')));
    assert.ok(!calls.some((url) => url.includes('metadata.google.internal')));
  } finally {
    global.fetch = originalFetch;
    if (originalEnv.provider === undefined) delete process.env.FIRESTORE_WIF_PROVIDER;
    else process.env.FIRESTORE_WIF_PROVIDER = originalEnv.provider;
    if (originalEnv.serviceAccount === undefined) delete process.env.FIRESTORE_SERVICE_ACCOUNT;
    else process.env.FIRESTORE_SERVICE_ACCOUNT = originalEnv.serviceAccount;
    if (originalEnv.oidcUrl === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = originalEnv.oidcUrl;
    if (originalEnv.oidcToken === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = originalEnv.oidcToken;
  }
});


test('FirestoreDurableStore persists and reads Direct Inventory reports and repair audit records', async () => {
  const originalFetch = global.fetch;
  const docs = new Map<string, any>();
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname === 'metadata.google.internal') {
      return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }), { status: 200 });
    }
    const marker = '/documents/';
    const path = url.pathname.split(marker)[1] || '';
    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      docs.set(path, { name: `projects/test/databases/(default)/documents/${path}`, fields: body.fields });
      return new Response(JSON.stringify({}), { status: 200 });
    }
    if (init?.method === 'GET' || !init?.method) {
      const rows = [...docs.entries()]
        .filter(([key]) => key.startsWith(path + '/'))
        .map(([, value]) => value);
      return new Response(JSON.stringify({ documents: rows }), { status: 200 });
    }
    throw new Error('Unexpected Firestore request: ' + url.toString());
  };
  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: '(default)',
      encryptionSecret: 'test-automation-token-key-32-characters',
    });
    const audit = {
      reportId: 'report-1', gameId: 'game-1', gameTitle: 'Test Game',
      visibility: 'private_draft', qaStatus: 'needs_fixes', status: 'saved',
      eligibilityPassed: true, updatedAt: new Date().toISOString(),
    };
    await store.saveRepairAuditRecord(audit);
    assert.deepEqual(await store.loadRepairAuditRecords(), [audit]);

    const reports = { 'game-1': { gameId: 'game-1', finalStatus: 'needs_review' } };
    await store.saveDirectInventoryQaReports(reports);
    assert.deepEqual(await store.loadDirectInventoryQaReports(), reports);
  } finally {
    global.fetch = originalFetch;
  }
});

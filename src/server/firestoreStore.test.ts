import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestoreDurableStore } from './durableStore.ts';
import { encryptCredentialSnapshot } from './storeShared.ts';

const ENV_KEYS = [
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'GOOGLE_WORKLOAD_IDENTITY_PROVIDER',
  'GOOGLE_SERVICE_ACCOUNT_EMAIL',
  'AUTOMATION_TOKEN_KEY',
];

function installFirestoreMock(t: import('node:test').TestContext) {
  const originalFetch = globalThis.fetch;
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-oidc-request-secret',
    GOOGLE_WORKLOAD_IDENTITY_PROVIDER: 'projects/123456789/locations/global/workloadIdentityPools/astrocade/providers/github',
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'astrocade-qa@gen-lang-client-0360512290.iam.gserviceaccount.com',
    AUTOMATION_TOKEN_KEY: 'test-automation-token-key-32-chars',
  })) process.env[key] = value;

  const stored = new Map<string, unknown>();
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? 'GET'} ${url.hostname}${url.pathname}`);

    if (url.hostname === 'token.actions.githubusercontent.com') {
      return Response.json({ value: 'mock-github-oidc-jwt' });
    }
    if (url.hostname === 'sts.googleapis.com') {
      return Response.json({ access_token: 'mock-federated-token', expires_in: 3600 });
    }
    if (url.hostname === 'iamcredentials.googleapis.com') {
      return Response.json({
        accessToken: 'mock-impersonated-access-token',
        expireTime: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    if (url.hostname === 'firestore.googleapis.com' &&
        url.pathname.endsWith('/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197')) {
      return Response.json({ name: 'projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197' });
    }

    const documentsIndex = url.pathname.indexOf('/documents/');
    if (documentsIndex < 0) return new Response('Not found', { status: 404 });
    const documentPath = decodeURIComponent(url.pathname.slice(documentsIndex + '/documents/'.length));

    if (init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { fields?: { jsonPayload?: { stringValue?: string } } };
      stored.set(documentPath, JSON.parse(body.fields?.jsonPayload?.stringValue ?? 'null'));
      return Response.json({ name: documentPath });
    }

    if (documentPath === 'astrocade_qa_automation/oauth_credentials') {
      const envelope = stored.get(documentPath);
      return envelope
        ? Response.json({ fields: { jsonPayload: { stringValue: JSON.stringify(envelope) } } })
        : new Response('Not found', { status: 404 });
    }

    if (documentPath === 'direct_inventory_qa_reports' || documentPath === 'repair_audit_records') {
      const prefix = documentPath + '/';
      const documents = [...stored.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({
          name: `projects/gen-lang-client-0360512290/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197/documents/${key}`,
          fields: { jsonPayload: { stringValue: JSON.stringify(value) } },
        }));
      return Response.json({ documents });
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { stored, calls };
}

test('Firestore read-only preflight exchanges GitHub OIDC and decrypts the existing OAuth envelope', async (t) => {
  const { stored, calls } = installFirestoreMock(t);
  const secret = process.env.AUTOMATION_TOKEN_KEY!;
  const envelope = encryptCredentialSnapshot({
    savedAt: new Date().toISOString(),
    redirectUri: 'https://example.invalid/oauth/callback',
  }, secret, { strictKeyRequired: true });
  stored.set('astrocade_qa_automation/oauth_credentials', envelope);

  const store = new FirestoreDurableStore({
    projectId: 'gen-lang-client-0360512290',
    databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
    encryptionSecret: secret,
  });
  const result = await store.verifyReadOnlyConnectivity();

  assert.equal(result.connected, true);
  assert.equal(result.select1Passed, true);
  assert.equal(result.oauthCredentialsPresent, true);
  assert.ok(calls.some((call) => call.includes('sts.googleapis.com')));
  assert.ok(calls.some((call) => call.includes('iamcredentials.googleapis.com')));
  assert.ok(calls.some((call) => call.includes('firestore.googleapis.com')));
  assert.ok(!JSON.stringify(result).includes('mock-impersonated-access-token'));
});

test('Firestore persists and reloads Direct Inventory reports and repair audit records', async (t) => {
  installFirestoreMock(t);
  const store = new FirestoreDurableStore({
    projectId: 'gen-lang-client-0360512290',
    databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
    encryptionSecret: process.env.AUTOMATION_TOKEN_KEY,
  });

  await store.saveDirectInventoryQaReports({
    'game-001': { gameId: 'game-001', finalStatus: 'PASS' },
  });
  assert.deepEqual(await store.loadDirectInventoryQaReports(), {
    'game-001': { gameId: 'game-001', finalStatus: 'PASS' },
  });

  const audit = {
    reportId: 'report-001',
    gameId: 'game-001',
    gameTitle: 'Test Game',
    visibility: 'private_draft',
    qaStatus: 'PASS',
    status: 'verified',
    eligibilityPassed: true,
    updatedAt: new Date().toISOString(),
  };
  await store.saveRepairAuditRecord(audit);
  assert.deepEqual(await store.loadRepairAuditRecords(), [audit]);
});

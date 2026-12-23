import test from 'node:test';
import assert from 'node:assert/strict';
import { FirestoreDurableStore } from './durableStore.ts';

test('FirestoreDurableStore exchanges GitHub OIDC through Google WIF and performs read-only preflight', async () => {
  const envKeys = [
    'ACTIONS_ID_TOKEN_REQUEST_URL',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'GOOGLE_WORKLOAD_IDENTITY_PROVIDER',
    'GOOGLE_SERVICE_ACCOUNT_EMAIL',
  ] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://token.actions.githubusercontent.com/oidc';
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'github-request-token';
  process.env.GOOGLE_WORKLOAD_IDENTITY_PROVIDER =
    'projects/123456789/locations/global/workloadIdentityPools/github/providers/astrocade';
  process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'astrocade-qa@example.iam.gserviceaccount.com';

  const originalFetch = global.fetch;
  const calls: Array<{ url: string; authorization?: string; body?: string }> = [];
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get('Authorization') ?? undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    if (url.startsWith('https://token.actions.githubusercontent.com/oidc?')) {
      assert.equal(headers.get('Authorization'), 'Bearer github-request-token');
      assert.ok(url.includes('audience=%2F%2Fiam.googleapis.com%2Fprojects%2F123456789'));
      return new Response(JSON.stringify({ value: 'short-lived-github-oidc-assertion' }), { status: 200 });
    }
    if (url === 'https://sts.googleapis.com/v1/token') {
      assert.match(String(init?.body), /subject_token=short-lived-github-oidc-assertion/);
      return new Response(JSON.stringify({ access_token: 'federated-subject-token' }), { status: 200 });
    }
    if (url.includes('iamcredentials.googleapis.com')) {
      assert.equal(headers.get('Authorization'), 'Bearer federated-subject-token');
      return new Response(JSON.stringify({
        accessToken: 'short-lived-firestore-access-token',
        expireTime: new Date(Date.now() + 3_600_000).toISOString(),
      }), { status: 200 });
    }
    if (url.includes('firestore.googleapis.com')) {
      assert.equal(headers.get('Authorization'), 'Bearer short-lived-firestore-access-token');
      return new Response(JSON.stringify({ error: { status: 'NOT_FOUND' } }), { status: 404 });
    }
    throw new Error('Unexpected fetch URL in WIF test: ' + url);
  };

  try {
    const store = new FirestoreDurableStore({
      projectId: 'gen-lang-client-0360512290',
      databaseId: 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',
      encryptionSecret: 'test-automation-token-key-32chars',
    });
    const result = await store.verifyReadOnlyConnectivity();
    assert.deepEqual(result, {
      connected: true,
      select1Passed: true,
      oauthCredentialsPresent: false,
    });
    assert.equal(calls.filter((call) => call.url.includes('token.actions.githubusercontent.com')).length, 1);
    assert.equal(calls.filter((call) => call.url === 'https://sts.googleapis.com/v1/token').length, 1);
    assert.equal(calls.filter((call) => call.url.includes('iamcredentials.googleapis.com')).length, 1);
    assert.equal(calls.filter((call) => call.url.includes('firestore.googleapis.com')).length, 1);
  } finally {
    global.fetch = originalFetch;
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('Firestore persists and reads Direct Inventory reports and repair audit records', async () => {
  const originalFetch = global.fetch;
  const previous = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const docs = new Map<string, { fields: Record<string, unknown> }>();
  global.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/instance/service-accounts/default/token')) {
      return new Response(JSON.stringify({ access_token: 'mock-firestore-token', expires_in: 3600 }), { status: 200 });
    }
    const marker = '/documents/';
    const index = url.pathname.indexOf(marker);
    const path = index >= 0 ? decodeURIComponent(url.pathname.slice(index + marker.length)) : '';
    if (init?.method === 'PATCH' && path) {
      const body = JSON.parse(String(init.body));
      docs.set(path, { fields: body.fields });
      return new Response(JSON.stringify({ name: path, fields: body.fields }), { status: 200 });
    }
    if (url.pathname.endsWith('/documents/direct_inventory_qa_reports')) {
      const documents = [...docs.entries()]
        .filter(([key]) => key.startsWith('direct_inventory_qa_reports/'))
        .map(([key, value]) => ({
          name: `projects/p/databases/d/documents/${key}`,
          fields: value.fields,
        }));
      return new Response(JSON.stringify({ documents }), { status: 200 });
    }
    if (url.pathname.endsWith('/documents/repair_audit_records')) {
      const documents = [...docs.entries()]
        .filter(([key]) => key.startsWith('repair_audit_records/'))
        .map(([key, value]) => ({ name: `projects/p/databases/d/documents/${key}`, fields: value.fields }));
      return new Response(JSON.stringify({ documents }), { status: 200 });
    }
    throw new Error('Unexpected Firestore test request: ' + url.toString());
  };
  try {
    const store = new FirestoreDurableStore({
      projectId: 'test-project',
      databaseId: 'test-database',
      encryptionSecret: 'test-automation-token-key-32chars',
    });
    const report = { gameId: 'draft-1', finalStatus: 'REPAIRED_RETEST_PASSED', verified: true };
    await store.saveDirectInventoryQaReports({ 'draft-1': report });
    assert.deepEqual(await store.loadDirectInventoryQaReports(), { 'draft-1': report });

    const audit = {
      reportId: 'report-1',
      gameId: 'draft-1',
      gameTitle: 'Test Draft',
      visibility: 'private_draft',
      qaStatus: 'FAIL',
      status: 'saved',
      eligibilityPassed: true,
      updatedAt: new Date().toISOString(),
      repairRecord: { savedToAstrocade: true },
    };
    await store.saveRepairAuditRecord(audit);
    assert.deepEqual(await store.loadRepairAuditRecords(), [audit]);
  } finally {
    global.fetch = originalFetch;
    if (previous === undefined) delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    else process.env.ACTIONS_ID_TOKEN_REQUEST_URL = previous;
  }
});

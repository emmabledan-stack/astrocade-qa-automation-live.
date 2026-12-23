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

import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudflareProviderError, generateWithCloudflareFallback, supportsCloudflareJsonMode } from './cloudflareFallback.ts';

const envKeys = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID1', 'CLOUDFLARE_ACCOUNT_ID2', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2', 'CLOUDFLARE_MODEL', 'CLOUDFLARE_AI_GATEWAY_ID'] as const;

test('Cloudflare Workers AI extracts JSON from the result.choices response shape', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  process.env.CLOUDFLARE_AI_GATEWAY_ID = 'test-gateway';

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = new URL(String(input));
    assert.equal(requestUrl.pathname, '/client/v4/accounts/test-account/ai/run/@cf/zai-org/glm-4.7-flash');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token');
    assert.equal(new Headers(init?.headers).get('cf-aig-gateway-id'), 'test-gateway');
    const requestBody = JSON.parse(String(init?.body));
    assert.equal(requestBody.response_format, undefined, 'GLM-4.7 does not support Cloudflare JSON Mode');
    return new Response(JSON.stringify({
      success: true,
      result: {
        choices: [{ message: { content: '{"probe":"ok"}' } }],
      },
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return {"probe":"ok"}.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        assert.deepEqual(JSON.parse(String(raw)), { probe: 'ok' });
      },
    });
    assert.equal(result.model, '@cf/zai-org/glm-4.7-flash');
    assert.equal(result.result, '{"probe":"ok"}');
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Cloudflare Workers AI extracts text from array content blocks using content fields', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  const fakeFetch = (async () => new Response(JSON.stringify({
    success: true,
    result: {
      choices: [{ message: { content: [{ type: 'text', content: '{"probe":"array-content"}' }] } }],
    },
  }), { status: 200 })) as typeof fetch;
  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return {"probe":"array-content"}.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        assert.deepEqual(JSON.parse(String(raw)), { probe: 'array-content' });
      },
    });
    assert.deepEqual(JSON.parse(result.result), { probe: 'array-content' });
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Cloudflare Workers AI extracts JSON from a nested result.response.content envelope', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  const fakeFetch = (async () => new Response(JSON.stringify({
    success: true,
    result: { response: { content: '{"probe":"nested"}' } },
  }), { status: 200 })) as typeof fetch;
  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return {"probe":"nested"}.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        assert.deepEqual(JSON.parse(String(raw)), { probe: 'nested' });
      },
    });
    assert.equal(result.result, '{"probe":"nested"}');
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});


test('Cloudflare repair-schema rejection is an invalid model response, not a service outage', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  try {
    await assert.rejects(
      generateWithCloudflareFallback({
        systemInstruction: 'Return JSON.',
        contents: 'Return a JSON object.',
        jsonMode: true,
        fetchImpl: (async () => new Response(JSON.stringify({
          success: true,
          result: { choices: [{ message: { content: '{"safe":false}' } }] },
        }), { status: 200 })) as typeof fetch,
        validateResult: () => { throw new Error('Repair schema rejected.'); },
      }),
      (error: unknown) => error instanceof CloudflareProviderError && error.status === 422,
    );
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Cloudflare JSON Mode is used only for models in the documented allowlist', () => {
  assert.equal(supportsCloudflareJsonMode('@cf/zai-org/glm-4.7-flash'), false);
  assert.equal(supportsCloudflareJsonMode('@cf/zai-org/glm-5.3'), false);
  assert.equal(supportsCloudflareJsonMode('@cf/meta/llama-3.3-70b-instruct-fp8-fast'), true);
});

test('Cloudflare serializes structured result.response objects into validated JSON', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.response_format, { type: 'json_object' });
    return new Response(JSON.stringify({
      success: true,
      result: { response: { probe: 'structured' } },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return a structured JSON object.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        assert.deepEqual(JSON.parse(String(raw)), { probe: 'structured' });
      },
    });
    assert.equal(result.result, '{"probe":"structured"}');
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});


test('Cloudflare rotates to a numbered token after an account-level rate limit', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'primary-account';
  process.env.CLOUDFLARE_API_TOKEN = 'primary-token';
  process.env.CLOUDFLARE_ACCOUNT_ID1 = 'backup-account';
  process.env.CLOUDFLARE_API_TOKEN1 = 'backup-token';
  process.env.CLOUDFLARE_API_TOKEN2 = 'unpaired-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  const authorizationHeaders: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('Authorization') || '';
    const requestUrl = new URL(String(input));
    authorizationHeaders.push(authorization);
    if (authorization === 'Bearer primary-token') {
      assert.equal(requestUrl.pathname, '/client/v4/accounts/primary-account/ai/run/@cf/zai-org/glm-4.7-flash');
      return new Response(JSON.stringify({
        success: false,
        errors: [{ message: 'Account rate limit exceeded.' }],
      }), { status: 429 });
    }
    assert.equal(authorization, 'Bearer backup-token');
    assert.equal(requestUrl.pathname, '/client/v4/accounts/backup-account/ai/run/@cf/zai-org/glm-4.7-flash');
    return new Response(JSON.stringify({
      success: true,
      result: { choices: [{ message: { content: '{"probe":"backup"}' } }] },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return {"probe":"backup"}.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => assert.deepEqual(JSON.parse(String(raw)), { probe: 'backup' }),
    });
    assert.equal(result.result, '{"probe":"backup"}');
    assert.deepEqual(authorizationHeaders, ['Bearer primary-token', 'Bearer backup-token']);
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('Cloudflare does not rotate credentials for a model response that fails repair-schema validation', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'primary-token';
  process.env.CLOUDFLARE_ACCOUNT_ID1 = 'backup-account';
  process.env.CLOUDFLARE_API_TOKEN1 = 'backup-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  let calls = 0;
  try {
    await assert.rejects(
      generateWithCloudflareFallback({
        systemInstruction: 'Return JSON.',
        contents: 'Return a JSON object.',
        jsonMode: true,
        fetchImpl: (async () => {
          calls++;
          return new Response(JSON.stringify({
            success: true,
            result: { choices: [{ message: { content: '{"safe":false}' } }] },
          }), { status: 200 });
        }) as typeof fetch,
        validateResult: () => { throw new Error('Repair schema rejected.'); },
      }),
      (error: unknown) => error instanceof CloudflareProviderError && error.status === 422,
    );
    assert.equal(calls, 1, 'a schema failure must not waste another account token');
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});


test('Cloudflare never sends an unpaired numbered token to the base account', async () => {
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.CLOUDFLARE_ACCOUNT_ID = 'primary-account';
  process.env.CLOUDFLARE_API_TOKEN = 'primary-token';
  process.env.CLOUDFLARE_API_TOKEN1 = 'unpaired-token';
  delete process.env.CLOUDFLARE_ACCOUNT_ID1;
  let calls = 0;
  try {
    await assert.rejects(
      generateWithCloudflareFallback({
        systemInstruction: 'Return JSON.',
        contents: 'Return a JSON object.',
        jsonMode: true,
        fetchImpl: (async () => {
          calls++;
          return new Response(JSON.stringify({ success: false, errors: [{ message: 'quota exceeded' }] }), { status: 429 });
        }) as typeof fetch,
      }),
      (error: unknown) => error instanceof CloudflareProviderError && error.status === 429,
    );
    assert.equal(calls, 1, 'only the base account/token pair may be called');
  } finally {
    for (const key of envKeys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});


test('Cloudflare schema errors never rotate even when diagnostic text mentions quota', () => {
  const error = new CloudflareProviderError(422, 'repair schema invalid; quota rate limit wording is incidental');
  assert.equal(error.quotaLimited, false);
  assert.equal(error.authError, false);
});

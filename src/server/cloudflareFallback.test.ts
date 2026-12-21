import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudflareProviderError, generateWithCloudflareFallback } from './cloudflareFallback.ts';

const envKeys = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_MODEL', 'CLOUDFLARE_AI_GATEWAY_ID'] as const;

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

import assert from 'node:assert/strict';
import test from 'node:test';
import { isProviderPreflightHealthy } from './aiProviderFallback.ts';
import { generateWithAiFallback } from './aiProviderFallback.ts';
import { GroqProviderError } from './groqFallback.ts';
import type { GroqFallbackRequest } from './groqFallback.ts';
import { ThetaProviderError } from './thetaFallback.ts';
import { generateWithOrcaRouterFallback, OrcaRouterProviderError, generateWithOpenAIFallback } from './aiProviderFallback.ts';
import { CloudflareProviderError, generateWithCloudflareFallback } from './cloudflareFallback.ts';

const originalEnv = {
  groq: process.env.GROQ_API_KEY,
  thetaEnabled: process.env.THETA_ENABLE_FALLBACK,
  thetaKey: process.env.THETA_API_KEY,
  thetaModel: process.env.THETA_MODEL,
  orcarouterEnabled: process.env.ORCAROUTER_ENABLED,
  orcarouter: process.env.ORCAROUTER_API_KEY,
  orcarouter1: process.env.ORCAROUTER_API_KEY1,
  orcarouter2: process.env.ORCAROUTER_API_KEY2,
  orcarouter3: process.env.ORCAROUTER_API_KEY3,
  orcarouterPreflight: process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER,
  cloudflarePreflight: process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE,
  cloudflareAccount: process.env.CLOUDFLARE_ACCOUNT_ID,
  cloudflareToken: process.env.CLOUDFLARE_API_TOKEN,
  cloudflareModel: process.env.CLOUDFLARE_MODEL,
  cloudflareGateway: process.env.CLOUDFLARE_AI_GATEWAY_ID,
};

function configureProviders() {
  delete process.env.ORCAROUTER_API_KEY;
  delete process.env.ORCAROUTER_API_KEY1;
  delete process.env.ORCAROUTER_API_KEY2;
  delete process.env.ORCAROUTER_API_KEY3;
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER = 'true';
  // Unit tests must never call real providers unless a test explicitly opts in with a mock.
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE = 'false';
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.THETA_ENABLE_FALLBACK = 'true';
  process.env.THETA_API_KEY = 'test-theta-key';
  process.env.THETA_MODEL = 'test-service-alias';
}

function withOrcaRouterTextCatalog(fetchImpl: typeof fetch, modelIds: string[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/models')) {
      return new Response(JSON.stringify({ data: modelIds.map((id) => ({
        id,
        architecture: { modality: 'text->text' },
        pricing: { prompt: '0', completion: '0' },
      })) }), { status: 200 });
    }
    return fetchImpl(input, init);
  }) as typeof fetch;
}

function restoreProviders() {
  if (originalEnv.groq === undefined) delete process.env.GROQ_API_KEY;
  else process.env.GROQ_API_KEY = originalEnv.groq;
  if (originalEnv.thetaEnabled === undefined) delete process.env.THETA_ENABLE_FALLBACK;
  else process.env.THETA_ENABLE_FALLBACK = originalEnv.thetaEnabled;
  if (originalEnv.thetaKey === undefined) delete process.env.THETA_API_KEY;
  else process.env.THETA_API_KEY = originalEnv.thetaKey;
  if (originalEnv.thetaModel === undefined) delete process.env.THETA_MODEL;
  else process.env.THETA_MODEL = originalEnv.thetaModel;
  if (originalEnv.orcarouterEnabled === undefined) delete process.env.ORCAROUTER_ENABLED; else process.env.ORCAROUTER_ENABLED = originalEnv.orcarouterEnabled;
  if (originalEnv.orcarouter === undefined) delete process.env.ORCAROUTER_API_KEY; else process.env.ORCAROUTER_API_KEY = originalEnv.orcarouter;
  if (originalEnv.orcarouter1 === undefined) delete process.env.ORCAROUTER_API_KEY1; else process.env.ORCAROUTER_API_KEY1 = originalEnv.orcarouter1;
  if (originalEnv.orcarouter2 === undefined) delete process.env.ORCAROUTER_API_KEY2; else process.env.ORCAROUTER_API_KEY2 = originalEnv.orcarouter2;
  if (originalEnv.orcarouter3 === undefined) delete process.env.ORCAROUTER_API_KEY3; else process.env.ORCAROUTER_API_KEY3 = originalEnv.orcarouter3;
  if (originalEnv.orcarouterPreflight === undefined) delete process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER; else process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER = originalEnv.orcarouterPreflight;
  if (originalEnv.cloudflarePreflight === undefined) delete process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE;
  else process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE = originalEnv.cloudflarePreflight;
  if (originalEnv.cloudflareAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = originalEnv.cloudflareAccount;
  if (originalEnv.cloudflareToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = originalEnv.cloudflareToken;
  if (originalEnv.cloudflareModel === undefined) delete process.env.CLOUDFLARE_MODEL; else process.env.CLOUDFLARE_MODEL = originalEnv.cloudflareModel;
  if (originalEnv.cloudflareGateway === undefined) delete process.env.CLOUDFLARE_AI_GATEWAY_ID; else process.env.CLOUDFLARE_AI_GATEWAY_ID = originalEnv.cloudflareGateway;
}

test('Cloudflare Workers AI performs a real-format JSON inference request', async () => {
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN;
  const oldModel = process.env.CLOUDFLARE_MODEL;
  const oldGateway = process.env.CLOUDFLARE_AI_GATEWAY_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-cloudflare-token';
  process.env.CLOUDFLARE_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  let requestUrl = '';
  let requestBody: Record<string, unknown> = {};
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requestUrl = String(input);
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-cloudflare-token');
    assert.equal(new Headers(init?.headers).get('cf-aig-gateway-id'), 'default');
    return new Response(JSON.stringify({ success: true, result: { choices: [{ message: { content: '{"probe":"ok"}' } }] } }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithCloudflareFallback<string>({
      systemInstruction: 'Return valid JSON only.',
      contents: 'Return the probe object.',
      jsonMode: true,
      maxTokens: 64,
      timeoutMs: 120_000,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        const parsed = JSON.parse(String(raw)) as { probe?: string };
        assert.equal(parsed.probe, 'ok');
      },
    });
    assert.equal(requestUrl, 'https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    assert.equal(requestBody.max_completion_tokens, 64);
    assert.equal(requestBody.reasoning_effort, null);
    assert.deepEqual(requestBody.chat_template_kwargs, { enable_thinking: false });
    assert.deepEqual(requestBody.response_format, { type: 'json_object' });
    assert.equal(result.model, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    assert.equal(result.result, '{"probe":"ok"}');
  } finally {
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken;
    if (oldModel === undefined) delete process.env.CLOUDFLARE_MODEL; else process.env.CLOUDFLARE_MODEL = oldModel;
    if (oldGateway === undefined) delete process.env.CLOUDFLARE_AI_GATEWAY_ID; else process.env.CLOUDFLARE_AI_GATEWAY_ID = oldGateway;
  }
});

test('Cloudflare is the first secondary provider and stops the chain after a valid response', async () => {
  configureProviders();
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE = 'true';
  try {
    const order: string[] = [];
    const result = await generateWithAiFallback({ systemInstruction: 'test', contents: 'test' }, {
      cloudflare: async () => { order.push('cloudflare'); return { model: '@cf/zai-org/glm-4.7-flash', result: 'cloudflare-ok' }; },
      groq: async () => { order.push('groq'); throw new Error('Groq must not run after Cloudflare succeeds'); },
      theta: async () => { order.push('theta'); throw new Error('Theta must not run after Cloudflare succeeds'); },
    });
    assert.deepEqual(order, ['cloudflare']);
    assert.equal(result.provider, 'cloudflare');
  } finally { restoreProviders(); }
});

test('Cloudflare empty completions report safe response-shape diagnostics without exposing model content', async () => {
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-cloudflare-token';
  try {
    await assert.rejects(
      generateWithCloudflareFallback({
        systemInstruction: 'test',
        contents: 'test',
        fetchImpl: (async () => new Response(JSON.stringify({
          success: true,
          result: { choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'private reasoning text' } }] },
        }), { status: 200 })) as typeof fetch,
      }),
      (error: unknown) => {
        assert.ok(error instanceof CloudflareProviderError);
        assert.equal(error.status, 502);
        assert.match(error.message, /response_shape=/);
        assert.match(error.message, /"finishReason":"length"/);
        assert.match(error.message, /"reasoningContentLength":22/);
        assert.doesNotMatch(error.message, /private reasoning text/);
        return true;
      },
    );
  } finally {
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken;
  }
});

test('Cloudflare Workers AI fails closed without credentials and classifies quota/auth failures', async () => {
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_API_TOKEN;
  let calls = 0;
  try {
    await assert.rejects(
      generateWithCloudflareFallback({
        systemInstruction: 'test',
        contents: 'test',
        fetchImpl: (async () => { calls++; return new Response('{}'); }) as typeof fetch,
      }),
      (error: unknown) => error instanceof CloudflareProviderError && error.authError
    );
    assert.equal(calls, 0);
  } finally {
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken;
  }
  assert.equal(new CloudflareProviderError(429, 'Daily Neurons allocation reached').quotaLimited, true);
  assert.equal(new CloudflareProviderError(402, 'Payment required').quotaLimited, true);
  assert.equal(new CloudflareProviderError(403, 'Workers AI permission missing').authError, true);
  assert.equal(new CloudflareProviderError(401, 'Bearer private-token rejected').message.includes('private-token'), false);
});

test('Cloudflare quota opens a batch circuit so later repairs skip it and continue to Groq', async () => {
  const oldAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
  const oldToken = process.env.CLOUDFLARE_API_TOKEN;
  const oldModel = process.env.CLOUDFLARE_MODEL;
  const oldPreflight = process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE;
  configureProviders();
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_API_TOKEN = 'test-cloudflare-token';
  process.env.CLOUDFLARE_MODEL = '@cf/zai-org/glm-4.7-flash';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE = 'true';
  const circuitState: { cloudflareUnavailable?: boolean; cloudflareStatus?: number; cloudflareReason?: string } = {};
  let cloudflareCalls = 0;
  let groqCalls = 0;
  const adapters = {
    cloudflare: async () => {
      cloudflareCalls++;
      throw new CloudflareProviderError(429, 'Daily Neurons allocation reached');
    },
    groq: async <T = string>() => {
      groqCalls++;
      return { model: 'test-groq-model', result: 'groq-result' as T };
    },
    theta: async () => ({ model: 'test-theta-model', result: 'theta-result' }),
  };
  try {
    const first = await generateWithAiFallback({ systemInstruction: 'test', contents: 'repair' }, adapters, { circuitState });
    const second = await generateWithAiFallback({ systemInstruction: 'test', contents: 'repair' }, adapters, { circuitState });
    assert.equal(first.provider, 'groq');
    assert.equal(second.provider, 'groq');
    assert.equal(cloudflareCalls, 1);
    assert.equal(groqCalls, 2);
    assert.equal(circuitState.cloudflareUnavailable, true);
    assert.equal(circuitState.cloudflareStatus, 429);
  } finally {
    restoreProviders();
    if (oldAccount === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = oldAccount;
    if (oldToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = oldToken;
    if (oldModel === undefined) delete process.env.CLOUDFLARE_MODEL; else process.env.CLOUDFLARE_MODEL = oldModel;
    if (oldPreflight === undefined) delete process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE; else process.env.ASTROCADE_PROVIDER_PREFLIGHT_CLOUDFLARE = oldPreflight;
  }
});

test('Groq is skipped when its token budget cannot fit the prompt and Theta still runs', async () => {
  configureProviders();
  try {
    let groqCalls = 0;
    let thetaCalls = 0;
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'oversized prompt', maxTokens: 0 },
      {
        groq: async () => { groqCalls++; throw new Error('Groq must be skipped for an oversized prompt'); },
        theta: async () => { thetaCalls++; return { model: 'test-service-alias', result: 'theta-after-budget-skip' }; },
      }
    );
    assert.equal(result.provider, 'theta');
    assert.equal(groqCalls, 0);
    assert.equal(thetaCalls, 1);
  } finally { restoreProviders(); }
});

test('Groq quota exhaustion falls through to Theta', async () => {
  configureProviders();
  try {
    let thetaCalls = 0;
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        groq: async () => { throw new GroqProviderError(429, 'rate limit'); },
        theta: async () => { thetaCalls++; return { model: 'test-service-alias', result: 'ok' }; },
      }
    );
    assert.deepEqual(result, { provider: 'theta', model: 'test-service-alias', result: 'ok' });
    assert.equal(thetaCalls, 1);
  } finally { restoreProviders(); }
});

test('Groq payment/credit exhaustion falls through to Theta', async () => {
  configureProviders();
  try {
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        groq: async () => { throw new GroqProviderError(402, 'Payment required: insufficient credits'); },
        theta: async () => ({ model: 'test-service-alias', result: 'theta-result' }),
      }
    );
    assert.equal(result.provider, 'theta');
  } finally { restoreProviders(); }
});

test('Groq authentication failure does not prevent trying configured Theta', async () => {
  configureProviders();
  try {
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        groq: async () => { throw new GroqProviderError(401, 'invalid key'); },
        theta: async () => ({ model: 'test-service-alias', result: 'theta-result' }),
      }
    );
    assert.equal(result.provider, 'theta');
  } finally { restoreProviders(); }
});

test('all configured secondary providers failing preserves both errors', async () => {
  configureProviders();
  try {
    await assert.rejects(
      () => generateWithAiFallback(
        { systemInstruction: 'test', contents: 'test' },
        {
          groq: async () => { throw new GroqProviderError(429, 'Groq exhausted'); },
          theta: async () => { throw new ThetaProviderError(402, 'Theta credits exhausted'); },
        }
      ),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.match(error.message, /Groq exhausted/);
        assert.match(error.message, /Theta credits exhausted/);
        return true;
      }
    );
  } finally { restoreProviders(); }
});

test('Groq quota exhaustion opens a per-batch circuit while healthy Theta remains available', async () => {
  configureProviders();
  try {
    const circuitState: { groqUnavailable?: boolean; groqStatus?: number; groqReason?: string; thetaUnavailable?: boolean } = {};
    let groqCalls = 0;
    let thetaCalls = 0;
    const adapters = {
      groq: async () => { groqCalls++; throw new GroqProviderError(429, 'Daily token quota exhausted.'); },
      theta: async () => { thetaCalls++; return { model: 'test-service-alias', result: 'theta-ok' }; },
    };
    const request = { systemInstruction: 'test', contents: 'test' };
    const first = await generateWithAiFallback(request, adapters, { circuitState });
    const second = await generateWithAiFallback(request, adapters, { circuitState });
    assert.equal(first.provider, 'theta');
    assert.equal(second.provider, 'theta');
    assert.equal(groqCalls, 1, 'Groq must not be retried after a provider-wide quota response in the same batch.');
    assert.equal(thetaCalls, 2);
    assert.equal(circuitState.groqUnavailable, true);
    assert.equal(circuitState.groqStatus, 429);
  } finally { restoreProviders(); }
});

test('Theta service-not-found opens a per-batch circuit and prevents repeated fallback requests', async () => {
  configureProviders();
  try {
    const circuitState: { groqUnavailable?: boolean; groqStatus?: number; groqReason?: string; thetaUnavailable?: boolean; thetaStatus?: number; thetaReason?: string } = {};
    let groqCalls = 0;
    let thetaCalls = 0;
    const adapters = {
      groq: async () => { groqCalls++; throw new GroqProviderError(429, 'Daily token quota exhausted.'); },
      theta: async () => { thetaCalls++; throw new ThetaProviderError(404, 'On-demand API error (404): service not found'); },
    };
    const request = { systemInstruction: 'test', contents: 'test' };
    await assert.rejects(() => generateWithAiFallback(request, adapters, { circuitState }), AggregateError);
    assert.equal(circuitState.thetaUnavailable, true);
    assert.equal(circuitState.thetaStatus, 404);
    await assert.rejects(
      () => generateWithAiFallback(request, adapters, { circuitState }),
      /All configured secondary providers are deferred for this Direct Inventory batch/
    );
    assert.equal(groqCalls, 1);
    assert.equal(thetaCalls, 1);
  } finally { restoreProviders(); }
});

test('Theta is never called while fallback is disabled', async () => {
  configureProviders();
  process.env.THETA_ENABLE_FALLBACK = 'false';
  try {
    let thetaCalls = 0;
    await assert.rejects(
      () => generateWithAiFallback(
        { systemInstruction: 'test', contents: 'test' },
        {
          groq: async () => { throw new GroqProviderError(429, 'rate limit'); },
          theta: async () => { thetaCalls++; return { model: 'test', result: 'unexpected' }; },
        }
      ),
      (error: unknown) => error instanceof GroqProviderError && error.quotaLimited
    );
    assert.equal(thetaCalls, 0);
  } finally { restoreProviders(); }
});

test('provider errors classify payment-required and insufficient-credit responses as quota-limited', () => {
  assert.equal(new GroqProviderError(402, 'Payment required').quotaLimited, true);
  assert.equal(new ThetaProviderError(402, 'Insufficient credits').quotaLimited, true);
});

test('OrcaRouter is the final configured fallback after Groq and enabled Theta fail', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  const providerEvents: string[] = [];
  const originalInfo = console.info;
  console.info = ((...args: unknown[]) => { providerEvents.push(args.map(String).join(' ')); }) as typeof console.info;
  try {
    let orcaRouterCalls = 0;
    let groqCalls = 0;
    let thetaCalls = 0;
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        groq: async () => { groqCalls++; throw new GroqProviderError(429, 'rate limit'); },
        theta: async () => { thetaCalls++; throw new ThetaProviderError(402, 'Theta credits exhausted'); },
        orcarouter: async () => { orcaRouterCalls++; return { model: 'orcarouter/free', result: 'orcarouter-first-ok' }; },
      }
    );
    assert.deepEqual(result, { provider: 'orcarouter', model: 'orcarouter/free', result: 'orcarouter-first-ok' });
    assert.equal(orcaRouterCalls, 1);
    assert.equal(groqCalls, 1);
    assert.equal(thetaCalls, 1);
    assert.ok(providerEvents.some((event) => event.includes('"provider":"orcarouter"') && event.includes('"outcome":"started"')));
    assert.ok(providerEvents.some((event) => event.includes('"provider":"orcarouter"') && event.includes('"outcome":"succeeded"')));
  } finally {
    console.info = originalInfo;
    restoreProviders();
  }
});

test('Groq succeeds before the final OrcaRouter fallback is attempted', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  try {
    const order: string[] = [];
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        orcarouter: async () => { order.push('orcarouter'); throw new OrcaRouterProviderError(429, 'free quota exhausted'); },
        groq: async <T = string>() => { order.push('groq'); return { model: 'groq-test', result: 'groq-after-orcarouter' as T }; },
        theta: async () => { order.push('theta'); throw new Error('Theta must not run after Groq succeeds'); },
      }
    );
    assert.deepEqual(order, ['groq']);
    assert.equal(result.provider, 'groq');
  } finally { restoreProviders(); }
});

test('OrcaRouter is skipped when its API key is not configured', async () => {
  configureProviders();
  delete process.env.ORCAROUTER_API_KEY;
  try {
    let orcaRouterCalls = 0;
    await assert.rejects(
      () => generateWithAiFallback(
        { systemInstruction: 'test', contents: 'test' },
        {
          groq: async () => { throw new GroqProviderError(429, 'rate limit'); },
          theta: async () => { throw new ThetaProviderError(402, 'Theta credits exhausted'); },
          orcarouter: async () => { orcaRouterCalls++; return { model: 'test', result: 'unexpected' }; },
        }
      ),
      AggregateError
    );
    assert.equal(orcaRouterCalls, 0);
  } finally { restoreProviders(); }
});

test('OrcaRouter provider classifies free-tier rate limits as quota-limited', () => {
  assert.equal(new OrcaRouterProviderError(429, 'free model daily quota exceeded').quotaLimited, true);
  assert.equal(new OrcaRouterProviderError(429, 'free model daily quota exceeded').retryableRateLimit, false);
  assert.equal(new OrcaRouterProviderError(429, 'Per-model rate limit reached for model-a').retryableRateLimit, true);
  assert.equal(new OrcaRouterProviderError(402, 'Insufficient credits').retryableRateLimit, false);
});


test('OrcaRouter works as the only configured secondary provider', async () => {
  delete process.env.GROQ_API_KEY;
  process.env.THETA_ENABLE_FALLBACK = 'false';
  delete process.env.THETA_API_KEY;
  delete process.env.THETA_MODEL;
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  try {
    let groqCalls = 0;
    let thetaCalls = 0;
    const result = await generateWithAiFallback(
      { systemInstruction: 'test', contents: 'test' },
      {
        groq: async () => { groqCalls++; throw new Error('Groq must not be called'); },
        theta: async () => { thetaCalls++; throw new Error('Theta must not be called'); },
        orcarouter: async () => ({ model: 'orcarouter/free', result: 'orcarouter-only-ok' }),
      }
    );
    assert.deepEqual(result, { provider: 'orcarouter', model: 'orcarouter/free', result: 'orcarouter-only-ok' });
    assert.equal(groqCalls, 0);
    assert.equal(thetaCalls, 0);
  } finally { restoreProviders(); }
});


test('OrcaRouter rotates to the next configured account after an authentication failure', async () => {
  const previousKey = process.env.ORCAROUTER_API_KEY;
  const previousKey1 = process.env.ORCAROUTER_API_KEY1;
  const previousKey2 = process.env.ORCAROUTER_API_KEY2;
  const previousKey3 = process.env.ORCAROUTER_API_KEY3;
  process.env.ORCAROUTER_API_KEY = 'invalid-account-key';
  process.env.ORCAROUTER_API_KEY1 = 'healthy-account-key';
  delete process.env.ORCAROUTER_API_KEY2; delete process.env.ORCAROUTER_API_KEY3;
  const seenAuthorization: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get('Authorization') || '';
    if (url.endsWith('/models')) {
      seenAuthorization.push(authorization);
      return new Response(JSON.stringify({ data: [{ id: 'free/text-model-free', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } }] }), { status: 200 });
    }
    seenAuthorization.push(authorization);
    if (authorization === 'Bearer invalid-account-key') return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
    return new Response(JSON.stringify({ model: 'free/text-model-free', choices: [{ message: { content: 'rotation-ok' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({ systemInstruction: 'test', contents: 'test', fetchImpl: fakeFetch });
    assert.equal(result.result, 'rotation-ok');
    assert.ok(seenAuthorization.includes('Bearer invalid-account-key'));
    assert.ok(seenAuthorization.includes('Bearer healthy-account-key'));
  } finally {
    if (previousKey === undefined) delete process.env.ORCAROUTER_API_KEY; else process.env.ORCAROUTER_API_KEY = previousKey;
    if (previousKey1 === undefined) delete process.env.ORCAROUTER_API_KEY1; else process.env.ORCAROUTER_API_KEY1 = previousKey1;
    if (previousKey2 === undefined) delete process.env.ORCAROUTER_API_KEY2; else process.env.ORCAROUTER_API_KEY2 = previousKey2;
    if (previousKey3 === undefined) delete process.env.ORCAROUTER_API_KEY3; else process.env.ORCAROUTER_API_KEY3 = previousKey3;
  }
});
test('OrcaRouter adapter sends JSON mode and returns the selected model response', async () => {
  const sentBodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({
      model: 'openai/gpt-oss-20b-free',
      choices: [{ message: { content: '{"isGenuineBug":true}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  const result = await generateWithOrcaRouterFallback<string>({
    apiKey: 'test-orcarouter-key',
    model: 'openai/gpt-oss-20b-free',
    systemInstruction: 'Return valid JSON only.',
    contents: { parts: [{ text: 'Analyse confirmed QA evidence.' }] },
    jsonMode: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.model, 'openai/gpt-oss-20b-free');
  assert.equal(result.result, '{"isGenuineBug":true}');
  assert.deepEqual(sentBodies[0]?.response_format, { type: 'json_object' });
});

test('OrcaRouter adapter accepts text-block-array content returned by the live-tested API shape', async () => {
  const fakeFetch = (async () => new Response(JSON.stringify({
    model: 'liquid/lfm-3-1.7b-free',
    choices: [{ message: { content: [{ type: 'text', text: '{"canSafelyRepair":true}' }] } }],
  }), { status: 200 })) as typeof fetch;
  const result = await generateWithOrcaRouterFallback<string>({
    apiKey: 'test-orcarouter-key',
    systemInstruction: 'Return valid JSON only.',
    contents: 'Analyse confirmed QA evidence.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.result, '{"canSafelyRepair":true}');
});

test('OrcaRouter adapter extracts object-shaped text content returned by compatible gateways', async () => {
  const fakeFetch = (async () => new Response(JSON.stringify({
    model: 'orcarouter/free',
    choices: [{ message: { content: { type: 'text', text: '{"canSafelyRepair":false}' } } }],
  }), { status: 200 })) as typeof fetch;
  const result = await generateWithOrcaRouterFallback<string>({
    apiKey: 'test-orcarouter-key',
    systemInstruction: 'Return valid JSON only.',
    contents: 'Analyse confirmed QA evidence.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(result.result, '{"canSafelyRepair":false}');
});

test('OrcaRouter retries a reasoning-only primary model using the configured text-capable fallback', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (sentModels.length === 1) {
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ finish_reason: 'length', message: { content: null, reasoning: 'Internal reasoning only.' } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ finish_reason: 'stop', message: { content: '{"canSafelyRepair":true}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'nvidia/nemotron-3.5-lightning-free',
      systemInstruction: 'Return valid JSON only.',
      contents: 'Analyse confirmed QA evidence.',
      jsonMode: true,
      fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['nvidia/nemotron-3.5-lightning-free', 'orcarouter/free', 'z-ai/glm-5.3-free']),
    });
    assert.deepEqual(sentModels, [
      'nvidia/nemotron-3.5-lightning-free',
      'orcarouter/free',
    ]);
    assert.equal(result.model, 'orcarouter/free');
    assert.equal(result.result, '{"canSafelyRepair":true}');
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OrcaRouter retries a compatible fallback model when primary model rejects JSON response_format', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (sentModels.length === 1) {
      return new Response(JSON.stringify({
        error: { message: 'Model does not support response_format json_object.' },
      }), { status: 400 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: '{"canSafelyRepair":false}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'unsupported/json-mode-model-free',
      systemInstruction: 'Return valid JSON only.',
      contents: 'Connectivity regression test.',
      jsonMode: true,
      fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['unsupported/json-mode-model-free', 'orcarouter/free']),
    });
    assert.deepEqual(sentModels, [
      'unsupported/json-mode-model-free',
      'orcarouter/free',
    ]);
    assert.equal(result.model, 'orcarouter/free');
    assert.equal(result.result, '{"canSafelyRepair":false}');
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OrcaRouter stops immediately on payment/credit exhaustion without rotating models', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    return new Response(JSON.stringify({
      error: { message: 'Insufficient credits for this account.' },
    }), { status: 402 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      generateWithOrcaRouterFallback<string>({
        apiKey: 'test-orcarouter-key',
        model: 'paid/primary-route',
        systemInstruction: 'Return valid JSON only.',
        contents: 'Connectivity regression test.',
        jsonMode: true,
        fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['orcarouter/free']),
      }),
      (error: unknown) => error instanceof OrcaRouterProviderError && error.quotaLimited
    );
    assert.deepEqual(sentModels, ['orcarouter/free']);
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OrcaRouter stops on generic daily HTTP 429 without trying another model', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    return new Response(JSON.stringify({
      error: { message: 'Free daily quota exhausted for this account.' },
    }), { status: 429 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      generateWithOrcaRouterFallback<string>({
        apiKey: 'test-orcarouter-key',
        model: 'model-a-free',
        systemInstruction: 'Return valid JSON only.',
        contents: 'Connectivity regression test.',
        jsonMode: true,
        fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['model-a-free', 'orcarouter/free']),
      }),
      (error: unknown) => error instanceof OrcaRouterProviderError && error.quotaLimited && !error.retryableRateLimit
    );
    assert.deepEqual(sentModels, ['model-a-free']);
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OrcaRouter rotates to another free model after a generic provider 429', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (sentModels.length === 1) {
      return new Response(JSON.stringify({
        error: { message: 'Provider returned error' },
      }), { status: 429 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: '{"canSafelyRepair":false}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'model-a-free',
      systemInstruction: 'Return valid JSON only.',
      contents: 'Connectivity regression test.',
      jsonMode: true,
      fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['model-a-free', 'orcarouter/free']),
    });
    assert.deepEqual(sentModels, ['model-a-free', 'orcarouter/free']);
    assert.equal(result.model, 'orcarouter/free');
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OrcaRouter adapter refuses missing credentials without making a request', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls++;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  await assert.rejects(
    generateWithOrcaRouterFallback({ apiKey: '', systemInstruction: 'test', contents: 'test', fetchImpl: fakeFetch }),
    (error: unknown) => error instanceof OrcaRouterProviderError && error.authError
  );
  assert.equal(calls, 0);
});


test('Groq, Theta and OrcaRouter are attempted in the approved final-fallback order', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  try {
    const order: string[] = [];
    await assert.rejects(generateWithAiFallback({ systemInstruction: 'test', contents: 'test' }, {
      orcarouter: async () => { order.push('orcarouter'); throw new OrcaRouterProviderError(429, 'free quota exhausted'); },
      groq: async () => { order.push('groq'); throw new GroqProviderError(429, 'Groq quota exhausted'); },
      theta: async () => { order.push('theta'); throw new ThetaProviderError(402, 'Theta credits exhausted'); },
    }), AggregateError);
    assert.deepEqual(order, ['groq', 'theta', 'orcarouter']);
  } finally { restoreProviders(); }
});


test('OrcaRouter quota circuit prevents repeated calls across the same Direct Inventory batch', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  const previousInfo = console.info;
  const messages: string[] = [];
  let orcarouterCalls = 0;
  console.info = (...args: unknown[]) => { messages.push(args.map(String).join(' ')); };
  try {
    await assert.rejects(generateWithAiFallback({ systemInstruction: 'test', contents: 'test' }, {
      groq: async () => { throw new GroqProviderError(429, 'Groq quota exhausted'); },
      theta: async () => { throw new ThetaProviderError(402, 'Theta credits exhausted'); },
      orcarouter: async () => { orcarouterCalls++; throw new OrcaRouterProviderError(429, 'OrcaRouter quota exhausted'); },
    }, { skipCloudflare: true, circuitState: { orcarouterUnavailable: true, orcarouterStatus: 429, orcarouterReason: 'free quota exhausted' } }), AggregateError);
    assert.equal(orcarouterCalls, 0);
    assert.ok(messages.some(message => message.includes('"provider":"orcarouter"') && message.includes('"outcome":"skipped"') && message.includes('"errorType":"batch_provider_circuit_open"')));
  } finally {
    console.info = previousInfo;
    restoreProviders();
  }
});

test('malformed repair JSON from one backup triggers the next configured provider', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  try {
    const order: string[] = [];
    const result = await generateWithAiFallback({ systemInstruction: 'Return JSON', contents: 'repair' , validateResult: (raw) => {
      const parsed = JSON.parse(String(raw));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected JSON object');
      const payload = parsed as Record<string, unknown>;
      if (typeof payload.canSafelyRepair !== 'boolean' || typeof payload.rootCause !== 'string' ||
          typeof payload.summary !== 'string' || !Array.isArray(payload.patches) ||
          payload.patches.some((patch) => !patch || typeof patch !== 'object' ||
            typeof (patch as Record<string, unknown>).fileName !== 'string' ||
            typeof (patch as Record<string, unknown>).updatedContent !== 'string')) throw new Error('Expected repair schema');
    } }, {
      orcarouter: async () => { order.push('orcarouter'); return { model: 'or-good', result: '{"canSafelyRepair":false,"rootCause":"No safe patch","summary":"Manual review required","patches":[]}' }; },
      groq: async <T = string>() => { order.push('groq'); return { model: 'groq-bad', result: '[]' as T }; },
      theta: async () => { order.push('theta'); throw new ThetaProviderError(402, 'Theta credits exhausted'); },
    });
    assert.deepEqual(order, ['groq', 'theta', 'orcarouter']);
    assert.equal(result.provider, 'orcarouter');
  } finally { restoreProviders(); }
});


test('OrcaRouter falls through to the free-model router after pinned free routes are unavailable', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'orcarouter/free';
  const sentModels: string[] = [];
  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (sentModels.length === 1) {
      return new Response(JSON.stringify({ error: { message: 'Temporary upstream unavailable.' } }), { status: 502 });
    }
    if (sentModels.length === 2) {
      return new Response(JSON.stringify({ error: { message: 'Model not found for this route.' } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      model: 'z-ai/glm-5.3-free',
      choices: [{ finish_reason: 'stop', message: { content: '{"canSafelyRepair":false,"rootCause":"No safe patch","summary":"Reviewed","patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'nvidia/nemotron-3.5-lightning-free',
      systemInstruction: 'Return strict repair JSON.',
      contents: 'Analyse the confirmed QA failure.',
      jsonMode: true,
      fetchImpl: withOrcaRouterTextCatalog(fakeFetch, ['nvidia/nemotron-3.5-lightning-free', 'orcarouter/free', 'z-ai/glm-5.3-free']),
    });
    assert.deepEqual(sentModels, [
      'nvidia/nemotron-3.5-lightning-free',
      'orcarouter/free',
      'z-ai/glm-5.3-free',
    ]);
    assert.equal(result.model, 'z-ai/glm-5.3-free');
    assert.match(result.result, /"canSafelyRepair":false/);
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('provider preflight defaults to enabled outside workflow runs', () => {
  for (const provider of ['ORCAROUTER', 'GROQ', 'THETA'] as const) {
    delete process.env['ASTROCADE_PROVIDER_PREFLIGHT_' + provider];
    assert.equal(isProviderPreflightHealthy(provider), true);
  }
});

test('provider preflight disables providers that failed their live health probe', () => {
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER = 'false';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_GROQ = 'true';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_THETA = 'false';
  assert.equal(isProviderPreflightHealthy('ORCAROUTER'), false);
  assert.equal(isProviderPreflightHealthy('GROQ'), true);
  assert.equal(isProviderPreflightHealthy('THETA'), false);
  for (const provider of ['ORCAROUTER', 'GROQ', 'THETA'] as const) delete process.env['ASTROCADE_PROVIDER_PREFLIGHT_' + provider];
});

test('OrcaRouter skip diagnostics distinguish failed preflight from a missing API key', async () => {
  configureProviders();
  const previousPreflight = process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER;
  const previousInfo = console.info;
  const messages: string[] = [];
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER = 'false';
  console.info = (...args: unknown[]) => { messages.push(args.map(String).join(' ')); };
  try {
    await assert.rejects(generateWithAiFallback({ systemInstruction: 'test', contents: 'test' }, {
      groq: async () => { throw new GroqProviderError(429, 'Groq quota exhausted'); },
      theta: async () => { throw new ThetaProviderError(402, 'Theta credits exhausted'); },
    }), AggregateError);
    assert.ok(messages.some(message => message.includes('"provider":"orcarouter"') && message.includes('"outcome":"skipped"') && message.includes('"errorType":"provider_preflight_failed"')));
    assert.ok(!messages.some(message => message.includes('"provider":"orcarouter"') && message.includes('"errorType":"missing_api_key"')));
  } finally {
    console.info = previousInfo;
    if (previousPreflight === undefined) delete process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER;
    else process.env.ASTROCADE_PROVIDER_PREFLIGHT_ORCAROUTER = previousPreflight;
    restoreProviders();
  }
});

test('OrcaRouter never attempts paid models from configuration or the live catalogue', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'paid/fallback-route';
  const sentModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/models')) {
      return new Response(JSON.stringify({ data: [
        { id: 'paid/catalog-model', architecture: { modality: 'text->text' }, pricing: { prompt: '0.01', completion: '0.02' } },
        { id: 'unknown-price/model', architecture: { modality: 'text->text' }, pricing: { prompt: null, completion: null } },
        { id: 'free/catalog-model-free', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      ] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (body.model === 'orcarouter/free') {
      return new Response(JSON.stringify({ error: { message: 'Model not found' } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: '{"canSafelyRepair":false}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'paid/primary-route',
      systemInstruction: 'Return valid JSON only.',
      contents: 'Connectivity regression test.',
      jsonMode: true,
      fetchImpl: fakeFetch,
    });
    assert.deepEqual(sentModels, ['orcarouter/free', 'free/catalog-model-free']);
    assert.equal(result.model, 'free/catalog-model-free');
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});


test('Groq fallback rotates through configured keys after quota or authentication failures', async () => {
  const original = {
    key1: process.env.GROQ_API_KEY,
    key1a: process.env.GROQ_API_KEY1,
    key2: process.env.GROQ_API_KEY2,
    key3: process.env.GROQ_API_KEY3,
  };
  process.env.GROQ_API_KEY = 'primary-test-key';
  process.env.GROQ_API_KEY1 = 'secondary-test-key';
  process.env.GROQ_API_KEY2 = 'tertiary-test-key';
  process.env.GROQ_API_KEY3 = 'quaternary-test-key';
  const attempted: string[] = [];
  try {
    const result = await generateWithAiFallback<string>(
      { systemInstruction: 'Return JSON.', contents: 'Test rotation.' },
      {
        groq: async <T = string>(request: GroqFallbackRequest) => {
          attempted.push(String(request.apiKey));
          if (request.apiKey !== 'quaternary-test-key') throw new GroqProviderError(429, 'Rate limit reached');
          return { model: 'test-model', result: '{"ok":true}' as T };
        },
        theta: async () => { throw new Error('Theta should not be called'); },
        orcarouter: async () => { throw new Error('OrcaRouter should not be called'); },
      },
      { skipCloudflare: true, skipOrcaRouter: true },
    );
    assert.deepEqual(attempted, ['primary-test-key', 'secondary-test-key', 'tertiary-test-key', 'quaternary-test-key']);
    assert.equal(result.provider, 'groq');
    assert.equal(result.result, '{"ok":true}');
  } finally {
    if (original.key1 === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = original.key1;
    if (original.key1a === undefined) delete process.env.GROQ_API_KEY1; else process.env.GROQ_API_KEY1 = original.key1a;
    if (original.key2 === undefined) delete process.env.GROQ_API_KEY2; else process.env.GROQ_API_KEY2 = original.key2;
    if (original.key3 === undefined) delete process.env.GROQ_API_KEY3; else process.env.GROQ_API_KEY3 = original.key3;
  }
});


test('Groq rotates through all four keys after retryable model-level 400 failures', async () => {
  const original = {
    key1: process.env.GROQ_API_KEY,
    key1a: process.env.GROQ_API_KEY1,
    key2: process.env.GROQ_API_KEY2,
    key3: process.env.GROQ_API_KEY3,
  };
  process.env.GROQ_API_KEY = 'model-error-primary-key';
  process.env.GROQ_API_KEY1 = 'model-error-secondary-key';
  process.env.GROQ_API_KEY2 = 'model-error-tertiary-key';
  process.env.GROQ_API_KEY3 = 'model-error-quaternary-key';
  const attempted: string[] = [];
  try {
    const result = await generateWithAiFallback<string>(
      { systemInstruction: 'Return JSON.', contents: 'Test model-specific retry rotation.' },
      {
        groq: async <T = string>(request: GroqFallbackRequest) => {
          attempted.push(String(request.apiKey));
          if (request.apiKey !== 'model-error-quaternary-key') {
            throw new GroqProviderError(400, 'Model allam-2-7b failed_generation: unsupported model response format.');
          }
          return { model: 'test-model', result: '{"ok":true}' as T };
        },
        theta: async () => { throw new Error('Theta should not be called'); },
        orcarouter: async () => { throw new Error('OrcaRouter should not be called'); },
      },
      { skipCloudflare: true, skipOrcaRouter: true },
    );
    assert.deepEqual(attempted, [
      'model-error-primary-key',
      'model-error-secondary-key',
      'model-error-tertiary-key',
      'model-error-quaternary-key',
    ]);
    assert.equal(result.provider, 'groq');
    assert.equal(result.result, '{"ok":true}');
  } finally {
    if (original.key1 === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = original.key1;
    if (original.key1a === undefined) delete process.env.GROQ_API_KEY1; else process.env.GROQ_API_KEY1 = original.key1a;
    if (original.key2 === undefined) delete process.env.GROQ_API_KEY2; else process.env.GROQ_API_KEY2 = original.key2;
    if (original.key3 === undefined) delete process.env.GROQ_API_KEY3; else process.env.GROQ_API_KEY3 = original.key3;
  }
});

test('Groq rotates to the next configured key after a transient provider failure', async () => {
  const original = {
    key1: process.env.GROQ_API_KEY,
    key2: process.env.GROQ_API_KEY2,
    key3: process.env.GROQ_API_KEY3,
  };
  process.env.GROQ_API_KEY = 'transient-primary-test-key';
  process.env.GROQ_API_KEY2 = 'transient-secondary-test-key';
  process.env.GROQ_API_KEY3 = 'transient-tertiary-test-key';
  const attempted: string[] = [];
  try {
    const result = await generateWithAiFallback<string>(
      { systemInstruction: 'Return JSON.', contents: 'Test transient rotation.' },
      {
        groq: async <T = string>(request: GroqFallbackRequest) => {
          attempted.push(String(request.apiKey));
          if (request.apiKey === 'transient-primary-test-key') {
            throw new GroqProviderError(502, 'Temporary upstream unavailable.');
          }
          return { model: 'test-model', result: '{"ok":true}' as T };
        },
        theta: async () => { throw new Error('Theta should not be called'); },
        orcarouter: async () => { throw new Error('OrcaRouter should not be called'); },
      },
      { skipCloudflare: true, skipOrcaRouter: true },
    );
    assert.deepEqual(attempted, ['transient-primary-test-key', 'transient-secondary-test-key']);
    assert.equal(result.provider, 'groq');
    assert.equal(result.result, '{"ok":true}');
  } finally {
    if (original.key1 === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = original.key1;
    if (original.key2 === undefined) delete process.env.GROQ_API_KEY2; else process.env.GROQ_API_KEY2 = original.key2;
    if (original.key3 === undefined) delete process.env.GROQ_API_KEY3; else process.env.GROQ_API_KEY3 = original.key3;
  }
});


test('OrcaRouter excludes free models with missing or non-text modality metadata', async () => {
  const previousFallback = process.env.ORCAROUTER_FALLBACK_MODEL;
  process.env.ORCAROUTER_FALLBACK_MODEL = 'google/lyria-3-clip-preview';
  const sentModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/models')) {
      return new Response(JSON.stringify({ data: [
        { id: 'lyria/lyria-2-free', pricing: { prompt: '0', completion: '0' } },
        { id: 'google/lyria-3-clip-preview', architecture: { modality: 'text+audio->text' }, pricing: { prompt: '0', completion: '0' } },
        { id: 'audio/voice-model-free', architecture: { modality: 'text->audio' }, pricing: { prompt: '0', completion: '0' } },
        { id: 'unknown/modality-model-free', architecture: {}, pricing: { prompt: '0', completion: '0' } },
        { id: 'text/good-model-free', architecture: { modality: 'text->text' }, pricing: { prompt: '0', completion: '0' } },
      ] }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as { model: string };
    sentModels.push(body.model);
    if (body.model === 'orcarouter/free') {
      return new Response(JSON.stringify({ error: { message: 'Model not found' } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      model: body.model,
      choices: [{ message: { content: '{"canSafelyRepair":false}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithOrcaRouterFallback<string>({
      apiKey: 'test-orcarouter-key',
      model: 'google/lyria-3-clip-preview',
      systemInstruction: 'Return valid JSON only.',
      contents: 'Text-only repair request.',
      jsonMode: true,
      fetchImpl: fakeFetch,
    });
    assert.deepEqual(sentModels, ['orcarouter/free', 'text/good-model-free']);
    assert.equal(result.model, 'text/good-model-free');
  } finally {
    if (previousFallback === undefined) delete process.env.ORCAROUTER_FALLBACK_MODEL;
    else process.env.ORCAROUTER_FALLBACK_MODEL = previousFallback;
  }
});

test('OpenAI provider returns validated JSON and reports the actual model', async () => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const fakeFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.openai.com/v1/chat/completions');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-openai-key');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, 'gpt-4.1-mini');
    assert.equal(body.response_format.type, 'json_object');
    assert.equal(body.max_completion_tokens, 4096);
    return new Response(JSON.stringify({
      model: 'gpt-4.1-mini',
      choices: [{ message: { content: JSON.stringify({
        canSafelyRepair: true,
        rootCause: 'test bug',
        summary: 'test repair',
        patches: [{ fileName: 'game.js', updatedContent: 'const score = 1;' }]
      }) } }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await generateWithOpenAIFallback<string>({
      systemInstruction: 'Return strict JSON',
      contents: 'repair this',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        const value = JSON.parse(String(raw));
        assert.equal(value.canSafelyRepair, true);
        assert.equal(value.patches[0].fileName, 'game.js');
      }
    });
    assert.equal(result.model, 'gpt-4.1-mini');
    assert.equal(JSON.parse(result.result).summary, 'test repair');
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  }
});


test('OrcaRouter is not called when the explicit enabled flag is false', async () => {
  configureProviders();
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  process.env.ORCAROUTER_ENABLED = 'false';
  try {
    let orcarouterCalls = 0;
    await assert.rejects(
      () => generateWithAiFallback(
        { systemInstruction: 'test', contents: 'test' },
        {
          groq: async () => { throw new GroqProviderError(429, 'Groq quota exhausted'); },
          theta: async () => { throw new ThetaProviderError(402, 'Theta credits exhausted'); },
          orcarouter: async () => { orcarouterCalls++; return { model: 'unexpected', result: 'unexpected' }; },
        },
      ),
      AggregateError,
    );
    assert.equal(orcarouterCalls, 0);
  } finally {
    restoreProviders();
  }
});

test('Cohere joins the secondary fallback chain only when explicitly enabled and preflight healthy', async () => {
  const previous = {
    key: process.env.COHERE_API_KEY,
    enabled: process.env.COHERE_ENABLE_FALLBACK,
    model: process.env.COHERE_MODEL,
    preflight: process.env.ASTROCADE_PROVIDER_PREFLIGHT_COHERE,
    openaiEnabled: process.env.OPENAI_ENABLE_FALLBACK,
  };
  configureProviders();
  process.env.COHERE_API_KEY = 'test-cohere-key';
  process.env.COHERE_ENABLE_FALLBACK = 'true';
  process.env.COHERE_MODEL = 'command-a-03-2025';
  process.env.ASTROCADE_PROVIDER_PREFLIGHT_COHERE = 'true';
  process.env.OPENAI_ENABLE_FALLBACK = 'false';
  try {
    const result = await generateWithAiFallback(
      { systemInstruction: 'Return JSON.', contents: 'Generate JSON.', jsonMode: true },
      {
        cohere: async () => ({ model: 'command-a-03-2025', result: '{"canSafelyRepair":false}' }),
        groq: async () => { throw new Error('Groq should not run after Cohere succeeds.'); },
        theta: async () => { throw new Error('Theta should not run after Cohere succeeds.'); },
      }
    );
    assert.deepEqual(result, { provider: 'cohere', model: 'command-a-03-2025', result: '{"canSafelyRepair":false}' });
  } finally {
    restoreProviders();
    for (const [key, value] of Object.entries({
      COHERE_API_KEY: previous.key,
      COHERE_ENABLE_FALLBACK: previous.enabled,
      COHERE_MODEL: previous.model,
      ASTROCADE_PROVIDER_PREFLIGHT_COHERE: previous.preflight,
      OPENAI_ENABLE_FALLBACK: previous.openaiEnabled,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

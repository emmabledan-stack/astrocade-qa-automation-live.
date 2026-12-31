import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateWithGroqFallback,
  GroqProviderError,
} from './groqFallback.ts';

test('Groq fallback discovers an available model and sends a JSON-mode request', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'llama-3.1-8b-instant', active: true },
          { id: 'llama-3.3-70b-versatile', active: true },
        ],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"isGenuineBug":true}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return JSON only.',
    contents: { parts: [{ text: 'Check this confirmed mobile HUD overlap.' }] },
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(result.model, 'llama-3.3-70b-versatile');
  assert.equal(result.result, '{"isGenuineBug":true}');
  assert.equal(calls.length, 2);
  const sent = JSON.parse(String(calls[1].init?.body));
  assert.deepEqual(sent.response_format, { type: 'json_object' });
  assert.equal(sent.messages[1].content, 'Check this confirmed mobile HUD overlap.');
});


test('Groq retries another available model when the first model fails strict repair validation', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'llama-3.3-70b-versatile', active: true },
          { id: 'llama-3.1-8b-instant', active: true },
        ],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    attemptedModels.push(body.model);
    const content = body.model === 'llama-3.3-70b-versatile'
      ? 'not valid repair JSON'
      : '{"canSafelyRepair":true,"patches":[{"fileName":"index.html","updatedContent":"<html></html>"}]}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Repair the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
    validateResult: (raw) => {
      const parsed = JSON.parse(String(raw)) as { canSafelyRepair?: boolean };
      if (parsed.canSafelyRepair !== true) throw new Error('Repair schema validation failed');
    },
  });

  assert.deepEqual(attemptedModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  assert.equal(result.model, 'llama-3.1-8b-instant');
  assert.match(result.result, /canSafelyRepair/);
});

test('Groq model discovery excludes Orpheus audio models from text repair candidates', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'canopylabs/orpheus-v1-english', active: true },
          { id: 'canopylabs/orpheus-arabic-saudi', active: true },
          { id: 'llama-3.3-70b-versatile', active: true },
          { id: 'llama-3.1-8b-instant', active: true },
        ],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    attemptedModels.push(body.model);
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":false,"patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Inspect the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(result.model, 'llama-3.3-70b-versatile');
  assert.deepEqual(attemptedModels, ['llama-3.3-70b-versatile']);
  assert.ok(attemptedModels.every((model) => !/orpheus/i.test(model)));
});

test('Groq quota exhaustion is surfaced immediately without retrying', async () => {
  let calls = 0;
  const fakeFetch = (async (input: RequestInfo | URL) => {
    calls += 1;
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile', active: true }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: { message: 'Rate limit reached' } }), { status: 429 });
  }) as typeof fetch;

  await assert.rejects(
    () => generateWithGroqFallback({
      apiKey: 'test-key',
      systemInstruction: 'test',
      contents: 'test',
      fetchImpl: fakeFetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof GroqProviderError);
      assert.equal(error.quotaLimited, true);
      return true;
    }
  );
  assert.equal(calls, 2);
});

test('Groq rotates to static fallback models when the catalog lists only the exhausted model', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [{ id: 'openai/gpt-oss-120b', active: true }],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    attemptedModels.push(body.model);
    if (body.model === 'openai/gpt-oss-120b') {
      return new Response(JSON.stringify({
        error: { message: 'Rate limit reached for model openai/gpt-oss-120b in organization org-test on requests per day (RPD).' },
      }), { status: 429 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":false,"patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Inspect the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(attemptedModels, ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile']);
  assert.equal(result.model, 'llama-3.3-70b-versatile');
});

test('Groq retries another available model after an explicitly model-specific 429', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'llama-3.3-70b-versatile', active: true },
          { id: 'llama-3.1-8b-instant', active: true },
        ],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    attemptedModels.push(body.model);
    if (body.model === 'llama-3.3-70b-versatile') {
      return new Response(JSON.stringify({
        error: { message: 'Rate limit reached for model `llama-3.3-70b-versatile` in organization `org-test` on tokens per minute (TPM).' },
      }), { status: 429 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":false,"patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Inspect the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(attemptedModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  assert.equal(result.model, 'llama-3.1-8b-instant');
  const modelSpecific = new GroqProviderError(429, 'Per-model rate limit reached.');
  assert.equal(modelSpecific.modelSpecificRateLimit, true);
  assert.equal(modelSpecific.quotaLimited, false);
  const groqTpm = new GroqProviderError(429, 'Rate limit reached for model `llama-3.3-70b-versatile` on tokens per minute (TPM).');
  assert.equal(groqTpm.modelSpecificRateLimit, true);
  assert.equal(groqTpm.quotaLimited, false);
});

test('Groq retries another chat model after a model-specific 400 response', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'llama-3.3-70b-versatile', active: true },
          { id: 'llama-3.1-8b-instant', active: true },
        ],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    attemptedModels.push(body.model);
    if (body.model === 'llama-3.3-70b-versatile') {
      return new Response(JSON.stringify({
        error: { message: 'The model requires terms acceptance for this request.' },
      }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":false,"patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Inspect the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(attemptedModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  assert.equal(result.model, 'llama-3.1-8b-instant');
});

test('Groq fallback rejects missing credentials without making network requests', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  await assert.rejects(
    () => generateWithGroqFallback({
      apiKey: '',
      systemInstruction: 'test',
      contents: 'test',
      fetchImpl: fakeFetch,
    }),
    (error: unknown) => error instanceof GroqProviderError && error.authError
  );
  assert.equal(calls, 0);
});

test('Groq recognizes rate limits scoped to a named model as retryable rather than account-wide', () => {
  const error = new GroqProviderError(
    429,
    'Rate limit reached for model llama-3.3-70b-versatile on tokens per minute (TPM).'
  );
  assert.equal(error.modelSpecificRateLimit, true);
  assert.equal(error.quotaLimited, false);
});

test('Groq rotates models when one named model reaches its daily RPD quota', () => {
  const error = new GroqProviderError(
    429,
    'Rate limit reached for model openai/gpt-oss-120b in organization org-test service tier on requests per day (RPD): Limit 100, Used 100.'
  );
  assert.equal(error.modelSpecificRateLimit, true);
  assert.equal(error.quotaLimited, false);
});

test('Groq runtime recognizes multiline named-model RPD diagnostics', () => {
  const error = new GroqProviderError(429, 'Rate limit reached for model `openai/gpt-oss-120b`\n in organization org-test on requests  per day (RPD).');
  assert.equal(error.modelSpecificRateLimit, true);
  assert.equal(error.quotaLimited, false);
});

test('A generic billing help link does not override runtime named-model RPD classification', () => {
  const error = new GroqProviderError(429, 'Rate limit reached for model openai/gpt-oss-120b on requests per day (RPD). See https://console.groq.com/settings/billing for account information.');
  assert.equal(error.modelSpecificRateLimit, true);
  assert.equal(error.quotaLimited, false);
});

test('Groq account-wide quota overrides a named-model rate-limit phrase', () => {
  const error = new GroqProviderError(429, 'Rate limit reached for model openai/gpt-oss-120b; organization-wide daily quota exhausted.');
  assert.equal(error.modelSpecificRateLimit, false);
  assert.equal(error.quotaLimited, true);
});

test('Groq stops on an explicitly organization-wide daily quota', () => {
  const error = new GroqProviderError(
    429,
    'Organization-wide daily request quota exceeded for this API account.'
  );
  assert.equal(error.modelSpecificRateLimit, false);
  assert.equal(error.quotaLimited, true);
});


test('Groq key rotation classifies retryable model errors without rotating on malformed requests', () => {
  assert.equal(new GroqProviderError(400, 'Model allam-2-7b failed_generation: unsupported model response format.').retryableForKeyRotation, true);
  assert.equal(new GroqProviderError(400, 'Malformed JSON request body.').retryableForKeyRotation, false);
  assert.equal(new GroqProviderError(429, 'Rate limit reached for model openai/gpt-oss-120b.').retryableForKeyRotation, true);
  assert.equal(new GroqProviderError(401, 'Invalid API key.').retryableForKeyRotation, true);
});

test('Groq direct fallback includes the first alternate key and stops after success', async () => {
  const original = {
    one: process.env.GROQ_API_KEY,
    oneAlternate: process.env.GROQ_API_KEY1,
    two: process.env.GROQ_API_KEY2,
    three: process.env.GROQ_API_KEY3,
  };
  process.env.GROQ_API_KEY = 'first-test-key';
  process.env.GROQ_API_KEY1 = 'second-test-key';
  process.env.GROQ_API_KEY2 = 'third-test-key';
  process.env.GROQ_API_KEY3 = 'fourth-test-key';
  const seen: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    seen.push(auth);
    if (auth === 'Bearer first-test-key') {
      return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 });
    }
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile', active: true }] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":true,"patches":[{"fileName":"game.js","updatedContent":"const score = 1;"}]}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const result = await generateWithGroqFallback<string>({
      systemInstruction: 'Return strict repair JSON.',
      contents: 'Repair the confirmed issue.',
      jsonMode: true,
      fetchImpl: fakeFetch,
      validateResult: (raw) => {
        if (!String(raw).includes('"canSafelyRepair":true')) throw new Error('invalid repair response');
      },
    });
    assert.equal(result.model, 'llama-3.3-70b-versatile');
    assert.ok(seen.includes('Bearer first-test-key'));
    assert.ok(seen.includes('Bearer second-test-key'));
    assert.ok(!seen.includes('Bearer third-test-key'));
    assert.ok(!seen.includes('Bearer fourth-test-key'));
  } finally {
    if (original.one === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = original.one;
    if (original.oneAlternate === undefined) delete process.env.GROQ_API_KEY1; else process.env.GROQ_API_KEY1 = original.oneAlternate;
    if (original.two === undefined) delete process.env.GROQ_API_KEY2; else process.env.GROQ_API_KEY2 = original.two;
    if (original.three === undefined) delete process.env.GROQ_API_KEY3; else process.env.GROQ_API_KEY3 = original.three;
  }
});


test('Groq retries another chat model when a request exceeds one model context limit', async () => {
  const attemptedModels: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({
        data: [
          { id: 'llama-3.3-70b-versatile', active: true },
          { id: 'llama-3.1-8b-instant', active: true },
        ],
      }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body)) as { model: string };
    attemptedModels.push(body.model);
    if (body.model === 'llama-3.3-70b-versatile') {
      return new Response(JSON.stringify({
        error: { message: 'Please reduce the length of the messages or completion.' },
      }), { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":false,"patches":[]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  const result = await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Inspect the confirmed source defect.',
    jsonMode: true,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(attemptedModels, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']);
  assert.equal(result.model, 'llama-3.1-8b-instant');
});


test('Groq caps requested output tokens at the conservative 512-token preflight limit', async () => {
  let sentBody: Record<string, unknown> | undefined;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'qwen/qwen3.8-27b', active: true }] }), { status: 200 });
    }
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"canSafelyRepair":true,"patches":[{"fileName":"game.js","updatedContent":"const score = 1;"}]}' } }],
    }), { status: 200 });
  }) as typeof fetch;

  await generateWithGroqFallback<string>({
    apiKey: 'test-key',
    model: 'qwen/qwen3.8-27b',
    systemInstruction: 'Return strict repair JSON only.',
    contents: 'Repair this small confirmed gameplay defect.',
    jsonMode: true,
    maxTokens: 7400,
    fetchImpl: fakeFetch,
  });

  assert.equal(sentBody?.max_tokens, 512);
});

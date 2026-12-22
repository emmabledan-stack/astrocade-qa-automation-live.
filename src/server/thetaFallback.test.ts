import assert from 'node:assert/strict';
import test from 'node:test';
import { buildThetaInferArguments, classifyThetaErrorStatus, generateWithThetaFallback, ThetaProviderError } from './thetaFallback.ts';

test('Theta service-not-found errors are classified as 404 instead of generic 502', () => {
  const status = classifyThetaErrorStatus('On-demand API error (404): service not found');
  assert.equal(status, 404);
  assert.equal(new ThetaProviderError(status, 'service not found').status, 404);
});

test('Theta quota and authentication failures retain their distinct status classes', () => {
  assert.equal(classifyThetaErrorStatus('429 rate limit exceeded'), 429);
  assert.equal(classifyThetaErrorStatus('402 insufficient credits'), 402);
  assert.equal(classifyThetaErrorStatus('401 invalid API key'), 401);
  assert.equal(classifyThetaErrorStatus('403 forbidden'), 403);
});

test('Theta quota errors are marked as quota-limited', () => {
  const error = new ThetaProviderError(429, 'Rate limit reached');
  assert.equal(error.quotaLimited, true);
  assert.equal(error.authError, false);
});

test('Theta authentication errors are marked as auth errors', () => {
  const error = new ThetaProviderError(401, 'Invalid API key');
  assert.equal(error.authError, true);
  assert.equal(error.quotaLimited, false);
});

test('Theta refuses to call the service without an API key', async () => {
  await assert.rejects(
    generateWithThetaFallback({ apiKey: '', model: 'llama-3-1-8b', systemInstruction: 'test', contents: 'test' }),
    (error: unknown) => error instanceof ThetaProviderError && error.status === 401
  );
});

test('Theta refuses to call the service without an explicit model alias', async () => {
  await assert.rejects(
    generateWithThetaFallback({ apiKey: 'test-key-not-used', model: '', systemInstruction: 'test', contents: 'test' }),
    (error: unknown) => error instanceof ThetaProviderError && error.status === 400
  );
});

test('Theta stays disabled until explicit opt-in is enabled', async () => {
  const previous = process.env.THETA_ENABLE_FALLBACK;
  process.env.THETA_ENABLE_FALLBACK = 'false';
  try {
    await assert.rejects(
      generateWithThetaFallback({ apiKey: 'test-key-not-used', model: 'llama-3-1-8b', systemInstruction: 'test', contents: 'test' }),
      (error: unknown) => error instanceof ThetaProviderError && error.status === 403
    );
  } finally {
    if (previous === undefined) delete process.env.THETA_ENABLE_FALLBACK;
    else process.env.THETA_ENABLE_FALLBACK = previous;
  }
});

test('Theta infer payload follows the documented schema and omits implicit reasoning_effort', () => {
  const request = {
    apiKey: 'not-used-by-payload-builder',
    model: 'llama-3-1-8b',
    systemInstruction: 'Return JSON only.',
    contents: 'Repair the confirmed issue.',
    maxTokens: 512,
  };
  const args = buildThetaInferArguments(request, 'llama-3-1-8b');
  assert.equal(args.service, 'llama-3-1-8b');
  assert.equal(args.wait, 60);
  assert.deepEqual(args.input, {
    messages: [
      { role: 'system', content: 'Return JSON only.' },
      { role: 'user', content: 'Repair the confirmed issue.' },
    ],
    max_tokens: 512,
    temperature: 0,
  });
  assert.equal('reasoning_effort' in args.input, false);
});

test('Theta includes reasoning_effort only when a caller explicitly requests it', () => {
  const args = buildThetaInferArguments({
    model: 'llama-3-1-8b',
    systemInstruction: 'Return JSON only.',
    contents: 'test',
    reasoningEffort: 'low',
  }, 'llama-3-1-8b');
  assert.equal(args.input.reasoning_effort, 'low');
});

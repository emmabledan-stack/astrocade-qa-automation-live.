import test from 'node:test';
import assert from 'node:assert/strict';
import { CohereProviderError, generateWithCohereFallback } from './cohereFallback.ts';

test('Cohere sends v2 chat messages and extracts text-block responses', async () => {
  let sentUrl = '';
  let sentBody = {};
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sentUrl = String(input);
    sentBody = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      model: 'command-a-03-2025',
      message: { content: [{ type: 'text', text: '{"canSafelyRepair":false}' }] },
    }), { status: 200 });
  }) as typeof fetch;
  const result = await generateWithCohereFallback<string>({
    apiKey: 'test-key',
    model: 'command-a-03-2025',
    systemInstruction: 'Return JSON only.',
    contents: 'Generate a JSON response.',
    jsonMode: true,
    fetchImpl,
    validateResult: (value) => { JSON.parse(String(value)); },
  });
  assert.equal(sentUrl, 'https://api.cohere.com/v2/chat');
  assert.deepEqual((sentBody as any).response_format, { type: 'json_object' });
  assert.equal(result.result, '{"canSafelyRepair":false}');
});

test('Cohere classifies auth and trial quota failures without leaking credentials', () => {
  assert.equal(new CohereProviderError(401, 'invalid key').authError, true);
  assert.equal(new CohereProviderError(429, 'monthly quota exceeded').quotaLimited, true);
  assert.ok(!new CohereProviderError(401, 'Bearer private-value rejected').message.includes('private-value'));
});

test('Cohere fails closed when the API key is missing', async () => {
  await assert.rejects(
    generateWithCohereFallback({ systemInstruction: 'test', contents: 'test', fetchImpl: (async () => { throw new Error('must not fetch'); }) as typeof fetch }),
    (error: unknown) => error instanceof CohereProviderError && error.status === 401
  );
});

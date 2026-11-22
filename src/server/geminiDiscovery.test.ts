import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterAndRankGeminiModels,
  GeminiModelRegistry,
  isCompatibleGeminiContentModel,
  modelSupportsCapability,
  type RawGeminiModelEntry,
} from './geminiDiscovery.ts';

const MIXED_PROJECT_MODELS: RawGeminiModelEntry[] = [
  {
    name: 'models/gemini-embedding-001',
    displayName: 'Embedding 001',
    supportedActions: ['embedContent'],
  },
  {
    name: 'models/gemini-1.5-flash',
    displayName: 'Gemini 1.5 Flash',
    description: 'Deprecated legacy model.',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-2.0-flash',
    displayName: 'Gemini 2.0 Flash',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-3.8-flash-tts',
    displayName: 'Gemini 3.8 Flash TTS',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-3.1-flash-lite-image',
    displayName: 'Gemini Flash Image',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-3.8-live',
    displayName: 'Gemini Live',
    supportedActions: ['bidiGenerateContent'],
  },
  {
    name: 'models/gemma-3-27b-it',
    displayName: 'Gemma 3',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    supportedActions: ['generateContent', 'countTokens'],
    inputTokenLimit: 1000000,
    outputTokenLimit: 65536,
  },
  {
    name: 'models/gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite',
    supportedActions: ['generateContent'],
  },
  {
    name: 'models/gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    supportedActions: ['generateContent', 'countTokens'],
    thinking: true,
  },
  {
    name: 'models/gemini-2.5-text-only-custom',
    displayName: 'Custom Text Only',
    description: 'Text-only reasoning model without image support.',
    supportedActions: ['generateContent'],
  },
];

test('filters out embedding, deprecated, TTS, image, live, and non-Gemini models while ranking compatible models', () => {
  assert.equal(
    isCompatibleGeminiContentModel({ name: 'models/gemini-embedding-001', supportedActions: ['embedContent'] }),
    false
  );
  assert.equal(
    isCompatibleGeminiContentModel({ name: 'models/gemini-1.5-flash', supportedActions: ['generateContent'] }),
    false
  );
  assert.equal(
    isCompatibleGeminiContentModel({ name: 'models/gemini-2.0-flash', supportedActions: ['generateContent'] }),
    false
  );

  const { compatible, excludedCount } = filterAndRankGeminiModels(MIXED_PROJECT_MODELS);
  const ids = compatible.map((m) => m.id);

  assert.equal(excludedCount, 7);
  assert.deepEqual(ids, [
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-2.5-text-only-custom',
  ]);
  assert.equal(compatible[0].supportsThinkingLevel, true);
  assert.equal(compatible[1].supportsThinkingLevel, false);
  assert.equal(compatible[3].supportsVision, false);
  assert.equal(modelSupportsCapability(compatible[3], 'multimodal_vision'), false);
  assert.equal(modelSupportsCapability(compatible[3], 'text_json'), true);
});

test('caches model discovery within TTL, refreshes when expired or forced, and rotates around cooled-down models', async () => {
  let nowEpoch = 1_000_000;
  let listCalls = 0;

  const registry = new GeminiModelRegistry({
    getApiKey: () => 'fake-test-key',
    cacheTtlMs: 60_000,
    cooldownMs: 30_000,
    minRefreshIntervalMs: 5_000,
    now: () => nowEpoch,
    listModels: async () => {
      listCalls += 1;
      return [
        { name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] },
        { name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] },
      ];
    },
  });

  // First discovery hits listModels once
  const d1 = await registry.discoverModels();
  assert.equal(d1.success, true);
  assert.equal(d1.fromCache, false);
  assert.equal(listCalls, 1);
  assert.equal(d1.compatibleModels.length, 2);

  // Within TTL uses cache without extra API calls
  nowEpoch += 10_000;
  const d2 = await registry.discoverModels();
  assert.equal(d2.fromCache, true);
  assert.equal(listCalls, 1);

  // Marking primary failed puts it on cooldown and promotes secondary candidate
  registry.markModelFailed('gemini-4-hydrogen', '503 unavailable');
  const candidatesWhileCooled = registry
    .getOrderedCandidatesForTask('text_json')
    .map((m) => m.id);
  assert.deepEqual(candidatesWhileCooled, ['gemini-2.5-flash', 'gemini-4-hydrogen']);

  // After TTL expires, next discovery refreshes cleanly from API
  nowEpoch += 65_000;
  const d3 = await registry.discoverModels();
  assert.equal(d3.fromCache, false);
  assert.equal(listCalls, 2);

  // Cooldown has expired after 65s (> 30s)
  const restored = registry.getOrderedCandidatesForTask('text_json').map((m) => m.id);
  assert.deepEqual(restored, ['gemini-4-hydrogen', 'gemini-2.5-flash']);
});

test('handles empty or failed model discovery safely without assuming hardcoded models exist', async () => {
  const emptyRegistry = new GeminiModelRegistry({
    getApiKey: () => 'fake-test-key',
    listModels: async () => [
      { name: 'models/gemini-embedding-2', supportedActions: ['embedContent'] },
    ],
  });

  const emptyResult = await emptyRegistry.discoverModels();
  assert.equal(emptyResult.success, false);
  assert.equal(emptyResult.compatibleModels.length, 0);
  assert.equal(emptyRegistry.getStatusSnapshot().primaryModel, null);
  assert.equal(emptyRegistry.getOrderedCandidatesForTask('text_json').length, 0);
});

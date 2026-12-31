import test from 'node:test';
import { classifyGeminiError, GeminiFailoverExhaustedError } from './geminiRetry.ts';

import assert from 'node:assert/strict';
import { combineGeminiAndSecondaryProviderErrors, getJavaScriptSyntaxDiagnostic, getRepairFallbackMaxTokens, getCompactRepairMaxTokens, getCloudflareRepairMaxTokens, getCloudflareRepairContextWindowTokens, getCloudflareRepairMaxOutputTokens, getRepairProvider, hasActionableRepairPatch, REPAIR_FALLBACK_MAX_OUTPUT_TOKENS, REPAIR_FALLBACK_TPM_BUDGET, REPAIR_CLOUDFLARE_CONTEXT_WINDOW_TOKENS, REPAIR_PROVIDER_ORDER, REPAIR_SOURCE_CONTEXT_MAX_CHARS, REPAIR_ORCAROUTER_TIMEOUT_MS, REPAIR_CLOUDFLARE_TIMEOUT_MS, REPAIR_GEMINI_TIMEOUT_MS, REPAIR_GEMINI_MAX_MODELS, REPAIR_SECONDARY_PROVIDER_TIMEOUT_MS, REPAIR_OVERSIZED_INVALID_JSON_CHARS, findOversizedMalformedJsonFile, selectCompleteRepairSourceFiles, validateJavaScriptSyntax, formatFirecrawlResearchContext, buildFirecrawlRepairQuery, fetchFirecrawlRepairContext, hasConfiguredRepairProviderKey, generateTargetedPrivateDraftRepair } from './repairService';
import { buildCompactRepairContext } from './compactRepairFallback';
import { hasConfiguredCloudflareAccountTokenPair } from './cloudflareFallback';
import { createDeterministicCanvasHudRepair } from './repairService';


test('failed secondary-provider cascade preserves the exact Gemini quota attempts', () => {
  const genericQuota = new Error(
    'RESOURCE_EXHAUSTED: You exceeded your current quota, please check your plan and billing details.'
  );
  const classified = classifyGeminiError(genericQuota);
  assert.equal(classified.category, 'quota_rate_limit');
  assert.equal(classified.tryFallbackModel, true);

  const geminiError = new GeminiFailoverExhaustedError(
    'Gemini model fallback exhausted. gemini-4-hydrogen#1 quota_rate_limit: RESOURCE_EXHAUSTED: You exceeded your current quota.',
    [{
      model: 'gemini-4-hydrogen',
      attempt: 1,
      ok: false,
      category: 'quota_rate_limit',
      status: 429,
      message: genericQuota.message,
    }],
    classified
  );
  const groqError = new Error('Groq prompt exceeds the configured token budget.');
  const thetaError = new Error('Theta preflight failed with HTTP 429 insufficient balance.');
  const secondaryError = new AggregateError([groqError, thetaError], 'No secondary provider completed the repair.');
  const combined = combineGeminiAndSecondaryProviderErrors(geminiError, secondaryError);

  assert.ok(combined.errors.includes(geminiError));
  assert.ok(combined.errors.includes(groqError));
  assert.ok(combined.errors.includes(thetaError));
  assert.match(combined.message, /RESOURCE_EXHAUSTED: You exceeded your current quota/);
  assert.match(combined.message, /No secondary provider completed the repair/);
  assert.equal(classifyGeminiError(combined.errors[0]).category, 'quota_rate_limit');
});

test('AI repair providers use bounded fast-fail time budgets before cascading', () => {
  assert.equal(REPAIR_ORCAROUTER_TIMEOUT_MS, 120_000);
  assert.equal(REPAIR_CLOUDFLARE_TIMEOUT_MS, 120_000);
  assert.equal(REPAIR_GEMINI_TIMEOUT_MS, 20_000);
  assert.equal(REPAIR_GEMINI_MAX_MODELS, 2);
  assert.equal(REPAIR_SECONDARY_PROVIDER_TIMEOUT_MS, 20_000);
});

test('repair fallback key detection recognizes all numbered Groq and OrcaRouter slots', () => {
  assert.equal(hasConfiguredRepairProviderKey('GROQ_API_KEY', { GROQ_API_KEY3: 'configured' }), true);
  assert.equal(hasConfiguredRepairProviderKey('ORCAROUTER_API_KEY', { ORCAROUTER_API_KEY2: 'configured' }), true);
  assert.equal(hasConfiguredRepairProviderKey('GROQ_API_KEY', { GROQ_API_KEY1: '  ', GROQ_API_KEY2: '' }), false);
  assert.equal(hasConfiguredRepairProviderKey('ORCAROUTER_API_KEY', {}), false);
});

test('Cloudflare readiness requires a matching account ID for every token slot', () => {
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_ACCOUNT_ID1: 'account-1', CLOUDFLARE_API_TOKEN1: 'configured' }), true);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_ACCOUNT_ID2: 'account-2', CLOUDFLARE_API_TOKEN2: 'configured' }), true);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_ACCOUNT_ID: 'base-account', CLOUDFLARE_API_TOKEN: 'base-token' }), true);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_ACCOUNT_ID: 'base-account', CLOUDFLARE_API_TOKEN1: 'unpaired-token' }), false);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_API_TOKEN1: 'configured' }), false);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({ CLOUDFLARE_ACCOUNT_ID1: 'account-1' }), false);
  assert.equal(hasConfiguredCloudflareAccountTokenPair({}), false);
});

test('Cloudflare repair responses are attributed to Cloudflare Workers AI', () => {
  assert.equal(getRepairProvider('cloudflare:@cf/zai-org/glm-4.7-flash'), 'cloudflare');
});

test('repair provider order is Cloudflare primary, then Gemini, Cohere, Groq, Theta and OrcaRouter last', () => {
  assert.deepEqual(REPAIR_PROVIDER_ORDER, ['cloudflare', 'gemini', 'cohere', 'groq', 'theta', 'orcarouter']);
});

test('Firecrawl cannot be attributed as a repair provider', () => {
  assert.throws(() => getRepairProvider('firecrawl:spark-2'), /auxiliary research service, not an AI repair provider/);
});

test('non-actionable Gemini JSON is treated as a failed provider result so the fallback chain can continue', () => {
  assert.equal(hasActionableRepairPatch({ canSafelyRepair: false, patches: [] }), false);
  assert.equal(hasActionableRepairPatch({ canSafelyRepair: true, patches: [] }), false);
  assert.equal(hasActionableRepairPatch({ canSafelyRepair: true, patches: [{ fileName: 'game.js', updatedContent: 'startGame()' }] }), true);
});

test('accepts valid JavaScript and ESM imports/exports', () => {
  assert.equal(validateJavaScriptSyntax('game.js', 'function startGame() { return true; }'), true);
  assert.equal(
    validateJavaScriptSyntax('module.mjs', "import { score } from './score.js'; export const start = () => score;"),
    true
  );
});

test('rejects malformed ESM even when source contains import or export keywords', () => {
  assert.equal(
    validateJavaScriptSyntax('broken.mjs', "import { value as } from './module.js'; export const broken = ;"),
    false
  );
  assert.equal(
    validateJavaScriptSyntax('broken.js', "export const game = ; // import helper"),
    false
  );
});

test('rejects malformed classic JavaScript', () => {
  assert.equal(validateJavaScriptSyntax('game.js', 'function startGame( {'), false);
});

test('validates executable inline HTML scripts but ignores data and external scripts', () => {
  assert.equal(validateJavaScriptSyntax('index.html', '<html><script>function start() { return true; }</script></html>'), true);
  assert.equal(validateJavaScriptSyntax('index.html', '<script>function broken( {</script>'), false);
  assert.equal(validateJavaScriptSyntax('index.html', '<script type="application/json">{"ok":true}</script><script src="game.js"></script>'), true);
  assert.equal(validateJavaScriptSyntax('index.html', '<script data-src="lazy.js">function broken( {</script>'), false);
  assert.equal(validateJavaScriptSyntax('index.html', '<script SRC="external.js"></script>'), true);
  assert.equal(validateJavaScriptSyntax('readme.txt', 'not JavaScript'), true);
});


test('compact repair context pins single-file game_code.html ahead of metadata', () => {
  const context = buildCompactRepairContext({
    'README.md': '# Fixture\\n' + 'notes '.repeat(100),
    'asset_map.json': JSON.stringify({ assets: Array.from({ length: 50 }, (_, i) => ({ id: 'asset_' + i })) }),
    'game_config.json': JSON.stringify({ title: 'Fixture', settings: Array.from({ length: 20 }, (_, i) => i) }),
    'game_code.html': '<canvas id="game"></canvas>\\n' + Array.from({ length: 80 }, (_, i) => 'function frame' + i + '(){ drawScene(); }').join('\\n'),
  }, 'ReferenceError: drawScene is not defined in game_code.html', 8_500, 2);
  assert.ok(context.includedFiles.includes('game_code.html'));
  assert.ok(context.prompt.includes('function frame'));
  assert.ok(context.prompt.length < 12_000);
  assert.ok(context.includedFiles.length <= 2);
});

test('compact repair completion budget reserves TPM headroom for source-anchor prompts', () => {
  assert.equal(getCompactRepairMaxTokens('short compact prompt'), 1_024);
  assert.equal(getCompactRepairMaxTokens('x'.repeat(18_000)), 888);
  assert.ok(getCompactRepairMaxTokens('x'.repeat(21_000)) < 1_024);
  assert.equal(getCompactRepairMaxTokens('x'.repeat(24_000)), 0);
});

test('repair fallback completion budget leaves room under the Groq TPM ceiling', () => {
  for (const prompt of ['short prompt', 'x'.repeat(6_000), 'x'.repeat(18_000)]) {
    const maxTokens = getRepairFallbackMaxTokens(prompt);
    const estimatedInputTokens = Math.ceil(prompt.length / 3.6);
    assert.ok(maxTokens <= 6_000);
    assert.ok(maxTokens >= 512);
    assert.ok(estimatedInputTokens + maxTokens <= REPAIR_FALLBACK_TPM_BUDGET);
  }
  assert.equal(getRepairFallbackMaxTokens('x'.repeat(30_000)), 0);
});

test('Cloudflare repair budgets use GLM-4.7-Flash context and bounded completion limits', () => {
  assert.equal(REPAIR_CLOUDFLARE_CONTEXT_WINDOW_TOKENS, 24_000);
  assert.equal(getCloudflareRepairContextWindowTokens('@cf/zai-org/glm-4.7-flash'), 131_072);
  assert.equal(getCloudflareRepairContextWindowTokens('unknown-model'), 24_000);
  assert.equal(getCloudflareRepairMaxOutputTokens('@cf/zai-org/glm-4.7-flash'), 48_000);
  assert.equal(getCloudflareRepairMaxOutputTokens('unknown-model'), REPAIR_FALLBACK_MAX_OUTPUT_TOKENS);

  const smallPrompt = 'p'.repeat(6_000);
  const smallSource = 's'.repeat(6_000);
  const defaultTokens = getCloudflareRepairMaxTokens(smallPrompt, smallSource, 24_000, 6_000);
  assert.ok(defaultTokens >= 512);
  assert.ok(Math.ceil(smallPrompt.length / 3.6) + defaultTokens + 512 <= 24_000);

  // A full 150k-character bundle needs more than the old 6k completion cap,
  // but fits the documented 131,072-token GLM-4.7-Flash context and 48k output cap.
  const largePrompt = 'p'.repeat(150_000);
  const largeSource = 's'.repeat(150_000);
  assert.equal(getCloudflareRepairMaxTokens(largePrompt, largeSource, 24_000, 6_000), 0);
  const glmTokens = getCloudflareRepairMaxTokens(largePrompt, largeSource, 131_072, 48_000);
  assert.ok(glmTokens >= 512);
  assert.ok(Math.ceil(largePrompt.length / 3.6) + glmTokens + 512 <= 131_072);

  // Even the larger model budget fails closed when prompt + complete patch cannot fit.
  assert.equal(getCloudflareRepairMaxTokens('p'.repeat(400_000), largeSource, 131_072, 48_000), 0);
  assert.equal(getRepairFallbackMaxTokens('p'.repeat(18_000), 40_000), 0);
});

test('repair reports attribute the actual model provider', () => {
  assert.equal(getRepairProvider('groq:llama-3.3-70b-versatile'), 'groq');
  assert.equal(getRepairProvider('theta:GLM-5.3-Flash'), 'theta');
  assert.equal(getRepairProvider('gemini-2.5-flash'), 'gemini');
});

test('syntax diagnostics include the actual parser message and source position', () => {
  const diagnostic = getJavaScriptSyntaxDiagnostic('broken.js', 'const answer = ;');
  assert.ok(diagnostic);
  assert.match(diagnostic, /Expected expression|Unexpected/);
  assert.match(diagnostic, /line 1, column/);
});

test('valid JavaScript has no syntax diagnostic', () => {
  assert.equal(getJavaScriptSyntaxDiagnostic('game.js', 'const answer = 42;'), null);
});


test('large malformed JSON imports are held for manual review before any AI provider call', () => {
  assert.equal(REPAIR_OVERSIZED_INVALID_JSON_CHARS, 50_000);
  const malformed = '<!doctype html><html><head><title>Poki</title></head><body>' + 'x'.repeat(55_000);
  assert.deepEqual(findOversizedMalformedJsonFile({ 'game_config.json': malformed }), {
    name: 'game_config.json',
    size: malformed.length,
  });
  const validLargeJson = JSON.stringify({ data: 'x'.repeat(55_000) });
  assert.equal(findOversizedMalformedJsonFile({ 'game_config.json': validLargeJson }), null);
  assert.equal(findOversizedMalformedJsonFile({ 'game_config.json': '{not json}' }), null);
});

test('repair context includes complete medium-sized game entrypoints without truncation', () => {
  const gameJs = 'x'.repeat(11_156);
  const selected = selectCompleteRepairSourceFiles({
    'README.md': 'r'.repeat(394),
    'asset_map.json': '{}',
    'game.js': gameJs,
    'game_config.json': '{"persistent_storage_config":{"leaderboard":{"sort_ascending":false}}}',
    'index.html': '<canvas id="game"></canvas>'.padEnd(389, ' '),
  });
  assert.equal(REPAIR_SOURCE_CONTEXT_MAX_CHARS, 150_000);
  assert.equal(selected.included.find(([name]) => name === 'game.js')?.[1], gameJs);
  assert.equal(selected.excluded.length, 0);
});

test('repair context accepts complete core entrypoints larger than the former 13k limit', () => {
  const files = {
    'game.js': 'g'.repeat(15_000),
    'index.html': 'h'.repeat(15_000),
    'helpers/input.js': 'function move() {}',
  };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.deepEqual(selected.included.map(([name]) => name), ['game.js', 'index.html', 'helpers/input.js']);
  assert.equal(selected.included[0]?.[1].length, 15_000);
  assert.equal(selected.included[1]?.[1].length, 15_000);
});

test('repair context includes the large complete Astrocade HTML bundles seen in inventory reports', () => {
  const files = {
    'README.md': 'r'.repeat(86),
    'asset_map.json': 'a'.repeat(9_716),
    'game.js': 'g'.repeat(148),
    'game_config.json': 'c'.repeat(19_217),
    'index.html': 'h'.repeat(62_299),
  };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.equal(selected.included.find(([name]) => name === 'index.html')?.[1].length, 62_299);
  assert.equal(selected.excluded.length, 0);
});

test('repair context includes the largest complete Astrocade bundle from the failed inventory batch', () => {
  const files = {
    'README.md': 'r'.repeat(86),
    'asset_map.json': 'a'.repeat(14_881),
    'game.js': 'g'.repeat(148),
    'game_config.json': 'c'.repeat(3_514),
    'index.html': 'h'.repeat(108_521),
  };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.equal(selected.included.find(([name]) => name === 'index.html')?.[1].length, 108_521);
  assert.equal(selected.included.find(([name]) => name === 'asset_map.json')?.[1].length, 14_881);
  assert.equal(selected.excluded.length, 0);
});

test('repair context never silently omits an oversized main game.js and sends helper files instead', () => {
  const oversized = 'x'.repeat(REPAIR_SOURCE_CONTEXT_MAX_CHARS + 1);
  const files = { 'game.js': oversized, 'index.html': '<canvas></canvas>', 'helpers/input.js': 'function move() {}' };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.deepEqual(selected.included, []);
  assert.deepEqual(selected.excluded, ['game.js', 'index.html', 'helpers/input.js']);
});

test('repair context prioritises index.html before helper JavaScript when it is the game entrypoint', () => {
  const files: Record<string, string> = {
    'helpers/input.js': 'function move() {}',
    'helpers/audio.js': 'function playSound() {}',
    'index.html': '<canvas id="game"></canvas><script>function start(){}</script>',
    'README.md': 'Game notes',
  };
  const selected = selectCompleteRepairSourceFiles(files, 13_000, 2);
  assert.deepEqual(selected.included.map(([name]) => name), ['index.html', 'helpers/input.js']);
  assert.ok(selected.excluded.includes('helpers/audio.js'));
});

test('repair context never silently omits an oversized index.html and sends helpers instead', () => {
  const oversized = 'x'.repeat(REPAIR_SOURCE_CONTEXT_MAX_CHARS + 1);
  const files = { 'index.html': oversized, 'helpers/input.js': 'function move() {}' };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.deepEqual(selected.included, []);
  assert.deepEqual(selected.excluded, ['index.html', 'helpers/input.js']);
});

test('repair context skips rather than omitting either core entrypoint when their combined source exceeds budget', () => {
  const files = {
    'game.js': 'g'.repeat(80_000),
    'index.html': 'h'.repeat(80_000),
    'helpers/input.js': 'function move() {}',
  };
  const selected = selectCompleteRepairSourceFiles(files);
  assert.deepEqual(selected.included, []);
  assert.deepEqual(selected.excluded, ['game.js', 'index.html', 'helpers/input.js']);
});

test('nested game.js entrypoint stays ahead of companion files in complete repair context', () => {
  const gameJs = 'x'.repeat(11_156);
  const selected = selectCompleteRepairSourceFiles({
    'README.md': 'r'.repeat(394),
    'src/game.js': gameJs,
    'index.html': '<canvas id="game"></canvas>'.padEnd(389, ' '),
    'helpers/controls.js': 'function move() {}',
  });
  assert.equal(selected.included[0]?.[0], 'src/game.js');
  assert.equal(selected.included[0]?.[1], gameJs);
  assert.equal(selected.excluded.length, 0);
});



test('Firecrawl repair context uses only successful public HTTPS references and labels them untrusted', () => {
  const context = formatFirecrawlResearchContext({
    success: true,
    results: [
      { title: 'Canvas debugging', url: 'https://webkit.org/blog/8452/canvas-debugging/', description: 'Inspect drawing operations and rendering.' },
      { title: 'Unsafe HTTP result', url: 'http://example.com/unsafe', description: 'Must be ignored.' },
      { title: 'Unsafe URL scheme', url: 'javascript:alert(1)', description: 'Must be ignored.' },
      { title: 'Second safe reference', url: 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events', description: 'Pointer input guidance.' },
    ],
  });

  assert.match(context, /untrusted background only/i);
  assert.match(context, /https:\/\/webkit\.org/);
  assert.match(context, /https:\/\/developer\.mozilla\.org/);
  assert.doesNotMatch(context, /http:\/\/example\.com/);
  assert.doesNotMatch(context, /javascript:alert/);
  assert.equal((context.match(/^- /gm) || []).length, 2);
  assert.equal(formatFirecrawlResearchContext({ success: false, results: [{ title: 'No', url: 'https://example.com' }] }), '');
});

test('Firecrawl builds defect-specific searches without game names, IDs, source, or raw logs', () => {
  const query = buildFirecrawlRepairQuery(['broken_controls', 'runtime_error', 'unknown-private-detail']);
  assert.match(query, /keyboard input.*JavaScript runtime exceptions|JavaScript runtime exceptions.*keyboard input/);
  assert.match(query, /Official technical documentation/);
  assert.doesNotMatch(query, /unknown-private-detail|Astrocade game title|private game ID/i);
});

test('Firecrawl targeted repair research fails over keys and returns only public HTTPS references', async () => {
  const oldKeys = ['FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2'].map((name) => process.env[name]);
  process.env.FIRECRAWL_API_KEY = 'test-key-one';
  process.env.FIRECRAWL_API_KEY1 = 'test-key-two';
  delete process.env.FIRECRAWL_API_KEY2;
  const calls: string[] = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('Authorization') || '';
    calls.push(authorization);
    if (authorization === 'Bearer test-key-one') {
      return new Response(JSON.stringify({ success: false, error: 'rate limited' }), { status: 429 });
    }
    return new Response(JSON.stringify({
      success: true,
      data: { web: [{ title: 'Pointer events guide', url: 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events', description: 'Use pointer events for touch and mouse.' }] },
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const context = await fetchFirecrawlRepairContext(['input', 'controls'], mockFetch);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls, ['Bearer test-key-one', 'Bearer test-key-two']);
    assert.match(context, /Pointer events guide/);
    assert.match(context, /untrusted background only/);
    assert.doesNotMatch(context, /test-key-one|test-key-two/);
  } finally {
    ['FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2'].forEach((name, index) => {
      if (oldKeys[index] === undefined) delete process.env[name];
      else process.env[name] = oldKeys[index];
    });
  }
});


test('Firecrawl fallback research targets provider recovery without exposing game-specific data', () => {
  const query = buildFirecrawlRepairQuery(['runtime_error', 'broken_controls'], 'provider_fallback');
  assert.match(query, /structured JSON output and schema compatibility/);
  assert.match(query, /HTTP 422/);
  assert.match(query, /HTTP 5xx\/503/);
  assert.match(query, /bounded retries/);
  assert.match(query, /Do not search for game source, game titles, IDs, credentials/);
  assert.doesNotMatch(query, /runtime_error|broken_controls/);
});

test('Firecrawl defect research remains category-scoped by default', () => {
  const query = buildFirecrawlRepairQuery(['broken_controls']);
  assert.match(query, /keyboard input, pointer events, touch controls/);
  assert.doesNotMatch(query, /HTTP 422/);
});

test('Direct Inventory disables external AI repairs and leaves unsupported source unchanged', async () => {
  const game = {
    id: 'private-draft-ai-disabled-fixture',
    title: 'AI Disabled Fixture',
    publishedStatus: 'unpublished',
    draftStatus: 'has draft',
    playCount: 0,
    isPrivateDraft: true,
    rawMetadata: { visibility: 'private', unpublished_edits: true, published: false },
  };
  const filesMap = { 'game.js': 'function update(){ const speed = baseSpeed * 1.1; }' };
  const result = await generateTargetedPrivateDraftRepair({
    game,
    filesMap,
    bugs: [{
      id: 'unsupported-feature-defect',
      severity: 'major',
      category: 'feature_failure',
      message: 'Movement speed is incorrect.',
      evidence: 'Observed movement speed differs from expected.',
    }],
    consoleErrors: [],
    pageErrors: [],
    aiProvidersEnabled: false,
  });
  assert.equal(result.canSafelyRepair, false);
  assert.equal(result.method, 'none');
  assert.match(result.summary, /External AI-provider repairs are disabled/i);
  assert.match(result.reasonIfSkipped ?? '', /AI-provider calls are disabled/i);
  assert.deepEqual(result.patchedFilesMap, filesMap);
  assert.deepEqual(result.patchedFileRecords, []);
});

test('offline deterministic HUD fallback only changes exact score display patterns with matching overlap evidence', () => {
  const files = {
    'game.js': "function drawHud(){ text('SCORE '+score, 20, 20); text('LEVEL '+level, 20, 50); }",
    'helpers/score.js': 'function calculateScore(value){ return value * 1.25; }',
  };
  const bugs = [{
    id: 'hud-score-overlap',
    severity: 'minor' as const,
    category: 'feature_failure' as const,
    message: 'Canvas HUD score and level labels overlap.',
    evidence: 'Observed SCORE 12.345 adjacent to LEVEL 4; fractional score text overlaps the level label.',
  }];
  const repair = createDeterministicCanvasHudRepair(files, bugs);
  assert.ok(repair);
  assert.equal(repair.method, 'deterministic');
  assert.match(repair.patchedFilesMap['game.js'] ?? '', /text\('SCORE '\+Math\.round\(score\),/);
  assert.equal(repair.patchedFilesMap['helpers/score.js'], files['helpers/score.js']);
  assert.equal(repair.patchedFileRecords.length, 1);
});

test('offline deterministic HUD fallback fails closed when diagnostics do not prove an exact supported defect', () => {
  const files = { 'game.js': "function drawHud(){ text('SCORE '+points, 20, 20); }" };
  const unsupported = createDeterministicCanvasHudRepair(files, [{
    id: 'generic-overlap',
    severity: 'major',
    category: 'feature_failure',
    message: 'Some interface elements overlap.',
    evidence: 'A visual overlap was reported but no canvas HUD score/level evidence was captured.',
  }]);
  assert.equal(unsupported, null);
  const noMatchingSource = createDeterministicCanvasHudRepair(files, [{
    id: 'score-level-overlap',
    severity: 'minor',
    category: 'feature_failure',
    message: 'Canvas score and level overlap.',
    evidence: 'Canvas HUD shows SCORE 12.345 next to LEVEL 4.',
  }]);
  assert.equal(noMatchingSource, null);
});


test('private-draft repair pipeline applies the offline deterministic rule before any provider is needed', async () => {
  const game = {
    id: 'private-draft-fixture',
    title: 'HUD Fixture',
    publishedStatus: 'unpublished',
    draftStatus: 'has draft',
    playCount: 0,
    isPrivateDraft: true,
    rawMetadata: { visibility: 'private', unpublished_edits: true, published: false },
  };
  const filesMap = {
    'game.js': "function drawHud(){ text('SCORE '+score, 20, 20); text('LEVEL '+level, 20, 50); }",
  };
  const result = await generateTargetedPrivateDraftRepair({
    game,
    filesMap,
    bugs: [{
      id: 'hud-score-overlap',
      severity: 'minor',
      category: 'feature_failure',
      message: 'Canvas HUD score and level labels overlap.',
      evidence: 'Observed SCORE 12.345 adjacent to LEVEL 4; fractional score text overlaps the level label.',
    }],
    consoleErrors: [],
    pageErrors: [],
  });
  assert.equal(result.canSafelyRepair, true);
  assert.equal(result.method, 'deterministic');
  assert.match(result.patchedFilesMap['game.js'] ?? '', /Math\.round\(score\)/);
});


test('offline deterministic HUD fallback makes only the exact confirmed terminal overlay opaque', () => {
  const source = "function drawTerminal(x){ x.fillStyle='#000b';x.fillRect(60,450,600,370); }";
  const files = {
    'game.js': source,
    'helpers/rooms.js': 'const roomName = "Radio Room";',
  };
  const repair = createDeterministicCanvasHudRepair(files, [{
    id: 'terminal-room-label-occlusion',
    severity: 'minor',
    category: 'feature_failure',
    message: 'Canvas HUD terminal overlay collides with the radio room label.',
    evidence: 'The greenhouse Save the Station modal leaves the Radio Room label occluded behind its translucent overlay.',
  }]);
  assert.ok(repair);
  assert.equal(repair.method, 'deterministic');
  assert.ok((repair.patchedFilesMap['game.js'] ?? '').includes("x.fillStyle='#071321';x.fillRect(60,450,600,370);"));
  assert.equal(repair.patchedFilesMap['helpers/rooms.js'], files['helpers/rooms.js']);
  assert.equal(repair.patchedFileRecords.length, 1);
});

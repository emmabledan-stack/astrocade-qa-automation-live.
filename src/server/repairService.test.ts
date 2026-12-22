import test from 'node:test';
import { classifyGeminiError, GeminiFailoverExhaustedError } from './geminiRetry.ts';

import assert from 'node:assert/strict';
import { combineGeminiAndSecondaryProviderErrors, getJavaScriptSyntaxDiagnostic, getRepairFallbackMaxTokens, getCloudflareRepairMaxTokens, getCloudflareRepairContextWindowTokens, getCloudflareRepairMaxOutputTokens, getRepairProvider, hasActionableRepairPatch, REPAIR_FALLBACK_MAX_OUTPUT_TOKENS, REPAIR_FALLBACK_TPM_BUDGET, REPAIR_CLOUDFLARE_CONTEXT_WINDOW_TOKENS, REPAIR_PROVIDER_ORDER, REPAIR_SOURCE_CONTEXT_MAX_CHARS, REPAIR_OPENROUTER_TIMEOUT_MS, REPAIR_CLOUDFLARE_TIMEOUT_MS, REPAIR_GEMINI_TIMEOUT_MS, REPAIR_GEMINI_MAX_MODELS, REPAIR_SECONDARY_PROVIDER_TIMEOUT_MS, REPAIR_OVERSIZED_INVALID_JSON_CHARS, findOversizedMalformedJsonFile, selectCompleteRepairSourceFiles, validateJavaScriptSyntax, formatFirecrawlResearchContext, buildFirecrawlRepairQuery, fetchFirecrawlRepairContext, buildFirecrawlRepairPrompt, fetchFirecrawlRepairProposal, REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS } from './repairService';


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
  assert.equal(REPAIR_OPENROUTER_TIMEOUT_MS, 120_000);
  assert.equal(REPAIR_CLOUDFLARE_TIMEOUT_MS, 120_000);
  assert.equal(REPAIR_GEMINI_TIMEOUT_MS, 20_000);
  assert.equal(REPAIR_GEMINI_MAX_MODELS, 2);
  assert.equal(REPAIR_SECONDARY_PROVIDER_TIMEOUT_MS, 20_000);
});

test('Cloudflare repair responses are attributed to Cloudflare Workers AI', () => {
  assert.equal(getRepairProvider('cloudflare:@cf/zai-org/glm-4.7-flash'), 'cloudflare');
});

test('repair provider order is Cloudflare primary, then Gemini, Groq, Theta and OpenRouter last', () => {
  assert.deepEqual(REPAIR_PROVIDER_ORDER, ['cloudflare', 'gemini', 'groq', 'theta', 'openrouter', 'firecrawl']);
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

test('Firecrawl repair prompt includes only complete files and fails closed when source cannot fit', () => {
  const prompt = buildFirecrawlRepairPrompt('Confirmed keyboard handler throws.', {
    'game.js': 'function startGame(){ return true; }',
    'helpers/input.js': 'function bindInput(){ window.addEventListener("keydown", onKey); }',
  });
  assert.ok(prompt);
  assert.deepEqual(prompt.allowedFiles, ['game.js', 'helpers/input.js']);
  assert.match(prompt.prompt, /COMPLETE SOURCE FILE: game.js/);
  assert.match(prompt.prompt, /COMPLETE SOURCE FILE: helpers\/input.js/);
  const longDiagnostics = buildFirecrawlRepairPrompt('x'.repeat(9_000), {
    'index.html': '<canvas></canvas>',
  }, 'Public Firecrawl references that should be omitted if they do not fit.');
  assert.ok(longDiagnostics, 'verbose diagnostics must not crowd out a complete core file');
  assert.deepEqual(longDiagnostics.allowedFiles, ['index.html']);
  assert.ok(longDiagnostics.prompt.length <= REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS);
  assert.match(longDiagnostics.prompt, /COMPLETE SOURCE FILE: index.html/);
  const oversizedCoreWithSmallMarkup = buildFirecrawlRepairPrompt('confirmed canvas defect', {
    'game.js': 'x'.repeat(10_402),
    'index.html': '<canvas id="game"></canvas>',
  }, 'Very long research context '.repeat(500));
  assert.ok(oversizedCoreWithSmallMarkup, 'an oversized game.js must not block another complete source file');
  assert.deepEqual(oversizedCoreWithSmallMarkup.allowedFiles, ['index.html']);
  assert.ok(oversizedCoreWithSmallMarkup.prompt.includes('<canvas id="game"></canvas>'));
  assert.doesNotMatch(oversizedCoreWithSmallMarkup.prompt, /Very long research context/);
  const largeButFittingCore = 'const game = ' + 'x'.repeat(8_700) + ';';
  const compacted = buildFirecrawlRepairPrompt('confirmed defect '.repeat(500), {
    'game.js': largeButFittingCore,
    'index.html': '<canvas></canvas>',
  }, 'research '.repeat(500));
  assert.ok(compacted, 'verbose diagnostics and research must not crowd out a complete game.js that fits');
  assert.deepEqual(compacted.allowedFiles, ['game.js', 'index.html']);
  assert.ok(compacted.prompt.length <= REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS);
  assert.ok(compacted.prompt.includes(largeButFittingCore), 'the complete source must be preserved');
  assert.ok(compacted.prompt.includes('<canvas></canvas>'), 'include additional complete source files whenever they fit');
  assert.doesNotMatch(compacted.prompt, /research research/);
  assert.equal(buildFirecrawlRepairPrompt('confirmed defect', {
    'game.js': 'x'.repeat(REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS),
  }), null, 'an oversized complete file must still fail closed rather than be truncated');
  assert.equal(REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS, 9_900);
});

test('Firecrawl Agent is attempted as a bounded repair provider and validates the completed structured result', async () => {
  const oldKeys = ['FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2'].map((name) => process.env[name]);
  process.env.FIRECRAWL_API_KEY = 'agent-test-key';
  delete process.env.FIRECRAWL_API_KEY1;
  delete process.env.FIRECRAWL_API_KEY2;
  const calls: string[] = [];
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    if (String(url) === 'https://api.firecrawl.dev/v2/agent') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'spark-2');
      assert.equal(body.maxCredits, 20);
      assert.equal(body.prompt, 'diagnose and repair');
      return new Response(JSON.stringify({ success: true, id: 'agent-job-1' }), { status: 200 });
    }
    return new Response(JSON.stringify({
      success: true,
      status: 'completed',
      data: {
        canSafelyRepair: true,
        rootCause: 'A handler is missing.',
        summary: 'Restored the missing handler.',
        patches: [{ fileName: 'game.js', updatedContent: 'function startGame(){ return true; }' }],
      },
    }), { status: 200 });
  }) as typeof fetch;
  const circuit: { firecrawlAttempted?: boolean; firecrawlUnavailable?: boolean } = {};
  try {
    const result = await fetchFirecrawlRepairProposal(
      'diagnose and repair',
      (raw) => {
        const parsed = JSON.parse(raw);
        assert.equal(parsed.canSafelyRepair, true);
        assert.equal(parsed.patches.length, 1);
      },
      circuit,
      mockFetch,
      async () => undefined
    );
    assert.equal(result?.model, 'spark-2');
    assert.equal(circuit.firecrawlAttempted, true);
    assert.deepEqual(calls, [
      'https://api.firecrawl.dev/v2/agent',
      'https://api.firecrawl.dev/v2/agent/agent-job-1',
    ]);
  } finally {
    ['FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2'].forEach((name, index) => {
      if (oldKeys[index] === undefined) delete process.env[name];
      else process.env[name] = oldKeys[index];
    });
  }
});

test('Firecrawl Agent does not send oversized prompts or retry an agent already used in the batch', async () => {
  const oldKey = process.env.FIRECRAWL_API_KEY;
  process.env.FIRECRAWL_API_KEY = 'agent-test-key';
  let calls = 0;
  const mockFetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    assert.equal(await fetchFirecrawlRepairProposal('x'.repeat(REPAIR_FIRECRAWL_AGENT_MAX_PROMPT_CHARS + 1), () => undefined, {}, mockFetch), null);
    const circuit = { firecrawlAttempted: true };
    assert.equal(await fetchFirecrawlRepairProposal('small prompt', () => undefined, circuit, mockFetch), null);
    assert.equal(calls, 0);
  } finally {
    if (oldKey === undefined) delete process.env.FIRECRAWL_API_KEY;
    else process.env.FIRECRAWL_API_KEY = oldKey;
  }
});

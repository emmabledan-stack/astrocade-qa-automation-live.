import test from 'node:test';
import assert from 'node:assert/strict';
import { claimOpenRouterPrimaryRepairAttempt, createOpenRouterRepairProbeState, getOpenRouterPrimarySkipReason, getJavaScriptSyntaxDiagnostic, getOpenRouterPrimaryMaxTokens, getRepairFallbackMaxTokens, getRepairProvider, REPAIR_FALLBACK_MAX_OUTPUT_TOKENS, REPAIR_FALLBACK_TPM_BUDGET, REPAIR_SOURCE_CONTEXT_MAX_CHARS, REPAIR_OPENROUTER_TIMEOUT_MS, REPAIR_CLOUDFLARE_TIMEOUT_MS, REPAIR_GEMINI_TIMEOUT_MS, REPAIR_GEMINI_MAX_MODELS, REPAIR_SECONDARY_PROVIDER_TIMEOUT_MS, selectCompleteRepairSourceFiles, validateJavaScriptSyntax } from './repairService';


test('OpenRouter primary skip reason distinguishes preflight failure, missing key, and batch quota circuit', () => {
  const state = createOpenRouterRepairProbeState();
  assert.equal(getOpenRouterPrimarySkipReason(state, false, true), 'provider_preflight_failed_or_disabled');
  assert.equal(getOpenRouterPrimarySkipReason(state, true, false), 'missing_api_key');
  state.quotaLimited = true;
  state.failureStatus = 429;
  assert.equal(getOpenRouterPrimarySkipReason(state, true, true), 'run_quota_circuit_open');
  state.quotaLimited = false;
  assert.equal(getOpenRouterPrimarySkipReason(state, true, true), null);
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

test('OpenRouter primary repair is enabled for every eligible repair when configured', () => {
  const state = { used: false };
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, false, true), false);
  assert.equal(state.used, false);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, false), false);
  assert.equal(state.used, false);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  assert.equal(state.used, true);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  assert.equal(state.used, true);
});

test('OpenRouter primary eligibility is independent of the Groq fallback token budget on every repair', () => {
  const oversizedPrompt = 'x'.repeat(REPAIR_FALLBACK_TPM_BUDGET * 4);
  assert.equal(getRepairFallbackMaxTokens(oversizedPrompt), 0);
  assert.equal(getOpenRouterPrimaryMaxTokens(), REPAIR_FALLBACK_MAX_OUTPUT_TOKENS);
  assert.ok(getOpenRouterPrimaryMaxTokens() >= 512);

  // The same worker may repair many games. A zero Groq budget must not
  // suppress OpenRouter, including after an earlier game's primary attempt.
  const state = { used: false };
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  assert.equal(state.used, true);
});

test('OpenRouter quota/rate-limit opens a per-batch circuit and skips later primary attempts', () => {
  const state = createOpenRouterRepairProbeState();
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  state.quotaLimited = true;
  state.failureStatus = 429;
  state.failureReason = 'OpenRouter free-route rate limit reached.';
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), false);
  assert.equal(state.failureStatus, 429);
  assert.match(state.failureReason ?? '', /rate limit/i);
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


test('repair context includes complete medium-sized game entrypoints without truncation', () => {
  const gameJs = 'x'.repeat(11_156);
  const selected = selectCompleteRepairSourceFiles({
    'README.md': 'r'.repeat(394),
    'asset_map.json': '{}',
    'game.js': gameJs,
    'game_config.json': '{"persistent_storage_config":{"leaderboard":{"sort_ascending":false}}}',
    'index.html': '<canvas id="game"></canvas>'.padEnd(389, ' '),
  });
  assert.equal(REPAIR_SOURCE_CONTEXT_MAX_CHARS, 13_000);
  assert.equal(selected.included.find(([name]) => name === 'game.js')?.[1], gameJs);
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
    'game.js': 'g'.repeat(7_000),
    'index.html': 'h'.repeat(7_000),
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

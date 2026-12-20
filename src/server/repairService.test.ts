import test from 'node:test';
import assert from 'node:assert/strict';
import { claimOpenRouterPrimaryRepairAttempt, getJavaScriptSyntaxDiagnostic, getRepairFallbackMaxTokens, getRepairProvider, REPAIR_FALLBACK_TPM_BUDGET, REPAIR_SOURCE_CONTEXT_MAX_CHARS, selectCompleteRepairSourceFiles, validateJavaScriptSyntax } from './repairService';

test('OpenRouter primary repair probe is attempted once only when explicitly enabled and configured', () => {
  const state = { used: false };
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, false, true), false);
  assert.equal(state.used, false);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, false), false);
  assert.equal(state.used, false);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), true);
  assert.equal(state.used, true);
  assert.equal(claimOpenRouterPrimaryRepairAttempt(state, true, true), false);
  assert.equal(state.used, true);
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

test('complete inline index.html is included when game.js is only a comment placeholder', () => {
  const selected = selectCompleteRepairSourceFiles({
    'game.js': '// placeholder only\n/* no executable code */',
    'index.html': '<script>function startGame() { return true; }</script>',
    'style.css': 'body { margin: 0; }',
  });
  assert.ok(selected.included.some(([name]) => name === 'index.html'));
});

test('repair context refuses helper-only patches when an inline index.html entrypoint is oversized', () => {
  const oversizedHtml = '<script>function startGame() { return true; }</script>' + ' '.repeat(REPAIR_SOURCE_CONTEXT_MAX_CHARS);
  const selected = selectCompleteRepairSourceFiles({
    'game.js': '// placeholder only\n/* no executable code */',
    'index.html': oversizedHtml,
    'style.css': 'body { margin: 0; }',
  });
  assert.deepEqual(selected.included, []);
  assert.ok(selected.excluded.includes('index.html'));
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

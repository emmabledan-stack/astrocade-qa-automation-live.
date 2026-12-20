import test from 'node:test';
import assert from 'node:assert/strict';
import { getJavaScriptSyntaxDiagnostic, getRepairFallbackMaxTokens, getRepairProvider, REPAIR_FALLBACK_TPM_BUDGET, validateJavaScriptSyntax } from './repairService';
import { selectCompleteRepairSourceFiles } from './repairService';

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


test('repair context prioritises the game entrypoint when helper modules exceed the file-count budget', () => {
  const files = {
    'helpers/one.js': 'const one = 1;',
    'helpers/two.js': 'const two = 2;',
    'helpers/three.js': 'const three = 3;',
    'helpers/four.js': 'const four = 4;',
    'helpers/five.js': 'const five = 5;',
    'helpers/six.js': 'const six = 6;',
    'helpers/seven.js': 'const seven = 7;',
    'helpers/eight.js': 'const eight = 8;',
    'game.js': 'function updateScore(){ score += 1; }',
  };
  const selected = selectCompleteRepairSourceFiles(files, 9000, 8);
  assert.equal(selected.included.some(([name]) => name === 'game.js'), true);
  assert.equal(selected.included[0]?.[0], 'game.js');
  assert.equal(selected.excluded.includes('helpers/eight.js'), true);
});

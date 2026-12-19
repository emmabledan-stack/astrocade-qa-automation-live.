import test from 'node:test';
import assert from 'node:assert/strict';
import { getJavaScriptSyntaxDiagnostic, getRepairProvider, isRepairProviderQuotaError, validateJavaScriptSyntax } from './repairService';
import { GroqProviderError } from './groqFallback';
import { ThetaProviderError } from './thetaFallback';
import { OpenRouterProviderError } from './aiProviderFallback';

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

test('repair service recognises quota exhaustion from each secondary provider', () => {
  assert.equal(isRepairProviderQuotaError(new GroqProviderError(429, 'rate limit')), true);
  assert.equal(isRepairProviderQuotaError(new ThetaProviderError(402, 'insufficient credits')), true);
  assert.equal(isRepairProviderQuotaError(new OpenRouterProviderError(402, 'payment required')), true);
  assert.equal(isRepairProviderQuotaError(new OpenRouterProviderError(503, 'temporary outage')), false);
});

test('repair service detects quota exhaustion nested in a multi-provider AggregateError', () => {
  const aggregate = new AggregateError([
    new GroqProviderError(401, 'invalid key'),
    new ThetaProviderError(503, 'temporary outage'),
    new OpenRouterProviderError(402, 'insufficient credits'),
  ], 'All configured secondary AI providers failed.');
  assert.equal(isRepairProviderQuotaError(aggregate), true);
  assert.equal(isRepairProviderQuotaError(new AggregateError([
    new GroqProviderError(401, 'invalid key'),
    new ThetaProviderError(503, 'temporary outage'),
  ])), false);
});

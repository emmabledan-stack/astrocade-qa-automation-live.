import test from 'node:test';
import assert from 'node:assert/strict';
import { validateJavaScriptSyntax } from './repairService';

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

test('does not apply JavaScript parsing to non-JavaScript files', () => {
  assert.equal(validateJavaScriptSyntax('index.html', '<html><script>broken(</script></html>'), true);
});

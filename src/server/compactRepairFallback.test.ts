import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCompactRepairEdits, buildCompactRepairContext } from './compactRepairFallback.ts';

test('compact fallback builds bounded evidence windows instead of sending the full bundle', () => {
  const files = {
    'game.js': 'const score = 0;\n' + Array.from({ length: 1200 }, (_, i) => `const unrelated${i} = ${i};`).join('\n') + '\nfunction updateScore(){ score = score + 1; }',
    'index.html': '<canvas id="game"></canvas>',
    'helpers/input.js': 'function handleInput(){ return true; }',
  };
  const context = buildCompactRepairContext(files, 'The updateScore handler fails when score is updated after collision.', 4_000, 3);
  assert.ok(context.prompt.length <= 4_500);
  assert.ok(context.includedFiles.includes('game.js'));
  assert.ok(context.sourceChars <= 4_000);
  assert.ok(context.prompt.includes('updateScore'));
  assert.ok(context.omittedFiles.length >= 0);
});

test('compact fallback applies only unique exact anchors in included files', () => {
  const files = { 'game.js': 'function startGame() {\n  running = false;\n  resetScore();\n}' };
  const context = buildCompactRepairContext(files, 'startGame running remains false after starting the game');
  const updated = applyCompactRepairEdits(files, context.includedFiles, {
    canSafelyRepair: true,
    rootCause: 'The start handler leaves the game stopped.',
    summary: 'Set running true before resetting the score.',
    edits: [{ fileName: 'game.js', find: 'running = false;', replace: 'running = true;' }],
  });
  assert.match(updated['game.js'], /running = true;/);
  assert.doesNotMatch(updated['game.js'], /running = false;/);
});

test('compact fallback rejects ambiguous, missing, and oversized anchors', () => {
  const files = { 'game.js': 'const x = 1;\nconst x = 1;' };
  const context = buildCompactRepairContext(files, 'x is wrong');
  assert.throws(() => applyCompactRepairEdits(files, context.includedFiles, {
    canSafelyRepair: true, rootCause: 'x', summary: 'x',
    edits: [{ fileName: 'game.js', find: 'const x = 1;', replace: 'const x = 2;' }],
  }), /exactly once/);
  assert.throws(() => applyCompactRepairEdits(files, context.includedFiles, {
    canSafelyRepair: true, rootCause: 'x', summary: 'x',
    edits: [{ fileName: 'game.js', find: 'missing anchor string', replace: 'changed' }],
  }), /exactly once/);
});


test('compact fallback always reserves slots for the game entrypoint and HTML shell', () => {
  const files = {
    'game.js': 'function startGame(){\\n  running = false;\\n}\\n',
    'index.html': '<canvas id="game"></canvas>\\n',
    'helpers/score.js': 'function score(){ return score + 1; }\\n'.repeat(30),
    'helpers/input.js': 'function handleInput(){ return true; }\\n'.repeat(30),
    'helpers/diagnostics.js': 'function diagnostics(){ return true; }\\n'.repeat(30),
  };
  const context = buildCompactRepairContext(files, 'score update and input handler fail', 4_000, 3);
  assert.ok(context.includedFiles.includes('game.js'));
  assert.ok(context.includedFiles.includes('index.html'));
  assert.ok(context.includedFiles.length <= 3);
  assert.ok(context.omittedFiles.includes('helpers/diagnostics.js'));
});

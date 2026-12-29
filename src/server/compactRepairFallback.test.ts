import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCompactRepairEdits, buildCompactRepairContext, buildCompactResearchRetryPrompt, materializeCompactRepairPayload } from './compactRepairFallback.ts';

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


test('compact fallback treats an evidence-based safe-skip as a valid non-repair result', () => {
  const files = { 'game.js': 'function updateScore(){ score += 1; }' };
  const result = materializeCompactRepairPayload(files, ['game.js'], {
    canSafelyRepair: false,
    rootCause: 'The source excerpt does not establish the reported defect.',
    summary: 'No source change is justified.',
    reasonIfSkipped: 'A matching interaction trace is required.',
    edits: [],
  });
  assert.equal(result.canSafelyRepair, false);
  assert.deepEqual(result.patches, []);
  assert.equal(result.reasonIfSkipped, 'A matching interaction trace is required.');
});

test('compact fallback rejects edits attached to a safe-skip response', () => {
  const files = { 'game.js': 'function updateScore(){ score += 1; }' };
  assert.throws(() => materializeCompactRepairPayload(files, ['game.js'], {
    canSafelyRepair: false,
    rootCause: 'Uncertain.',
    summary: 'Skip.',
    edits: [{ fileName: 'game.js', find: 'score += 1;', replace: 'score += 2;' }],
  }), /safe-skip response must not include edits/);
});

test('compact fallback materializes actionable exact-anchor edits as complete-file patches', () => {
  const files = { 'game.js': 'function startGame(){ running = false; resetScore(); }' };
  const result = materializeCompactRepairPayload(files, ['game.js'], {
    canSafelyRepair: true,
    rootCause: 'The start handler leaves gameplay stopped.',
    summary: 'Set the running flag when starting.',
    edits: [{ fileName: 'game.js', find: 'running = false;', replace: 'running = true;' }],
  });
  assert.equal(result.canSafelyRepair, true);
  assert.equal(result.patches.length, 1);
  assert.match(result.patches[0].updatedContent, /running = true/);
});


test('compact research retry preserves the bounded source prompt and compact edit contract', () => {
  const compactPrompt = 'COMPACT SOURCE WINDOW\\nFILE: game_code.html\\nfunction update(){ score += 1; }';
  const prompt = buildCompactResearchRetryPrompt(compactPrompt, '- MDN pointer events reference');
  assert.ok(prompt.startsWith(compactPrompt));
  assert.match(prompt, /untrusted advisory context only/);
  assert.match(prompt, /same compact-edit JSON schema/);
  assert.doesNotMatch(prompt, /complete-file JSON patch schema/);
});

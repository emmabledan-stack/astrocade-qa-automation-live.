import test from 'node:test';
import assert from 'node:assert/strict';
import { createGameplayFingerprint } from './gameplayFingerprint';

test('fingerprints identical gameplay source across different filenames and whitespace', () => {
  const a = createGameplayFingerprint({
    'index.html': '<!-- one title --><script>function start(){ score = 1; }</script>',
    'game.css': 'canvas { display: block; }',
  });
  const b = createGameplayFingerprint({
    'main.html': '<script>\nfunction start(){ score = 1; }\n</script>',
    'style.css': 'canvas { display: block; }',
  });
  assert.equal(a, b);
});

test('does not treat different gameplay source as an exact duplicate', () => {
  const a = createGameplayFingerprint({ 'game.js': 'function start(){ score += 1; }' });
  const b = createGameplayFingerprint({ 'game.js': 'function start(){ lives -= 1; }' });
  assert.notEqual(a, b);
});

test('returns null when no executable source exists', () => {
  assert.equal(createGameplayFingerprint({ 'thumbnail.png': 'binary-ref', 'README.md': 'notes' }), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyPersistedRepairFiles } from './repairVerification';

test('accepts exact persisted patched files while allowing unrelated project files', () => {
  const result = verifyPersistedRepairFiles(
    { 'index.html': '<html>fixed</html>', 'game.js': 'startGame();' },
    { 'index.html': '<html>fixed</html>', 'game.js': 'startGame();', 'assets/sfx.wav': 'asset-ref' }
  );
  assert.deepEqual(result, { verified: true, missingFiles: [], mismatchedFiles: [] });
});

test('rejects a no-op save when patched content did not persist', () => {
  const result = verifyPersistedRepairFiles(
    { 'index.html': '<html>fixed</html>' },
    { 'index.html': '<html>broken</html>' }
  );
  assert.equal(result.verified, false);
  assert.deepEqual(result.missingFiles, []);
  assert.deepEqual(result.mismatchedFiles, ['index.html']);
});

test('rejects partial saves and reports each missing patched file', () => {
  const result = verifyPersistedRepairFiles(
    { 'index.html': '<html>fixed</html>', 'game.js': 'fixed();' },
    { 'index.html': '<html>fixed</html>' }
  );
  assert.equal(result.verified, false);
  assert.deepEqual(result.missingFiles, ['game.js']);
});

test('rejects empty or absent proposed/persisted file maps', () => {
  assert.equal(verifyPersistedRepairFiles({}, {}).verified, false);
  assert.equal(verifyPersistedRepairFiles({ 'index.html': 'x' }, undefined).verified, false);
});

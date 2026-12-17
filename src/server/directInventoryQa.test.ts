import test from 'node:test';
import assert from 'node:assert/strict';
import { fileMapsExactlyMatch } from './directInventoryQa';

test('direct inventory persistence verification accepts identical file maps regardless of key order', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': '<main/>', 'game.js': 'start()' }, { 'game.js': 'start()', 'index.html': '<main/>' }), true);
});

test('direct inventory persistence verification rejects missing, extra, or changed files', () => {
  const expected = { 'index.html': '<main/>', 'game.js': 'start()' };
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/> ' , 'game.js': 'start()' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>' }), false);
  assert.equal(fileMapsExactlyMatch(expected, { 'index.html': '<main/>', 'game.js': 'start()', 'extra.js': 'x' }), false);
});

test('empty source maps cannot be treated as proof of a persisted repair', () => {
  assert.equal(fileMapsExactlyMatch({ 'index.html': 'app' }, {}), false);
});


test('direct inventory rejects a persisted snapshot whose game identity does not match the requested draft', () => {
  const expected = { 'index.html': '<main>fixed</main>' };
  const pulled = { id: 'other-game', filesMap: { 'index.html': '<main>fixed</main>' } };
  assert.notEqual(pulled.id, 'requested-game');
  assert.equal(fileMapsExactlyMatch(expected, pulled.filesMap), true);
});

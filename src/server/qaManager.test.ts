import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForActiveBatchToSettle } from './qaResetBarrier.ts';
import { qaRepairFilesExactlyMatch } from './qaManager.ts';

test('QA reset waits for an in-flight batch loop before clearing progress', async () => {
  let releaseBatch!: () => void;
  const activeBatch = new Promise<void>((resolve) => {
    releaseBatch = resolve;
  });
  let resetMayClearProgress = false;

  const resetBarrier = waitForActiveBatchToSettle(activeBatch).then(() => {
    resetMayClearProgress = true;
  });

  await Promise.resolve();
  assert.equal(resetMayClearProgress, false);

  releaseBatch();
  await resetBarrier;
  assert.equal(resetMayClearProgress, true);
});

test('QA reset can proceed immediately when no batch loop is active', async () => {
  await assert.doesNotReject(waitForActiveBatchToSettle(null));
});

test('repair persistence verification requires an exact non-empty file snapshot', () => {
  assert.equal(qaRepairFilesExactlyMatch({ 'index.html': '<script>ok()</script>' }, { 'index.html': '<script>ok()</script>' }), true);
  assert.equal(qaRepairFilesExactlyMatch({ 'index.html': 'patched' }, { 'index.html': 'original' }), false);
  assert.equal(qaRepairFilesExactlyMatch({ 'index.html': 'patched' }, { 'index.html': 'patched', 'game.js': 'extra' }), false);
  assert.equal(qaRepairFilesExactlyMatch({}, {}), false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForActiveBatchToSettle } from './qaResetBarrier.ts';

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

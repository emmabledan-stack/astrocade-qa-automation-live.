import test from 'node:test';
import assert from 'node:assert/strict';
import { assessDirectInventoryWorkerLease, shouldWaitForDirectInventoryLeaseExpiry } from './directInventoryWorkerLease.ts';

const safeSnapshot = {
  lockHolderId: null,
  workerStatus: 'idle',
  activeRun: null,
  currentGame: null,
  remainingQueueCount: 4,
  remainingQueue: [
    { status: 'queued' },
    { status: 'needs_review' },
  ],
  publishingBlocked: true,
  separatePublishingActive: false,
};

test('Direct Inventory may proceed when the durable lease is free and queued backlog is preserved', () => {
  assert.deepEqual(assessDirectInventoryWorkerLease(safeSnapshot), {
    safe: true,
    reason: 'worker_lease_free',
  });
});

test('a held lease is eligible for bounded natural-expiry wait', () => {
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({
    ...safeSnapshot,
    lockHolderId: 'previous-worker-lease',
    workerStatus: 'paused',
    activeRun: { runId: 'paused-run', status: 'paused' },
  }), true);
});

test('a held lease on a running or active worker is only waited on, never bypassed', () => {
  const held = {
    ...safeSnapshot,
    lockHolderId: 'worker-lease',
    workerStatus: 'paused',
    activeRun: { runId: 'paused-run', status: 'paused' },
  };
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({ ...held, workerStatus: 'running' }), true);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({ ...held, activeRun: { runId: 'run-1', status: 'running' } }), true);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({ ...held, currentGame: { id: 'game-1' } }), true);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({
    ...held,
    remainingQueue: [{ status: 'running' }],
  }), true);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({ ...held, publishingBlocked: false }), false);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({ ...held, separatePublishingActive: true }), false);
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry(safeSnapshot), false);
});

test('an incomplete worker snapshot is never eligible for a lease-expiry wait', () => {
  const { remainingQueue, ...incomplete } = safeSnapshot;
  assert.equal(shouldWaitForDirectInventoryLeaseExpiry({
    ...incomplete,
    lockHolderId: 'worker-lease',
  }), false);
});

test('a current Neon worker lease blocks Direct Inventory regardless of status fields', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, lockHolderId: 'active-worker-lease' }).reason,
    'durable_worker_lease_held'
  );
});

test('an active run without a durable lease is inconsistent and fails closed', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, activeRun: { runId: 'run-1' } }).reason,
    'active_run_without_durable_lease'
  );
});

test('an explicitly paused run with no current game or running queue item does not hold the worker lease', () => {
  assert.deepEqual(
    assessDirectInventoryWorkerLease({
      ...safeSnapshot,
      workerStatus: 'paused',
      activeRun: { runId: 'paused-run', status: 'paused' },
    }),
    { safe: true, reason: 'worker_lease_free' }
  );
});

test('a stale running run record or a paused run with a running queue item still fails closed', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({
      ...safeSnapshot,
      workerStatus: 'paused',
      activeRun: { runId: 'stale-run', status: 'running' },
    }).reason,
    'active_run_without_durable_lease'
  );
  assert.equal(
    assessDirectInventoryWorkerLease({
      ...safeSnapshot,
      workerStatus: 'paused',
      activeRun: { runId: 'paused-run', status: 'paused' },
      remainingQueue: [{ status: 'running' }],
    }).reason,
    'active_run_without_durable_lease'
  );
});

test('a current game or running queue item without a lease is treated as inconsistent', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, currentGame: { id: 'game-1' } }).reason,
    'current_game_without_durable_lease'
  );
  assert.equal(
    assessDirectInventoryWorkerLease({
      ...safeSnapshot,
      remainingQueue: [{ status: 'running' }],
    }).reason,
    'running_queue_item_without_durable_lease'
  );
});

test('a running worker status without a lease is not assumed safe', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, workerStatus: 'running' }).reason,
    'worker_running_without_durable_lease'
  );
});

test('incomplete worker snapshots fail closed instead of assuming the lease is free', () => {
  const { lockHolderId, ...missingLease } = safeSnapshot;
  assert.equal(
    assessDirectInventoryWorkerLease(missingLease).reason,
    'worker_snapshot_incomplete'
  );
});

test('unknown worker status or invalid queue count fails closed', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, workerStatus: 'unknown' }).reason,
    'worker_status_unknown'
  );
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, remainingQueueCount: Number.NaN }).reason,
    'queue_state_invalid'
  );
});

test('publishing safety invariants are required before any Direct Inventory work', () => {
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, publishingBlocked: false }).reason,
    'publishing_safety_invariant_failed'
  );
  assert.equal(
    assessDirectInventoryWorkerLease({ ...safeSnapshot, separatePublishingActive: true }).reason,
    'publishing_safety_invariant_failed'
  );
});

export interface DirectInventoryWorkerSnapshot {
  lockHolderId?: string | null;
  workerStatus?: string | null;
  activeRun?: unknown;
  currentGame?: unknown;
  remainingQueueCount?: number;
  remainingQueue?: Array<{ status?: string }>;
  publishingBlocked?: boolean;
  separatePublishingActive?: boolean;
}

/**
 * A runner may be cancelled while the durable Neon lease still exists. The
 * lease is authoritative until it is released or its TTL expires. Waiting is
 * safe because this helper never clears or changes the lease; the workflow
 * simply re-reads the status and proceeds only after the lease is absent.
 *
 * If the worker is genuinely active, it will renew the lease and the bounded
 * workflow wait will time out without starting a second batch.
 */
export function shouldWaitForDirectInventoryLeaseExpiry(
  snapshot: DirectInventoryWorkerSnapshot
): boolean {
  return (
    typeof snapshot.lockHolderId === 'string' &&
    snapshot.lockHolderId.trim().length > 0 &&
    snapshot.workerStatus !== undefined &&
    snapshot.activeRun !== undefined &&
    snapshot.currentGame !== undefined &&
    Array.isArray(snapshot.remainingQueue) &&
    typeof snapshot.remainingQueueCount === 'number' &&
    Number.isInteger(snapshot.remainingQueueCount) &&
    snapshot.remainingQueueCount >= 0 &&
    snapshot.publishingBlocked === true &&
    snapshot.separatePublishingActive === false
  );
}

export interface DirectInventoryWorkerAssessment {
  safe: boolean;
  reason:
    | 'worker_lease_free'
    | 'publishing_safety_invariant_failed'
    | 'durable_worker_lease_held'
    | 'active_run_without_durable_lease'
    | 'current_game_without_durable_lease'
    | 'running_queue_item_without_durable_lease'
    | 'worker_running_without_durable_lease'
    | 'worker_status_unknown'
    | 'worker_snapshot_incomplete'
    | 'queue_state_invalid';
}

/**
 * Direct Inventory is queue-independent, but it must never overlap the legacy
 * durable worker. The Neon lease is authoritative; persisted run/current-game
 * fields without a lease are treated as inconsistent and fail closed rather
 * than being interpreted as proof that a worker is live or idle.
 */
export function assessDirectInventoryWorkerLease(
  snapshot: DirectInventoryWorkerSnapshot
): DirectInventoryWorkerAssessment {
  if (snapshot.publishingBlocked !== true || snapshot.separatePublishingActive !== false) {
    return { safe: false, reason: 'publishing_safety_invariant_failed' };
  }

  if (
    snapshot.lockHolderId === undefined ||
    snapshot.workerStatus === undefined ||
    snapshot.activeRun === undefined ||
    snapshot.currentGame === undefined ||
    !Array.isArray(snapshot.remainingQueue)
  ) {
    return { safe: false, reason: 'worker_snapshot_incomplete' };
  }

  if (typeof snapshot.lockHolderId === 'string' && snapshot.lockHolderId.trim().length > 0) {
    return { safe: false, reason: 'durable_worker_lease_held' };
  }

  if (snapshot.activeRun !== null && snapshot.activeRun !== undefined) {
    const activeRunStatus =
      typeof snapshot.activeRun === 'object' && snapshot.activeRun !== null && 'status' in snapshot.activeRun
        ? String((snapshot.activeRun as { status?: unknown }).status ?? '')
        : '';
    const explicitlyPausedRun =
      activeRunStatus === 'paused' &&
      snapshot.workerStatus === 'paused' &&
      snapshot.currentGame === null &&
      !snapshot.remainingQueue.some((item) => item.status === 'running');

    if (!explicitlyPausedRun) {
      return { safe: false, reason: 'active_run_without_durable_lease' };
    }
  }

  if (snapshot.currentGame !== null && snapshot.currentGame !== undefined) {
    return { safe: false, reason: 'current_game_without_durable_lease' };
  }

  if (Array.isArray(snapshot.remainingQueue) && snapshot.remainingQueue.some((item) => item.status === 'running')) {
    return { safe: false, reason: 'running_queue_item_without_durable_lease' };
  }

  const workerStatus = snapshot.workerStatus;
  if (workerStatus === 'running') {
    return { safe: false, reason: 'worker_running_without_durable_lease' };
  }
  if (!['idle', 'paused', 'stopped', 'failed'].includes(String(workerStatus))) {
    return { safe: false, reason: 'worker_status_unknown' };
  }

  if (
    typeof snapshot.remainingQueueCount !== 'number' ||
    !Number.isInteger(snapshot.remainingQueueCount) ||
    snapshot.remainingQueueCount < 0
  ) {
    return { safe: false, reason: 'queue_state_invalid' };
  }

  return { safe: true, reason: 'worker_lease_free' };
}

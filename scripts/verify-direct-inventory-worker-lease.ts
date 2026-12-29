import fs from 'node:fs';
import { assessDirectInventoryWorkerLease, shouldWaitForDirectInventoryLeaseExpiry } from '../src/lib/directInventoryWorkerLease.ts';

const statusPath = process.argv[2] ?? '/tmp/automation-status.json';
const payload = JSON.parse(fs.readFileSync(statusPath, 'utf8')) as {
  automation?: {
    lockHolderId?: string | null;
    workerStatus?: string | null;
    activeRun?: unknown;
    currentGame?: unknown;
    remainingQueueCount?: number;
    remainingQueue?: Array<{ status?: string }>;
    publishingBlocked?: boolean;
    separatePublishingActive?: boolean;
  };
};
const automation = payload.automation;
if (!automation) {
  console.error('Worker preflight failed: /api/automation/status did not return an automation snapshot.');
  process.exit(1);
}

const assessment = assessDirectInventoryWorkerLease(automation);
const summary = {
  safe: assessment.safe,
  reason: assessment.reason,
  workerStatus: automation.workerStatus ?? 'missing',
  durableLeaseHeld: Boolean(automation.lockHolderId),
  activeRunPresent: automation.activeRun !== null && automation.activeRun !== undefined,
  activeRunStatus:
    typeof automation.activeRun === 'object' && automation.activeRun !== null && 'status' in automation.activeRun
      ? String((automation.activeRun as { status?: unknown }).status ?? 'missing')
      : 'missing',
  currentGamePresent: automation.currentGame !== null && automation.currentGame !== undefined,
  runningQueueItemPresent: Boolean(automation.remainingQueue?.some((item) => item.status === 'running')),
  remainingQueueCount: automation.remainingQueueCount,
  publishingBlocked: automation.publishingBlocked,
  separatePublishingActive: automation.separatePublishingActive,
};
console.log(JSON.stringify(summary, null, 2));

if (!assessment.safe) {
  console.error('Direct Inventory preflight blocked. No batch was started and no queue state was modified.');
  if (shouldWaitForDirectInventoryLeaseExpiry(automation)) {
    console.error('A durable worker lease is still held. This check will only re-read status until the lease is released or expires naturally; no lock or queue state is changed.');
    process.exit(2);
  }
  process.exit(1);
}
console.log('Durable worker lease is free. Existing queued backlog is preserved; Direct Inventory may proceed.');

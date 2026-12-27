import crypto from 'node:crypto';
import {
  assertQaToolAllowed,
  isPrivateDraftEligible,
  PERMANENT_PUBLISHING_BANNER,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from '../lib/mcpSafety.ts';
import {
  evaluateSchedulerTriggerRequest,
  getLondonDateSlotKey,
  getLondonScheduleInfo,
} from '../lib/scheduler.ts';
import type {
  AutomationAuditEntry,
  AutomationBatchReport,
  AutomationDashboardState,
  AutomationQueueItem,
  AutomationRunReport,
  AutomationWorkerStatus,
  DraftRepairRecord,
  GameBugReport,
  GameInventoryItem,
  GameQaReport,
  PulledGameDetails,
} from '../types/astrocade.ts';
import {
  connectAndDiscoverMcp,
  createQaBridge,
  createRestoredSessionFromSnapshot,
  fetchMyGames,
  findLatestAuthenticatedSession,
  saveDraftForQa,
  type ServerSession,
} from './astrocadeMcp.ts';
import { runRealGameplayTest } from './browserRunner.ts';
import {
  createDefaultDurableStore,
  type DurableAutomationStore,
  type PersistedAutomationState,
} from './durableStore.ts';
import { saveScreenshotBuffer } from './qaStore.ts';
import {
  generateTargetedPrivateDraftRepair,
  type ProposedDraftRepair,
} from './repairService.ts';
import { verifyPersistedRepairFiles } from './repairVerification.ts';

export function getWorkerGeminiQuotaDeferralReason(proposal: ProposedDraftRepair): string | null {
  const evidence = [proposal.rootCause, proposal.summary, proposal.reasonIfSkipped ?? ''].join(' | ');
  if (!/project_quota_exhausted|quota_rate_limit|RESOURCE_EXHAUSTED|quota.{0,30}(exhausted|exceeded)|rate.?limit/i.test(evidence)) {
    return null;
  }
  return sanitizeDiagnosticText(proposal.reasonIfSkipped || proposal.summary || proposal.rootCause);
}

export const DEFAULT_WORKER_MAX_BATCH_SIZE = 25;
export const MAX_WORKER_BATCH_SIZE = 25;
export const DEFAULT_WORKER_MAX_RUN_MINUTES = 55;
export const MAX_WORKER_RUN_MINUTES = 60;
export const MAX_REPAIRS_PER_ITEM = 1;
export const DEFAULT_WORKER_MAX_REPAIRS_PER_BATCH = 10;

export function resolveWorkerMaxBatchSize(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_WORKER_MAX_BATCH_SIZE;
  }
  return Math.min(MAX_WORKER_BATCH_SIZE, Math.max(1, Math.floor(raw)));
}

export function resolveWorkerMaxRunMinutes(raw?: number): number {
  if (raw === 0) {
    return 0;
  }
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_WORKER_MAX_RUN_MINUTES;
  }
  return Math.min(MAX_WORKER_RUN_MINUTES, raw);
}

export function resolveWorkerMaxRepairsPerBatch(raw?: number, maxBatchSize?: number): number {
  const ceiling = maxBatchSize ?? DEFAULT_WORKER_MAX_REPAIRS_PER_BATCH;
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return Math.min(MAX_WORKER_BATCH_SIZE, ceiling);
  }
  return Math.min(MAX_WORKER_BATCH_SIZE, Math.max(1, Math.floor(raw)));
}

export const WORKER_BRIDGE_RESOLVE_TIMEOUT_MS = 75_000;
const WORKER_INVENTORY_TIMEOUT_MS = 120_000;
const WORKER_PULL_TIMEOUT_MS = 60_000;
const WORKER_GAMEPLAY_TIMEOUT_MS = 180_000;
const WORKER_REPAIR_TIMEOUT_MS = 120_000;
const WORKER_SAVE_TIMEOUT_MS = 60_000;

async function withWorkerOperationTimeout<T>(
  operation: Promise<T>,
  label: string,
  timeoutMs: number
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`WORKER_TIMEOUT: ${label} exceeded ${timeoutMs}ms.`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface AutomationExecutionBridge {
  ensureAuthenticatedAndListGames: () => Promise<GameInventoryItem[]>;
  pullGameForQa: (gameId: string) => Promise<PulledGameDetails>;
  saveDraftForQa: (params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    summary: string;
    syncToken: string;
    confirmedBugEvidence: string[];
  }) => Promise<void>;
}

export interface AutomationDependencies {
  store: DurableAutomationStore;
  resolveBridge: () => Promise<AutomationExecutionBridge>;
  runGameplayTest: (params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    playableUrl?: string;
    localBaseUrl: string;
    labelPrefix?: string;
  }) => Promise<GameQaReport>;
  generateRepair: (input: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    bugs: GameBugReport[];
    consoleErrors: string[];
    pageErrors: string[];
  }) => Promise<ProposedDraftRepair>;
  getLocalBaseUrl: () => string;
  getSchedulerSecret: () => string | undefined;
  isExternalSchedulerConfigured: () => boolean;
  isSchedulerDisabled?: () => boolean;
  isManualStopOverrideEnabled?: () => boolean;
  maxTransientRetries?: number;
  retryBaseDelayMs?: number;
  lockTtlMs?: number;
  maxRunMinutes?: number;
  maxBatchSize?: number;
  maxRepairsPerGame?: number;
  maxRepairsPerBatch?: number;
}

export class OAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthExpiredError';
  }
}

export function isOAuthExpiredMessage(message: string): boolean {
  return /401|unauthorized|invalid_token|invalid_grant|token expired|oauth.*expired|not authenticated|no authenticated astrocade oauth/i.test(
    message
  );
}

export function isTransientNetworkMessage(message: string): boolean {
  return /timeout|timed out|econnreset|etimedout|enotfound|eai_again|fetch failed|network|socket hang up|http 50[0234]|http 429/i.test(
    message
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDefaultAutomationDependencies(
  store: DurableAutomationStore = createDefaultDurableStore()
): AutomationDependencies {
  const getLocalBaseUrl = () => {
    const port = Number(process.env.PORT) || 3000;
    return `http://127.0.0.1:${port}`;
  };

  const resolveSession = async (): Promise<ServerSession> => {
    let session = findLatestAuthenticatedSession();
    if (!session) {
      const snapshot = await store.loadEncryptedOAuthCredentials();
      if (snapshot?.tokens?.access_token) {
        session = createRestoredSessionFromSnapshot(snapshot);
      }
    }
    if (!session || !session.tokens?.access_token) {
      throw new OAuthExpiredError(
        'No authenticated Astrocade OAuth session found in memory or encrypted credential store. Reconnect Astrocade OAuth.'
      );
    }
    return session;
  };

  return {
    store,
    resolveBridge: async () => {
      const session = await resolveSession();
      try {
        await connectAndDiscoverMcp(session);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isOAuthExpiredMessage(msg)) {
          throw new OAuthExpiredError(msg);
        }
        throw err;
      }
      const qaBridge = createQaBridge(session);
      return {
        ensureAuthenticatedAndListGames: () => fetchMyGames(session),
        pullGameForQa: (gameId) => qaBridge.pullGameForQa(gameId),
        saveDraftForQa: (params) =>
          saveDraftForQa(session, {
            game: params.game,
            filesMap: params.filesMap,
            summary: params.summary,
            syncToken: params.syncToken,
            confirmedBugEvidence: params.confirmedBugEvidence,
          }),
      };
    },
    runGameplayTest: ({ game, filesMap, playableUrl, localBaseUrl, labelPrefix }) =>
      runRealGameplayTest({
        game,
        filesMap,
        playableUrl,
        localBaseUrl,
        saveScreenshot: (label, buf) =>
          saveScreenshotBuffer(
            game.id,
            labelPrefix ? `${labelPrefix} ${label}` : label,
            buf
          ),
      }),
    generateRepair: (input) => generateTargetedPrivateDraftRepair(input),
    getLocalBaseUrl,
    getSchedulerSecret: () => {
      const raw = process.env.SCHEDULER_SECRET?.trim();
      if (!raw || raw === 'CHANGE_ME_SCHEDULER_SECRET') return undefined;
      return raw;
    },
    isSchedulerDisabled: () => process.env.AUTOMATION_SCHEDULER_ENABLED !== 'true',
    isManualStopOverrideEnabled: () => process.env.AUTOMATION_MANUAL_STOP_OVERRIDE === 'true',
    isExternalSchedulerConfigured: () =>
      process.env.AUTOMATION_SCHEDULER_ENABLED === 'true' &&
      Boolean(
        process.env.CLOUD_SCHEDULER_CONFIGURED === 'true' ||
          process.env.EXTERNAL_SCHEDULER_CONFIGURED === 'true'
      ),
    maxTransientRetries: 3,
    retryBaseDelayMs: 600,
    lockTtlMs: 180_000,
    maxBatchSize: resolveWorkerMaxBatchSize(
      process.env.WORKER_MAX_BATCH_SIZE?.trim()
        ? Number(process.env.WORKER_MAX_BATCH_SIZE.trim())
        : undefined
    ),
    maxRunMinutes: resolveWorkerMaxRunMinutes(
      process.env.WORKER_MAX_MINUTES_PER_RUN?.trim()
        ? Number(process.env.WORKER_MAX_MINUTES_PER_RUN.trim())
        : undefined
    ),
    maxRepairsPerGame: MAX_REPAIRS_PER_ITEM,
    maxRepairsPerBatch: resolveWorkerMaxRepairsPerBatch(
      process.env.WORKER_MAX_REPAIRS_PER_BATCH?.trim()
        ? Number(process.env.WORKER_MAX_REPAIRS_PER_BATCH.trim())
        : undefined
    ),
  };
}

export class AutomationWorker {
  private readonly deps: AutomationDependencies;
  private state!: PersistedAutomationState;
  private initialized = false;
  private lockHolderId: string | null = null;
  private activeLoopPromise: Promise<void> | null = null;
  private pauseRequested = false;
  private stopRequested = false;
  private shutdownRequested = false;

  constructor(deps: AutomationDependencies) {
    this.deps = deps;
  }

  private async ensureLoaded(forceReload = false): Promise<void> {
    if (!this.initialized || forceReload) {
      this.state = await this.deps.store.loadState();
      this.initialized = true;
    }
  }

  private createAuditEntry(entry: Omit<AutomationAuditEntry, 'id' | 'timestamp'>): AutomationAuditEntry {
    return {
      id: `audit-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
  }

  private appendAudit(entry: Omit<AutomationAuditEntry, 'id' | 'timestamp'>): void {
    this.state.auditHistory.push(this.createAuditEntry(entry));
    if (this.state.auditHistory.length > 500) {
      this.state.auditHistory = this.state.auditHistory.slice(-500);
    }
  }

  private async persist(): Promise<void> {
    await this.deps.store.saveState(this.state, this.lockHolderId);
  }

  /**
   * Signal a graceful stop at the next safe queue boundary. The current game
   * operation is allowed to finish; the caller must keep shared resources open
   * until the active loop settles and its finally block releases the lease.
   */
  public async requestGracefulShutdown(): Promise<void> {
    this.shutdownRequested = true;
    this.pauseRequested = true;
    if (this.initialized) {
      this.state.controlSignal = 'pause';
    }
    await this.deps.store.setControlSignal?.('pause');
  }

  private startLockHeartbeat(holderId: string, ttlMs: number): () => void {
    let renewalInFlight = false;
    const intervalMs = Math.max(1_000, Math.floor(ttlMs / 3));
    const timer = setInterval(() => {
      if (renewalInFlight) return;
      renewalInFlight = true;
      void this.deps.store
        .renewLock(holderId, ttlMs)
        .catch(() => false)
        .then((renewed) => {
          if (!renewed) {
            this.pauseRequested = true;
          }
        })
        .finally(() => {
          renewalInFlight = false;
        });
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private async withTransientRetry<T>(operationLabel: string, fn: () => Promise<T>): Promise<T> {
    const maxAttempts = Math.max(1, this.deps.maxTransientRetries ?? 3);
    const baseDelay = this.deps.retryBaseDelayMs ?? 600;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof OAuthExpiredError || isOAuthExpiredMessage(msg)) {
          throw new OAuthExpiredError(msg);
        }
        if (
          msg.startsWith('WORKER_TIMEOUT:') ||
          msg.startsWith('MCP_TIMEOUT:') ||
          !isTransientNetworkMessage(msg) ||
          attempt >= maxAttempts
        ) {
          throw err;
        }
        const delayMs = baseDelay * Math.pow(2, attempt - 1);
        await sleep(delayMs);
      }
    }
    throw lastError ?? new Error(`${operationLabel} failed after retries.`);
  }

  private normalizeInterruptedQueueItems(): {
    recovered: boolean;
    interruptedRepairIds: string[];
  } {
    let recovered = false;
    const interruptedRepairIds: string[] = [];

    for (const item of this.state.queue) {
      if (item.status === 'running') {
        if (item.repairAttempted && item.retestPassed === null) {
          item.status = 'needs_review';
          item.lastError =
            'Interrupted during repair/retest cycle; flagged NEEDS_REVIEW to prevent duplicate save_draft.';
          item.completedAt = new Date().toISOString();
          item.publishReadinessStatus = 'needs_review';
          if (this.state.activeRun) {
            this.state.activeRun.needsReviewCount =
              (this.state.activeRun.needsReviewCount ?? 0) + 1;
          }
          interruptedRepairIds.push(item.gameId);
          recovered = true;
        } else {
          item.status = 'queued';
          item.lastError = 'Interrupted during worker restart; re-queued cleanly for resume.';
          recovered = true;
        }
      }
    }

    return { recovered, interruptedRepairIds };
  }

  /**
   * A previous queue merge could reuse orderIndex values from retained review items.
   * Only an explicit operator resume may repair that metadata, and only when every
   * gameId is present/unique and no interrupted repair needs manual inspection.
   * Queue rows are loaded with order_index ASC, game_id DESC so ties are stable.
   */
  private repairQueueOrderIndexesForExplicitResume(): boolean {
    const activeRun = this.state.activeRun;
    const priorError = activeRun?.errorMessage ?? '';
    if (!activeRun || activeRun.status !== 'paused' || this.state.queue.length === 0 || !priorError.startsWith('Ambiguous recovery: invalid or duplicate orderIndex')) {
      return false;
    }

    const seenGameIds = new Set<string>();
    for (const item of this.state.queue) {
      if (!item.gameId || seenGameIds.has(item.gameId)) return false;
      seenGameIds.add(item.gameId);
      if (item.status === 'running' && item.repairAttempted && !item.repairSaved) return false;
    }

    const seenOrderIndices = new Set<number>();
    let hasInvalidOrderIndex = false;
    for (const item of this.state.queue) {
      if (!Number.isInteger(item.orderIndex) || item.orderIndex < 1 || seenOrderIndices.has(item.orderIndex)) {
        hasInvalidOrderIndex = true;
      }
      seenOrderIndices.add(item.orderIndex);
    }

    if (hasInvalidOrderIndex) {
      const stableQueue = [...this.state.queue].sort((a, b) => {
        const aIndex = Number.isInteger(a.orderIndex) && a.orderIndex >= 1 ? a.orderIndex : Number.MAX_SAFE_INTEGER;
        const bIndex = Number.isInteger(b.orderIndex) && b.orderIndex >= 1 ? b.orderIndex : Number.MAX_SAFE_INTEGER;
        if (aIndex !== bIndex) return aIndex - bIndex;
        // Astrocade IDs are time-sortable ULIDs; descending keeps newer inventory first.
        return b.gameId.localeCompare(a.gameId);
      });
      this.state.queue = stableQueue.map((item, index) => ({ ...item, orderIndex: index + 1 }));
    }

    delete activeRun.errorMessage;
    activeRun.updatedAt = new Date().toISOString();
    activeRun.summary = hasInvalidOrderIndex
      ? `Repaired queue order metadata for ${this.state.queue.length} item(s) using prior orderIndex and stable gameId order. All game IDs, statuses, attempts, and repair/retest flags were preserved; queue remains paused until this explicit resume is accepted.`
      : 'Cleared stale queue-order recovery warning after verifying all persisted order indices are unique.';
    this.appendAudit({
      runId: activeRun.runId,
      action: hasInvalidOrderIndex ? 'queue_order_reindexed' : 'queue_order_warning_cleared',
      status: 'repaired',
      detail: hasInvalidOrderIndex
        ? `Reindexed ${this.state.queue.length} queue item(s) to unique sequential orderIndex values. Preserved every gameId, status, attempt count, repair flag, retest flag, and queue item; tie-break for duplicate prior indices was gameId descending.`
        : 'Verified unique positive queue orderIndex values and cleared the stale persisted ambiguity message; no queue items were changed.',
    });
    return true;
  }

  private assessRecoveryAmbiguity(interruptedRepairIds: string[]): string | null {
    if (interruptedRepairIds.length > 0) {
      return `Ambiguous recovery: worker interrupted mid-repair for game(s) [${interruptedRepairIds.join(', ')}]; paused and marked NEEDS_REVIEW to prevent duplicate save_draft.`;
    }

    const hasPendingQueue = this.state.queue.some(
      (q) => q.status === 'queued' || q.status === 'running'
    );
    const hasQueue = this.state.queue.length > 0;

    if (hasPendingQueue && !this.state.activeRun) {
      return 'Ambiguous recovery: unfinished queue items exist without an active run record; paused without modifying games.';
    }

    if (
      !hasQueue &&
      this.state.activeRun &&
      (this.state.activeRun.status === 'running' || this.state.activeRun.status === 'paused')
    ) {
      return 'Ambiguous recovery: active/paused run record exists with empty queue; paused without resetting inventory.';
    }

    const persistedRecoveryError = this.state.activeRun?.errorMessage;
    if (
      this.state.workerStatus === 'paused' &&
      persistedRecoveryError?.startsWith('Ambiguous recovery:') &&
      !persistedRecoveryError.startsWith('Ambiguous recovery: invalid or duplicate orderIndex')
    ) {
      return persistedRecoveryError;
    }

    if (hasPendingQueue) {
      const seenGameIds = new Set<string>();
      const seenOrderIndices = new Set<number>();
      for (const item of this.state.queue) {
        if (!item.gameId || seenGameIds.has(item.gameId)) {
          return 'Ambiguous recovery: duplicate or missing gameId in persisted queue; paused for inspection.';
        }
        seenGameIds.add(item.gameId);
        if (
          !Number.isInteger(item.orderIndex) ||
          item.orderIndex < 1 ||
          seenOrderIndices.has(item.orderIndex)
        ) {
          return 'Ambiguous recovery: invalid or duplicate orderIndex in persisted queue; paused for inspection.';
        }
        seenOrderIndices.add(item.orderIndex);
      }
    }

    return null;
  }

  /**
   * Called once on server boot or worker startup:
   * resets safely interrupted non-repair items back to 'queued', locks out interrupted
   * repair items from duplicate save_draft calls, and pauses cleanly so progress is preserved.
   */
  public async recoverOnStartup(): Promise<AutomationDashboardState> {
    this.state = await this.deps.store.loadState();
    this.initialized = true;

    // Another process may own the durable lease while this app instance starts or restarts.
    // Never reinterpret a live cross-process worker as an interrupted run.
    const liveLockHolder = await this.deps.store.getLockHolder();
    if (liveLockHolder) {
      return this.getDashboardState();
    }

    const { recovered: itemsRecovered, interruptedRepairIds } =
      this.normalizeInterruptedQueueItems();

    for (const item of this.state.queue) {
      if (interruptedRepairIds.includes(item.gameId)) {
        await this.deps.store.holdFromReadyToPublish?.(
          item.gameId,
          item.lastError ?? 'Interrupted during repair/retest cycle.'
        );
      }
    }

    let recovered = itemsRecovered;
    const ambiguityReason = this.assessRecoveryAmbiguity(interruptedRepairIds);

    // A previous process can persist workerStatus='paused' while leaving its
    // activeRun record at 'running' (for example, after a hard runner shutdown).
    // With no live durable lease, no running queue item, and the queue normalized
    // above, reconcile only the stale run metadata. Preserve every queue item.
    const staleRunOnPausedWorker =
      this.state.workerStatus === 'paused' &&
      this.state.activeRun?.status === 'running' &&
      !this.state.queue.some((item) => item.status === 'running');

    if (staleRunOnPausedWorker && this.state.activeRun) {
      this.state.activeRun.status = 'paused';
      this.state.activeRun.updatedAt = new Date().toISOString();
      this.state.activeRun.summary =
        ambiguityReason ??
        'Reconciled stale running run metadata during startup; worker remains paused and queued work is preserved.';
      if (ambiguityReason) {
        this.state.activeRun.errorMessage = ambiguityReason;
      }
      recovered = true;
    }

    if (this.state.workerStatus === 'running' || interruptedRepairIds.length > 0) {
      this.state.workerStatus = 'paused';
      if (this.state.activeRun) {
        this.state.activeRun.status = 'paused';
        this.state.activeRun.updatedAt = new Date().toISOString();
        if (ambiguityReason) {
          this.state.activeRun.errorMessage = ambiguityReason;
          this.state.activeRun.summary = ambiguityReason;
        } else {
          this.state.activeRun.summary =
            'Interrupted by server restart; paused with progress preserved. Ready to resume remaining queue.';
        }
      }
      recovered = true;
    }

    if (recovered) {
      this.appendAudit({
        runId: this.state.activeRun?.runId ?? 'startup-recovery',
        action: ambiguityReason ? 'recovery_ambiguous_paused' : 'worker_recovered',
        status: 'paused',
        detail:
          ambiguityReason ??
          'Recovered unfinished run state after restart; interrupted item restored to queued without repeating completed items.',
      });
      await this.persist();
    }

    return this.getDashboardState();
  }

  public async notifyOAuthReconnected(): Promise<void> {
    await this.ensureLoaded();
    const currentHolder = await this.deps.store.getLockHolder();
    if (currentHolder && currentHolder !== this.lockHolderId) return;
    if (this.state.oauthReconnectRequired) {
      this.state.oauthReconnectRequired = false;
      if (this.state.activeRun) {
        this.state.activeRun.oauthReconnectRequired = false;
        this.state.activeRun.updatedAt = new Date().toISOString();
      }
      this.appendAudit({
        runId: this.state.activeRun?.runId ?? 'oauth-reconnect',
        action: 'oauth_reconnected',
        status: 'ok',
        detail: 'Astrocade OAuth session reconnected; automation worker may be resumed.',
      });
      await this.persist();
    }
  }

  public async triggerScheduledRun(params: {
    providedSecret: string | undefined;
    now?: Date;
    forceSlot?: boolean;
    resumeStoppedQueue?: boolean;
    waitForCompletion?: boolean;
  }): Promise<{
    accepted: boolean;
    httpStatus: 202 | 401 | 409 | 503;
    reason: string;
    slotKey: string;
    state: AutomationDashboardState;
  }> {
    await this.ensureLoaded(true);
    const lockHolder = await this.deps.store.getLockHolder();

    // Note: if workerStatus is 'running' in DB while lockHolder is null and activeLoopPromise is null,
    // an earlier run crashed without cleanup — allow recovery evaluation inside the lock below.
    const orphanedRun =
      this.state.workerStatus === 'running' && !lockHolder && !this.activeLoopPromise;
    const effectiveStatusForEval: AutomationWorkerStatus = orphanedRun
      ? 'paused'
      : this.state.workerStatus;

    // A same-day manual retry may safely resume an existing paused queue, but must
    // never bypass a live lock or start a second inventory scan.
    const requestedSlotKey = getLondonDateSlotKey(params.now);
    const hasPausedUnfinishedRun =
      this.state.workerStatus === 'paused' &&
      this.state.activeRun?.status === 'paused' &&
      this.state.queue.some((item) => item.status === 'queued' || item.status === 'running');
    const safeSameSlotResume =
      (hasPausedUnfinishedRun || orphanedRun) &&
      this.state.lastScheduledSlotKey === requestedSlotKey;

    const envSchedulerDisabled = this.deps.isSchedulerDisabled?.() === true;
    const manualStopOverride =
      params.resumeStoppedQueue === true && this.deps.isManualStopOverrideEnabled?.() === true;
    const hasStoppedUnfinishedQueue =
      this.state.workerStatus === 'stopped' &&
      this.state.activeRun?.status === 'stopped' &&
      this.state.controlSignal === 'stop' &&
      this.state.queue.some((item) => item.status === 'queued' || item.status === 'running');
    const safeStoppedQueueResume = manualStopOverride && hasStoppedUnfinishedQueue;
    const stopHoldActive =
      this.state.controlSignal === 'stop' &&
      this.state.workerStatus === 'stopped' &&
      !safeStoppedQueueResume;
    const schedulerDisabled = envSchedulerDisabled || stopHoldActive;
    const schedulerDisabledReason = stopHoldActive
      ? 'Scheduler trigger blocked: QA queue was explicitly stopped by operator and remains held.'
      : 'Scheduler trigger disabled: AUTOMATION_SCHEDULER_ENABLED is not enabled, so the queue cannot restart automatically.';

    const evalResult = evaluateSchedulerTriggerRequest({
      providedSecret: params.providedSecret,
      expectedSecret: this.deps.getSchedulerSecret(),
      now: params.now,
      lastScheduledSlotKey: this.state.lastScheduledSlotKey,
      lockActive: Boolean(lockHolder) || this.activeLoopPromise !== null,
      workerStatus: effectiveStatusForEval,
      forceSlot: params.forceSlot && (safeSameSlotResume || safeStoppedQueueResume),
      schedulerDisabled,
      schedulerDisabledReason,
    });

    if (!evalResult.accepted) {
      return {
        ...evalResult,
        state: await this.getDashboardState(),
      };
    }

    const holderId = `worker-${crypto.randomBytes(6).toString('hex')}`;
    const ttlMs = this.deps.lockTtlMs ?? 180_000;
    const lockAcquired = await this.deps.store.acquireLock(holderId, ttlMs);
    if (!lockAcquired) {
      return {
        accepted: false,
        httpStatus: 409,
        reason: 'Concurrent execution prevented: unable to acquire exclusive worker lock.',
        slotKey: evalResult.slotKey,
        state: await this.getDashboardState(),
      };
    }

    // From this point onward, every durable state save must be fenced by this lease.
    this.lockHolderId = holderId;
    const { interruptedRepairIds } = this.normalizeInterruptedQueueItems();
    if (
      params.resumeStoppedQueue === true &&
      this.state.workerStatus === 'paused' &&
      interruptedRepairIds.length === 0
    ) {
      const orderMetadataRepaired = this.repairQueueOrderIndexesForExplicitResume();
      if (orderMetadataRepaired) await this.persist();
    }
    for (const item of this.state.queue) {
      if (interruptedRepairIds.includes(item.gameId)) {
        await this.deps.store.holdFromReadyToPublish?.(
          item.gameId,
          item.lastError ?? 'Interrupted during repair/retest cycle.'
        );
      }
    }

    const ambiguityReason = this.assessRecoveryAmbiguity(interruptedRepairIds);
    if (ambiguityReason) {
      this.state.workerStatus = 'paused';
      this.state.lastScheduledSlotKey = evalResult.slotKey;
      if (this.state.activeRun) {
        this.state.activeRun.status = 'paused';
        this.state.activeRun.updatedAt = new Date().toISOString();
        this.state.activeRun.errorMessage = ambiguityReason;
        this.state.activeRun.summary = ambiguityReason;
      }
      this.appendAudit({
        runId: this.state.activeRun?.runId ?? 'ambiguous-recovery',
        action: 'recovery_ambiguous_paused',
        status: 'paused',
        detail: ambiguityReason,
      });
      await this.persist();
      await this.deps.store.releaseLock(holderId);
      if (this.lockHolderId === holderId) this.lockHolderId = null;
      return {
        accepted: false,
        httpStatus: 409,
        reason: ambiguityReason,
        slotKey: evalResult.slotKey,
        state: await this.getDashboardState(),
      };
    }

    const pendingQueueItems = this.state.queue.filter(
      (q) => q.status === 'queued' || q.status === 'running'
    );
    const hasUnfinishedQueue = pendingQueueItems.length > 0;

    this.pauseRequested = this.shutdownRequested;
    this.stopRequested = false;

    const nowIso = new Date().toISOString();
    this.state.workerStatus = 'running';
    this.state.controlSignal = this.shutdownRequested ? 'pause' : 'none';
    this.state.oauthReconnectRequired = false;
    this.state.lastScheduledSlotKey = evalResult.slotKey;

    const effectiveMaxBatchSize = resolveWorkerMaxBatchSize(this.deps.maxBatchSize);
    const effectiveMaxRunMinutes = resolveWorkerMaxRunMinutes(this.deps.maxRunMinutes);

    if (hasUnfinishedQueue && this.state.activeRun) {
      // Resume unfinished queue items in top-to-bottom order without discarding progress or repeating completed games
      this.state.queue.sort((a, b) => a.orderIndex - b.orderIndex);
      this.state.activeRun.status = 'running';
      this.state.activeRun.oauthReconnectRequired = false;
      this.state.activeRun.maxBatchSize = effectiveMaxBatchSize;
      this.state.activeRun.maxRunMinutes = effectiveMaxRunMinutes;
      this.state.activeRun.updatedAt = nowIso;
      this.state.activeRun.errorMessage = undefined;
      this.state.activeRun.summary = `Resuming ${pendingQueueItems.length} unfinished private draft(s) in controlled batch of max ${effectiveMaxBatchSize} for slot ${evalResult.slotKey}.`;
      this.appendAudit({
        runId: this.state.activeRun.runId,
        action: 'scheduled_run_resumed_unfinished',
        status: 'running',
        detail: `Scheduled slot ${evalResult.slotKey} resumed ${pendingQueueItems.length} remaining queued item(s) (batch limit: ${effectiveMaxBatchSize}) before starting a new inventory scan.`,
      });
    } else {
      const runId = `daily-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      // Keep unresolved review cases across daily runs. They are terminal for the worker loop,
      // but remain visible in the durable queue until an operator explicitly clears them.
      this.state.queue = this.state.queue.filter(
        (item) => item.status === 'needs_review' || item.status === 'fail' ||
          item.status === 'failed_error' || item.publishReadinessStatus === 'needs_review'
      );
      this.state.activeRun = {
        runId,
        triggerSource: 'scheduler',
        slotKey: evalResult.slotKey,
        startedAt: nowIso,
        updatedAt: nowIso,
        status: 'running',
        totalGamesInInventory: 0,
        privateDraftsDiscovered: 0,
        gamesTested: 0,
        gamesPassed: 0,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        gamesSkipped: 0,
        readyToPublishCount: 0,
        maxBatchSize: effectiveMaxBatchSize,
        maxRunMinutes: effectiveMaxRunMinutes,
        batchCount: 0,
        lastBatch: null,
        oauthReconnectRequired: false,
        summary: `Started daily scheduled QA run for slot ${evalResult.slotKey} (batch limit: ${effectiveMaxBatchSize}, max ${effectiveMaxRunMinutes}m).`,
      };
      this.appendAudit({
        runId,
        action: 'scheduled_run_started',
        status: 'running',
        detail: `Triggered daily 05:00 Europe/London QA run (${evalResult.slotKey}, batch limit: ${effectiveMaxBatchSize}, time budget: ${effectiveMaxRunMinutes}m).`,
      });
    }

    await this.persist();
    await this.deps.store.setControlSignal?.(this.shutdownRequested ? 'pause' : 'none');

    const stopHeartbeat = this.startLockHeartbeat(holderId, ttlMs);
    const loopPromise = this.executeRunLoop({
      isResume: hasUnfinishedQueue,
      holderId,
      slotKey: evalResult.slotKey,
    }).finally(
      async () => {
        stopHeartbeat();
        await this.deps.store.releaseLock(holderId);
        if (this.lockHolderId === holderId) {
          this.lockHolderId = null;
        }
        this.activeLoopPromise = null;
      }
    );
    this.activeLoopPromise = loopPromise;

    if (params.waitForCompletion) {
      await loopPromise;
    }

    return {
      ...evalResult,
      state: await this.getDashboardState(),
    };
  }

  public async resumeWorker(options?: { waitForCompletion?: boolean }): Promise<{
    resumed: boolean;
    reason: string;
    state: AutomationDashboardState;
  }> {
    await this.ensureLoaded(true);
    const lockHolder = await this.deps.store.getLockHolder();
    if (lockHolder || this.activeLoopPromise || this.state.workerStatus === 'running') {
      return {
        resumed: false,
        reason: 'Worker is already running (concurrency = 1).',
        state: await this.getDashboardState(),
      };
    }

    const hasPendingQueue = this.state.queue.some((q) => q.status === 'queued' || q.status === 'running');
    if (!this.state.activeRun || !hasPendingQueue) {
      return {
        resumed: false,
        reason: 'No paused or unfinished automation queue to resume.',
        state: await this.getDashboardState(),
      };
    }

    const holderId = `worker-${crypto.randomBytes(6).toString('hex')}`;
    const lockAcquired = await this.deps.store.acquireLock(holderId, this.deps.lockTtlMs ?? 180_000);
    if (!lockAcquired) {
      return {
        resumed: false,
        reason: 'Another worker holds the exclusive lock.',
        state: await this.getDashboardState(),
      };
    }

    const effectiveMaxBatchSize = resolveWorkerMaxBatchSize(this.deps.maxBatchSize);
    const effectiveMaxRunMinutes = resolveWorkerMaxRunMinutes(this.deps.maxRunMinutes);
    this.lockHolderId = holderId;
    this.pauseRequested = this.shutdownRequested;
    this.stopRequested = false;
    this.state.workerStatus = 'running';
    this.state.controlSignal = this.shutdownRequested ? 'pause' : 'none';
    this.state.oauthReconnectRequired = false;
    this.state.activeRun.status = 'running';
    this.state.activeRun.oauthReconnectRequired = false;
    this.state.activeRun.maxBatchSize = effectiveMaxBatchSize;
    this.state.activeRun.maxRunMinutes = effectiveMaxRunMinutes;
    this.state.activeRun.errorMessage = undefined;
    this.state.activeRun.updatedAt = new Date().toISOString();
    this.appendAudit({
      runId: this.state.activeRun.runId,
      action: 'worker_resumed',
      status: 'running',
      detail: `Resumed unfinished queue in controlled batch (max ${effectiveMaxBatchSize}) without repeating previously completed games.`,
    });
    await this.persist();
    await this.deps.store.setControlSignal?.(this.shutdownRequested ? 'pause' : 'none');

    const ttlMs = this.deps.lockTtlMs ?? 180_000;
    const stopHeartbeat = this.startLockHeartbeat(holderId, ttlMs);
    const loopPromise = this.executeRunLoop({
      isResume: true,
      holderId,
      slotKey: this.state.lastScheduledSlotKey ?? this.state.activeRun.slotKey,
    }).finally(async () => {
      stopHeartbeat();
      await this.deps.store.releaseLock(holderId);
      if (this.lockHolderId === holderId) {
        this.lockHolderId = null;
      }
      this.activeLoopPromise = null;
    });
    this.activeLoopPromise = loopPromise;

    if (options?.waitForCompletion) {
      await loopPromise;
    }

    return {
      resumed: true,
      reason: 'Worker resumed remaining private-draft queue.',
      state: await this.getDashboardState(),
    };
  }

  public async pauseWorker(): Promise<AutomationDashboardState> {
    await this.ensureLoaded(true);
    this.pauseRequested = true;
    this.state.controlSignal = 'pause';
    await this.deps.store.setControlSignal?.('pause');
    const currentHolder = await this.deps.store.getLockHolder();
    if (currentHolder && currentHolder !== this.lockHolderId) {
      return this.getDashboardState();
    }
    if (this.state.workerStatus === 'running') {
      this.state.workerStatus = 'paused';
      if (this.state.activeRun) {
        this.state.activeRun.status = 'paused';
        this.state.activeRun.updatedAt = new Date().toISOString();
        this.state.activeRun.summary = 'Paused by operator; remaining queue preserved for resume.';
      }
      this.appendAudit({
        runId: this.state.activeRun?.runId ?? 'manual-pause',
        action: 'worker_paused',
        status: 'paused',
        detail: 'Automation worker paused by user request (cross-process signal persisted).',
      });
      await this.persist();
    }
    return this.getDashboardState();
  }

  public async stopWorker(): Promise<AutomationDashboardState> {
    await this.ensureLoaded(true);
    this.stopRequested = true;
    this.pauseRequested = false;
    this.state.controlSignal = 'stop';
    await this.deps.store.setControlSignal?.('stop');
    const currentHolder = await this.deps.store.getLockHolder();
    if (currentHolder && currentHolder !== this.lockHolderId) {
      return this.getDashboardState();
    }
    this.state.workerStatus = 'stopped';
    if (this.state.activeRun) {
      this.state.activeRun.status = 'stopped';
      this.state.activeRun.completedAt = new Date().toISOString();
      this.state.activeRun.updatedAt = new Date().toISOString();
      this.state.activeRun.summary = 'Stopped by operator before queue completion.';
      this.state.lastRunReport = { ...this.state.activeRun };
    }
    this.appendAudit({
      runId: this.state.activeRun?.runId ?? 'manual-stop',
      action: 'worker_stopped',
      status: 'stopped',
      detail: 'Automation worker stopped by user request (cross-process signal persisted).',
    });
    await this.persist();
    return this.getDashboardState();
  }

  private async executeRunLoop(params: {
    isResume: boolean;
    holderId: string;
    slotKey?: string;
  }): Promise<void> {
    const run = this.state.activeRun!;
    const ttlMs = this.deps.lockTtlMs ?? 180_000;
    const effectiveMaxBatchSize = resolveWorkerMaxBatchSize(this.deps.maxBatchSize);
    const effectiveMaxRunMinutes = resolveWorkerMaxRunMinutes(this.deps.maxRunMinutes);
    const effectiveMaxRepairsPerGame = MAX_REPAIRS_PER_ITEM;
    const effectiveMaxRepairsPerBatch = resolveWorkerMaxRepairsPerBatch(
      this.deps.maxRepairsPerBatch,
      effectiveMaxBatchSize
    );
    const batchStartedAt = new Date().toISOString();
    const batchNumber = (run.batchCount ?? 0) + 1;
    const batchSlotKey = params.slotKey ?? run.slotKey;

    run.maxBatchSize = effectiveMaxBatchSize;
    run.maxRunMinutes = effectiveMaxRunMinutes;
    run.batchCount = batchNumber;

    const batchStats = {
      processed: 0,
      tested: 0,
      passed: 0,
      confirmedFailures: 0,
      repairsAttempted: 0,
      repairsSaved: 0,
      retestsSucceeded: 0,
      needsReview: 0,
      skipped: 0,
      stopReason: 'completed' as AutomationBatchReport['stopReason'],
    };

    const buildBatchReport = (): AutomationBatchReport => {
      const remainingQueueCount = this.state.queue.filter(
        (q) => q.status === 'queued' || q.status === 'running'
      ).length;
      return {
        batchNumber,
        slotKey: batchSlotKey,
        startedAt: batchStartedAt,
        endedAt: new Date().toISOString(),
        maxBatchSize: effectiveMaxBatchSize,
        maxRunMinutes: effectiveMaxRunMinutes,
        processedInBatch: batchStats.processed,
        testedInBatch: batchStats.tested,
        passedInBatch: batchStats.passed,
        confirmedFailuresInBatch: batchStats.confirmedFailures,
        repairsAttemptedInBatch: batchStats.repairsAttempted,
        repairsSavedInBatch: batchStats.repairsSaved,
        retestsSucceededInBatch: batchStats.retestsSucceeded,
        needsReviewInBatch: batchStats.needsReview,
        skippedInBatch: batchStats.skipped,
        remainingQueueCount,
        stopReason: batchStats.stopReason,
      };
    };

    let bridge: AutomationExecutionBridge;
    let freshInventoryById = new Map<string, GameInventoryItem>();

    try {
      run.summary = 'Connecting to the authenticated Astrocade MCP bridge (75-second limit).';
      run.updatedAt = new Date().toISOString();
      await this.persist();
      bridge = await withWorkerOperationTimeout(
        this.deps.resolveBridge(),
        'resolve Astrocade bridge',
        WORKER_BRIDGE_RESOLVE_TIMEOUT_MS
      );
      run.summary = 'Retrieving Astrocade inventory (120-second limit; read-only).';
      run.updatedAt = new Date().toISOString();
      await this.persist();
      const fullInventory = await this.withTransientRetry('list_my_games', () =>
        withWorkerOperationTimeout(
          bridge.ensureAuthenticatedAndListGames(),
          'list_my_games inventory',
          WORKER_INVENTORY_TIMEOUT_MS
        )
      );
      freshInventoryById = new Map(fullInventory.map((g) => [g.id, g]));

      if (!params.isResume || this.state.queue.length === 0) {
        // Strict private unpublished drafts ONLY, preserving top-to-bottom inventory order
        const strictPrivateDrafts: AutomationQueueItem[] = [];
        for (let idx = 0; idx < fullInventory.length; idx++) {
          const item = fullInventory[idx];
          const check = verifyStrictPrivateUnpublishedDraft(item);
          if (check.eligible) {
            strictPrivateDrafts.push({
              gameId: item.id,
              title: item.title,
              orderIndex: strictPrivateDrafts.length + 1,
              publishedStatus: item.publishedStatus,
              draftStatus: item.draftStatus,
              visibility: 'private_draft',
              status: 'queued',
              attempts: 0,
              repairAttempted: false,
              repairAttempts: 0,
              repairSaved: false,
              retestPassed: null,
              syncTokenVerified: false,
            });
          }
        }

        // Carry forward unresolved review items, and do not silently re-queue those same games
        // as fresh work. This prevents daily inventory refreshes from erasing the review backlog
        // or repeating a repair attempt that already reached NEEDS_REVIEW.
        const retainedReviewItems = this.state.queue.filter(
          (item) => item.status === 'needs_review' || item.status === 'fail' ||
            item.status === 'failed_error' || item.publishReadinessStatus === 'needs_review'
        );
        const retainedReviewIds = new Set(retainedReviewItems.map((item) => item.gameId));
        const newQueueItems = strictPrivateDrafts.filter((item) => !retainedReviewIds.has(item.gameId));
        // New private drafts retain the current inventory order; unresolved review
        // items follow in their persisted relative order. Reindex the combined queue
        // once so old review indices can never collide with fresh inventory indices.
        this.state.queue = [...newQueueItems, ...retainedReviewItems].map((item, index) => ({
          ...item,
          orderIndex: index + 1,
        }));
        run.totalGamesInInventory = fullInventory.length;
        run.privateDraftsDiscovered = newQueueItems.length;
        run.updatedAt = new Date().toISOString();
        this.appendAudit({
          runId: run.runId,
          action: 'inventory_paginated',
          status: 'ok',
          detail: `Discovered ${fullInventory.length} total game(s); queued ${strictPrivateDrafts.length} strict unpublished private draft(s) in top-to-bottom order.`,
        });
        await this.persist();
      }
    } catch (err) {
      const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      if (err instanceof OAuthExpiredError || isOAuthExpiredMessage(msg)) {
        batchStats.stopReason = 'oauth_expired';
        run.lastBatch = buildBatchReport();
        this.state.workerStatus = 'paused';
        this.state.oauthReconnectRequired = true;
        run.status = 'paused';
        run.oauthReconnectRequired = true;
        run.errorMessage = msg;
        run.summary = 'Paused: Astrocade OAuth session expired or missing. Please reconnect OAuth to resume.';
        run.updatedAt = new Date().toISOString();
        this.appendAudit({
          runId: run.runId,
          action: 'oauth_session_expired',
          status: 'paused',
          detail: msg,
        });
        await this.persist();
        return;
      }

      batchStats.stopReason = 'error';
      run.lastBatch = buildBatchReport();
      this.state.workerStatus = 'failed';
      run.status = 'failed';
      run.errorMessage = msg;
      run.completedAt = new Date().toISOString();
      run.updatedAt = run.completedAt;
      run.summary = `Failed initializing inventory / MCP connection: ${msg}`;
      this.state.lastRunReport = { ...run };
      this.appendAudit({
        runId: run.runId,
        action: 'run_failed',
        status: 'failed',
        detail: msg,
      });
      await this.persist();
      return;
    }

    const markReadyToPublish = async (
      queueItem: AutomationQueueItem,
      invItem: GameInventoryItem,
      finalQaStatus: 'PASS' | 'REPAIRED_RETEST_PASSED',
      report: GameQaReport,
      repaired: boolean,
      repairSummary?: string
    ) => {
      const check = verifyStrictPrivateUnpublishedDraft(invItem);
      const isPassingFinalStatus =
        report.finalStatus === 'PASS' ||
        (report.finalStatus === 'REPAIRED_RETEST_PASSED' && report.retestReport?.passed === true);
      if (!check.eligible || !isPassingFinalStatus) {
        await markNeedsReview(
          queueItem,
          'Refused READY_TO_PUBLISH promotion: private-draft verification or final QA PASS check failed.',
          report
        );
        return;
      }
      queueItem.publishReadinessStatus = 'ready_to_publish';
      queueItem.qaReportSummary = report;
      run.readyToPublishCount = (run.readyToPublishCount ?? 0) + 1;
      await this.deps.store.upsertReadyToPublishItem?.({
        gameId: queueItem.gameId,
        runId: run.runId,
        orderIndex: queueItem.orderIndex,
        title: queueItem.title,
        slug: invItem.slug,
        verifiedVisibility: 'private_draft',
        finalQaStatus,
        passedAllQaChecks: true,
        repaired,
        repairSummary,
        verifiedAt: new Date().toISOString(),
        publishState: 'ready_to_publish',
        qaReportSummary: report,
      });
    };

    const markNeedsReview = async (
      queueItem: AutomationQueueItem,
      reason: string,
      report?: GameQaReport
    ) => {
      queueItem.publishReadinessStatus = 'needs_review';
      if (report) {
        queueItem.qaReportSummary = report;
      }
      await this.deps.store.holdFromReadyToPublish?.(queueItem.gameId, reason);
    };

    const loopStartedMs = Date.now();
    const maxRunMs = effectiveMaxRunMinutes > 0 ? effectiveMaxRunMinutes * 60_000 : 0;
    let geminiQuotaDeferredReason: string | null = null;

    // Sequential processing: strict concurrency = 1, bounded per batch
    for (const queueItem of this.state.queue) {
      // Poll cross-process Pause / Stop signal from shared DB between games
      const remoteSignal = (await this.deps.store.getControlSignal?.()) ?? 'none';
      if (remoteSignal === 'stop') {
        this.stopRequested = true;
        batchStats.stopReason = 'manual_stop';
      } else if (remoteSignal === 'pause') {
        this.pauseRequested = true;
        batchStats.stopReason = 'manual_pause';
      }

      if (
        this.pauseRequested ||
        this.stopRequested ||
        (this.state.workerStatus as AutomationWorkerStatus) === 'stopped'
      ) {
        if (this.stopRequested && batchStats.stopReason === 'completed') {
          batchStats.stopReason = 'manual_stop';
        } else if (this.pauseRequested && batchStats.stopReason === 'completed') {
          batchStats.stopReason = 'manual_pause';
        }
        break;
      }

      // Skip already-finished items on resume without repeating or counting them against the current batch
      if (queueItem.status !== 'queued' && queueItem.status !== 'running') {
        continue;
      }

      // Controlled batch limit checkpoint: pause cleanly once maxBatchSize items have been processed
      // and at least one queued item remains for subsequent scheduled batches.
      if (batchStats.processed >= effectiveMaxBatchSize) {
        this.pauseRequested = true;
        batchStats.stopReason = 'batch_limit_reached';
        const remainingCount = this.state.queue.filter(
          (q) => q.status === 'queued' || q.status === 'running'
        ).length;
        this.appendAudit({
          runId: run.runId,
          action: 'batch_limit_checkpoint',
          status: 'paused',
          detail: `Batch #${batchNumber} reached max batch size (${effectiveMaxBatchSize}); tested ${batchStats.tested}, passed ${batchStats.passed}, failed ${batchStats.confirmedFailures}, repaired/saved ${batchStats.repairsSaved}, skipped ${batchStats.skipped}; ${remainingCount} draft(s) remain queued for next run.`,
        });
        break;
      }

      // Soft time-budget checkpointing (protects monthly free GitHub Actions minute budget)
      if (maxRunMs > 0 && Date.now() - loopStartedMs >= maxRunMs) {
        this.pauseRequested = true;
        batchStats.stopReason = 'time_budget_reached';
        this.appendAudit({
          runId: run.runId,
          action: 'time_budget_checkpoint',
          status: 'paused',
          detail: `Reached WORKER_MAX_MINUTES_PER_RUN (${effectiveMaxRunMinutes}m); checkpointed queue cleanly as paused for next cycle.`,
        });
        break;
      }

      const leaseRenewed = await this.deps.store.renewLock(params.holderId, ttlMs);
      if (!leaseRenewed) {
        this.pauseRequested = true;
        batchStats.stopReason = 'lease_lost';
        queueItem.status = 'queued';
        queueItem.lastError = 'Worker lease was lost before this draft started; safely queued for a later resume.';
        this.state.workerStatus = 'paused';
        run.status = 'paused';
        run.updatedAt = new Date().toISOString();
        run.summary = 'Paused safely because the exclusive worker lease was lost; remaining queue preserved.';
        run.lastBatch = buildBatchReport();
        return;
      }

      queueItem.status = 'running';
      queueItem.startedAt = new Date().toISOString();
      queueItem.attempts += 1;
      await this.persist();

      // Re-verify latest inventory metadata before touching any game
      const latestInventoryItem: GameInventoryItem = freshInventoryById.get(queueItem.gameId) ?? {
        id: queueItem.gameId,
        title: queueItem.title,
        publishedStatus: queueItem.publishedStatus,
        draftStatus: queueItem.draftStatus,
        playCount: null,
      };

      const preCheck = verifyStrictPrivateUnpublishedDraft(latestInventoryItem);
      if (!preCheck.eligible) {
        queueItem.status = 'skipped';
        queueItem.publishReadinessStatus = 'skipped';
        queueItem.lastError = preCheck.reason;
        queueItem.completedAt = new Date().toISOString();
        run.gamesSkipped = (run.gamesSkipped ?? 0) + 1;
        batchStats.skipped += 1;
        batchStats.processed += 1;
        await this.deps.store.holdFromReadyToPublish?.(queueItem.gameId, preCheck.reason);
        this.appendAudit({
          runId: run.runId,
          gameId: queueItem.gameId,
          gameTitle: queueItem.title,
          action: 'visibility_safety_skip',
          status: 'skipped',
          detail: preCheck.reason,
        });
        await this.persist();
        continue;
      }

      try {
        const pulled = await this.withTransientRetry(`pull_game:${queueItem.gameId}`, () =>
          withWorkerOperationTimeout(
            bridge.pullGameForQa(queueItem.gameId),
            `pull_game ${queueItem.gameId}`,
            WORKER_PULL_TIMEOUT_MS
          )
        );

        const pullCheck = verifyStrictPrivateUnpublishedDraft(latestInventoryItem, pulled);
        if (!pullCheck.eligible || !pulled.syncToken) {
          queueItem.status = 'needs_review';
          queueItem.syncTokenVerified = false;
          queueItem.lastError = pullCheck.reason;
          queueItem.completedAt = new Date().toISOString();
          run.gamesTested += 1;
          run.needsReviewCount += 1;
          batchStats.tested += 1;
          batchStats.needsReview += 1;
          batchStats.processed += 1;
          await markNeedsReview(queueItem, pullCheck.reason);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'pull_verification_failed',
            status: 'needs_review',
            detail: pullCheck.reason,
          });
          await this.persist();
          continue;
        }

        queueItem.syncTokenVerified = true;
        const filesMap = pulled.filesMap ?? {};
        const report = await withWorkerOperationTimeout(this.deps.runGameplayTest({
          game: latestInventoryItem,
          filesMap,
          playableUrl: pulled.draftPlayUrl ?? pulled.playableUrl ?? latestInventoryItem.playableUrl,
          localBaseUrl: this.deps.getLocalBaseUrl(),
        }), `gameplay QA ${queueItem.gameId}`, WORKER_GAMEPLAY_TIMEOUT_MS);

        run.gamesTested += 1;
        batchStats.tested += 1;
        batchStats.processed += 1;

        if (report.finalStatus === 'PASS') {
          queueItem.status = 'passed';
          queueItem.completedAt = new Date().toISOString();
          run.gamesPassed += 1;
          batchStats.passed += 1;
          await markReadyToPublish(queueItem, latestInventoryItem, 'PASS', report, false);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'qa_tested',
            status: 'READY_TO_PUBLISH',
            detail: 'Real browser QA passed with zero confirmed errors; marked READY_TO_PUBLISH.',
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          continue;
        }

        if (report.finalStatus === 'NEEDS_REVIEW' || report.bugsDiscovered.length === 0) {
          queueItem.status = 'needs_review';
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          const reviewReason =
            report.reviewReasons?.join(' ') ||
            'Inconclusive automated verification; flagged NEEDS_REVIEW without modifying draft.';
          queueItem.lastError = reviewReason;
          await markNeedsReview(queueItem, reviewReason, report);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'qa_tested',
            status: 'NEEDS_REVIEW',
            detail: reviewReason,
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          continue;
        }

        // Confirmed reproducible bug in FAIL state
        run.confirmedFailures += 1;
        batchStats.confirmedFailures += 1;
        queueItem.originalBugSummary = report.bugsDiscovered
          .map((b) => `[${b.category}] ${b.message}`)
          .join('; ')
          .slice(0, 400);

        // Refuse speculative repairs unless real Chromium gameplay/runtime QA actually executed
        const hasObservedBrowserDefect =
          report.executionMode !== 'failed_to_launch' &&
          (report.realGameplayExecuted ||
            report.bugsDiscovered.some(
              (b) =>
                b.category === 'load_failure' ||
                b.category === 'runtime_error' ||
                b.category === 'asset_failure'
            ));

        if (!hasObservedBrowserDefect) {
          const reason =
            'Repair skipped: real Chromium gameplay/runtime defect was not confirmed; speculative source-only repairs are prohibited.';
          queueItem.status = 'needs_review';
          queueItem.lastError = reason;
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(queueItem, reason, report);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_skipped_unverified_gameplay',
            status: 'NEEDS_REVIEW',
            detail: reason,
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          continue;
        }

        // Enforce max 1 repair attempt per item + valid syncToken matching gameId
        const priorRepairAttempts =
          queueItem.repairAttempts ?? (queueItem.repairAttempted ? 1 : 0);
        if (
          queueItem.repairAttempted ||
          priorRepairAttempts >= effectiveMaxRepairsPerGame ||
          !pulled.syncToken ||
          pulled.id !== queueItem.gameId
        ) {
          const reason =
            'Repair skipped because per-item repair attempt limit (1) was already reached or syncToken/ID check failed.';
          queueItem.status = 'needs_review';
          queueItem.lastError = reason;
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(queueItem, reason, report);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_skipped',
            status: 'NEEDS_REVIEW',
            detail: reason,
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          continue;
        }

        // Enforce per-batch repair attempt limit
        if (batchStats.repairsAttempted >= effectiveMaxRepairsPerBatch) {
          const reason = `Per-batch repair attempt limit (${effectiveMaxRepairsPerBatch}) reached; holding draft NEEDS_REVIEW and pausing batch cleanly.`;
          queueItem.status = 'needs_review';
          queueItem.lastError = reason;
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(queueItem, reason, report);
          this.pauseRequested = true;
          batchStats.stopReason = 'repair_limit_reached';
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_batch_limit_reached',
            status: 'paused',
            detail: reason,
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          break;
        }

        // Verify strict private-draft eligibility immediately before repair generation
        const preRepairInventoryItem =
          freshInventoryById.get(queueItem.gameId) ?? latestInventoryItem;
        const preRepairCheck = verifyStrictPrivateUnpublishedDraft(
          preRepairInventoryItem,
          pulled
        );
        if (!preRepairCheck.eligible || !isPrivateDraftEligible(preRepairInventoryItem)) {
          queueItem.status = 'skipped';
          queueItem.publishReadinessStatus = 'skipped';
          queueItem.lastError = preRepairCheck.reason;
          queueItem.completedAt = new Date().toISOString();
          run.gamesSkipped = (run.gamesSkipped ?? 0) + 1;
          batchStats.skipped += 1;
          await this.deps.store.holdFromReadyToPublish?.(
            queueItem.gameId,
            preRepairCheck.reason
          );
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'visibility_safety_skip_pre_repair',
            status: 'skipped',
            detail: preRepairCheck.reason,
          });
          await this.persist();
          continue;
        }

        let proposal: ProposedDraftRepair;
        const diagnosisDeferredForThisGame = Boolean(geminiQuotaDeferredReason);
        if (diagnosisDeferredForThisGame) {
          proposal = {
            canSafelyRepair: false,
            method: 'none',
            rootCause: 'Gemini diagnosis deferred after quota exhaustion earlier in this run.',
            summary: 'AI diagnosis was not retried for this game. Gameplay testing and deterministic worker checks continued.',
            patchedFilesMap: filesMap,
            patchedFileRecords: [],
            reasonIfSkipped: geminiQuotaDeferredReason ?? undefined,
          };
        } else {
          queueItem.repairAttempted = true;
          queueItem.repairAttempts = priorRepairAttempts + 1;
          run.repairsAttempted += 1;
          batchStats.repairsAttempted += 1;
          await this.persist();

          proposal = await withWorkerOperationTimeout(this.deps.generateRepair({
            game: preRepairInventoryItem,
            filesMap,
            bugs: report.bugsDiscovered,
            consoleErrors: report.consoleErrors,
            pageErrors: report.pageErrors,
          }), `repair proposal ${queueItem.gameId}`, WORKER_REPAIR_TIMEOUT_MS);

          geminiQuotaDeferredReason = getWorkerGeminiQuotaDeferralReason(proposal);
        }

        if (!proposal.canSafelyRepair) {
          const abortedRepairRecord: DraftRepairRecord = {
            attempted: !diagnosisDeferredForThisGame,
            eligiblePrivateDraft: true,
            applied: false,
            savedToAstrocade: false,
            method: 'none',
            provider: proposal.providerUsed,
            rootCause: proposal.rootCause,
            summary: proposal.summary,
            patchedFiles: [],
            reasonIfSkipped: proposal.reasonIfSkipped,
            timestamp: new Date().toISOString(),
          };
          const abortedReport: GameQaReport = {
            ...report,
            repairRecord: abortedRepairRecord,
            finalStatus: 'NEEDS_REVIEW',
          };
          queueItem.status = 'needs_review';
          queueItem.lastError = proposal.reasonIfSkipped || proposal.summary;
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(queueItem, proposal.summary, abortedReport);
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_aborted_unsafe',
            status: 'NEEDS_REVIEW',
            detail: proposal.summary,
            syncTokenGameId: pulled.id,
          });
          await this.persist();
          continue;
        }

        // Verify strict private-draft eligibility & QA tool policy immediately before save_draft
        const preSaveInventoryItem =
          freshInventoryById.get(queueItem.gameId) ?? preRepairInventoryItem;
        const preSaveCheck = verifyStrictPrivateUnpublishedDraft(preSaveInventoryItem, pulled);
        const preSaveEligible =
          preSaveCheck.eligible && isPrivateDraftEligible(preSaveInventoryItem);
        const confirmedBugEvidence = report.bugsDiscovered
          .map((bug) => `${bug.category}: ${bug.message}. Evidence: ${bug.evidence}`)
          .filter((evidence) => evidence.trim().length > 0);
        assertQaToolAllowed('save_draft', {
          isPrivateDraftEligible: preSaveEligible,
          hasConfirmedBug: confirmedBugEvidence.length > 0,
        });

        // Re-check the lease immediately before the only mutating Astrocade operation.
        // If ownership was lost during gameplay/AI analysis, do not save a repair or overwrite fenced state.
        const saveLeaseRenewed = await this.deps.store.renewLock(params.holderId, ttlMs);
        if (!saveLeaseRenewed) {
          batchStats.stopReason = 'lease_lost';
          queueItem.status = 'needs_review';
          queueItem.lastError = 'Worker lease was lost before save_draft; no repair was saved and the draft was held for review.';
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          this.pauseRequested = true;
          this.state.workerStatus = 'paused';
          run.status = 'paused';
          run.updatedAt = new Date().toISOString();
          run.summary = 'Paused safely after losing the worker lease; no unowned repair save was attempted.';
          run.lastBatch = buildBatchReport();
          return;
        }

        const freshSyncToken = pulled.syncToken;
        await this.withTransientRetry(`save_draft:${queueItem.gameId}`, () =>
          withWorkerOperationTimeout(bridge.saveDraftForQa({
            game: preSaveInventoryItem,
            filesMap: proposal.patchedFilesMap,
            summary: proposal.summary,
            syncToken: freshSyncToken,
            confirmedBugEvidence,
          }), `save_draft ${queueItem.gameId}`, WORKER_SAVE_TIMEOUT_MS)
        );

        // Re-pull the exact draft before counting the repair as saved. A successful
        // save_draft response alone is not proof that every patched file persisted.
        let repulled = await this.withTransientRetry(`repull:${queueItem.gameId}`, () =>
          withWorkerOperationTimeout(
            bridge.pullGameForQa(queueItem.gameId),
            `repull ${queueItem.gameId}`,
            WORKER_PULL_TIMEOUT_MS
          )
        );
        let repullEligibility = verifyStrictPrivateUnpublishedDraft(preSaveInventoryItem, repulled);
        let persistedPatchCheck = verifyPersistedRepairFiles(
          proposal.patchedFilesMap,
          repulled.id === queueItem.gameId ? repulled.filesMap : undefined
        );

        // A save acknowledgement can precede a stale/unchanged read. If the
        // exact same private draft is still eligible and the fresh pull supplies
        // a new sync token, retry the write once; never blindly repeat a save.
        const retrySyncToken = repulled.syncToken;
        if (
          (!repulled.filesMap || !repullEligibility.eligible || !persistedPatchCheck.verified) &&
          repulled.id === queueItem.gameId &&
          repullEligibility.eligible &&
          typeof retrySyncToken === 'string' && retrySyncToken.length > 0 &&
          retrySyncToken !== freshSyncToken
        ) {
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_save_retry',
            status: 'IN_PROGRESS',
            detail: 'First post-save pull did not contain the exact repair; retrying once with the fresh sync token.',
            syncTokenGameId: repulled.id,
            repairSummary: proposal.summary,
          });
          let retrySaveError: string | undefined;
          try {
            await this.withTransientRetry(`save_draft_retry:${queueItem.gameId}`, () =>
              withWorkerOperationTimeout(bridge.saveDraftForQa({
                game: preSaveInventoryItem,
                filesMap: proposal.patchedFilesMap,
                summary: proposal.summary.slice(0, 190) + ' (retry)',
                syncToken: retrySyncToken,
                confirmedBugEvidence,
              }), `save_draft retry ${queueItem.gameId}`, WORKER_SAVE_TIMEOUT_MS)
            );
          } catch (retryError) {
            retrySaveError = sanitizeDiagnosticText(retryError instanceof Error ? retryError.message : String(retryError));
          }
          // Even if the retry timed out or returned an error, inspect the draft
          // once more: the remote write may have completed before the response failed.
          repulled = await this.withTransientRetry(`repull_retry:${queueItem.gameId}`, () =>
            withWorkerOperationTimeout(
              bridge.pullGameForQa(queueItem.gameId),
              `repull retry ${queueItem.gameId}`,
              WORKER_PULL_TIMEOUT_MS
            )
          );
          repullEligibility = verifyStrictPrivateUnpublishedDraft(preSaveInventoryItem, repulled);
          persistedPatchCheck = verifyPersistedRepairFiles(
            proposal.patchedFilesMap,
            repulled.id === queueItem.gameId ? repulled.filesMap : undefined
          );
          if (retrySaveError && !persistedPatchCheck.verified) {
            console.warn('[AutomationWorker] repair save retry was not confirmed', JSON.stringify({
              gameId: queueItem.gameId,
              error: retrySaveError,
            }));
          }
        }
        if (!repulled.filesMap || !repullEligibility.eligible || !persistedPatchCheck.verified) {
          const mismatchDetails = [
            !repullEligibility.eligible ? repullEligibility.reason : '',
            persistedPatchCheck.missingFiles.length
              ? `missing patched files: ${persistedPatchCheck.missingFiles.join(', ')}`
              : '',
            persistedPatchCheck.mismatchedFiles.length
              ? `content mismatch: ${persistedPatchCheck.mismatchedFiles.join(', ')}`
              : '',
            repulled.id !== queueItem.gameId ? 're-pulled game ID did not match requested draft' : '',
          ].filter(Boolean).join('; ');
          const failedRepullRecord: DraftRepairRecord = {
            attempted: true,
            eligiblePrivateDraft: repullEligibility.eligible,
            applied: false,
            savedToAstrocade: false,
            method: proposal.method,
            provider: proposal.providerUsed,
            rootCause: proposal.rootCause,
            summary: proposal.summary,
            patchedFiles: proposal.patchedFileRecords,
            reasonIfSkipped: `Persisted repair verification failed: ${mismatchDetails || 'unknown mismatch'}.`,
            timestamp: new Date().toISOString(),
          };
          queueItem.repairSaved = false;
          queueItem.status = 'needs_review';
          queueItem.retestPassed = null;
          queueItem.retestStatus = 'NEEDS_REVIEW';
          queueItem.lastError = failedRepullRecord.reasonIfSkipped!;
          queueItem.completedAt = new Date().toISOString();
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(queueItem, queueItem.lastError, {
            ...report,
            repairRecord: failedRepullRecord,
            finalStatus: 'NEEDS_REVIEW',
          });
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'repair_persistence_verification_failed',
            status: 'NEEDS_REVIEW',
            detail: queueItem.lastError,
            syncTokenGameId: pulled.id,
            repairSummary: proposal.summary,
          });
          await this.persist();
          continue;
        }

        // Only increment saved counters after exact re-pull verification succeeds.
        queueItem.repairSaved = true;
        run.repairsSaved += 1;
        batchStats.repairsSaved += 1;
        await this.persist();

        const retestReport = await withWorkerOperationTimeout(this.deps.runGameplayTest({
          game: preSaveInventoryItem,
          filesMap: repulled.filesMap,
          playableUrl: repulled.draftPlayUrl ?? repulled.playableUrl ?? preSaveInventoryItem.playableUrl,
          localBaseUrl: this.deps.getLocalBaseUrl(),
          labelPrefix: 'AutoRetest',
        }), `repair retest QA ${queueItem.gameId}`, WORKER_GAMEPLAY_TIMEOUT_MS);

        const retestPassed = retestReport.finalStatus === 'PASS';
        queueItem.retestPassed = retestPassed;
        queueItem.retestStatus =
          retestReport.finalStatus === 'PASS'
            ? 'PASS'
            : retestReport.finalStatus === 'FAIL'
              ? 'FAIL'
              : 'NEEDS_REVIEW';
        queueItem.completedAt = new Date().toISOString();

        const combinedRepairRecord: DraftRepairRecord = {
          attempted: true,
          eligiblePrivateDraft: true,
          applied: true,
          savedToAstrocade: true,
          method: proposal.method,
          provider: proposal.providerUsed,
          rootCause: proposal.rootCause,
          summary: proposal.summary,
          patchedFiles: proposal.patchedFileRecords,
          timestamp: queueItem.completedAt,
        };
        const combinedEvidenceReport: GameQaReport = {
          ...retestReport,
          screenshots: [...report.screenshots, ...retestReport.screenshots],
          bugsDiscovered: report.bugsDiscovered,
          repairRecord: combinedRepairRecord,
          retestReport: {
            ran: true,
            passed: retestPassed,
            summary: retestPassed
              ? 'Saved private draft passed independent Chromium gameplay retest with zero confirmed errors.'
              : `Post-save retest ended with ${retestReport.finalStatus}; kept in NEEDS_REVIEW.`,
            testedAt: retestReport.testedAt,
          },
          finalStatus: retestPassed ? 'REPAIRED_RETEST_PASSED' : 'NEEDS_REVIEW',
        };

        if (retestPassed) {
          queueItem.status = 'repaired_retest_passed';
          run.retestsSucceeded += 1;
          batchStats.retestsSucceeded += 1;
          run.gamesPassed += 1;
          batchStats.passed += 1;
          await markReadyToPublish(
            queueItem,
            preSaveInventoryItem,
            'REPAIRED_RETEST_PASSED',
            combinedEvidenceReport,
            true,
            proposal.summary
          );
        } else {
          queueItem.status = 'needs_review';
          queueItem.lastError = `Post-save retest ended with ${retestReport.finalStatus}; kept in NEEDS_REVIEW.`;
          run.needsReviewCount += 1;
          batchStats.needsReview += 1;
          await markNeedsReview(
            queueItem,
            queueItem.lastError,
            combinedEvidenceReport
          );
        }

        this.appendAudit({
          runId: run.runId,
          gameId: queueItem.gameId,
          gameTitle: queueItem.title,
          action: 'repair_saved_and_retested',
          status: retestPassed ? 'READY_TO_PUBLISH' : 'NEEDS_REVIEW',
          detail: retestPassed
            ? `Saved targeted repair via save_draft, passed independent retest, and marked READY_TO_PUBLISH.`
            : `Saved targeted repair via save_draft, but retest did not PASS cleanly (${retestReport.finalStatus}); kept in NEEDS_REVIEW.`,
          syncTokenGameId: pulled.id,
          repairSummary: proposal.summary,
          retestPassed,
        });
        await this.persist();
      } catch (err) {
        const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
        if (err instanceof OAuthExpiredError || isOAuthExpiredMessage(msg)) {
          // Restore item to queued so resuming re-runs it cleanly after OAuth reconnection
          batchStats.stopReason = 'oauth_expired';
          run.lastBatch = buildBatchReport();
          queueItem.status = 'queued';
          queueItem.lastError = 'Paused due to expired OAuth session.';
          this.state.workerStatus = 'paused';
          this.state.oauthReconnectRequired = true;
          run.status = 'paused';
          run.oauthReconnectRequired = true;
          run.errorMessage = msg;
          run.summary = 'Paused during queue processing: OAuth token expired; awaiting reconnection.';
          run.updatedAt = new Date().toISOString();
          this.appendAudit({
            runId: run.runId,
            gameId: queueItem.gameId,
            gameTitle: queueItem.title,
            action: 'oauth_session_expired',
            status: 'paused',
            detail: msg,
          });
          await this.persist();
          return;
        }

        queueItem.status = 'failed_error';
        queueItem.lastError = msg;
        queueItem.completedAt = new Date().toISOString();
        run.needsReviewCount += 1;
        batchStats.needsReview += 1;
        batchStats.processed += 1;
        await markNeedsReview(queueItem, msg);
        this.appendAudit({
          runId: run.runId,
          gameId: queueItem.gameId,
          gameTitle: queueItem.title,
          action: 'item_processing_error',
          status: 'NEEDS_REVIEW',
          detail: msg,
        });
        await this.persist();
      }
    }

    const batchReport = buildBatchReport();
    run.lastBatch = batchReport;

    if (this.stopRequested || (this.state.workerStatus as AutomationWorkerStatus) === 'stopped') {
      if (batchReport.stopReason === 'completed') {
        batchReport.stopReason = 'manual_stop';
      }
      this.state.workerStatus = 'stopped';
      this.state.controlSignal = 'none';
      run.status = 'stopped';
      run.completedAt = new Date().toISOString();
      run.updatedAt = run.completedAt;
      run.summary = `Stopped manually after testing ${run.gamesTested} of ${run.privateDraftsDiscovered} private draft(s).`;
      this.state.lastRunReport = { ...run };
      await this.persist();
      await this.deps.store.setControlSignal?.('none');
      return;
    }

    if (this.pauseRequested || (this.state.workerStatus as AutomationWorkerStatus) === 'paused') {
      if (batchReport.stopReason === 'lease_lost') {
        return;
      }
      if (batchReport.stopReason === 'completed') {
        batchReport.stopReason = 'manual_pause';
      }
      this.state.workerStatus = 'paused';
      this.state.controlSignal = 'none';
      run.status = 'paused';
      run.updatedAt = new Date().toISOString();
      run.summary =
        batchReport.stopReason === 'batch_limit_reached'
          ? `Batch #${batchNumber} checkpoint complete (${batchStats.processed}/${effectiveMaxBatchSize} max batch limit): tested ${batchStats.tested}, passed ${batchStats.passed}, failed ${batchStats.confirmedFailures}, skipped ${batchStats.skipped}, repaired/saved ${batchStats.repairsSaved}, retest passed ${batchStats.retestsSucceeded}; ${batchReport.remainingQueueCount} remaining queued.`
          : batchReport.stopReason === 'time_budget_reached'
            ? `Batch #${batchNumber} reached ${effectiveMaxRunMinutes}m time budget: tested ${batchStats.tested} in batch (${run.gamesTested}/${run.privateDraftsDiscovered} total); ${batchReport.remainingQueueCount} remaining queued.`
            : batchReport.stopReason === 'repair_limit_reached'
              ? `Batch #${batchNumber} reached repair attempt limit (${effectiveMaxRepairsPerBatch}): paused cleanly with ${batchReport.remainingQueueCount} remaining queued.`
              : `Paused after testing ${run.gamesTested} of ${run.privateDraftsDiscovered} private draft(s) (${batchReport.remainingQueueCount} remaining).`;
      await this.persist();
      await this.deps.store.setControlSignal?.('none');
      return;
    }

    // All queue items processed
    batchReport.stopReason = 'completed';
    this.state.workerStatus = 'idle';
    this.state.controlSignal = 'none';
    run.status = 'completed';
    run.completedAt = new Date().toISOString();
    run.updatedAt = run.completedAt;
    run.summary = `Completed daily run (${run.slotKey}): tested ${run.gamesTested}/${run.privateDraftsDiscovered} private drafts (${run.gamesPassed} passed, ${run.confirmedFailures} failed, ${run.gamesSkipped ?? 0} skipped, ${run.repairsSaved} repaired/saved, ${run.retestsSucceeded} retest passed, ${run.readyToPublishCount ?? run.gamesPassed} READY_TO_PUBLISH, ${run.needsReviewCount} NEEDS_REVIEW).`;
    this.state.lastRunReport = { ...run };
    this.state.activeRun = null;
    this.appendAudit({
      runId: run.runId,
      action: 'run_completed',
      status: 'completed',
      detail: run.summary,
    });
    await this.persist();
  }

  public async getDashboardState(now: Date = new Date()): Promise<AutomationDashboardState> {
    // A status poll must not replace the in-memory state object while this process
    // owns the worker loop. executeRunLoop keeps a reference to activeRun; reloading
    // here would detach that reference and cause progress/checkpoint writes to persist
    // stale counters and summaries. Reload only when this instance is not executing.
    const canReloadPersistedState = this.activeLoopPromise === null && this.lockHolderId === null;
    await this.ensureLoaded(canReloadPersistedState);
    const lockHolderId = (await this.deps.store.getLockHolder()) ?? this.lockHolderId;
    const schedulerDisabled =
      this.deps.isSchedulerDisabled?.() === true ||
      (this.state.controlSignal === 'stop' && this.state.workerStatus === 'stopped');
    const schedule = getLondonScheduleInfo({
      now,
      lastScheduledSlotKey: this.state.lastScheduledSlotKey,
      schedulerSecretConfigured: Boolean(this.deps.getSchedulerSecret()),
      externalSchedulerConfigured: this.deps.isExternalSchedulerConfigured(),
      schedulerDisabled,
    });

    const currentItem =
      this.state.queue.find((q) => q.status === 'running') ??
      null;
    const remaining = this.state.queue.filter(
      (q) => q.status === 'queued' || q.status === 'running'
    );
    const readyToPublishQueue =
      (await this.deps.store.listReadyToPublishQueue?.()) ??
      this.state.readyToPublishQueue?.filter((r) => r.publishState === 'ready_to_publish') ??
      [];
    const needsReviewItems = this.state.queue
      .filter((q) => q.status === 'needs_review' || q.status === 'fail' || q.status === 'failed_error')
      .map((q) => ({
        gameId: q.gameId,
        title: q.title,
        orderIndex: q.orderIndex,
        reason: q.lastError,
        completedAt: q.completedAt,
        repairAttempted: q.repairAttempted,
        repairSaved: q.repairSaved,
        retestPassed: q.retestPassed,
      }));
    const skippedCountFromQueue = this.state.queue.filter((q) => q.status === 'skipped').length;

    const active = this.state.activeRun;
    const last = this.state.lastRunReport;
    const statsSource = active ?? last;
    const effectiveMaxBatchSize = resolveWorkerMaxBatchSize(this.deps.maxBatchSize);
    const effectiveMaxRunMinutes = resolveWorkerMaxRunMinutes(this.deps.maxRunMinutes);

    return {
      schedule,
      workerStatus: this.state.workerStatus,
      oauthReconnectRequired: this.state.oauthReconnectRequired,
      currentGame: currentItem
        ? {
            id: currentItem.gameId,
            title: currentItem.title,
            orderIndex: currentItem.orderIndex,
          }
        : null,
      storageStatus: this.deps.store.getStorageStatus(),
      maxBatchSize: statsSource?.maxBatchSize ?? effectiveMaxBatchSize,
      maxRunMinutes: statsSource?.maxRunMinutes ?? effectiveMaxRunMinutes,
      totalPrivateDraftsDiscovered: statsSource?.privateDraftsDiscovered ?? this.state.queue.length,
      gamesTested: statsSource?.gamesTested ?? 0,
      gamesPassed: statsSource?.gamesPassed ?? 0,
      confirmedFailures: statsSource?.confirmedFailures ?? 0,
      repairsAttempted: statsSource?.repairsAttempted ?? 0,
      repairsSaved: statsSource?.repairsSaved ?? 0,
      successfulRetests: statsSource?.retestsSucceeded ?? 0,
      // This is the outstanding backlog, not just the count generated by the latest run.
      needsReviewCount: needsReviewItems.length,
      gamesSkipped: statsSource?.gamesSkipped ?? skippedCountFromQueue,
      readyToPublishCount: readyToPublishQueue.length,
      readyToPublishQueue,
      needsReviewItems,
      remainingQueueCount: remaining.length,
      remainingQueue: remaining.slice(0, 20).map((q) => ({
        gameId: q.gameId,
        title: q.title,
        orderIndex: q.orderIndex,
        status: q.status,
      })),
      lastBatch: statsSource?.lastBatch ?? null,
      activeRun: active,
      lastRunReport: last,
      auditHistory: this.state.auditHistory.slice(-50).reverse(),
      lockHolderId,
      publishingBlocked: true,
      separatePublishingActive: false,
      permanentNotice: PERMANENT_PUBLISHING_BANNER,
    };
  }
}

export const defaultDurableStore = createDefaultDurableStore();
export const automationWorker = new AutomationWorker(
  createDefaultAutomationDependencies(defaultDurableStore)
);
export { getLondonDateSlotKey };

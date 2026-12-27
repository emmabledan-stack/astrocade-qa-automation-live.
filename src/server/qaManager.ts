import {
  isPrivateDraftEligible,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from '../lib/mcpSafety.ts';
import {
  createInitialBatchState,
  createPullFailureReviewReport,
  getNextPendingGameIndex,
  isVerifiedRepairRetestPass,
  reclassifyLegacyQaReports,
  summarizeQaReports,
} from '../lib/qaEngine.ts';
import type {
  BatchQueueState,
  DraftRepairRecord,
  GameInventoryItem,
  GameQaReport,
  PulledGameDetails,
} from '../types/astrocade.ts';
import { aiBrainService } from './aiBrainService.ts';
import {
  checkBrowserRunnerHealth,
  getCachedBrowserRunnerStatus,
  runRealGameplayTest,
} from './browserRunner.ts';
import {
  clearPersistedQaData,
  loadPersistedQaData,
  persistQaData,
  saveScreenshotBuffer,
} from './qaStore.ts';
import { generateTargetedPrivateDraftRepair } from './repairService.ts';
import { waitForActiveBatchToSettle } from './qaResetBarrier.ts';

export interface QaMcpBridge {
  pullGameForQa: (gameId: string) => Promise<PulledGameDetails>;
  saveDraftForQa: (params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    summary: string;
    syncToken?: string;
    confirmedBugEvidence: string[];
  }) => Promise<void>;
}

export function qaRepairFilesExactlyMatch(
  expected: Record<string, string>,
  actual: Record<string, string>
): boolean {
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  return expectedKeys.length > 0 &&
    expectedKeys.length === actualKeys.length &&
    expectedKeys.every((key, index) => key === actualKeys[index] && expected[key] === actual[key]);
}

class QaManager {
  private reports: Record<string, GameQaReport> = {};
  private batchState: BatchQueueState = createInitialBatchState([], {}, 10, false);
  private latestGames: GameInventoryItem[] = [];
  private activeLoopPromise: Promise<void> | null = null;
  private pauseRequested = false;
  private stopRequested = false;
  private resetInProgress = false;
  private readonly activeOperations = new Set<Promise<void>>();

  constructor() {
    const persisted = loadPersistedQaData();
    const { reports: reclassified, changedCount } = reclassifyLegacyQaReports(persisted.reports);
    this.reports = reclassified;
    if (persisted.batchState) {
      const nextItemStatuses = { ...persisted.batchState.itemStatuses };
      for (const [id, rep] of Object.entries(this.reports)) {
        if (rep.finalStatus === 'NEEDS_REVIEW') nextItemStatuses[id] = 'needs_review';
        else if (rep.finalStatus === 'PASS') nextItemStatuses[id] = 'passed';
        else if (rep.finalStatus === 'REPAIRED_RETEST_PASSED') nextItemStatuses[id] = 'repaired';
        else if (rep.finalStatus === 'FAIL') nextItemStatuses[id] = 'failed';
      }
      this.batchState = {
        ...persisted.batchState,
        // On server restart, any previously 'running' batch becomes 'paused' ready to resume
        status: persisted.batchState.status === 'running' ? 'paused' : persisted.batchState.status,
        currentGameId: null,
        currentGameTitle: null,
        itemStatuses: nextItemStatuses,
      };
    }
    if (changedCount > 0) {
      this.persist();
    }
  }

  public syncInventory(games: GameInventoryItem[]): void {
    this.latestGames = games;
    aiBrainService.selectControlledCandidate(games);
    if (this.batchState.status === 'idle' || this.batchState.status === 'completed' || this.batchState.totalGames !== games.length) {
      const prevSize = this.batchState.batchSize || 10;
      const prevAutoRepair = this.batchState.autoRepairPrivateDrafts;
      const prevStatus = this.batchState.status;
      this.batchState = createInitialBatchState(games, this.reports, prevSize, prevAutoRepair);
      if (prevStatus === 'paused' && this.batchState.completedCount < games.length) {
        this.batchState.status = 'paused';
      }
      this.persist();
    }
  }

  public getSnapshot(games: GameInventoryItem[]) {
    const targetGames = games.length > 0 ? games : this.latestGames;
    return {
      browserRunner: getCachedBrowserRunnerStatus(),
      qaReports: this.reports,
      batchState: this.batchState,
      qaSummary: summarizeQaReports(targetGames, this.reports),
    };
  }

  private persist(): void {
    persistQaData({
      reports: this.reports,
      batchState: this.batchState,
    });
  }

  private setItemStatus(report: GameQaReport): void {
    if (report.finalStatus === 'PASS') {
      this.batchState.itemStatuses[report.gameId] = 'passed';
    } else if (report.finalStatus === 'REPAIRED_RETEST_PASSED') {
      this.batchState.itemStatuses[report.gameId] = 'repaired';
    } else if (report.finalStatus === 'NEEDS_REVIEW') {
      this.batchState.itemStatuses[report.gameId] = 'needs_review';
    } else {
      this.batchState.itemStatuses[report.gameId] = 'failed';
    }
  }

  public testSingleGame(params: {
    game: GameInventoryItem;
    bridge: QaMcpBridge;
    localBaseUrl: string;
    autoRepairPrivateDrafts: boolean;
  }): Promise<GameQaReport> {
    if (this.resetInProgress) throw new Error('QA progress reset is in progress. Try again shortly.');
    return this.trackOperation(this.performSingleGameTest(params));
  }

  private trackOperation<T>(operation: Promise<T>): Promise<T> {
    let settle!: () => void;
    const barrier = new Promise<void>((resolve) => { settle = resolve; });
    this.activeOperations.add(barrier);
    return operation.finally(() => {
      this.activeOperations.delete(barrier);
      settle();
    });
  }

  private async performSingleGameTest(params: {
    game: GameInventoryItem;
    bridge: QaMcpBridge;
    localBaseUrl: string;
    autoRepairPrivateDrafts: boolean;
  }): Promise<GameQaReport> {
    const { game, bridge, localBaseUrl, autoRepairPrivateDrafts } = params;

    await checkBrowserRunnerHealth();
    this.batchState.itemStatuses[game.id] = 'running';
    this.batchState.currentGameId = game.id;
    this.batchState.currentGameTitle = game.title;

    let pulled: PulledGameDetails;
    try {
      pulled = await bridge.pullGameForQa(game.id);
    } catch (err) {
      const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      const failedReport = createPullFailureReviewReport(
        game,
        msg,
        isPrivateDraftEligible(game)
      );
      this.reports[game.id] = failedReport;
      this.setItemStatus(failedReport);
      this.batchState.currentGameId = null;
      this.batchState.currentGameTitle = null;
      this.persist();
      return failedReport;
    }

    const filesMap = pulled.filesMap ?? {};
    let report = await runRealGameplayTest({
      game,
      filesMap,
      playableUrl: pulled.playableUrl ?? game.playableUrl,
      localBaseUrl,
      saveScreenshot: (label, buf) => saveScreenshotBuffer(game.id, label, buf),
    });

    if (
      report.finalStatus === 'FAIL' &&
      report.bugsDiscovered.length > 0 &&
      autoRepairPrivateDrafts &&
      isPrivateDraftEligible(game) &&
      verifyStrictPrivateUnpublishedDraft(game).eligible
    ) {
      report = await this.attemptRepairAndRetest({
        game,
        filesMap,
        syncToken: pulled.syncToken,
        originalReport: report,
        bridge,
        localBaseUrl,
      });
    }

    this.reports[game.id] = report;
    this.setItemStatus(report);
    this.batchState.completedCount = Object.values(this.reports).filter(
      (r) => r.finalStatus !== 'NOT_TESTED'
    ).length;
    this.batchState.currentGameId = null;
    this.batchState.currentGameTitle = null;
    this.persist();
    return report;
  }

  public repairSingleGame(params: {
    game: GameInventoryItem;
    bridge: QaMcpBridge;
    localBaseUrl: string;
  }): Promise<GameQaReport> {
    if (this.resetInProgress) throw new Error('QA progress reset is in progress. Try again shortly.');
    return this.trackOperation(this.performSingleGameRepair(params));
  }

  private async performSingleGameRepair(params: {
    game: GameInventoryItem;
    bridge: QaMcpBridge;
    localBaseUrl: string;
  }): Promise<GameQaReport> {
    const { game, bridge, localBaseUrl } = params;
    const existing = this.reports[game.id];
    if (!existing) {
      throw new Error('Run a real gameplay QA test on this game before attempting a repair.');
    }
    const strictCheck = verifyStrictPrivateUnpublishedDraft(game);
    if (!isPrivateDraftEligible(game) || !strictCheck.eligible) {
      throw new Error(
        'Safety block: only unpublished private drafts are eligible for repair. Published originals cannot be modified.'
      );
    }
    if (existing.finalStatus !== 'FAIL' || existing.bugsDiscovered.length === 0) {
      throw new Error(
        'Repair blocked: no confirmed runtime, asset, or gameplay failure exists. Inconclusive (NEEDS REVIEW) runs require manual review before modifying draft code.'
      );
    }
    if (existing.repairRecord?.savedToAstrocade || aiBrainService.hasAlreadyRepaired(game.id)) {
      throw new Error(
        `Duplicate repair blocked: "${game.title}" already has a saved repair record.`
      );
    }

    const pulled = await bridge.pullGameForQa(game.id);
    const updated = await this.attemptRepairAndRetest({
      game,
      filesMap: pulled.filesMap ?? {},
      syncToken: pulled.syncToken,
      originalReport: existing,
      bridge,
      localBaseUrl,
    });
    this.reports[game.id] = updated;
    this.setItemStatus(updated);
    this.persist();
    return updated;
  }

  private async attemptRepairAndRetest(params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    syncToken?: string;
    originalReport: GameQaReport;
    bridge: QaMcpBridge;
    localBaseUrl: string;
  }): Promise<GameQaReport> {
    const { game, filesMap, syncToken, originalReport, bridge, localBaseUrl } = params;
    const timestamp = new Date().toISOString();

    const gate = aiBrainService.beginRepair(game);
    if (!gate.allowed) {
      const skipped: DraftRepairRecord = {
        attempted: false,
        eligiblePrivateDraft: isPrivateDraftEligible(game),
        applied: false,
        savedToAstrocade: false,
        method: 'none',
        summary: gate.reason || 'Repair skipped by safety gate.',
        patchedFiles: [],
        reasonIfSkipped: gate.reason || 'Safety gate rejected repair.',
        timestamp,
      };
      return { ...originalReport, repairRecord: skipped };
    }

    const proposal = await generateTargetedPrivateDraftRepair({
      game,
      filesMap,
      bugs: originalReport.bugsDiscovered,
      consoleErrors: originalReport.consoleErrors,
      pageErrors: originalReport.pageErrors,
    });

    if (!proposal.canSafelyRepair) {
      aiBrainService.recordRepairAttempt(
        game.id,
        game.title,
        false,
        proposal.reasonIfSkipped || proposal.summary,
        { retestPassed: false }
      );
      const flagged: DraftRepairRecord = {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: 'none',
        rootCause: proposal.rootCause,
        summary: proposal.summary,
        patchedFiles: [],
        reasonIfSkipped: proposal.reasonIfSkipped,
        timestamp,
      };
      return {
        ...originalReport,
        repairRecord: flagged,
        finalStatus: 'NEEDS_REVIEW',
      };
    }

    // Save targeted repair to Astrocade private draft via MCP save_draft
    let savedToAstrocade = false;
    try {
      await bridge.saveDraftForQa({
        game,
        filesMap: proposal.patchedFilesMap,
        summary: proposal.summary,
        syncToken,
        confirmedBugEvidence: [
          ...(originalReport.bugsDiscovered ?? []).map((bug) => `${bug.category}: ${bug.message}. Evidence: ${bug.evidence}`),
          ...(originalReport.featuresTested ?? []).filter((step) => step.status === 'failed').map((step) => `${step.id}: ${step.detail}`),
        ].filter((evidence) => evidence.trim().length > 0),
      });
      savedToAstrocade = true;
    } catch (err) {
      const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      aiBrainService.recordRepairAttempt(
        game.id,
        game.title,
        false,
        `Proposed repair failed to save via save_draft: ${msg}`,
        { retestPassed: false }
      );
      const failedSave: DraftRepairRecord = {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: proposal.method,
        rootCause: proposal.rootCause,
        summary: `Proposed repair failed to save via save_draft: ${msg}`,
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: msg,
        timestamp,
      };
      return {
        ...originalReport,
        repairRecord: failedSave,
        finalStatus: 'NEEDS_REVIEW',
      };
    }

    // A save acknowledgement is not proof that Astrocade persisted the patch.
    // Re-pull the exact draft; if the write was acknowledged but the files are
    // not present, retry once using the fresh sync token from that re-pull.
    let retestFiles = proposal.patchedFilesMap;
    let persistedDraftVerified = false;
    let repulled: PulledGameDetails | undefined;
    const confirmedBugEvidence = [
      ...(originalReport.bugsDiscovered ?? []).map((bug) => `${bug.category}: ${bug.message}. Evidence: ${bug.evidence}`),
      ...(originalReport.featuresTested ?? []).filter((step) => step.status === 'failed').map((step) => `${step.id}: ${step.detail}`),
    ].filter((evidence) => evidence.trim().length > 0);
    try {
      repulled = await bridge.pullGameForQa(game.id);
      let identityAndEligibilityConfirmed =
        repulled.id === game.id && verifyStrictPrivateUnpublishedDraft(game, repulled).eligible;
      let filesExactlyMatch = identityAndEligibilityConfirmed &&
        qaRepairFilesExactlyMatch(proposal.patchedFilesMap, repulled.filesMap ?? {});

      if (identityAndEligibilityConfirmed && !filesExactlyMatch && repulled.syncToken) {
        console.warn('[QaManager] save_acknowledged_but_patch_missing; retrying once with fresh sync token', JSON.stringify({
          gameId: game.id,
          sourceFileCount: Object.keys(proposal.patchedFilesMap).length,
        }));
        await bridge.saveDraftForQa({
          game,
          filesMap: proposal.patchedFilesMap,
          summary: proposal.summary + ' (persistence retry)',
          syncToken: repulled.syncToken,
          confirmedBugEvidence,
        });
        repulled = await bridge.pullGameForQa(game.id);
        identityAndEligibilityConfirmed =
          repulled.id === game.id && verifyStrictPrivateUnpublishedDraft(game, repulled).eligible;
        filesExactlyMatch = identityAndEligibilityConfirmed &&
          qaRepairFilesExactlyMatch(proposal.patchedFilesMap, repulled.filesMap ?? {});
      }

      if (identityAndEligibilityConfirmed && filesExactlyMatch) {
        retestFiles = repulled.filesMap ?? {};
        persistedDraftVerified = true;
      }
    } catch (error) {
      console.warn('[QaManager] exact persisted repair verification failed', JSON.stringify({
        gameId: game.id,
        error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
      }));
    }

    const retestRun = await runRealGameplayTest({
      game,
      filesMap: retestFiles,
      playableUrl: originalReport.playableUrl,
      localBaseUrl,
      saveScreenshot: (label, buf) => saveScreenshotBuffer(game.id, `Retest ${label}`, buf),
    });

    const retestPassed = isVerifiedRepairRetestPass(persistedDraftVerified, retestRun.finalStatus);
    aiBrainService.recordRepairAttempt(
      game.id,
      game.title,
      persistedDraftVerified && retestPassed,
      retestPassed
        ? proposal.summary
        : `Retest after repair still observed ${retestRun.bugsDiscovered.length} issue(s); flagged for review.`,
      { retestPassed }
    );

    const repairRecord: DraftRepairRecord = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: persistedDraftVerified,
      savedToAstrocade: persistedDraftVerified,
      method: proposal.method,
      rootCause: proposal.rootCause,
      summary: persistedDraftVerified ? proposal.summary : 'Repair patch was generated but could not be confirmed in the saved Astrocade draft after one persistence retry.',
      patchedFiles: proposal.patchedFileRecords,
      reasonIfSkipped: persistedDraftVerified ? undefined : 'Exact post-save pull did not match the proposed files; repair is not counted as saved.',
      timestamp,
    };

    return {
      ...retestRun,
      bugsDiscovered: originalReport.bugsDiscovered,
      repairRecord,
      retestReport: {
        ran: true,
        passed: retestPassed,
        summary: retestPassed
          ? 'Repaired private draft passed real Chromium gameplay retest after independently re-pulling the saved Astrocade source.'
          : retestRun.finalStatus === 'PASS' && !persistedDraftVerified
            ? 'Candidate source passed locally, but the saved Astrocade draft could not be independently re-pulled; repair verification remains incomplete.'
            : `Retest after repair still observed ${retestRun.bugsDiscovered.length} issue(s); flagged for review.`,
        testedAt: retestRun.testedAt,
      },
      finalStatus: retestPassed ? 'REPAIRED_RETEST_PASSED' : 'NEEDS_REVIEW',
    };
  }

  public startOrResumeBatch(params: {
    games: GameInventoryItem[];
    bridge: QaMcpBridge;
    localBaseUrl: string;
    batchSize?: number;
    autoRepairPrivateDrafts?: boolean;
  }): BatchQueueState {
    const {
      games,
      bridge,
      localBaseUrl,
      batchSize = this.batchState.batchSize || 10,
      autoRepairPrivateDrafts = this.batchState.autoRepairPrivateDrafts,
    } = params;

    if (this.resetInProgress) {
      throw new Error('QA progress reset is still waiting for the active test to finish. Try again shortly.');
    }
    this.latestGames = games;
    this.pauseRequested = false;
    this.stopRequested = false;

    const freshState = createInitialBatchState(
      games,
      this.reports,
      batchSize,
      autoRepairPrivateDrafts
    );

    const nextIdx = getNextPendingGameIndex(games, this.reports, false);
    if (nextIdx === -1) {
      freshState.status = games.length > 0 ? 'completed' : 'idle';
      this.batchState = freshState;
      this.persist();
      return this.batchState;
    }

    this.batchState = {
      ...freshState,
      status: 'running',
      startedAt: this.batchState.startedAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.persist();

    if (!this.activeLoopPromise) {
      this.activeLoopPromise = this.runBatchLoop({ games, bridge, localBaseUrl }).finally(() => {
        this.activeLoopPromise = null;
      });
    }

    return this.batchState;
  }

  private async runBatchLoop(params: {
    games: GameInventoryItem[];
    bridge: QaMcpBridge;
    localBaseUrl: string;
  }): Promise<void> {
    const { bridge, localBaseUrl } = params;

    while (!this.pauseRequested && !this.stopRequested) {
      // Inventory refreshes can arrive while a batch is running. Always select
      // the next item from the latest snapshot rather than the stale array that
      // was captured when the loop first started. An empty refreshed inventory
      // is meaningful and must not fall back to the original snapshot.
      const games = this.latestGames;
      const nextIdx = getNextPendingGameIndex(games, this.reports, false);
      if (nextIdx === -1) {
        this.batchState.status = 'completed';
        this.batchState.currentGameId = null;
        this.batchState.currentGameTitle = null;
        this.batchState.updatedAt = new Date().toISOString();
        this.persist();
        return;
      }

      const game = games[nextIdx];
      this.batchState.currentBatchIndex =
        Math.floor(nextIdx / Math.max(1, this.batchState.batchSize)) + 1;
      this.batchState.updatedAt = new Date().toISOString();
      this.persist();

      await this.testSingleGame({
        game,
        bridge,
        localBaseUrl,
        autoRepairPrivateDrafts: this.batchState.autoRepairPrivateDrafts,
      });

      this.batchState.updatedAt = new Date().toISOString();
      this.persist();
    }

    this.batchState.status = this.stopRequested ? 'stopped' : 'paused';
    this.batchState.currentGameId = null;
    this.batchState.currentGameTitle = null;
    this.batchState.updatedAt = new Date().toISOString();
    this.persist();
  }

  public pauseBatch(): BatchQueueState {
    this.pauseRequested = true;
    if (this.batchState.status === 'running') {
      this.batchState.status = 'paused';
      this.batchState.updatedAt = new Date().toISOString();
      this.persist();
    }
    return this.batchState;
  }

  public stopBatch(): BatchQueueState {
    this.stopRequested = true;
    this.pauseRequested = false;
    this.batchState.status = 'stopped';
    this.batchState.updatedAt = new Date().toISOString();
    this.persist();
    return this.batchState;
  }

  public async resetProgress(games: GameInventoryItem[]): Promise<BatchQueueState> {
    this.resetInProgress = true;
    this.stopRequested = true;
    this.pauseRequested = false;
    try {
      // Let the current game finish and persist before clearing state. Otherwise its
      // late completion can recreate a report immediately after the user resets.
      await waitForActiveBatchToSettle(Promise.all([
        ...this.activeOperations,
        ...(this.activeLoopPromise ? [this.activeLoopPromise] : []),
      ]));
    } finally {
      this.resetInProgress = false;
    }
    this.reports = {};
    clearPersistedQaData();
    this.batchState = createInitialBatchState(
      games,
      {},
      this.batchState.batchSize || 10,
      this.batchState.autoRepairPrivateDrafts
    );
    this.persist();
    return this.batchState;
  }
}

export const qaManager = new QaManager();

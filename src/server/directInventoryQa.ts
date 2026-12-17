import fs from 'node:fs';
import path from 'node:path';
import { isPrivateDraftEligible, sanitizeDiagnosticText, verifyStrictPrivateUnpublishedDraft } from '../lib/mcpSafety.ts';
import type { GameInventoryItem, GameQaReport, PulledGameDetails } from '../types/astrocade.ts';
import { runRealGameplayTest } from './browserRunner.ts';
import { saveScreenshotBuffer } from './qaStore.ts';
import { generateTargetedPrivateDraftRepair } from './repairService.ts';

export interface DirectInventoryBridge {
  pullGameForQa(gameId: string): Promise<PulledGameDetails>;
  saveDraftForQa(params: { game: GameInventoryItem; filesMap: Record<string, string>; summary: string; syncToken?: string }): Promise<void>;
}

export interface DirectInventoryRun {
  runId: string;
  startedAt: string;
  completedAt: string;
  status: 'completed' | 'partial' | 'failed';
  inventoryCount: number;
  eligibleDraftCount: number;
  testedCount: number;
  passedCount: number;
  failedCount: number;
  repairedCount: number;
  needsReviewCount: number;
  skippedCount: number;
  queueIndependent: true;
  publishingBlocked: true;
  reports: GameQaReport[];
  errors: string[];
}

const DATA_DIR = path.resolve(process.cwd(), '.qa-data');
const REPORT_FILE = path.join(DATA_DIR, 'direct-inventory-reports.json');
let activeRun: Promise<DirectInventoryRun> | null = null;

function persistReports(reports: Record<string, GameQaReport>): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = REPORT_FILE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify({ savedAt: new Date().toISOString(), reports }, null, 2), 'utf8');
  fs.renameSync(temp, REPORT_FILE);
}

function loadReports(): Record<string, GameQaReport> {
  try {
    const parsed = JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8')) as { reports?: Record<string, GameQaReport> };
    return parsed.reports && typeof parsed.reports === 'object' ? parsed.reports : {};
  } catch {
    return {};
  }
}

export function fileMapsExactlyMatch(
  expected: Record<string, string>,
  actual: Record<string, string>
): boolean {
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  return expectedKeys.length > 0 && expectedKeys.length === actualKeys.length &&
    expectedKeys.every((key, index) => key === actualKeys[index] && expected[key] === actual[key]);
}

function needsDiagnosticRepairAttempt(report: GameQaReport): boolean {
  // Investigate both confirmed failures and inconclusive gameplay. Saving still
  // requires a concrete source-supported defect and all existing safety checks.
  return report.realGameplayExecuted === true &&
    (report.finalStatus === 'FAIL' || report.finalStatus === 'NEEDS_REVIEW') &&
    ((report.bugsDiscovered?.length ?? 0) > 0 || (report.reviewReasons?.length ?? 0) > 0);
}

async function testOne(params: {
  game: GameInventoryItem;
  bridge: DirectInventoryBridge;
  localBaseUrl: string;
  autoRepair: boolean;
}): Promise<GameQaReport> {
  const { game, bridge, localBaseUrl, autoRepair } = params;
  const pulled = await bridge.pullGameForQa(game.id);
  const gate = verifyStrictPrivateUnpublishedDraft(game, pulled);
  if (!gate.eligible) {
    throw new Error(gate.reason);
  }

  const originalFiles = pulled.filesMap ?? {};
  let report = await runRealGameplayTest({
    game,
    filesMap: originalFiles,
    playableUrl: pulled.playableUrl ?? game.playableUrl,
    localBaseUrl,
    saveScreenshot: (label, buffer) => saveScreenshotBuffer(game.id, 'Direct inventory ' + label, buffer),
  });

  if (!autoRepair || !needsDiagnosticRepairAttempt(report) || !isPrivateDraftEligible(game)) {
    return report;
  }

  const proposal = await generateTargetedPrivateDraftRepair({
    game,
    filesMap: originalFiles,
    bugs: report.bugsDiscovered,
    consoleErrors: report.consoleErrors,
    pageErrors: report.pageErrors,
    reviewReasons: report.reviewReasons ?? [],
    gameplaySteps: report.featuresTested ?? [],
  });

  if (!proposal.canSafelyRepair) {
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: 'none',
        rootCause: proposal.rootCause,
        summary: proposal.summary,
        patchedFiles: [],
        reasonIfSkipped: proposal.reasonIfSkipped || 'No safe targeted patch was generated.',
        timestamp: new Date().toISOString(),
      },
    };
  }

  // saveDraftForQa performs a fresh live-inventory visibility check and requires the fresh pull_game sync token.
  await bridge.saveDraftForQa({
    game,
    filesMap: proposal.patchedFilesMap,
    summary: proposal.summary,
    syncToken: pulled.syncToken,
  });

  // Never test the in-memory proposal as proof of a saved repair. Re-pull and compare every persisted file.
  let repulled: PulledGameDetails;
  try {
    repulled = await bridge.pullGameForQa(game.id);
  } catch (error) {
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: proposal.method,
        rootCause: proposal.rootCause,
        summary: 'save_draft returned, but the follow-up pull_game failed. Persisted repair is unverified and gameplay retest was withheld.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        timestamp: new Date().toISOString(),
      },
    };
  }

  const persistedFiles = repulled.filesMap ?? {};
  const repullEligibility = verifyStrictPrivateUnpublishedDraft(game, repulled);
  if (
    repulled.id !== game.id ||
    !repullEligibility.eligible ||
    !fileMapsExactlyMatch(proposal.patchedFilesMap, persistedFiles)
  ) {
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: proposal.method,
        rootCause: proposal.rootCause,
        summary: 'save_draft returned, but the subsequent pull_game did not exactly match every proposed saved file. Persistence is unverified and retest was withheld.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: !repullEligibility.eligible ? repullEligibility.reason : repulled.id !== game.id ? 'Re-pulled game ID did not match the requested draft.' : 'Persisted-file verification failed.',
        timestamp: new Date().toISOString(),
      },
    };
  }

  try {
    const retest = await runRealGameplayTest({
      game,
      filesMap: persistedFiles,
      playableUrl: repulled.playableUrl ?? report.playableUrl ?? game.playableUrl,
      localBaseUrl,
      saveScreenshot: (label, buffer) => saveScreenshotBuffer(game.id, 'Direct inventory retest ' + label, buffer),
    });
    const passed = retest.finalStatus === 'PASS';

    return {
      ...retest,
      bugsDiscovered: report.bugsDiscovered,
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: true,
        savedToAstrocade: true,
        method: proposal.method,
        rootCause: proposal.rootCause,
        summary: proposal.summary,
        patchedFiles: proposal.patchedFileRecords,
        timestamp: new Date().toISOString(),
      },
      retestReport: {
        ran: true,
        passed,
        summary: passed
          ? 'Persisted files matched exactly and passed real Chromium gameplay retest.'
          : 'Persisted files matched, but real Chromium gameplay retest still found issues.',
        testedAt: retest.testedAt,
      },
      finalStatus: passed ? 'REPAIRED_RETEST_PASSED' : 'NEEDS_REVIEW',
    };
  } catch (error) {
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: true,
        savedToAstrocade: true,
        method: proposal.method,
        rootCause: proposal.rootCause,
        summary: 'Persisted files matched the proposed repair, but the post-save gameplay retest could not complete.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        timestamp: new Date().toISOString(),
      },
      retestReport: {
        ran: false,
        passed: false,
        summary: 'Retest could not complete after exact persisted-file verification.',
        testedAt: new Date().toISOString(),
      },
    };
  }
}

export function getDirectInventoryReports(): Record<string, GameQaReport> {
  return loadReports();
}

export async function runDirectInventoryTestAndRepair(params: {
  games: GameInventoryItem[];
  bridge: DirectInventoryBridge;
  localBaseUrl: string;
  autoRepair?: boolean;
  maxGames?: number;
}): Promise<DirectInventoryRun> {
  if (activeRun) {
    throw new Error('A Direct Inventory Test & Repair run is already active.');
  }
  const run = (async (): Promise<DirectInventoryRun> => {
    const startedAt = new Date().toISOString();
    const runId = 'direct-' + Date.now().toString(36);
    const reports = loadReports();
    const eligible = params.games.filter((game) =>
      isPrivateDraftEligible(game) && verifyStrictPrivateUnpublishedDraft(game).eligible
    );
    const limit = Math.max(1, Math.min(25, Math.floor(params.maxGames ?? 10)));
    const selected = eligible.slice(0, limit);
    const runReports: GameQaReport[] = [];
    const errors: string[] = [];
    let skippedCount = Math.max(0, params.games.length - selected.length);

    for (const game of selected) {
      try {
        const report = await testOne({
          game,
          bridge: params.bridge,
          localBaseUrl: params.localBaseUrl,
          autoRepair: params.autoRepair === true,
        });
        reports[game.id] = report;
        runReports.push(report);
        persistReports(reports);
      } catch (error) {
        skippedCount++;
        errors.push(game.id + ': ' + sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)));
      }
    }

    const testedCount = runReports.filter((report) => report.realGameplayExecuted).length;
    const repairedCount = runReports.filter((report) => report.finalStatus === 'REPAIRED_RETEST_PASSED').length;
    const failedCount = runReports.filter((report) => report.finalStatus === 'FAIL').length;
    const needsReviewCount = runReports.filter((report) => report.finalStatus === 'NEEDS_REVIEW').length;
    const passedCount = runReports.filter((report) => report.finalStatus === 'PASS').length;
    const completedAt = new Date().toISOString();
    return {
      runId, startedAt, completedAt,
      status: errors.length === 0 ? 'completed' : runReports.length > 0 ? 'partial' : 'failed',
      inventoryCount: params.games.length,
      eligibleDraftCount: eligible.length,
      testedCount, passedCount, failedCount, repairedCount, needsReviewCount, skippedCount,
      queueIndependent: true, publishingBlocked: true,
      reports: runReports, errors,
    };
  })();
  activeRun = run;
  try {
    return await run;
  } finally {
    activeRun = null;
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { getForbiddenGameThemeReason, isPrivateDraftEligible, sanitizeDiagnosticText, verifyStrictPrivateUnpublishedDraft } from '../lib/mcpSafety.ts';
import type { GameInventoryItem, GameQaReport, PulledGameDetails } from '../types/astrocade.ts';
import { runRealGameplayTest } from './browserRunner.ts';
import { saveScreenshotBuffer } from './qaStore.ts';
import { createRepairProviderCircuitState, generateTargetedPrivateDraftRepair, getJavaScriptSyntaxDiagnostic, type RepairProviderCircuitState } from './repairService.ts';

const LONDON_ROTATION_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

// Every Direct Inventory dispatch is capped at 30 strict eligible private unpublished drafts.
export const DIRECT_INVENTORY_MAX_GAMES = 30;

export interface DirectInventoryBridge {
  pullGameForQa(gameId: string): Promise<PulledGameDetails>;
  saveDraftForQa(params: { game: GameInventoryItem; filesMap: Record<string, string>; summary: string; syncToken?: string; confirmedBugEvidence: string[] }): Promise<void>;
}

export interface DirectInventorySkippedGame {
  gameId: string;
  title: string;
  reason: string;
}

export interface DirectInventoryRun {
  runId: string;
  startedAt: string;
  completedAt: string;
  status: 'completed' | 'partial' | 'failed';
  inventoryCount: number;
  eligibleDraftCount: number;
  batchIndex?: number;
  batchSize?: number;
  batchCount?: number;
  batchEligibleDraftCount?: number;
  batchSkippedCount?: number;
  remainingEligibleDraftCount?: number;
  batchComplete?: boolean;
  priorityDraftCount: number;
  priorityGameIds: string[];
  retrievedCount: number;
  inspectedCount: number;
  testedCount: number;
  confirmedBugCount: number;
  repairAttemptedCount: number;
  patchAppliedCount: number;
  savedVerifiedCount: number;
  retestedCount: number;
  successfulRetestCount: number;
  passedCount: number;
  failedCount: number;
  repairedCount: number;
  repairTargetRequested: number;
  actionableRepairGameCount: number;
  repairTargetCount: number;
  repairTargetShortfall: number;
  repairTargetMet: boolean;
  needsReviewCount: number;
  skippedCount: number;
  skippedGames: DirectInventorySkippedGame[];
  deferredCount: number;
  queueIndependent: true;
  publishingBlocked: true;
  reports: GameQaReport[];
  errors: string[];
}


export interface DirectInventoryReportMetrics {
  retrievedCount: number;
  inspectedCount: number;
  testedCount: number;
  confirmedBugCount: number;
  repairAttemptedCount: number;
  patchAppliedCount: number;
  savedVerifiedCount: number;
  retestedCount: number;
  successfulRetestCount: number;
}

export function mergeRetestDiagnostics(
  original: Pick<GameQaReport, 'bugsDiscovered' | 'reviewReasons'>,
  retest: Pick<GameQaReport, 'bugsDiscovered' | 'reviewReasons' | 'featuresTested'>
): {
  bugsDiscovered: GameQaReport['bugsDiscovered'];
  reviewReasons: string[];
  failedSteps: GameQaReport['featuresTested'];
} {
  const bugsDiscovered = [...(original.bugsDiscovered ?? [])];
  for (const bug of retest.bugsDiscovered ?? []) {
    const duplicate = bugsDiscovered.some((existing) =>
      existing.id === bug.id && existing.message === bug.message && existing.evidence === bug.evidence
    );
    if (!duplicate) bugsDiscovered.push(bug);
  }
  const reviewReasons = [...new Set([
    ...(original.reviewReasons ?? []),
    ...(retest.reviewReasons ?? []),
  ])];
  return {
    bugsDiscovered,
    reviewReasons,
    failedSteps: (retest.featuresTested ?? []).filter((step) => step.status === 'failed'),
  };
}

export function hasUnresolvedDirectInventoryOutcomes(reports: Array<Pick<GameQaReport, 'finalStatus'>>): boolean {
  return reports.some((report) => report.finalStatus === 'FAIL' || report.finalStatus === 'NEEDS_REVIEW');
}

export function summarizeDirectInventoryReports(reports: GameQaReport[]): DirectInventoryReportMetrics {
  return {
    // A report is only emitted after pull_game succeeds and strict draft identity is verified.
    retrievedCount: reports.length,
    inspectedCount: reports.length,
    testedCount: reports.filter((report) => report.realGameplayExecuted).length,
    confirmedBugCount: reports.reduce((total, report) => total + (report.bugsDiscovered ?? []).length, 0),
    repairAttemptedCount: reports.reduce((n, x) => n + (x.repairAttempts ? x.repairAttempts.filter(a => a.attempted).length : Number(x.repairRecord?.attempted === true)), 0),
    patchAppliedCount: reports.reduce((n, x) => n + (x.repairAttempts ? x.repairAttempts.filter(a => a.attempted && a.applied).length : Number(x.repairRecord?.attempted === true && x.repairRecord.applied)), 0),
    savedVerifiedCount: reports.reduce((n, x) => n + (x.repairAttempts ? x.repairAttempts.filter(a => a.attempted && a.savedToAstrocade).length : Number(x.repairRecord?.attempted === true && x.repairRecord.savedToAstrocade)), 0),
    retestedCount: reports.reduce((n, x) => n + (x.repairAttempts ? x.repairAttempts.filter(a => a.retestRan).length : Number(x.retestReport?.ran === true)), 0),
    successfulRetestCount: reports.filter((report) => {
      const latestRepairAttempt = report.repairAttempts?.[report.repairAttempts.length - 1];
      const currentRepairWasSaved = latestRepairAttempt
        ? latestRepairAttempt.attempted === true &&
          latestRepairAttempt.applied === true &&
          latestRepairAttempt.savedToAstrocade === true
        : report.repairRecord?.attempted === true &&
          report.repairRecord.applied === true &&
          report.repairRecord.savedToAstrocade === true;
      const confirmedIssue = (report.bugsDiscovered?.length ?? 0) > 0 ||
        (report.featuresTested ?? []).some((step) => step.status === 'failed');
      const passedIndependentRetest = report.retestReport?.ran === true && report.retestReport.passed === true;
      return report.finalStatus === 'REPAIRED_RETEST_PASSED' &&
        report.realGameplayExecuted === true &&
        confirmedIssue &&
        currentRepairWasSaved &&
        passedIndependentRetest;
    }).length,
  };
}

export function createSourceDiagnosticReport(
  game: GameInventoryItem,
  playableUrl: string | undefined,
  issues: string[],
  durationMs: number,
  pullDurationMs = 0
): GameQaReport {
  const testedAt = new Date().toISOString();
  const safeIssues = issues.map(sanitizeDiagnosticText);
  return {
    gameId: game.id,
    title: game.title,
    isPrivateDraft: true,
    publishedStatus: game.publishedStatus,
    draftStatus: game.draftStatus,
    playableUrl,
    gameCategory: 'generic',
    executionMode: 'failed_to_launch',
    // Gameplay is intentionally not launched when source syntax/configuration is already broken.
    realGameplayExecuted: false,
    loadingResult: 'failed',
    controlsTested: [],
    featuresTested: [
      {
        id: 'inventory_pull',
        name: 'Retrieve complete private-draft source',
        passed: true,
        status: 'passed',
        detail: 'The private draft source was retrieved and its strict identity gate passed.',
        durationMs: Math.max(0, pullDurationMs),
      },
      {
        id: 'source_diagnostics',
        name: 'Fast deterministic source diagnostics',
        passed: false,
        status: 'failed',
        detail: safeIssues.join(' '),
        evidence: safeIssues.join(' | '),
        durationMs: Math.max(0, durationMs),
      },
    ],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: safeIssues.map((issue, index) => ({
      id: `source-diagnostic-${index + 1}`,
      severity: 'major' as const,
      category: 'runtime_error' as const,
      message: issue,
      evidence: 'Detected by deterministic source validation before launching Chromium.',
    })),
    reviewReasons: [
      'Chromium gameplay was deferred because deterministic source validation found a blocking source issue.',
      ...safeIssues,
    ],
    repairRecord: null,
    retestReport: null,
    // Deterministic syntax/entrypoint/JSON failures are confirmed source bugs, not inconclusive gameplay.
    // Mark FAIL so the existing private-draft repair pipeline diagnoses and fixes them.
    finalStatus: 'FAIL',
    testedAt,
    durationMs: Math.max(0, pullDurationMs) + Math.max(0, durationMs),
  };
}

export function inspectSourceDeterministically(filesMap: Record<string, string>): { passed: boolean; issues: string[] } {
  const issues: string[] = [];
  const sourceEntries = Object.entries(filesMap);
  if (!sourceEntries.some(([fileName]) => /\.(?:html?|js|mjs)$/i.test(fileName))) {
    issues.push('No runnable HTML or JavaScript entrypoint was returned by pull_game.');
  }
  for (const [fileName, content] of sourceEntries) {
    if (/\.(?:html?|js|mjs)$/i.test(fileName) && content.trim().length === 0) {
      issues.push(`Runnable source file ${fileName} is empty.`);
      continue;
    }
    const syntaxDiagnostic = getJavaScriptSyntaxDiagnostic(fileName, content);
    if (syntaxDiagnostic) {
      const inlineScriptMatch = syntaxDiagnostic.match(/^Inline JavaScript syntax error in script (\d+): (.+)$/);
      if (inlineScriptMatch && /\.html?$/i.test(fileName)) {
        issues.push(`Inline JavaScript syntax validation failed for ${fileName} (script ${inlineScriptMatch[1]}): ${inlineScriptMatch[2]}`);
      } else {
        issues.push(`JavaScript syntax validation failed for ${fileName}: ${syntaxDiagnostic}`);
      }
    } else if (/\.json$/i.test(fileName)) {
      try {
        JSON.parse(content);
      } catch {
        issues.push(`JSON parsing failed for ${fileName}.`);
      }
    }

  }
  return { passed: issues.length === 0, issues };
}

export function getRepairProviderQuotaDeferralReason(report: GameQaReport): string | null {
  const repair = (report.repairRecord ?? {}) as Record<string, unknown>;
  const rootCause = String(repair.rootCause ?? '');
  const summary = String(repair.summary ?? '');
  const reason = String(repair.reasonIfSkipped ?? '');
  const evidence = [rootCause, summary, reason].filter(Boolean).join(' | ');
  if (!/project_quota_exhausted|quota_rate_limit|RESOURCE_EXHAUSTED|quota.{0,30}(exhausted|exceeded)|rate.?limit/i.test(evidence)) {
    return null;
  }
  return sanitizeDiagnosticText(reason || summary || rootCause || 'Gemini quota/rate limit exhausted; diagnosis deferred for this run.');
}

export function countQuotaDeferredReports(reports: GameQaReport[]): number {
  return reports.filter((report) => getRepairProviderQuotaDeferralReason(report) !== null).length;
}

export function createRepairPreSaveValidationFailureReport(
  report: GameQaReport,
  proposal: Awaited<ReturnType<typeof generateTargetedPrivateDraftRepair>>,
  issues: string[]
): GameQaReport {
  const detail = issues.map(sanitizeDiagnosticText).filter(Boolean).join(' | ') || 'Unknown source validation failure.';
  const rejected = {
    attempted: true,
    eligiblePrivateDraft: true,
    applied: false,
    savedToAstrocade: false,
    method: proposal.method,
    provider: proposal.providerUsed,
    rootCause: proposal.rootCause,
    summary: 'Repair proposal failed independent pre-save source validation. No edited files were sent to save_draft.',
    patchedFiles: proposal.patchedFileRecords,
    reasonIfSkipped: detail,
    timestamp: new Date().toISOString(),
  };
  return {
    ...report,
    finalStatus: 'NEEDS_REVIEW',
    featuresTested: [...(report.featuresTested ?? []), {
      id: 'repair_pre_save_validation',
      name: 'Independent pre-save source validation',
      passed: false,
      status: 'failed',
      detail: 'Proposed repair was rejected before save_draft: ' + detail,
      evidence: detail,
      durationMs: 0,
    }],
    repairRecord: rejected,
    repairAttempts: [...(report.repairAttempts ?? []), rejected],
  };
}

export function createRepairSaveFailureReport(
  report: GameQaReport,
  proposal: Awaited<ReturnType<typeof generateTargetedPrivateDraftRepair>>,
  error: unknown
): GameQaReport {
  const detail = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
  return {
    ...report,
    finalStatus: 'NEEDS_REVIEW',
    repairRecord: {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: false,
      savedToAstrocade: false,
      method: proposal.method,
      provider: proposal.providerUsed,
      rootCause: proposal.rootCause,
      summary: 'A targeted repair was generated, but save_draft failed. No repair is counted as saved; the original draft remains the verified state.',
      patchedFiles: proposal.patchedFileRecords,
      reasonIfSkipped: detail,
      timestamp: new Date().toISOString(),
    },
  };
}

/** Preserve an explicit unverified repair record when diagnosis throws before returning a proposal. */
export function createRepairDiagnosisFailureReport(
  report: GameQaReport,
  error: unknown,
  durationMs = 0
): GameQaReport {
  const detail = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
  const safeDuration = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const failedRecord = {
    attempted: true,
    eligiblePrivateDraft: true,
    applied: false,
    savedToAstrocade: false,
    method: 'none' as const,
    rootCause: 'Repair diagnosis did not complete before returning a validated proposal.',
    summary: 'Repair diagnosis failed unexpectedly. No patch was saved and the private draft was left unchanged.',
    patchedFiles: [],
    reasonIfSkipped: detail || 'Unknown repair diagnosis error.',
    timestamp: new Date().toISOString(),
  };
  return {
    ...report,
    finalStatus: 'NEEDS_REVIEW',
    durationMs: report.durationMs + safeDuration,
    featuresTested: [
      ...(report.featuresTested ?? []),
      {
        id: 'repair_diagnosis',
        name: 'Evidence-led repair diagnosis',
        passed: false,
        status: 'inconclusive',
        detail: 'Repair diagnosis failed before a validated patch was returned. ' + (detail || 'Unknown error.'),
        durationMs: safeDuration,
      },
    ],
    repairRecord: failedRecord,
    repairAttempts: [...(report.repairAttempts ?? []), failedRecord],
  };
}

/**
 * Select a deterministic rotating window so repeated scheduled runs do not
 * retest only the first page of drafts. The two configured London-time slots
 * should fall in separate 12-hour UTC buckets in both GMT and BST.
 */
function getRotatingEligibleWindow(
  games: GameInventoryItem[],
  limit: number,
  nowMs = Date.now()
): { ordered: GameInventoryItem[]; start: number; count: number } | null {
  if (games.length === 0) return { ordered: [], start: 0, count: 0 };
  const ordered = [...games].sort((a, b) => a.id.localeCompare(b.id));
  const requestedLimit = Number.isFinite(limit) ? Math.floor(limit) : ordered.length;
  const boundedLimit = requestedLimit <= 0
    ? ordered.length
    : Math.max(1, Math.min(ordered.length, DIRECT_INVENTORY_MAX_GAMES, requestedLimit));
  const windowsPerCycle = Math.ceil(ordered.length / boundedLimit);
  const londonParts = LONDON_ROTATION_FORMATTER.formatToParts(
    new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  );
  const part = (type: Intl.DateTimeFormatPartTypes) => londonParts.find((item) => item.type === type)?.value;
  const year = Number(part('year'));
  const month = Number(part('month'));
  const day = Number(part('day'));
  const hour = Number(part('hour'));
  if (![year, month, day, hour].every(Number.isFinite)) return null;
  const londonDayIndex = Math.floor(Date.UTC(year, month - 1, day) / (24 * 60 * 60 * 1000));
  // There are two scheduled London-local QA stages per day: midnight and the daytime stage.
  // Number them consecutively so the two stages select different windows and the next
  // day's midnight continues with the following window.
  const stage = hour < 2 ? 0 : 1;
  const slot = londonDayIndex * 2 + stage;
  // Finish the short final window before returning to the first window.
  const windowIndex = slot % windowsPerCycle;
  const start = windowIndex * boundedLimit;
  const count = Math.min(boundedLimit, ordered.length - start);
  return { ordered, start, count };
}

/** Full-inventory scan order for auto-repair runs, rotated to avoid restarting at the oldest ID. */
export function rotateEligibleGamesForRepair(
  games: GameInventoryItem[],
  limit: number,
  nowMs = Date.now()
): GameInventoryItem[] {
  const window = getRotatingEligibleWindow(games, limit, nowMs);
  if (!window) return [];
  return [...window.ordered.slice(window.start), ...window.ordered.slice(0, window.start)];
}

/**
 * Select a deterministic rotating window so repeated test-only runs do not
 * retest only the first page of drafts.
 */
export function selectRotatingEligibleGames(
  games: GameInventoryItem[],
  limit: number,
  nowMs = Date.now()
): GameInventoryItem[] {
  const window = getRotatingEligibleWindow(games, limit, nowMs);
  if (!window) return [];
  return window.ordered.slice(window.start, window.start + window.count);
}

export const UNRESOLVED_BUG_PRIORITY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/**
 * Prioritise exact game IDs with previously confirmed unresolved defects.
 * Reports touched in the last six hours are cooled down so the 02:00 stage
 * continues through new candidates instead of repeating the midnight batch.
 */
export function selectUnresolvedBugPriorityGameIds(
  previousReports: Record<string, unknown>,
  nowMs = Date.now(),
  limit = 1000,
  cooldownMs = UNRESOLVED_BUG_PRIORITY_COOLDOWN_MS
): string[] {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const boundedLimit = Math.max(1, Math.min(1000, Number.isFinite(limit) ? Math.floor(limit) : 1000));
  const boundedCooldown = Math.max(0, Number.isFinite(cooldownMs) ? cooldownMs : UNRESOLVED_BUG_PRIORITY_COOLDOWN_MS);
  const candidates: Array<{ gameId: string; lastActivityAt: number }> = [];

  for (const [gameId, rawReport] of Object.entries(previousReports)) {
    if (!gameId || !rawReport || typeof rawReport !== 'object' || Array.isArray(rawReport)) continue;
    const report = rawReport as Record<string, unknown>;
    const bugs = Array.isArray(report.bugsDiscovered) ? report.bugsDiscovered : [];
    const finalStatus = report.finalStatus;
    if (bugs.length === 0 && finalStatus !== 'FAIL') continue;

    const repair = report.repairRecord && typeof report.repairRecord === 'object' && !Array.isArray(report.repairRecord)
      ? report.repairRecord as Record<string, unknown>
      : {};
    const retest = report.retestReport && typeof report.retestReport === 'object' && !Array.isArray(report.retestReport)
      ? report.retestReport as Record<string, unknown>
      : {};
    const independentlyVerifiedAndPassed =
      repair.savedToAstrocade === true &&
      retest.ran === true &&
      retest.passed === true &&
      finalStatus === 'REPAIRED_RETEST_PASSED';
    if (independentlyVerifiedAndPassed) continue;
    const repairTimestamp = typeof repair.timestamp === 'string' ? Date.parse(repair.timestamp) : Number.NaN;
    const testedTimestamp = typeof report.testedAt === 'string' ? Date.parse(report.testedAt) : Number.NaN;
    const timestamps = [repairTimestamp, testedTimestamp].filter(Number.isFinite);
    const lastActivityAt = timestamps.length > 0 ? Math.max(...timestamps) : 0;
    if (now - lastActivityAt < boundedCooldown) continue;

    candidates.push({ gameId, lastActivityAt });
  }

  return candidates
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt || a.gameId.localeCompare(b.gameId))
    .slice(0, boundedLimit)
    .map((candidate) => candidate.gameId);
}


/** Merge explicitly requested game IDs ahead of previously unresolved IDs, capped to this run's safe candidate limit. */
export function mergeDirectInventoryPriorityGameIds(
  requested: unknown,
  unresolved: string[],
  limit = DIRECT_INVENTORY_MAX_GAMES
): string[] {
  const boundedLimit = Math.max(0, Math.min(
    DIRECT_INVENTORY_MAX_GAMES,
    Number.isFinite(limit) ? Math.floor(limit) : DIRECT_INVENTORY_MAX_GAMES
  ));
  const requestedIds = Array.isArray(requested)
    ? requested
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && id.length <= 128)
    : [];
  const unresolvedIds = unresolved
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id.length <= 128);
  return [...new Set([...requestedIds, ...unresolvedIds])].slice(0, boundedLimit);
}

// Short crash-recovery window; the live batch renews this lease while it is running.
export const DIRECT_INVENTORY_WORKER_LEASE_TTL_MS = 3 * 60 * 1000;
export const DIRECT_INVENTORY_WORKER_LEASE_HEARTBEAT_MS = 60 * 1000;

export interface DirectInventoryWorkerLeaseStore {
  acquireLock(holderId: string, ttlMs: number): Promise<boolean>;
  renewLock(holderId: string, ttlMs: number): Promise<boolean>;
  releaseLock(holderId: string): Promise<void>;
}

export type DirectInventoryWorkerLeaseResult<T> =
  | { acquired: false }
  | { acquired: true; value: T };

/**
 * Atomically reserve the existing daily_worker lease for the whole Direct
 * Inventory batch. The route's earlier status preflight is diagnostic only;
 * this atomic claim closes the race with another worker starting afterwards.
 */
export async function withDirectInventoryWorkerLease<T>(
  store: DirectInventoryWorkerLeaseStore,
  holderId: string,
  run: (assertLease: () => void) => Promise<T>,
  ttlMs = DIRECT_INVENTORY_WORKER_LEASE_TTL_MS
): Promise<DirectInventoryWorkerLeaseResult<T>> {
  const acquired = await store.acquireLock(holderId, ttlMs);
  if (!acquired) return { acquired: false };

  let leaseLostReason: string | null = null;
  let renewalInFlight: Promise<void> | null = null;
  const assertLease = (): void => {
    if (leaseLostReason) throw new Error(leaseLostReason);
  };
  const heartbeatMs = Math.max(25, Math.min(DIRECT_INVENTORY_WORKER_LEASE_HEARTBEAT_MS, Math.floor(ttlMs / 3)));
  const heartbeat = setInterval(() => {
    if (renewalInFlight || leaseLostReason) return;
    renewalInFlight = (async () => {
      let renewed = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          renewed = await store.renewLock(holderId, ttlMs);
          if (renewed) break;
        } catch {
          if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!renewed) {
        leaseLostReason = 'Direct Inventory stopped safely because its durable worker lease could not be renewed.';
      }
    })().finally(() => {
      renewalInFlight = null;
    });
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    const value = await run(assertLease);
    assertLease();
    return { acquired: true, value };
  } finally {
    clearInterval(heartbeat);
    if (renewalInFlight) await renewalInFlight;
    await store.releaseLock(holderId);
  }
}

/** Aim for five distinct games with confirmed actionable defects; never count unverified repairs. */
export const DIRECT_INVENTORY_REPAIR_TARGET = 5;

/** The run must achieve five independently verified repairs; fewer actionable defects is a shortfall, never a smaller target. */
export function calculateDirectInventoryRepairTarget(
  actionableRepairGameCount: number
): {
  repairTargetRequested: number;
  actionableRepairGameCount: number;
  repairTargetCount: number;
  repairTargetShortfall: number;
} {
  const actionable = Number.isFinite(actionableRepairGameCount)
    ? Math.max(0, Math.floor(actionableRepairGameCount))
    : 0;
  const repairTargetRequested = DIRECT_INVENTORY_REPAIR_TARGET;
  // Keep the target fixed at five. A shortage of confirmed, actionable defects
  // must remain visible as a shortfall rather than silently lowering the goal.
  const repairTargetCount = repairTargetRequested;
  return {
    repairTargetRequested,
    actionableRepairGameCount: actionable,
    repairTargetCount,
    repairTargetShortfall: Math.max(0, repairTargetRequested - actionable),
  };
}

export function hasMetDirectInventoryRepairTarget(
  autoRepair: boolean,
  repairedCount: number,
  repairTargetCount = DIRECT_INVENTORY_REPAIR_TARGET
): boolean {
  if (!Number.isFinite(repairTargetCount) || repairTargetCount < 0) return false;
  if (!Number.isFinite(repairedCount) || repairedCount < 0) return false;
  if (repairTargetCount === 0) return true;
  return autoRepair && repairedCount >= repairTargetCount;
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

export function verifyDirectInventorySnapshot(
  game: GameInventoryItem,
  pulled: PulledGameDetails,
  expectedFiles: Record<string, string>
): { verified: boolean; detail: string } {
  const eligibility = verifyStrictPrivateUnpublishedDraft(game, pulled);
  const identityMatches = pulled.id === game.id && eligibility.eligible;
  const filesMatch = fileMapsExactlyMatch(
    expectedFiles,
    pulled.id === game.id ? pulled.filesMap ?? {} : {}
  );
  return {
    verified: identityMatches && filesMatch,
    detail: [
      !identityMatches ? eligibility.reason : '',
      pulled.id !== game.id ? `Re-pulled game ID "${pulled.id}" did not match "${game.id}".` : '',
      !filesMatch ? 'Persisted files did not exactly match the proposed patched files.' : '',
    ].filter(Boolean).join(' ') || 'Exact private-draft identity and persisted files verified.',
  };
}


export function normalizeTitleScreenMotionRetest(report: GameQaReport): GameQaReport {
  const steps = report.featuresTested ?? [];
  const motion = steps.find((step) => step.id === 'motion_animation');
  if (!motion || motion.status !== 'inconclusive' || !/prior to input|before input/i.test(motion.detail)) return report;
  const gameplayProof = steps.some((step) =>
    ['pointer_controls', 'keyboard_controls', 'scoring'].includes(step.id) && step.status === 'passed'
  );
  const otherReviewReasons = (report.reviewReasons ?? []).filter((reason) =>
    reason !== `${motion.name}: ${motion.detail}`
  );
  const hasRuntimeErrors = (report.consoleErrors?.length ?? 0) > 0 ||
    (report.pageErrors?.length ?? 0) > 0 || (report.networkErrors?.length ?? 0) > 0;
  const hasFailedStep = steps.some((step) => step.status === 'failed');
  if (!report.realGameplayExecuted || !gameplayProof || otherReviewReasons.length > 0 ||
      (report.bugsDiscovered?.length ?? 0) > 0 || hasRuntimeErrors || hasFailedStep) return report;
  return {
    ...report,
    featuresTested: steps.map((step) => step.id === 'motion_animation' ? {
      ...step,
      passed: true,
      status: 'passed',
      detail: 'No passive animation was detected before input, but active gameplay interaction/state change was verified; passive idle animation is not a blocking retest condition.',
    } : step),
    reviewReasons: [],
    finalStatus: 'PASS',
  };
}

export function canStartDirectInventoryRepairPhase(
  autoRepair: boolean,
  inspectedCount: number,
  selectedCount: number,
  errors: readonly string[],
): boolean {
  return autoRepair === true &&
    errors.length === 0 &&
    Number.isInteger(inspectedCount) &&
    Number.isInteger(selectedCount) &&
    inspectedCount === selectedCount;
}

export function needsDiagnosticRepairAttempt(report: GameQaReport): boolean {
  // Inconclusive observations alone must never trigger an AI repair.
  // Deterministic source diagnostics are different: a parser-confirmed syntax
  // error is actionable even when Chromium cannot start the game, so requiring
  // realGameplayExecuted for this one evidence class would strand broken drafts.
  const hasConfirmedBug = (report.bugsDiscovered?.length ?? 0) > 0;
  const failedSteps = report.featuresTested ?? [];
  const hasFailedGameplayStep = failedSteps.some((step) =>
    step.status === 'failed' && step.id !== 'source_diagnostics'
  );
  const hasFailedDeterministicSourceDiagnostic = failedSteps.some((step) =>
    step.id === 'source_diagnostics' && step.status === 'failed'
  );
  const reportNeedsRepair = report.finalStatus === 'FAIL' || report.finalStatus === 'NEEDS_REVIEW';
  return reportNeedsRepair && (
    hasFailedDeterministicSourceDiagnostic ||
    // Bugs in bugsDiscovered are already confirmed by the QA engine. A failed
    // load, parser, page/runtime or network check can be actionable even when
    // gameplay never started; only inconclusive reviewReasons must be excluded.
    hasConfirmedBug ||
    (report.realGameplayExecuted === true && hasFailedGameplayStep)
  );
}

export const DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS = 5;

export function shouldRetrySavedRepair(
  report: GameQaReport,
  attempt: number,
  maxAttempts = DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS
): boolean {
  return Number.isInteger(attempt) && attempt >= 0 && Number.isInteger(maxAttempts) && maxAttempts > 0 &&
    attempt + 1 < maxAttempts && report.repairRecord?.savedToAstrocade === true &&
    report.retestReport?.ran === true && report.retestReport.passed === false && needsDiagnosticRepairAttempt(report);
}

async function testOne(params: {
  game: GameInventoryItem;
  bridge: DirectInventoryBridge;
  localBaseUrl: string;
  autoRepair: boolean;
  assertLease?: () => void;
  repairAttempt?: number;
  priorRepairRecords?: NonNullable<GameQaReport['repairAttempts']>;
  providerCircuitState?: RepairProviderCircuitState;
}): Promise<GameQaReport> {
  const { game, bridge, localBaseUrl, autoRepair } = params;
  const inventoryThemeReason = getForbiddenGameThemeReason(game);
  if (inventoryThemeReason) throw new Error(inventoryThemeReason);
  // Enforce the private-unpublished-draft gate before even calling pull_game.
  // This prevents published originals from being retrieved if an upstream
  // inventory mapper ever misclassifies one.
  const inventoryGate = verifyStrictPrivateUnpublishedDraft(game);
  if (!inventoryGate.eligible) throw new Error(inventoryGate.reason);
  params.assertLease?.();
  const repairAttempt = params.repairAttempt ?? 0;
  const priorRepairRecords = params.priorRepairRecords ?? [];
  const pullStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'pull_game' }));
  const pulled = await bridge.pullGameForQa(game.id);
  const pullDurationMs = Date.now() - pullStartedAt;
  console.info('[DirectInventory] stage_complete', JSON.stringify({
    gameId: game.id,
    stage: 'pull_game',
    durationMs: pullDurationMs,
    fileCount: Object.keys(pulled.filesMap ?? {}).length,
  }));
  const pulledThemeReason = getForbiddenGameThemeReason(game, pulled.summary);
  if (pulledThemeReason) throw new Error(pulledThemeReason);
  const gate = verifyStrictPrivateUnpublishedDraft(game, pulled);
  if (!gate.eligible) {
    throw new Error(gate.reason);
  }

  const originalFiles = pulled.filesMap ?? {};
  const sourceStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'source_preflight' }));
  const sourceDiagnostics = inspectSourceDeterministically(originalFiles);
  const sourceDurationMs = Date.now() - sourceStartedAt;
  console.info('[DirectInventory] stage_complete', JSON.stringify({
    gameId: game.id,
    stage: 'source_preflight',
    durationMs: sourceDurationMs,
    issueCount: sourceDiagnostics.issues.length,
    issueSummary: sourceDiagnostics.issues.slice(0, 5).map(sanitizeDiagnosticText),
    initialBrowserSkipped: !sourceDiagnostics.passed,
  }));
  // Private-draft QA must use pull_game's owner-only draft preview. Never pass
  // the public published-game URL to the private-draft browser runner or report.
  const playableUrl = game.isPrivateDraft ? undefined : (pulled.playableUrl ?? game.playableUrl);
  const draftPlayUrl = game.isPrivateDraft ? pulled.draftPlayUrl : undefined;
  // Fail fast on deterministic source errors. Avoid spending browser time trying
  // to launch code already proven syntactically invalid; after saving a repair,
  // the existing independent Chromium retest remains mandatory.
  const gameplayStartedAt = Date.now();
  if (sourceDiagnostics.passed) {
    console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'initial_chromium_gameplay' }));
  }
  let report = sourceDiagnostics.passed
    ? await runRealGameplayTest({
        game,
        filesMap: originalFiles,
        playableUrl,
        draftPlayUrl,
        localBaseUrl,
        saveScreenshot: (label, buffer) => saveScreenshotBuffer(game.id, 'Direct inventory ' + label, buffer),
      })
    : createSourceDiagnosticReport(game, playableUrl, sourceDiagnostics.issues, sourceDurationMs, pullDurationMs);
  if (sourceDiagnostics.passed) {
    // Include pull and deterministic preflight work in the whole-game duration.
    report.durationMs += pullDurationMs + sourceDurationMs;
  }
  if (sourceDiagnostics.passed) {
    console.info('[DirectInventory] stage_complete', JSON.stringify({
      gameId: game.id,
      stage: 'initial_chromium_gameplay',
      durationMs: Date.now() - gameplayStartedAt,
      finalStatus: report.finalStatus,
      realGameplayExecuted: report.realGameplayExecuted,
      executionMode: report.executionMode,
      privateDraftPreviewUrlAvailable: game.isPrivateDraft ? Boolean(draftPlayUrl) : null,
      publicPlayableUrlSuppressed: game.isPrivateDraft,
    }));
  }

  if (sourceDiagnostics.passed) {
    report.featuresTested = [
      ...(report.featuresTested ?? []),
      {
        id: 'inventory_pull',
        name: 'Retrieve complete private-draft source',
        passed: true,
        status: 'passed',
        detail: 'The private draft source was retrieved and its strict identity gate passed.',
        durationMs: pullDurationMs,
      },
      {
        id: 'source_diagnostics',
        name: 'Fast deterministic source diagnostics',
        passed: true,
        status: 'passed',
        detail: 'JavaScript and JSON source files passed deterministic syntax checks.',
        durationMs: sourceDurationMs,
      },
    ];
  }

  if (!autoRepair || !needsDiagnosticRepairAttempt(report) || !isPrivateDraftEligible(game)) {
    if (priorRepairRecords.length && report.finalStatus === 'PASS' && report.realGameplayExecuted) {
      const lastSaved = [...priorRepairRecords].reverse().find((a) => a.savedToAstrocade);
      if (lastSaved) {
        const verificationOnly = { attempted: false, eligiblePrivateDraft: true, applied: false, savedToAstrocade: false,
          method: 'none' as const, provider: lastSaved.provider,
          summary: 'Independent Chromium gameplay verification passed against the previously saved patch; no additional patch was generated.',
          patchedFiles: [], timestamp: new Date().toISOString(), retestRan: true, retestPassed: true };
        return { ...report, repairRecord: lastSaved, repairAttempts: [...priorRepairRecords, verificationOnly],
          retestReport: { ran: true, passed: true, summary: 'A fresh independent Chromium gameplay run passed against the previously saved repair.', testedAt: report.testedAt },
          finalStatus: 'REPAIRED_RETEST_PASSED' };
      }
    }
    return priorRepairRecords.length ? { ...report, repairRecord: report.repairRecord ?? priorRepairRecords[priorRepairRecords.length - 1], repairAttempts: priorRepairRecords } : report;
  }

  const diagnosisStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'repair_diagnosis' }));
  let proposal: Awaited<ReturnType<typeof generateTargetedPrivateDraftRepair>>;
  try {
    proposal = await generateTargetedPrivateDraftRepair({
      game,
      filesMap: originalFiles,
      bugs: report.bugsDiscovered,
      consoleErrors: report.consoleErrors,
      pageErrors: report.pageErrors,
      reviewReasons: report.reviewReasons ?? [],
      gameplaySteps: report.featuresTested ?? [],
      providerCircuitState: params.providerCircuitState,
    });
  } catch (error) {
    const diagnosisDurationMs = Date.now() - diagnosisStartedAt;
    console.error('[DirectInventory] stage_failed', JSON.stringify({
      gameId: game.id,
      stage: 'repair_diagnosis',
      durationMs: diagnosisDurationMs,
      error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    }));
    return createRepairDiagnosisFailureReport(report, error, diagnosisDurationMs);
  }
  const diagnosisDurationMs = Date.now() - diagnosisStartedAt;
  console.info('[DirectInventory] stage_complete', JSON.stringify({
    gameId: game.id,
    stage: 'repair_diagnosis',
    durationMs: diagnosisDurationMs,
    provider: proposal.providerUsed ?? proposal.method,
    canSafelyRepair: proposal.canSafelyRepair,
  }));
  report = {
    ...report,
    durationMs: report.durationMs + diagnosisDurationMs,
    featuresTested: [
      ...(report.featuresTested ?? []),
      {
        id: 'repair_diagnosis',
        name: 'Evidence-led repair diagnosis',
        passed: proposal.canSafelyRepair,
        status: proposal.canSafelyRepair ? 'passed' : 'inconclusive',
        detail: `Diagnosis completed using ${proposal.providerUsed ?? proposal.method}.${proposal.reasonIfSkipped ? ' ' + sanitizeDiagnosticText(proposal.reasonIfSkipped) : ''}`,
        evidence: proposal.rootCause,
        durationMs: diagnosisDurationMs,
      },
    ],
  };

  if (!proposal.canSafelyRepair) {
    const skipped = { attempted: true, eligiblePrivateDraft: true, applied: false, savedToAstrocade: false,
      method: 'none' as const, provider: proposal.providerUsed, rootCause: proposal.rootCause, summary: proposal.summary, patchedFiles: [],
      reasonIfSkipped: proposal.reasonIfSkipped || 'No safe targeted patch was generated.', timestamp: new Date().toISOString() };
    return { ...report, finalStatus: 'NEEDS_REVIEW', repairRecord: skipped, repairAttempts: [...priorRepairRecords, skipped] };
  }

  // Independently validate the complete proposed source bundle before saving anything to Astrocade.
  // The model's own confidence is not proof: reject syntax/JSON/entrypoint failures before save_draft.
  const preSaveSourceCheck = inspectSourceDeterministically(proposal.patchedFilesMap);
  if (!preSaveSourceCheck.passed) {
    return createRepairPreSaveValidationFailureReport(report, proposal, preSaveSourceCheck.issues);
  }

  // saveDraftForQa performs a fresh live-inventory visibility check and requires the fresh pull_game sync token.
  const confirmedBugEvidence = [
    ...(report.bugsDiscovered ?? []).map((bug) => `${bug.category}: ${bug.message}. Evidence: ${bug.evidence}`),
    ...(report.featuresTested ?? []).filter((step) => step.status === 'failed').map((step) => `${step.id}: ${step.detail}${step.evidence ? ` Evidence: ${step.evidence}` : ''}`),
  ].map(sanitizeDiagnosticText).filter((evidence) => evidence.trim().length > 0);
  params.assertLease?.();
  const saveStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'save_private_draft' }));
  try {
    await bridge.saveDraftForQa({
      game,
      filesMap: proposal.patchedFilesMap,
      summary: proposal.summary,
      syncToken: pulled.syncToken,
      confirmedBugEvidence,
    });
    console.info('[DirectInventory] stage_complete', JSON.stringify({
      gameId: game.id,
      stage: 'save_private_draft',
      durationMs: Date.now() - saveStartedAt,
      saved: true,
      sourceFileCount: Object.keys(proposal.patchedFilesMap).length,
      changedFileCount: proposal.patchedFileRecords.length,
    }));
  } catch (error) {
    console.error('[DirectInventory] stage_failed', JSON.stringify({
      gameId: game.id,
      stage: 'save_private_draft',
      durationMs: Date.now() - saveStartedAt,
      error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    }));
    const failedSave = createRepairSaveFailureReport(report, proposal, error);
    return { ...failedSave, repairAttempts: [...priorRepairRecords, ...(failedSave.repairRecord ? [failedSave.repairRecord] : [])] };
  }

  // Never test the in-memory proposal as proof of a saved repair. Re-pull and compare every persisted file.
  let repulled: PulledGameDetails;
  const verifyStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'verify_persisted_files' }));
  try {
    repulled = await bridge.pullGameForQa(game.id);
    console.info('[DirectInventory] stage_complete', JSON.stringify({
      gameId: game.id,
      stage: 'verify_persisted_files',
      durationMs: Date.now() - verifyStartedAt,
      pulled: true,
    }));
  } catch (error) {
    console.error('[DirectInventory] stage_failed', JSON.stringify({
      gameId: game.id,
      stage: 'verify_persisted_files',
      durationMs: Date.now() - verifyStartedAt,
      error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    }));
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: proposal.method,
        provider: proposal.providerUsed,
        rootCause: proposal.rootCause,
        summary: 'save_draft returned, but the follow-up pull_game failed. Persisted repair is unverified and gameplay retest was withheld.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        timestamp: new Date().toISOString(),
      },
      repairAttempts: [...priorRepairRecords, { attempted: true, eligiblePrivateDraft: true, applied: false, savedToAstrocade: false,
        method: proposal.method, provider: proposal.providerUsed, rootCause: proposal.rootCause,
        summary: 'Save returned, but follow-up pull failed; persistence was not verified.', patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)), timestamp: new Date().toISOString() }],
    };
  }

  const persistedFiles = repulled.filesMap ?? {};
  let persistedSnapshot = verifyDirectInventorySnapshot(game, repulled, proposal.patchedFilesMap);
  if (!persistedSnapshot.verified && repulled.id === game.id &&
      verifyStrictPrivateUnpublishedDraft(game, repulled).eligible && repulled.syncToken &&
      repulled.syncToken !== pulled.syncToken) {
    console.warn('[DirectInventory] save_acknowledged_but_patch_missing; retrying once with fresh sync token', JSON.stringify({
      gameId: game.id,
      detail: sanitizeDiagnosticText(persistedSnapshot.detail),
    }));
    let retrySaveError: string | undefined;
    try {
      await bridge.saveDraftForQa({
        game,
        filesMap: proposal.patchedFilesMap,
        summary: proposal.summary.slice(0, 190) + ' (retry)',
        syncToken: repulled.syncToken,
        confirmedBugEvidence,
      });
    } catch (retryError) {
      retrySaveError = sanitizeDiagnosticText(retryError instanceof Error ? retryError.message : String(retryError));
    }
    // A timed-out save may have landed remotely; always make one final pull
    // before deciding that the patch was not persisted.
    try {
      repulled = await bridge.pullGameForQa(game.id);
      persistedSnapshot = verifyDirectInventorySnapshot(game, repulled, proposal.patchedFilesMap);
    } catch (repullRetryError) {
      console.error('[DirectInventory] repair_save_retry_unverified', JSON.stringify({
        gameId: game.id,
        saveError: retrySaveError,
        repullError: sanitizeDiagnosticText(repullRetryError instanceof Error ? repullRetryError.message : String(repullRetryError)),
      }));
    }
    if (retrySaveError && !persistedSnapshot.verified) {
      console.error('[DirectInventory] repair_save_retry_failed', JSON.stringify({
        gameId: game.id,
        error: retrySaveError,
      }));
    }
  }
  if (!persistedSnapshot.verified) {
    console.error('[DirectInventory] stage_failed', JSON.stringify({
      gameId: game.id,
      stage: 'verify_persisted_files',
      durationMs: Date.now() - verifyStartedAt,
      detail: sanitizeDiagnosticText(persistedSnapshot.detail),
    }));
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: false,
        savedToAstrocade: false,
        method: proposal.method,
        provider: proposal.providerUsed,
        rootCause: proposal.rootCause,
        summary: 'save_draft returned, but the subsequent pull_game did not exactly match every proposed saved file. Persistence is unverified and retest was withheld.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: persistedSnapshot.detail,
        timestamp: new Date().toISOString(),
      },
      repairAttempts: [...priorRepairRecords, { attempted: true, eligiblePrivateDraft: true, applied: false, savedToAstrocade: false,
        method: proposal.method, provider: proposal.providerUsed, rootCause: proposal.rootCause,
        summary: 'Save returned, but persisted files did not exactly match the proposed patch.', patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: persistedSnapshot.detail, timestamp: new Date().toISOString() }],
    };
  }

  const retestStartedAt = Date.now();
  console.info('[DirectInventory] stage_started', JSON.stringify({ gameId: game.id, stage: 'independent_chromium_retest' }));
  try {
    const rawRetest = await runRealGameplayTest({
      game,
      filesMap: persistedFiles,
      playableUrl: game.isPrivateDraft ? undefined : (repulled.playableUrl ?? report.playableUrl ?? game.playableUrl),
      draftPlayUrl: game.isPrivateDraft ? repulled.draftPlayUrl : undefined,
      localBaseUrl,
      saveScreenshot: (label, buffer) => saveScreenshotBuffer(game.id, 'Direct inventory retest ' + label, buffer),
    });
    const retest = normalizeTitleScreenMotionRetest(rawRetest);
    console.info('[DirectInventory] stage_complete', JSON.stringify({
      gameId: game.id,
      stage: 'independent_chromium_retest',
      durationMs: Date.now() - retestStartedAt,
      finalStatus: retest.finalStatus,
      executionMode: retest.executionMode,
      privateDraftPreviewUrlAvailable: game.isPrivateDraft ? Boolean(repulled.draftPlayUrl) : null,
      publicPlayableUrlSuppressed: game.isPrivateDraft,
    }));
    const passed = retest.finalStatus === 'PASS';
    const diagnostics = mergeRetestDiagnostics(report, retest);
    const saved = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: true,
      savedToAstrocade: true,
      method: proposal.method,
      provider: proposal.providerUsed,
      rootCause: proposal.rootCause,
      summary: proposal.summary,
      patchedFiles: proposal.patchedFileRecords,
      timestamp: new Date().toISOString(),
      retestRan: true,
      retestPassed: passed,
    };
    const history = [...priorRepairRecords, saved];
    const finalReport: GameQaReport = {
      ...retest,
      // Preserve the initial source/pull/diagnosis timings alongside the independent
      // gameplay retest so a report explains the whole repair path, not only Chromium.
      featuresTested: [...(report.featuresTested ?? []), ...(retest.featuresTested ?? [])],
      durationMs: report.durationMs + retest.durationMs,
      bugsDiscovered: diagnostics.bugsDiscovered,
      reviewReasons: diagnostics.reviewReasons,
      repairRecord: saved,
      repairAttempts: history,
      retestReport: {
        ran: true,
        passed,
        summary: passed
          ? 'Persisted files matched exactly and passed real Chromium gameplay retest.'
          : 'Persisted files matched, but real Chromium gameplay retest still found issues.',
        testedAt: retest.testedAt,
        finalStatus: retest.finalStatus,
        bugsDiscovered: retest.bugsDiscovered ?? [],
        reviewReasons: retest.reviewReasons ?? [],
        failedSteps: diagnostics.failedSteps,
      },
      finalStatus: passed ? 'REPAIRED_RETEST_PASSED' : 'NEEDS_REVIEW',
    };
    if (shouldRetrySavedRepair(finalReport, repairAttempt)) {
      // Keep repairing from the freshly re-pulled private draft, not the previous
      // in-memory proposal. Every cycle must save, exactly re-pull, and independently
      // retest before another patch is allowed.
      console.warn('[DirectInventory] repair_retry_scheduled', JSON.stringify({
        gameId: game.id,
        nextAttempt: repairAttempt + 2,
        maxAttempts: DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS,
        reason: 'Saved repair failed independent Chromium retest with actionable evidence remaining.',
      }));
      try {
        return await testOne({ ...params, repairAttempt: repairAttempt + 1, priorRepairRecords: history });
      } catch (retryError) {
        return {
          ...finalReport,
          finalStatus: 'NEEDS_REVIEW',
          reviewReasons: [
            ...(finalReport.reviewReasons ?? []),
            'Follow-up repair cycle stopped safely: ' +
              sanitizeDiagnosticText(retryError instanceof Error ? retryError.message : String(retryError)),
          ],
          repairAttempts: history,
        };
      }
    }
    if (repairAttempt + 1 >= DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS &&
        finalReport.finalStatus !== 'REPAIRED_RETEST_PASSED' &&
        needsDiagnosticRepairAttempt(finalReport)) {
      const limitReason = `Repair safety limit reached after ${DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS} independently saved and retested attempts. The game remains NEEDS_REVIEW; the run cannot be marked complete while actionable errors remain.`;
      console.warn('[DirectInventory] repair_retry_limit_reached', JSON.stringify({
        gameId: game.id,
        attempts: DIRECT_INVENTORY_MAX_REPAIR_ATTEMPTS,
        unresolved: true,
      }));
      return {
        ...finalReport,
        finalStatus: 'NEEDS_REVIEW',
        reviewReasons: [...new Set([...(finalReport.reviewReasons ?? []), limitReason])],
        featuresTested: [...(finalReport.featuresTested ?? []), {
          id: 'repair_retry_limit',
          name: 'Repair retry safety limit',
          passed: false,
          status: 'inconclusive',
          detail: limitReason,
          durationMs: 0,
        }],
      };
    }
    return finalReport;
  } catch (error) {
    console.error('[DirectInventory] stage_failed', JSON.stringify({
      gameId: game.id,
      stage: 'independent_chromium_retest',
      durationMs: Date.now() - retestStartedAt,
      error: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
    }));
    return {
      ...report,
      finalStatus: 'NEEDS_REVIEW',
      repairRecord: {
        attempted: true,
        eligiblePrivateDraft: true,
        applied: true,
        savedToAstrocade: true,
        method: proposal.method,
        provider: proposal.providerUsed,
        rootCause: proposal.rootCause,
        summary: 'Persisted files matched the proposed repair, but the post-save gameplay retest could not complete.',
        patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)),
        timestamp: new Date().toISOString(),
      },
      retestReport: { ran: false, passed: false, summary: 'Retest could not complete after exact persisted-file verification.', testedAt: new Date().toISOString() },
      repairAttempts: [...priorRepairRecords, { attempted: true, eligiblePrivateDraft: true, applied: true, savedToAstrocade: true,
        method: proposal.method, provider: proposal.providerUsed, rootCause: proposal.rootCause,
        summary: 'Saved patch, but post-save gameplay retest could not complete.', patchedFiles: proposal.patchedFileRecords,
        reasonIfSkipped: sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)), timestamp: new Date().toISOString(),
        retestRan: false, retestPassed: false }],
    };
  }
}

export function filterSafePrivateDraftCandidates(games: GameInventoryItem[]): GameInventoryItem[] {
  return games.filter((game) =>
    !getForbiddenGameThemeReason(game) &&
    isPrivateDraftEligible(game) &&
    verifyStrictPrivateUnpublishedDraft(game).eligible
  );
}

export function getDirectInventoryReports(): Record<string, GameQaReport> {
  return loadReports();
}

export async function runDirectInventoryTestAndRepair(params: {
  games: GameInventoryItem[];
  assertLease?: () => void;
  bridge: DirectInventoryBridge;
  localBaseUrl: string;
  autoRepair?: boolean;
  maxGames?: number;
  batchIndex?: number;
  batchSize?: number;
  /** Previously confirmed unresolved defect IDs, ordered oldest first. */
  priorityGameIds?: string[];
  persistReports?: (reports: Record<string, GameQaReport>) => Promise<void>;
  /** Test seam: replace the per-game runner without invoking external services. */
  runTestOne?: (params: Parameters<typeof testOne>[0]) => Promise<GameQaReport>;
}): Promise<DirectInventoryRun> {
  if (activeRun) {
    throw new Error('A Direct Inventory Test & Repair run is already active.');
  }
  const run = (async (): Promise<DirectInventoryRun> => {
    const startedAt = new Date().toISOString();
    const runId = 'direct-' + Date.now().toString(36);
    // One shared circuit per batch: after any provider returns a quota/auth failure,
    // later games skip repeated doomed calls to that same provider.
    const providerCircuitState = createRepairProviderCircuitState();
    const reports = loadReports();
    const eligible = filterSafePrivateDraftCandidates(params.games);
    const orderedEligible = [...eligible].sort((a, b) => a.id.localeCompare(b.id));
    const isBatchMode = Number.isInteger(params.batchIndex) && Number.isInteger(params.batchSize);
    const batchIndex = isBatchMode ? Math.max(0, Math.floor(params.batchIndex as number)) : null;
    const batchSize = isBatchMode ? Math.max(1, Math.min(100, Math.floor(params.batchSize as number))) : orderedEligible.length;
    const batchStart = batchIndex === null ? 0 : batchIndex * batchSize;
    const candidatePool = batchIndex === null ? orderedEligible : orderedEligible.slice(batchStart, batchStart + batchSize);
    const requestedLimit = Number.isFinite(params.maxGames) ? Math.floor(params.maxGames as number) : candidatePool.length;
    const limit = candidatePool.length === 0 ? 0 :
      Math.max(1, Math.min(candidatePool.length, DIRECT_INVENTORY_MAX_GAMES,
        Number.isFinite(params.maxGames) && requestedLimit > 0 ? requestedLimit : DIRECT_INVENTORY_MAX_GAMES));
    const eligibleById = new Map(candidatePool.map((game) => [game.id, game]));
    const priorityEligible: GameInventoryItem[] = [];
    const seenPriorityIds = new Set<string>();
    for (const gameId of params.priorityGameIds ?? []) {
      if (seenPriorityIds.has(gameId)) continue;
      seenPriorityIds.add(gameId);
      const game = eligibleById.get(gameId);
      if (game) priorityEligible.push(game);
    }
    const rotating = selectRotatingEligibleGames(candidatePool, limit);
    const prioritySet = new Set(priorityEligible.map((game) => game.id));
    const remainingEligible = params.autoRepair === true
      ? rotateEligibleGamesForRepair(candidatePool, limit)
      : rotating;
    const selected = [
      ...priorityEligible,
      ...remainingEligible.filter((game) => !prioritySet.has(game.id)),
    ].slice(0, limit);
    const selectedPriorityGameIds = selected.filter((game) => prioritySet.has(game.id)).map((game) => game.id);
    const runReports: GameQaReport[] = [];
    const errors: string[] = [];
    const selectedIds = new Set(selected.map((game) => game.id));
    const skippedGames: DirectInventorySkippedGame[] = params.games
      .filter((game) => !selectedIds.has(game.id))
      .map((game) => {
        const themeReason = getForbiddenGameThemeReason(game);
        const eligibility = verifyStrictPrivateUnpublishedDraft(game);
        return {
          gameId: game.id,
          title: game.title,
          reason: themeReason || (eligibility.eligible
            ? batchIndex !== null && !candidatePool.some((candidate) => candidate.id === game.id)
              ? 'Scheduled for a later sequential full-catalogue batch.'
              : 'Not selected in this bounded rotating candidate window.'
            : sanitizeDiagnosticText(eligibility.reason || 'Not an eligible private unpublished draft.')),
        };
      });
    let processedCount = 0;

    for (const game of selected) {
      params.assertLease?.();
      processedCount++;
      const gameStartedAt = Date.now();
      console.info('[DirectInventory] game_started', JSON.stringify({
        gameId: game.id,
        title: game.title,
        processedCount,
        eligibleCount: eligible.length,
        phase: 'read_only_inspection',
        autoRepair: false,
      }));
      try {
        const runGameTest = params.runTestOne ?? testOne;
        const report = await runGameTest({
          game,
          bridge: params.bridge,
          localBaseUrl: params.localBaseUrl,
          // Phase one is always read-only for the entire selected batch.
          autoRepair: false,
          assertLease: params.assertLease,
          providerCircuitState,
        });
        params.assertLease?.();
        reports[game.id] = report;
        runReports.push(report);
        console.info('[DirectInventory] game_processed', JSON.stringify({
          gameId: game.id,
          title: game.title,
          processedCount,
          eligibleCount: eligible.length,
          durationMs: Date.now() - gameStartedAt,
          finalStatus: report.finalStatus,
          realGameplayExecuted: report.realGameplayExecuted,
          provider: report.repairRecord?.provider ?? report.repairAttempts?.[report.repairAttempts.length - 1]?.provider,
          savedToAstrocade: report.repairRecord?.savedToAstrocade === true,
          retestPassed: report.retestReport?.passed === true,
        }));
        persistReports(reports);
        if (params.persistReports) {
          try {
            // Persist only the newly completed report. The Firestore adapter writes one document per game,
            // so passing the full historical map here would cause quadratic writes across a batch.
            await params.persistReports({ [game.id]: report });
          } catch (storageError) {
            const detail = sanitizeDiagnosticText(storageError instanceof Error ? storageError.message : String(storageError));
            errors.push('Durable Direct Inventory report persistence failed after ' + game.id + ': ' + detail);
            break;
          }
        }
        console.info('[DirectInventory] reports_persisted', JSON.stringify({
          processedCount,
          eligibleCount: eligible.length,
          durable: Boolean(params.persistReports),
        }));
      } catch (error) {
        const reason = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
        console.error('[DirectInventory] game_error', JSON.stringify({
          gameId: game.id,
          title: game.title,
          processedCount,
          eligibleCount: eligible.length,
          durationMs: Date.now() - gameStartedAt,
          error: reason,
        }));
        skippedGames.push({ gameId: game.id, title: game.title, reason });
        errors.push(game.id + ': ' + reason);
      }
    }

    // Phase two starts only after the complete selected batch has finished its
    // read-only inspection and all reports have been durably recorded. Each repair
    // candidate is re-pulled and independently gameplay-tested again by testOne
    // before any repair proposal can be generated or saved.
    if (canStartDirectInventoryRepairPhase(params.autoRepair === true, runReports.length, selected.length, errors)) {
      const repairCandidates = selected.filter((game) => {
        const report = runReports.find((item) => item.gameId === game.id);
        return Boolean(report && needsDiagnosticRepairAttempt(report) && isPrivateDraftEligible(game));
      });
      console.info('[DirectInventory] repair_phase_started', JSON.stringify({
        inspectedCount: runReports.length,
        selectedCount: selected.length,
        repairCandidateCount: repairCandidates.length,
      }));
      const runGameTest = params.runTestOne ?? testOne;
      for (const game of repairCandidates) {
        params.assertLease?.();
        const inspectionReport = runReports.find((item) => item.gameId === game.id);
        const reportIndex = runReports.findIndex((item) => item.gameId === game.id);
        if (!inspectionReport || reportIndex < 0) continue;
        const repairStartedAt = Date.now();
        console.info('[DirectInventory] repair_phase_game_started', JSON.stringify({
          gameId: game.id,
          title: game.title,
          initialStatus: inspectionReport.finalStatus,
        }));
        try {
          const repairedReport = await runGameTest({
            game,
            bridge: params.bridge,
            localBaseUrl: params.localBaseUrl,
            autoRepair: true,
            assertLease: params.assertLease,
            providerCircuitState,
          });
          params.assertLease?.();
          reports[game.id] = repairedReport;
          runReports[reportIndex] = repairedReport;
          persistReports(reports);
          if (params.persistReports) {
            await params.persistReports({ [game.id]: repairedReport });
          }
          console.info('[DirectInventory] repair_phase_game_complete', JSON.stringify({
            gameId: game.id,
            title: game.title,
            durationMs: Date.now() - repairStartedAt,
            finalStatus: repairedReport.finalStatus,
            repairAttempted: repairedReport.repairRecord?.attempted === true ||
              (repairedReport.repairAttempts ?? []).some((attempt) => attempt.attempted === true),
            savedToAstrocade: repairedReport.repairRecord?.savedToAstrocade === true,
            retestPassed: repairedReport.retestReport?.passed === true,
          }));
          const verifiedRepairCount = summarizeDirectInventoryReports(runReports).successfulRetestCount;
          if (verifiedRepairCount >= DIRECT_INVENTORY_REPAIR_TARGET) {
            console.info('[DirectInventory] repair_target_reached', JSON.stringify({
              verifiedRepairCount,
              repairTarget: DIRECT_INVENTORY_REPAIR_TARGET,
              remainingCandidatesSkipped: repairCandidates.length - repairCandidates.indexOf(game) - 1,
              reason: 'Five distinct games have been saved, re-pulled, and independently retested successfully.',
            }));
            break;
          }
        } catch (error) {
          const reason = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error));
          errors.push('Repair phase ' + game.id + ': ' + reason);
          console.error('[DirectInventory] repair_phase_game_error', JSON.stringify({
            gameId: game.id,
            title: game.title,
            durationMs: Date.now() - repairStartedAt,
            error: reason,
          }));
          // A persistence or lease failure must stop all further repair writes.
          break;
        }
      }
      console.info('[DirectInventory] repair_phase_complete', JSON.stringify({
        inspectedCount: runReports.length,
        repairCandidateCount: repairCandidates.length,
      }));
    } else if (params.autoRepair === true) {
      console.warn('[DirectInventory] repair_phase_skipped', JSON.stringify({
        inspectedCount: runReports.length,
        selectedCount: selected.length,
        processedCount,
        errors: errors.length,
        reason: 'The complete read-only inspection phase did not finish cleanly; no repairs were started.',
      }));
    }

    // Identify every selected game not reached because of an execution or
    // persistence failure. A successful repair never truncates the candidate window.
    for (const game of selected.slice(processedCount)) {
      skippedGames.push({
        gameId: game.id,
        title: game.title,
        reason: 'Not processed before this run stopped; inspect the run error or candidate cap.',
      });
    }
    const skippedCount = skippedGames.length;
    const batchSkippedCount = 0;
    const remainingEligibleDraftCount = Math.max(0, eligible.length - Math.min(eligible.length, batchStart + selected.length));
    const batchCount = batchIndex === null ? 1 : Math.max(1, Math.ceil(eligible.length / batchSize));
    const reportMetrics = summarizeDirectInventoryReports(runReports);
    const testedCount = reportMetrics.testedCount;
    const repairedCount = reportMetrics.successfulRetestCount;
    const actionableRepairGameCount = runReports.filter((report) =>
      (report.bugsDiscovered?.length ?? 0) > 0 ||
      (report.featuresTested ?? []).some((step) => step.status === 'failed')
    ).length;
    const repairTarget = calculateDirectInventoryRepairTarget(actionableRepairGameCount);
    const repairTargetCount = repairTarget.repairTargetCount;
    const repairTargetMet = hasMetDirectInventoryRepairTarget(params.autoRepair === true, repairedCount, repairTargetCount);
    if (!repairTargetMet) {
      errors.push(`Verified repair target not met: ${repairedCount}/${repairTargetCount} distinct games were saved and passed independent retesting. No unverified or merely attempted repair is counted.`);
    }
    const passedCount = runReports.filter((report) => report.finalStatus === 'PASS').length;
    const failedCount = runReports.filter((report) => report.finalStatus === 'FAIL').length;
    const needsReviewCount = runReports.filter((report) => report.finalStatus === 'NEEDS_REVIEW').length;
    if (hasUnresolvedDirectInventoryOutcomes(runReports)) {
      errors.push(`Unresolved QA outcomes remain: ${failedCount} FAIL and ${needsReviewCount} NEEDS_REVIEW report(s). These must be repaired or explicitly cleared before the run can be green.`);
    }
    const deferredCount = countQuotaDeferredReports(runReports);
    const completedAt = new Date().toISOString();
    return {
      runId, startedAt, completedAt,
      // Partial QA outcomes remain explicit in the report, but do not turn a safely
      // executed and durably persisted candidate batch into an infrastructure failure.
      status: errors.length > 0 || deferredCount > 0
        ? runReports.length > 0 ? 'partial' : 'failed'
        : 'completed',
      inventoryCount: params.games.length,
      eligibleDraftCount: eligible.length,
      batchIndex: batchIndex ?? undefined,
      batchSize,
      batchCount,
      batchEligibleDraftCount: selected.length,
      batchSkippedCount,
      remainingEligibleDraftCount,
      batchComplete: remainingEligibleDraftCount === 0,
      priorityDraftCount: selectedPriorityGameIds.length,
      priorityGameIds: selectedPriorityGameIds,
      retrievedCount: reportMetrics.retrievedCount,
      inspectedCount: reportMetrics.inspectedCount,
      testedCount,
      confirmedBugCount: reportMetrics.confirmedBugCount,
      repairAttemptedCount: reportMetrics.repairAttemptedCount,
      patchAppliedCount: reportMetrics.patchAppliedCount,
      savedVerifiedCount: reportMetrics.savedVerifiedCount,
      retestedCount: reportMetrics.retestedCount,
      successfulRetestCount: reportMetrics.successfulRetestCount,
      passedCount, failedCount, repairedCount,
      repairTargetRequested: repairTarget.repairTargetRequested,
      actionableRepairGameCount: repairTarget.actionableRepairGameCount,
      repairTargetCount,
      repairTargetShortfall: repairTarget.repairTargetShortfall,
      repairTargetMet,
      needsReviewCount, skippedCount, skippedGames, deferredCount,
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

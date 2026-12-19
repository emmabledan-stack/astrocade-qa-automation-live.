import fs from 'node:fs';
import path from 'node:path';
import { assertQaToolAllowed, isPrivateDraftEligible, sanitizeDiagnosticText, verifyStrictPrivateUnpublishedDraft } from '../lib/mcpSafety.ts';
import type { GameBugReport, GameInventoryItem, GameQaReport, PulledGameDetails } from '../types/astrocade.ts';
import { runRealGameplayTest } from './browserRunner.ts';
import { saveScreenshotBuffer } from './qaStore.ts';
import { generateTargetedPrivateDraftRepair } from './repairService.ts';
import { verifyPersistedRepairFiles } from './repairVerification.ts';

const QA_DATA_DIR = path.resolve(process.cwd(), '.qa-data');
const AUDIT_FILE = path.join(QA_DATA_DIR, 'repair-audit.json');

export interface StructuredQaReportPayload {
  schema_version: string;
  generated_at: string;
  game_title: string;
  game_id: string;
  visibility: 'private_draft' | 'published';
  qa_status: 'PASS' | 'FAIL' | 'NEEDS_REVIEW' | 'REPAIRED_RETEST_PASSED' | 'NOT_TESTED';
  actual_gameplay_executed: boolean;
  test_environment?: string;
  loading_result?: string;
  controls_tested?: string[];
  features_tested?: any[];
  observed_behaviour?: string;
  confirmed_errors: Array<{
    id: string;
    severity: string;
    category: string;
    message: string;
    evidence: string;
    sourceHint?: string;
  }>;
  reproduction_steps?: string[];
  screenshots?: any[];
  console_errors?: string[];
  page_errors?: string[];
  network_errors?: string[];
  confidence_level?: string;
  repair_history?: any;
  retest_results?: any;
  manual_review_required?: boolean;
  review_reasons?: string[];
}

export interface RepairAuditRecord {
  reportId: string;
  gameId: string;
  gameTitle: string;
  visibility: 'private_draft' | 'published';
  qaStatus: string;
  sourceGeneratedAt?: string;
  receivedAt: string;
  status:
    | 'received'
    | 'rejected'
    | 'awaiting_verification'
    | 'verified_confirmed'
    | 'repair_in_progress'
    | 'saved'
    | 'retested_passed'
    | 'retested_failed'
    | 'needs_review';
  eligibilityPassed: boolean;
  rejectionReason?: string;
  independentVerificationResult?: {
    verified: boolean;
    draftIdentityConfirmed: boolean;
    detail: string;
    inspectedFiles: string[];
  };
  confirmedErrors?: GameBugReport[];
  repairRecord?: any;
  retestReport?: any;
  finalStatus?: string;
  updatedAt: string;
}

export function verifyIndependentRepairSnapshot(
  game: GameInventoryItem,
  pulled: PulledGameDetails,
  expectedFiles: Record<string, string>
): {
  verified: boolean;
  draftIdentityConfirmed: boolean;
  detail: string;
  inspectedFiles: string[];
  missingFiles: string[];
  mismatchedFiles: string[];
} {
  const eligibility = verifyStrictPrivateUnpublishedDraft(game, pulled);
  const identityConfirmed = pulled.id === game.id && eligibility.eligible;
  const files = verifyPersistedRepairFiles(
    expectedFiles,
    pulled.id === game.id ? pulled.filesMap : undefined
  );
  const inspectedFiles = Object.keys(pulled.filesMap ?? {});
  const detail = [
    !identityConfirmed ? eligibility.reason : '',
    files.missingFiles.length ? `missing patched files: ${files.missingFiles.join(', ')}` : '',
    files.mismatchedFiles.length ? `content mismatch: ${files.mismatchedFiles.join(', ')}` : '',
    pulled.id !== game.id ? `re-pulled game ID "${pulled.id}" did not match "${game.id}"` : '',
  ].filter(Boolean).join('; ');
  return {
    verified: identityConfirmed && files.verified,
    draftIdentityConfirmed: identityConfirmed,
    detail: detail || 'Exact private-draft identity, fresh sync token, and patched file contents verified.',
    inspectedFiles,
    missingFiles: files.missingFiles,
    mismatchedFiles: files.mismatchedFiles,
  };
}

interface RepairAuditStore {
  reports: Record<string, RepairAuditRecord>;
  stats: {
    received: number;
    rejected: number;
    awaitingVerification: number;
    confirmedBugs: number;
    repairsInProgress: number;
    saved: number;
    retestedPassed: number;
    retestedFailed: number;
    needsReview: number;
  };
}

function ensureQaDir(): void {
  fs.mkdirSync(QA_DATA_DIR, { recursive: true });
}

export function loadRepairAuditStore(): RepairAuditStore {
  try {
    ensureQaDir();
    if (!fs.existsSync(AUDIT_FILE)) {
      return {
        reports: {},
        stats: {
          received: 0,
          rejected: 0,
          awaitingVerification: 0,
          confirmedBugs: 0,
          repairsInProgress: 0,
          saved: 0,
          retestedPassed: 0,
          retestedFailed: 0,
          needsReview: 0,
        },
      };
    }
    const raw = fs.readFileSync(AUDIT_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RepairAuditStore>;
    return {
      reports: parsed.reports && typeof parsed.reports === 'object' ? parsed.reports : {},
      stats: {
        received: parsed.stats?.received ?? 0,
        rejected: parsed.stats?.rejected ?? 0,
        awaitingVerification: parsed.stats?.awaitingVerification ?? 0,
        confirmedBugs: parsed.stats?.confirmedBugs ?? 0,
        repairsInProgress: parsed.stats?.repairsInProgress ?? 0,
        saved: parsed.stats?.saved ?? 0,
        retestedPassed: parsed.stats?.retestedPassed ?? 0,
        retestedFailed: parsed.stats?.retestedFailed ?? 0,
        needsReview: parsed.stats?.needsReview ?? 0,
      },
    };
  } catch {
    return {
      reports: {},
      stats: {
        received: 0,
        rejected: 0,
        awaitingVerification: 0,
        confirmedBugs: 0,
        repairsInProgress: 0,
        saved: 0,
        retestedPassed: 0,
        retestedFailed: 0,
        needsReview: 0,
      },
    };
  }
}

export function persistRepairAuditStore(store: RepairAuditStore): void {
  ensureQaDir();
  const tmp = `${AUDIT_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, AUDIT_FILE);
}

export function recalculateStats(store: RepairAuditStore): void {
  const stats = {
    received: 0,
    rejected: 0,
    awaitingVerification: 0,
    confirmedBugs: 0,
    repairsInProgress: 0,
    saved: 0,
    retestedPassed: 0,
    retestedFailed: 0,
    needsReview: 0,
  };

  for (const r of Object.values(store.reports)) {
    stats.received++;
    switch (r.status) {
      case 'rejected':
        stats.rejected++;
        break;
      case 'awaiting_verification':
        stats.awaitingVerification++;
        break;
      case 'verified_confirmed':
        stats.confirmedBugs++;
        break;
      case 'repair_in_progress':
        stats.repairsInProgress++;
        break;
      case 'saved':
        break;
      case 'retested_passed':
        stats.retestedPassed++;
        break;
      case 'retested_failed':
        stats.retestedFailed++;
        break;
      case 'needs_review':
        stats.needsReview++;
        break;
    }
    if (r.status === 'saved' || r.repairRecord?.savedToAstrocade === true) stats.saved++;
  }
  store.stats = stats;
}

export function validateAndReceiveQaReport(payload: unknown): {
  valid: boolean;
  reportId?: string;
  record?: RepairAuditRecord;
  error?: string;
} {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, error: 'Report payload must be a JSON object.' };
  }

  const p = payload as Record<string, unknown>;

  if (p.schema_version !== '1.0.0') {
    return { valid: false, error: `Unsupported schema version: "${String(p.schema_version)}". Expected "1.0.0".` };
  }

  if (typeof p.game_id !== 'string' || !p.game_id.trim()) {
    return { valid: false, error: 'Missing or invalid game_id.' };
  }

  if (typeof p.game_title !== 'string' || !p.game_title.trim()) {
    return { valid: false, error: 'Missing or invalid game_title.' };
  }

  if (typeof p.generated_at !== 'string' || !p.generated_at.trim() || !Number.isFinite(Date.parse(p.generated_at))) {
    return { valid: false, error: 'Missing or invalid generated_at timestamp.' };
  }

  if (p.visibility !== 'private_draft' && p.visibility !== 'published') {
    return { valid: false, error: 'visibility must be exactly "private_draft" or "published".' };
  }

  const validStatuses = ['PASS', 'FAIL', 'NEEDS_REVIEW', 'REPAIRED_RETEST_PASSED', 'NOT_TESTED'];
  if (typeof p.qa_status !== 'string' || !validStatuses.includes(p.qa_status)) {
    return { valid: false, error: `Invalid qa_status: "${String(p.qa_status)}".` };
  }

  if (typeof p.actual_gameplay_executed !== 'boolean') {
    return { valid: false, error: 'actual_gameplay_executed must be a boolean.' };
  }

  if (!Array.isArray(p.confirmed_errors)) {
    return { valid: false, error: 'confirmed_errors must be an array.' };
  }

  const allowedCategories = new Set([
    'load_failure', 'asset_failure', 'runtime_error',
    'frozen_gameplay', 'broken_controls', 'feature_failure',
  ]);
  const allowedSeverities = new Set(['critical', 'major', 'minor']);
  const confirmedErrors: GameBugReport[] = [];
  for (const [index, rawError] of p.confirmed_errors.entries()) {
    if (!rawError || typeof rawError !== 'object' || Array.isArray(rawError)) {
      return { valid: false, error: `confirmed_errors[${index}] must be an object.` };
    }
    const bug = rawError as Record<string, unknown>;
    if (typeof bug.id !== 'string' || !bug.id.trim()) {
      return { valid: false, error: `confirmed_errors[${index}].id is required.` };
    }
    if (typeof bug.severity !== 'string' || !allowedSeverities.has(bug.severity)) {
      return { valid: false, error: `confirmed_errors[${index}].severity is invalid.` };
    }
    if (typeof bug.category !== 'string' || !allowedCategories.has(bug.category)) {
      return { valid: false, error: `confirmed_errors[${index}].category is invalid.` };
    }
    if (typeof bug.message !== 'string' || !bug.message.trim()) {
      return { valid: false, error: `confirmed_errors[${index}].message is required.` };
    }
    if (typeof bug.evidence !== 'string' || !bug.evidence.trim()) {
      return { valid: false, error: `confirmed_errors[${index}].evidence is required for confirmed bugs.` };
    }
    confirmedErrors.push({
      id: sanitizeDiagnosticText(bug.id),
      severity: bug.severity as GameBugReport['severity'],
      category: bug.category as GameBugReport['category'],
      message: sanitizeDiagnosticText(bug.message),
      evidence: sanitizeDiagnosticText(bug.evidence),
      ...(typeof bug.sourceHint === 'string' && bug.sourceHint.trim()
        ? { sourceHint: sanitizeDiagnosticText(bug.sourceHint) }
        : {}),
    });
  }

  const gameId = p.game_id.trim();
  const reportId = `rep-${gameId}-${Date.now().toString(36)}`;
  const receivedAt = new Date().toISOString();

  const store = loadRepairAuditStore();
  // Idempotency is scoped to the source report timestamp. A later QA run for
  // the same game/status is a new report and must not be blocked by an older one.
  const sourceGeneratedAt = new Date(p.generated_at).toISOString();
  for (const existing of Object.values(store.reports)) {
    if (
      existing.gameId === gameId &&
      existing.qaStatus === p.qa_status &&
      existing.visibility === p.visibility &&
      existing.sourceGeneratedAt === sourceGeneratedAt
    ) {
      return {
        valid: false,
        error: `Duplicate report submission for game "${gameId}" from "${sourceGeneratedAt}".`,
      };
    }
  }

  const eligibility = evaluateRepairEligibility(p as unknown as StructuredQaReportPayload);

  const record: RepairAuditRecord = {
    reportId,
    gameId,
    gameTitle: p.game_title.trim(),
    visibility: p.visibility,
    qaStatus: p.qa_status,
    sourceGeneratedAt,
    receivedAt,
    status: eligibility.passed ? 'awaiting_verification' : 'rejected',
    eligibilityPassed: eligibility.passed,
    rejectionReason: eligibility.reason,
    confirmedErrors,
    updatedAt: receivedAt,
  };

  store.reports[reportId] = record;
  recalculateStats(store);
  persistRepairAuditStore(store);

  return { valid: true, reportId, record };
}

export function evaluateRepairEligibility(report: StructuredQaReportPayload): {
  passed: boolean;
  reason?: string;
} {
  if (report.visibility !== 'private_draft') {
    return {
      passed: false,
      reason: 'Rejected: visibility is not private_draft (published originals are test only).',
    };
  }

  if (report.qa_status !== 'FAIL') {
    return {
      passed: false,
      reason: `Rejected: qa_status is "${report.qa_status}". Repair eligibility requires qa_status === 'FAIL'.`,
    };
  }

  if (!report.actual_gameplay_executed) {
    return {
      passed: false,
      reason: 'Rejected: actual_gameplay_executed is false (static/unexecuted test run).',
    };
  }

  if (!Array.isArray(report.confirmed_errors) || report.confirmed_errors.length === 0) {
    return {
      passed: false,
      reason: 'Rejected: zero confirmed errors reported. Repair requires at least one confirmed bug with evidence.',
    };
  }

  return { passed: true };
}

export interface QaBridgeInterface {
  pullGameForQa: (gameId: string) => Promise<PulledGameDetails>;
  saveDraftForQa: (params: {
    game: GameInventoryItem;
    filesMap: Record<string, string>;
    summary: string;
    syncToken?: string;
    confirmedBugEvidence: string[];
  }) => Promise<void>;
}

export async function processReportIndependentVerificationAndRepair(params: {
  reportId: string;
  bridge: QaBridgeInterface;
  localBaseUrl: string;
}): Promise<RepairAuditRecord> {
  const { reportId, bridge, localBaseUrl } = params;
  const store = loadRepairAuditStore();
  const record = store.reports[reportId];
  if (!record) {
    throw new Error(`Report "${reportId}" not found in audit store.`);
  }

  if (!record.eligibilityPassed) {
    throw new Error(`Report "${reportId}" failed eligibility checks: ${record.rejectionReason}`);
  }

  record.status = 'repair_in_progress';
  record.updatedAt = new Date().toISOString();
  persistRepairAuditStore(store);

  const mockGame: GameInventoryItem = {
    id: record.gameId,
    title: record.gameTitle,
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
  };

  // 1. Independent Verification via pull_game
  let pulled: PulledGameDetails;
  try {
    pulled = await bridge.pullGameForQa(record.gameId);
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    record.status = 'needs_review';
    record.independentVerificationResult = {
      verified: false,
      draftIdentityConfirmed: false,
      detail: `Independent verification failed to pull game files: ${msg}`,
      inspectedFiles: [],
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  const initialDraftCheck = verifyStrictPrivateUnpublishedDraft(mockGame, pulled);
  const draftIdentityConfirmed = pulled.id === record.gameId && initialDraftCheck.eligible;
  const filesMap = pulled.filesMap ?? {};
  const inspectedFiles = Object.keys(filesMap);

  if (!draftIdentityConfirmed || inspectedFiles.length === 0) {
    record.status = 'needs_review';
    record.independentVerificationResult = {
      verified: false,
      draftIdentityConfirmed,
      detail: 'Draft identity mismatch or zero source files returned.',
      inspectedFiles,
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  record.independentVerificationResult = {
    verified: true,
    draftIdentityConfirmed: true,
    detail: `Independently verified private draft "${record.gameId}" with ${inspectedFiles.length} file(s).`,
    inspectedFiles,
  };
  record.status = 'verified_confirmed';
  persistRepairAuditStore(store);

  // 2. Automatic Private-Draft Repair Generation
  const bugs = record.confirmedErrors;
  if (!bugs || bugs.length === 0) {
    record.status = 'needs_review';
    record.rejectionReason = 'Stored report has no detailed confirmed-error evidence; repair was withheld rather than inventing a bug.';
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  const proposal = await generateTargetedPrivateDraftRepair({
    game: mockGame,
    filesMap,
    bugs,
    consoleErrors: [],
    pageErrors: [],
  });

  if (!proposal.canSafelyRepair) {
    record.status = 'needs_review';
    record.repairRecord = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: false,
      savedToAstrocade: false,
      method: 'none',
      rootCause: proposal.rootCause,
      summary: proposal.summary,
      patchedFiles: [],
      reasonIfSkipped: proposal.reasonIfSkipped,
      timestamp: new Date().toISOString(),
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  // 3. Save via save_draft ONLY (Guarding against publish operations)
  const confirmedBugEvidence = bugs.map((bug) => `${bug.category}: ${bug.message}. Evidence: ${bug.evidence}`)
    .filter((evidence) => evidence.trim().length > 0);
  assertQaToolAllowed('save_draft', { isPrivateDraftEligible: true, hasConfirmedBug: confirmedBugEvidence.length > 0 });

  try {
    await bridge.saveDraftForQa({
      game: mockGame,
      filesMap: proposal.patchedFilesMap,
      summary: proposal.summary,
      syncToken: pulled.syncToken,
      confirmedBugEvidence,
    });
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    record.status = 'needs_review';
    record.repairRecord = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: true,
      savedToAstrocade: false,
      method: proposal.method,
      rootCause: proposal.rootCause,
      summary: `Failed to save repair via save_draft: ${msg}`,
      patchedFiles: proposal.patchedFileRecords,
      reasonIfSkipped: msg,
      timestamp: new Date().toISOString(),
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  // Re-pull the exact same game after save_draft. A successful acknowledgement is not proof of persistence.
  let repulled: PulledGameDetails;
  try {
    repulled = await bridge.pullGameForQa(record.gameId);
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    record.status = 'needs_review';
    record.repairRecord = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: false,
      savedToAstrocade: false,
      method: proposal.method,
      rootCause: proposal.rootCause,
      summary: 'save_draft returned, but the exact draft could not be re-pulled. Persistence is unverified and retest was withheld.',
      patchedFiles: proposal.patchedFileRecords,
      reasonIfSkipped: msg,
      timestamp: new Date().toISOString(),
    };
    record.independentVerificationResult = {
      verified: false,
      draftIdentityConfirmed: false,
      detail: 'Post-save pull_game failed; the repair is not counted as saved.',
      inspectedFiles: [],
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  const persistedSnapshot = verifyIndependentRepairSnapshot(mockGame, repulled, proposal.patchedFilesMap);
  if (!persistedSnapshot.verified) {
    const mismatchDetails = persistedSnapshot.detail;
    const persistedIdentityConfirmed = persistedSnapshot.draftIdentityConfirmed;
    record.status = 'needs_review';
    record.repairRecord = {
      attempted: true,
      eligiblePrivateDraft: true,
      applied: false,
      savedToAstrocade: false,
      method: proposal.method,
      rootCause: proposal.rootCause,
      summary: 'save_draft returned, but exact persisted-file verification failed. The repair is not counted as saved and retest was withheld.',
      patchedFiles: proposal.patchedFileRecords,
      reasonIfSkipped: mismatchDetails || 'Persisted-file verification failed.',
      timestamp: new Date().toISOString(),
    };
    record.independentVerificationResult = {
      verified: false,
      draftIdentityConfirmed: persistedSnapshot.draftIdentityConfirmed,
      detail: mismatchDetails,
      inspectedFiles: persistedSnapshot.inspectedFiles,
    };
    record.updatedAt = new Date().toISOString();
    recalculateStats(store);
    persistRepairAuditStore(store);
    return record;
  }

  // Only now is the save verified. Retest the exact re-pulled saved version, never the proposal.
  record.status = 'saved';
  record.independentVerificationResult = {
    verified: true,
    draftIdentityConfirmed: true,
    detail: persistedSnapshot.detail,
    inspectedFiles: persistedSnapshot.inspectedFiles,
  };
  record.repairRecord = {
    attempted: true,
    eligiblePrivateDraft: true,
    applied: true,
    savedToAstrocade: true,
    method: proposal.method,
    rootCause: proposal.rootCause,
    summary: proposal.summary,
    patchedFiles: proposal.patchedFileRecords,
    timestamp: new Date().toISOString(),
  };
  persistRepairAuditStore(store);

  try {
    const retestRun = await runRealGameplayTest({
      game: mockGame,
      filesMap: repulled.filesMap ?? {},
      playableUrl: repulled.draftPlayUrl ?? repulled.playableUrl,
      localBaseUrl,
      saveScreenshot: (label, buf) => saveScreenshotBuffer(record.gameId, `Bridge Retest ${label}`, buf),
    });
    const retestPassed = retestRun.finalStatus === 'PASS';
    record.retestReport = {
      ran: true,
      passed: retestPassed,
      summary: retestPassed
        ? 'Exact re-pulled saved private draft passed Chromium gameplay retest.'
        : `Exact re-pulled saved version retest returned ${retestRun.finalStatus} with ${retestRun.bugsDiscovered.length} issue(s).`,
      testedAt: retestRun.testedAt,
    };
    record.status = retestPassed ? 'retested_passed' : 'retested_failed';
    record.finalStatus = retestPassed ? 'REPAIRED_RETEST_PASSED' : 'NEEDS_REVIEW';
  } catch (err) {
    const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
    record.retestReport = {
      ran: false,
      passed: false,
      summary: 'Exact persisted draft was verified and counted saved, but Chromium retest could not complete.',
      testedAt: new Date().toISOString(),
    };
    record.status = 'needs_review';
    record.finalStatus = 'NEEDS_REVIEW';
    record.repairRecord = {
      ...record.repairRecord,
      savedToAstrocade: true,
      reasonIfSkipped: `Persisted files verified; exact-version retest failed: ${msg}`,
    };
  }
  record.updatedAt = new Date().toISOString();
  recalculateStats(store);
  persistRepairAuditStore(store);

  return record;
}

import {
  collection,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import { getFirebaseAuth, getFirestoreDb } from '../firebase';
import type { AutomationDashboardState, GameQaReport } from '../types/astrocade';
import { handleFirestoreError, OperationType } from './firestoreErrors';

export interface RepairAuditSummaryRecord {
  reportId: string;
  gameId: string;
  gameTitle: string;
  visibility: string;
  qaStatus: string;
  status: string;
  eligibilityPassed: boolean;
  rejectionReason?: string;
}

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const VALID_WORKER_STATUSES = new Set(['idle', 'running', 'paused', 'stopped', 'completed', 'error']);
const VALID_RETEST_RESULTS = new Set(['PASS', 'FAIL', 'NEEDS_REVIEW']);
const VALID_CLASSIFICATIONS = new Set([
  'PASS', 'FAIL', 'NEEDS_REVIEW', 'REPAIRED_RETEST_PASSED', 'SKIPPED',
]);

function requireOwnerUid(userId: string): string {
  const currentUser = getFirebaseAuth()?.currentUser;
  if (!ID_PATTERN.test(userId) || !currentUser || currentUser.uid !== userId || !currentUser.emailVerified) {
    throw new Error('A verified signed-in owner must match the requested Firestore user path.');
  }
  return userId;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return ID_PATTERN.test(cleaned) ? cleaned : 'unknown';
}

function clampNonNegInt(value: unknown): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(1_000_000, Math.floor(number));
}

function clampStr(value: unknown, maxLength: number, fallback = ''): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return (text || fallback).slice(0, maxLength);
}

export interface FirestoreSyncSummary {
  needsReviewCount: number;
  directReportsCount: number;
  repairAuditCount: number;
  lastSyncedAt: string;
}

export async function loadFirestoreSyncCounts(userId: string): Promise<FirestoreSyncSummary> {
  const uid = requireOwnerUid(userId);
  const db = getFirestoreDb();
  try {
    const [needsReview, directReports, repairAudit] = await Promise.all([
      getCountFromServer(query(collection(db, 'users', uid, 'needs_review'), where('ownerId', '==', uid))),
      getCountFromServer(query(collection(db, 'users', uid, 'direct_inventory_reports'), where('ownerId', '==', uid))),
      getCountFromServer(query(collection(db, 'users', uid, 'repair_audit'), where('ownerId', '==', uid))),
    ]);
    return {
      needsReviewCount: needsReview.data().count,
      directReportsCount: directReports.data().count,
      repairAuditCount: repairAudit.data().count,
      lastSyncedAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'users/' + uid);
  }
}

export async function loadFirestoreNeedsReviewTitles(userId: string): Promise<string[]> {
  const uid = requireOwnerUid(userId);
  const db = getFirestoreDb();
  const path = 'users/' + uid + '/needs_review';
  try {
    const result = await getDocs(query(collection(db, path), where('ownerId', '==', uid), limit(50)));
    return result.docs.map((item) => String(item.data().title ?? item.id));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function syncDashboardToFirestore(params: {
  userId: string;
  automation: AutomationDashboardState | null;
  directReports?: Record<string, GameQaReport>;
  repairAuditRecords: RepairAuditSummaryRecord[];
}): Promise<FirestoreSyncSummary> {
  const uid = requireOwnerUid(params.userId);
  const db = getFirestoreDb();

  // This browser-owned collection stores compact dashboard summaries only.
  // OAuth tokens, encrypted credential envelopes, worker locks and server state are never written here.
  if (params.automation) {
    const path = 'users/' + uid + '/qa_automation/state';
    try {
      const ref = doc(db, 'users', uid, 'qa_automation', 'state');
      const existing = await getDoc(ref);
      const rawStatus = params.automation.workerStatus === 'failed'
        ? 'error'
        : params.automation.workerStatus;
      const workerStatus = VALID_WORKER_STATUSES.has(rawStatus) ? rawStatus : 'idle';
      const summary = clampStr(
        params.automation.lastRunReport?.summary || params.automation.activeRun?.summary || '',
        1000
      );
      const payload = {
        ownerId: uid,
        workerStatus,
        oauthReconnectRequired: Boolean(params.automation.oauthReconnectRequired),
        publishingBlocked: true,
        totalPrivateDraftsDiscovered: clampNonNegInt(params.automation.totalPrivateDraftsDiscovered),
        gamesTested: clampNonNegInt(params.automation.gamesTested),
        gamesPassed: clampNonNegInt(params.automation.gamesPassed),
        confirmedFailures: clampNonNegInt(params.automation.confirmedFailures),
        repairsAttempted: clampNonNegInt(params.automation.repairsAttempted),
        repairsSaved: clampNonNegInt(params.automation.repairsSaved),
        successfulRetests: clampNonNegInt(params.automation.successfulRetests),
        needsReviewCount: clampNonNegInt(params.automation.needsReviewCount),
        remainingQueueCount: clampNonNegInt(params.automation.remainingQueueCount),
        ...(summary ? { lastRunSummary: summary } : {}),
        createdAt: existing.exists() ? (existing.data().createdAt as Timestamp) : serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await writeBatch(db).set(ref, payload).commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  const needsReviewItems = (params.automation?.needsReviewItems ?? []).slice(0, 50);
  if (needsReviewItems.length) {
    const path = 'users/' + uid + '/needs_review';
    try {
      const batch = writeBatch(db);
      for (const item of needsReviewItems) {
        const gameId = sanitizeId(item.gameId);
        const ref = doc(db, path, gameId);
        const existing = await getDoc(ref);
        const retestResult = item.retestResult && VALID_RETEST_RESULTS.has(item.retestResult)
          ? item.retestResult
          : 'NEEDS_REVIEW';
        batch.set(ref, {
          ownerId: uid,
          gameId,
          title: clampStr(item.title, 200, gameId),
          reason: clampStr(item.reason, 1000, 'Flagged for manual review'),
          repairAttempted: Boolean(item.repairAttempted),
          draftSaved: Boolean(item.draftSaved),
          retestResult,
          createdAt: existing.exists() ? (existing.data().createdAt as Timestamp) : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  const directEntries = Object.entries(params.directReports ?? {}).slice(0, 50);
  if (directEntries.length) {
    const path = 'users/' + uid + '/direct_inventory_reports';
    try {
      const batch = writeBatch(db);
      for (const [rawGameId, report] of directEntries) {
        const gameId = sanitizeId(rawGameId || report.gameId);
        const ref = doc(db, path, gameId);
        const existing = await getDoc(ref);
        const rawClass = report.finalStatus === 'NOT_TESTED' ? 'SKIPPED' : report.finalStatus;
        const classification = VALID_CLASSIFICATIONS.has(rawClass) ? rawClass : 'NEEDS_REVIEW';
        batch.set(ref, {
          ownerId: uid,
          gameId,
          title: clampStr(report.title, 200, gameId),
          classification,
          summary: clampStr(report.retestReport?.summary || report.repairRecord?.summary || '', 1000),
          repairAttempted: Boolean(report.repairRecord?.attempted),
          draftSaved: Boolean(report.repairRecord?.savedToAstrocade),
          persistenceVerified: Boolean(report.retestReport?.ran),
          createdAt: existing.exists() ? (existing.data().createdAt as Timestamp) : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  const auditItems = params.repairAuditRecords.slice(0, 50);
  if (auditItems.length) {
    const path = 'users/' + uid + '/repair_audit';
    try {
      const batch = writeBatch(db);
      for (const record of auditItems) {
        const reportId = sanitizeId(record.reportId);
        const gameId = sanitizeId(record.gameId);
        const ref = doc(db, path, reportId);
        const existing = await getDoc(ref);
        batch.set(ref, {
          ownerId: uid,
          reportId,
          gameId,
          gameTitle: clampStr(record.gameTitle, 200, gameId),
          visibility: clampStr(record.visibility, 64, 'unknown'),
          qaStatus: clampStr(record.qaStatus, 64, 'UNKNOWN'),
          status: clampStr(record.status, 64, 'unknown'),
          eligibilityPassed: Boolean(record.eligibilityPassed),
          ...(record.rejectionReason ? { rejectionReason: clampStr(record.rejectionReason, 500) } : {}),
          createdAt: existing.exists() ? (existing.data().createdAt as Timestamp) : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  return loadFirestoreSyncCounts(uid);
}

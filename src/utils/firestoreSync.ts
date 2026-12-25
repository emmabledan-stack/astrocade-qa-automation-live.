import {
  collection,
  doc,
  getCountFromServer,
  getDoc,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import type { AutomationDashboardState, GameQaReport } from '../types/astrocade';
import { db } from '../firebase';
import { describeFirestoreError } from './firestoreErrors';

function requireFirestore() {
  if (!db) throw new Error('Firebase dashboard sync is not configured. Set VITE_FIREBASE_API_KEY in the app environment.');
  return db;
}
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

export interface FirestoreSyncSummary {
  needsReviewCount: number;
  directReportsCount: number;
  repairAuditCount: number;
  lastSyncedAt: string;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const WORKER_STATUSES = new Set(['idle', 'running', 'paused', 'stopped', 'completed', 'error']);
const RETEST_RESULTS = new Set(['PASS', 'FAIL', 'NEEDS_REVIEW']);
const REPORT_CLASSES = new Set([
  'PASS',
  'FAIL',
  'NEEDS_REVIEW',
  'REPAIRED_RETEST_PASSED',
  'SKIPPED',
]);

function safeId(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  const normalized = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  return SAFE_ID.test(normalized) ? normalized : 'unknown';
}

function safeText(value: unknown, max: number, fallback = ''): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  return (raw || fallback).slice(0, max);
}

function safeCount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0
    ? Math.min(1_000_000, Math.floor(number))
    : 0;
}

async function upsertOwnerRecord(
  uid: string,
  collectionName: 'needs_review' | 'direct_inventory_reports' | 'repair_audit',
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const database = requireFirestore();
  const ref = doc(database, 'users', uid, collectionName, id);
  const existing = await getDoc(ref);
  await setDoc(ref, {
    ownerId: uid,
    ...payload,
    createdAt: existing.exists() ? (existing.data().createdAt ?? serverTimestamp()) : serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

export async function loadFirestoreSyncCounts(uid: string): Promise<FirestoreSyncSummary> {
  if (!SAFE_ID.test(uid)) throw new Error('The Firebase user ID is not a valid document identifier.');
  const database = requireFirestore();
  try {
    const count = async (name: string) =>
      (await getCountFromServer(
        query(collection(database, 'users', uid, name), where('ownerId', '==', uid)),
      )).data().count;
    const [needsReviewCount, directReportsCount, repairAuditCount] = await Promise.all([
      count('needs_review'),
      count('direct_inventory_reports'),
      count('repair_audit'),
    ]);
    return {
      needsReviewCount,
      directReportsCount,
      repairAuditCount,
      lastSyncedAt: new Date().toISOString(),
    };
  } catch (error) {
    throw new Error(describeFirestoreError(error));
  }
}

export async function syncDashboardToFirestore(params: {
  userId: string;
  automation: AutomationDashboardState | null;
  directReports: Record<string, GameQaReport>;
  repairAuditRecords: RepairAuditSummaryRecord[];
}): Promise<FirestoreSyncSummary> {
  const uid = params.userId;
  if (!SAFE_ID.test(uid)) throw new Error('The Firebase user ID is not a valid document identifier.');
  const database = requireFirestore();

  try {
    if (params.automation) {
      const stateRef = doc(database, 'users', uid, 'qa_automation', 'state');
      const existing = await getDoc(stateRef);
      const automation = params.automation;
      const status = automation.workerStatus === 'failed' ? 'error' : automation.workerStatus;
      const workerStatus = WORKER_STATUSES.has(status) ? status : 'idle';
      const summary = safeText(
        automation.lastRunReport?.summary || automation.activeRun?.summary,
        1000,
      );
      await setDoc(stateRef, {
        ownerId: uid,
        workerStatus,
        oauthReconnectRequired: Boolean(automation.oauthReconnectRequired),
        publishingBlocked: true,
        totalPrivateDraftsDiscovered: safeCount(automation.totalPrivateDraftsDiscovered),
        gamesTested: safeCount(automation.gamesTested),
        gamesPassed: safeCount(automation.gamesPassed),
        confirmedFailures: safeCount(automation.confirmedFailures),
        repairsAttempted: safeCount(automation.repairsAttempted),
        repairsSaved: safeCount(automation.repairsSaved),
        successfulRetests: safeCount(automation.successfulRetests),
        needsReviewCount: safeCount(automation.needsReviewCount),
        remainingQueueCount: safeCount(automation.remainingQueueCount),
        ...(summary ? { lastRunSummary: summary } : {}),
        createdAt: existing.exists() ? existing.data().createdAt : serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    for (const item of (params.automation?.needsReviewItems ?? []).slice(0, 50)) {
      const result = item.retestPassed === true ? 'PASS' : item.retestPassed === false ? 'FAIL' : 'NEEDS_REVIEW';
      await upsertOwnerRecord(uid, 'needs_review', safeId(item.gameId), {
        gameId: safeId(item.gameId),
        title: safeText(item.title, 200, safeId(item.gameId)),
        reason: safeText(item.reason, 1000, 'Flagged for manual review'),
        repairAttempted: Boolean(item.repairAttempted),
        draftSaved: Boolean(item.repairSaved),
        retestResult: RETEST_RESULTS.has(result) ? result : 'NEEDS_REVIEW',
      });
    }

    for (const [rawId, report] of Object.entries(params.directReports).slice(0, 50)) {
      const gameId = safeId(rawId || report.gameId);
      const rawClass = report.finalStatus === 'NOT_TESTED' ? 'SKIPPED' : report.finalStatus;
      const classification = REPORT_CLASSES.has(rawClass) ? rawClass : 'NEEDS_REVIEW';
      await upsertOwnerRecord(uid, 'direct_inventory_reports', gameId, {
        gameId,
        title: safeText(report.title, 200, gameId),
        classification,
        summary: safeText(report.retestReport?.summary || report.repairRecord?.summary, 1000),
        repairAttempted: Boolean(report.repairRecord?.attempted),
        draftSaved: Boolean(report.repairRecord?.savedToAstrocade),
        persistenceVerified: report.retestReport?.ran === true && report.retestReport?.passed === true,
      });
    }

    for (const record of params.repairAuditRecords.slice(0, 50)) {
      const reportId = safeId(record.reportId);
      const gameId = safeId(record.gameId);
      await upsertOwnerRecord(uid, 'repair_audit', reportId, {
        reportId,
        gameId,
        gameTitle: safeText(record.gameTitle, 200, gameId),
        visibility: safeText(record.visibility, 64, 'unknown'),
        qaStatus: safeText(record.qaStatus, 64, 'UNKNOWN'),
        status: safeText(record.status, 64, 'unknown'),
        eligibilityPassed: Boolean(record.eligibilityPassed),
        ...(record.rejectionReason
          ? { rejectionReason: safeText(record.rejectionReason, 500) }
          : {}),
      });
    }

    return await loadFirestoreSyncCounts(uid);
  } catch (error) {
    throw new Error(describeFirestoreError(error));
  }
}


export async function syncEncryptedOAuthCredentialEnvelope(
  firebaseUid: string
): Promise<{ savedAt: string }> {
  const firestore = requireFirestore();
  if (!SAFE_ID.test(firebaseUid)) {
    throw new Error('Firebase account ID is not valid for the owner-scoped credential mirror.');
  }

  const response = await fetch('/api/oauth/encrypted-credential-envelope', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => ({})) as {
    envelope?: { alg?: string; iv?: string; tag?: string; ciphertext?: string };
    savedAt?: string;
    encrypted?: boolean;
    error?: string;
  };
  if (!response.ok) {
    throw new Error(payload.error || `Encrypted OAuth handoff failed (${response.status}).`);
  }

  const envelope = payload.envelope;
  if (
    payload.encrypted !== true ||
    envelope?.alg !== 'aes-256-gcm' ||
    typeof envelope.iv !== 'string' ||
    envelope.iv.length !== 16 ||
    typeof envelope.tag !== 'string' ||
    envelope.tag.length !== 24 ||
    typeof envelope.ciphertext !== 'string' ||
    envelope.ciphertext.length < 1 ||
    envelope.ciphertext.length > 150000
  ) {
    throw new Error('Server returned an invalid encrypted OAuth envelope; no Firestore write was attempted.');
  }

  // Write-only: the browser never reads this document and never receives OAuth tokens.
  await setDoc(doc(firestore, 'astrocade_oauth_credentials', firebaseUid), {
    ownerId: firebaseUid,
    provider: 'astrocade',
    alg: envelope.alg,
    iv: envelope.iv,
    tag: envelope.tag,
    ciphertext: envelope.ciphertext,
    updatedAt: serverTimestamp(),
  });

  return { savedAt: safeText(payload.savedAt, 64, new Date().toISOString()) };
}

import { randomUUID } from 'node:crypto';
import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import { hasRefreshableOAuthTokens, isConfiguredEncryptionSecret, isGoogleServiceAccountEmail } from '../src/server/storeShared.ts';

const projectId = process.env.FIRESTORE_PROJECT_ID?.trim() || process.env.FIREBASE_PROJECT_ID?.trim() || '';
const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim() || '';
const provider = process.env.FIRESTORE_WIF_PROVIDER?.trim() || process.env.GCP_WORKLOAD_IDENTITY_PROVIDER?.trim() || '';
const serviceAccount = process.env.FIRESTORE_SERVICE_ACCOUNT?.trim() || process.env.GCP_SERVICE_ACCOUNT?.trim() || '';
const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;

if (projectId !== 'gen-lang-client-0360512290') {
  throw new Error('FIRESTORE_PROJECT_ID must match the approved existing project.');
}
if (databaseId !== 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197') {
  throw new Error('FIRESTORE_DATABASE_ID must match the approved existing database.');
}
if (!provider.startsWith('projects/') || !provider.includes('/locations/global/workloadIdentityPools/') || !provider.includes('/providers/')) {
  throw new Error('FIRESTORE_WIF_PROVIDER must be the full Google Workload Identity Provider resource name.');
}
if (!isGoogleServiceAccountEmail(serviceAccount)) {
  throw new Error('FIRESTORE_SERVICE_ACCOUNT must be a Google service-account email.');
}
const suppliedGoogleAccessToken = Boolean(
  process.env.FIRESTORE_ACCESS_TOKEN?.trim() || process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim()
);
if (!suppliedGoogleAccessToken &&
    (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)) {
  throw new Error('GitHub Actions OIDC token permission is unavailable; refusing key-based authentication.');
}
if (!isConfiguredEncryptionSecret(encryptionSecret)) {
  throw new Error('AUTOMATION_TOKEN_KEY is missing or invalid; encrypted OAuth credentials cannot be decrypted safely.');
}

const store = new FirestoreDurableStore({
  projectId,
  databaseId,
  encryptionSecret,
});

const connectivity = await store.verifyReadOnlyConnectivity();
if (!connectivity.connected) {
  throw new Error('Firestore read-only connectivity failed: ' + (connectivity.error || 'unknown error'));
}
await store.verifyOAuthCredentialTransactionReadiness();

// AI Studio-created databases may be assigned to the documented AI shared
// quota group instead of the standard single-database free tier. The existing
// database reports freeTierLimited=true for that no-billing shared quota.
if (connectivity.freeTier !== true && connectivity.freeTierLimited !== true) {
  throw new Error('STAGE 1 FAIL: the selected Firestore database is neither standard free-tier nor AI shared-quota eligible. No Firestore writes, worker locks, OAuth migration, or game access were attempted.');
}
console.log('STAGE 1 PASS: Firestore read-only connectivity and transactional OAuth credential reads verified; location=' + connectivity.locationId + ', type=' + connectivity.databaseType + ', edition=' + connectivity.databaseEdition + ', dataAccess=' + connectivity.firestoreDataAccessMode + ', freeTier=' + String(connectivity.freeTier) + ', freeTierLimited=' + String(connectivity.freeTierLimited) + '.');

const requireOAuthCredentials = process.env.REQUIRE_FIRESTORE_OAUTH === 'true';
const oauthOwnerUidConfigured = Boolean(process.env.FIRESTORE_OAUTH_OWNER_UID?.trim());
let oauthCredentialStatus: 'present' | 'missing' | 'unreadable' = 'missing';
let oauthCredentialError = 'no encrypted credential snapshot was found';
try {
  const oauthSnapshot = await store.loadEncryptedOAuthCredentials();
  if (hasRefreshableOAuthTokens(oauthSnapshot?.tokens)) {
    oauthCredentialStatus = 'present';
  }
} catch (error) {
  oauthCredentialStatus = 'unreadable';
  oauthCredentialError = error instanceof Error ? error.message : 'unknown credential restore error';
}
const oauthOwnerUidHint = oauthOwnerUidConfigured
  ? ''
  : ' FIRESTORE_OAUTH_OWNER_UID is empty; an owner-scoped browser-encrypted mirror cannot be restored until the exact Firebase Auth UID (not email) is configured as the repository variable.';
if (oauthCredentialStatus === 'present') {
  console.log('STAGE 2 PASS: existing encrypted Astrocade OAuth credentials were retrieved and decrypted in memory; credential values were not displayed.');
} else if (requireOAuthCredentials) {
  throw new Error('STAGE 2 FAIL: the existing encrypted Astrocade OAuth credential snapshot is missing, unreadable, or lacks both access and refresh tokens. Restore reason: ' + oauthCredentialError + '.' + oauthOwnerUidHint + ' No credential was overwritten and no game access was attempted.');
} else {
  console.log('STAGE 2 PENDING: Firestore OAuth credentials are ' + oauthCredentialStatus + '; reason=' + oauthCredentialError + '.' + oauthOwnerUidHint + ' No legacy database is read and no credential is replaced.');
}

if (process.env.FIRESTORE_PREFLIGHT_READ_ONLY === 'true') {
  if (oauthCredentialStatus !== 'present') {
    throw new Error('READ-ONLY PREFLIGHT FAIL: no decryptable refreshable OAuth credential was found; both access and refresh tokens are required.' + oauthOwnerUidHint + ' No lock or synthetic probe documents were written.');
  }
  console.log('READ-ONLY PREFLIGHT PASS: Firestore connectivity and the existing encrypted OAuth credential were verified. No worker locks or synthetic probe documents were created.');
  process.exit(0);
}

const runTag = String(process.env.GITHUB_RUN_ID || 'manual') + '-' + randomUUID();
const lockHolder = 'firestore-preflight:' + runTag;
if (await store.getLockHolder()) {
  throw new Error('STAGE 3 BLOCKED: another durable worker currently holds the shared lease; no lock was changed.');
}
if (!await store.acquireLock(lockHolder, 30_000)) {
  throw new Error('STAGE 3 FAIL: Firestore worker-lock acquisition failed.');
}
try {
  if (!await store.renewLock(lockHolder, 30_000)) {
    throw new Error('STAGE 3 FAIL: Firestore worker-lock renewal failed.');
  }
  console.log('STAGE 3 PASS: Firestore worker lock acquired, renewed and owned by this preflight.');
} finally {
  await store.releaseLock(lockHolder);
}
if (await store.getLockHolder()) {
  throw new Error('STAGE 3 FAIL: Firestore worker lock was not released.');
}

const probeGameId = '__firestore_preflight__' + runTag;
const probeReportId = '__firestore_preflight_audit__' + runTag;
try {
  const probeReport = { probe: true, runTag, createdAt: new Date().toISOString() };
  await store.saveDirectInventoryQaReports({ [probeGameId]: probeReport });
  const reports = await store.loadDirectInventoryQaReports();
  if (JSON.stringify(reports[probeGameId]) !== JSON.stringify(probeReport)) {
    throw new Error('STAGE 4 FAIL: Firestore QA report read-after-write did not match.');
  }
  console.log('STAGE 4 PASS: Firestore QA report persistence and read-after-write verified.');

  const auditRecord = {
    reportId: probeReportId,
    gameId: probeGameId,
    gameTitle: 'Firestore preflight probe',
    visibility: 'private_draft',
    qaStatus: 'PREFLIGHT',
    status: 'verified',
    eligibilityPassed: false,
    rejectionReason: 'Synthetic infrastructure probe; not a game QA report.',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await store.saveRepairAuditRecord(auditRecord);
  const auditRecords = await store.loadRepairAuditRecords();
  if (!auditRecords.some((record) => (record as { reportId?: string }).reportId === probeReportId)) {
    throw new Error('STAGE 4 FAIL: Firestore repair-audit read-after-write did not find the probe.');
  }
  console.log('STAGE 4 PASS: Firestore repair-audit persistence and read-after-write verified.');
} finally {
  const cleanup = await Promise.allSettled([
    store.deleteDirectInventoryQaReport(probeGameId),
    store.deleteRepairAuditRecord(probeReportId),
  ]);
  const cleanupFailures = cleanup.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (cleanupFailures.length > 0) {
    throw new Error(`Firestore preflight could not remove ${cleanupFailures.length} synthetic probe document(s); no existing OAuth credential or game data was modified.`);
  }
}
console.log('Firestore persistence preflight complete. Both synthetic probe documents were removed; no OAuth credential or existing game data was modified.');

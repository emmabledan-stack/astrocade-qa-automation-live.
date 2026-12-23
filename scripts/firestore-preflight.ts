import { randomUUID } from 'node:crypto';
import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import { migrateOAuthCredentialsIfMissing } from '../src/server/firestoreCredentialMigration.ts';
import { NeonPostgresDurableStore, isConfiguredDatabaseUrl } from '../src/server/neonStore.ts';
import { sanitizeDiagnosticText } from '../src/lib/mcpSafety.ts';
import { isConfiguredEncryptionSecret } from '../src/server/storeShared.ts';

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
if (!/^[^@\\s]+@[^@\\s]+\\.iam\\.gserviceaccount\\.com$/.test(serviceAccount)) {
  throw new Error('FIRESTORE_SERVICE_ACCOUNT must be a Google service-account email.');
}
if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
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
console.log('STAGE 1 PASS: Firestore read-only connectivity verified for the configured project/database.');

let oauthSnapshot = await store.loadEncryptedOAuthCredentials();
let migrationStatus = 'already_present';
if (!oauthSnapshot) {
  const legacyDatabaseUrl = process.env.DATABASE_URL?.trim() || '';
  if (!isConfiguredDatabaseUrl(legacyDatabaseUrl)) {
    throw new Error('STAGE 2 FAIL: Firestore has no encrypted Astrocade OAuth snapshot and no usable legacy Neon source is configured. No credential was written or replaced.');
  }
  const legacyNeon = new NeonPostgresDurableStore({
    connectionString: legacyDatabaseUrl,
    encryptionSecret,
  });
  try {
    const migration = await migrateOAuthCredentialsIfMissing(store, {
      loadEncryptedOAuthCredentials: () => legacyNeon.loadEncryptedOAuthCredentialsReadOnly(),
    });
    migrationStatus = migration.status;
    oauthSnapshot = await store.loadEncryptedOAuthCredentials();
  } catch (migrationError) {
    throw new Error(
      'STAGE 2 FAIL: Firestore had no decryptable OAuth snapshot and the read-only Neon credential migration did not complete. Neon was never written or cleared; Firestore is not considered ready. ' +
      sanitizeDiagnosticText(migrationError instanceof Error ? migrationError.message : String(migrationError))
    );
  }
}
if (!oauthSnapshot?.tokens ||
    (!oauthSnapshot.tokens.access_token && !oauthSnapshot.tokens.refresh_token)) {
  throw new Error('STAGE 2 FAIL: no decryptable encrypted Astrocade OAuth token set with usable token material exists in Firestore. No existing credential was cleared or replaced.');
}
console.log(`STAGE 2 PASS: encrypted Astrocade OAuth credentials are decryptable and contain usable token material (migration status: ${migrationStatus}); credential values were not displayed.`);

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

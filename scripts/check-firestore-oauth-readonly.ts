import { FirestoreDurableStore } from '../src/server/durableStore.ts';

const projectId = process.env.FIRESTORE_PROJECT_ID?.trim();
const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim();
const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;

if (!projectId || !databaseId || !encryptionSecret) {
  throw new Error('FIRESTORE_PROJECT_ID, FIRESTORE_DATABASE_ID and AUTOMATION_TOKEN_KEY are required.');
}

const store = new FirestoreDurableStore({
  projectId,
  databaseId,
  encryptionSecret,
});

const connectivity = await store.verifyReadOnlyConnectivity();
if (!connectivity.connected) {
  console.log(JSON.stringify({
    storageBackend: 'firestore',
    projectId,
    databaseId,
    connected: false,
    error: connectivity.error ?? 'Firestore read-only connectivity failed.',
    documentReadAttempted: false,
  }));
  process.exitCode = 1;
} else {
  const encryptedOAuthDocumentExists = await store.hasEncryptedOAuthCredentialDocument();
  const snapshot = encryptedOAuthDocumentExists ? await store.loadEncryptedOAuthCredentials() : null;
  const accessTokenPresent = typeof snapshot?.tokens?.access_token === 'string' &&
    snapshot.tokens.access_token.length > 0;
  const refreshTokenPresent = typeof snapshot?.tokens?.refresh_token === 'string' &&
    snapshot.tokens.refresh_token.length > 0;
  const pendingStatePresent = typeof snapshot?.pendingState === 'string' &&
    snapshot.pendingState.length > 0;
  const pkceVerifierPresent = typeof snapshot?.codeVerifier === 'string' &&
    snapshot.codeVerifier.length > 0;
  const noBillingQuotaEligible = connectivity.freeTier === true ||
    connectivity.freeTierLimited === true;

  console.log(JSON.stringify({
    storageBackend: 'firestore',
    projectId,
    databaseId,
    locationId: connectivity.locationId,
    connected: true,
    noBillingQuotaEligible,
    standardFreeTier: connectivity.freeTier === true,
    aiSharedQuota: connectivity.freeTierLimited === true,
    encryptedOAuthDocumentExists,
    encryptedOAuthSnapshotDecryptable: snapshot !== null,
    accessTokenPresent,
    refreshTokenPresent,
    pendingOAuthStatePresent: pendingStatePresent,
    pkceVerifierPresent,
    savedAtPresent: Boolean(snapshot?.savedAt),
    readOnly: true,
    noOAuthValuesPrinted: true,
    noAstrocadeApiCallMade: true,
  }, null, 2));

  if (!encryptedOAuthDocumentExists || !snapshot || !accessTokenPresent || !refreshTokenPresent) {
    console.error('No complete decryptable encrypted Astrocade OAuth credential snapshot was found. No writes or Astrocade API calls were attempted.');
    process.exitCode = 2;
  }
}

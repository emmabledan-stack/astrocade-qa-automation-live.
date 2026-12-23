import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import { isConfiguredEncryptionSecret } from '../src/server/storeShared.ts';

const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim();
const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;

if (projectId !== 'gen-lang-client-0360512290') {
  throw new Error('FIREBASE_PROJECT_ID does not match the approved Firestore project.');
}
if (databaseId !== 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197') {
  throw new Error('FIRESTORE_DATABASE_ID does not match the approved Firestore database.');
}
if (!isConfiguredEncryptionSecret(encryptionSecret)) {
  throw new Error('AUTOMATION_TOKEN_KEY is missing or invalid; refusing to read encrypted OAuth credentials.');
}
if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
  throw new Error('GitHub Actions OIDC is unavailable; ensure permissions.id-token is write.');
}
if (!process.env.GOOGLE_WORKLOAD_IDENTITY_PROVIDER || !process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL) {
  throw new Error('Set repository variables GOOGLE_WORKLOAD_IDENTITY_PROVIDER and GOOGLE_SERVICE_ACCOUNT_EMAIL for WIF.');
}

const store = new FirestoreDurableStore({ projectId, databaseId, encryptionSecret });
const health = await store.verifyReadOnlyConnectivity();
if (!health.connected) {
  throw new Error(`Firestore read-only connectivity failed: ${health.error || 'unknown error'}`);
}
if (!health.oauthCredentialsPresent) {
  throw new Error('Existing encrypted Astrocade OAuth credentials were not found in the configured Firestore database. No writes or migration were attempted.');
}
const credentials = await store.loadEncryptedOAuthCredentials();
if (!credentials) {
  throw new Error('Existing encrypted Astrocade OAuth credentials could not be decrypted with AUTOMATION_TOKEN_KEY. No replacement was attempted.');
}
console.log(JSON.stringify({
  firestoreReadOnlyConnectivity: 'PASS',
  projectId,
  databaseId,
  oauthCredentialDocumentPresent: true,
  oauthCredentialDecryption: 'PASS',
  migrationWritesPerformed: false,
}));

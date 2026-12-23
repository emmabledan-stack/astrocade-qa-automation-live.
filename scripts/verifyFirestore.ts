import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import { isConfiguredEncryptionSecret } from '../src/server/storeShared.ts';

const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim();
const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;
const accessToken = process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();

if (!projectId || !databaseId) {
  console.error('Firestore preflight requires FIREBASE_PROJECT_ID and FIRESTORE_DATABASE_ID.');
  process.exit(1);
}
if (!accessToken) {
  console.error('Firestore preflight requires an access token obtained through GitHub OIDC/WIF.');
  process.exit(1);
}
if (!isConfiguredEncryptionSecret(encryptionSecret)) {
  console.error('AUTOMATION_TOKEN_KEY is missing, too short, or a placeholder; encrypted OAuth credentials will not be touched.');
  process.exit(1);
}

const store = new FirestoreDurableStore({
  projectId,
  databaseId,
  encryptionSecret,
  accessToken,
});
const result = await store.verifyReadOnlyConnectivity();
console.log(JSON.stringify({
  backend: 'firestore',
  projectId,
  databaseId,
  connected: result.connected,
  oauthCredentialsPresent: result.oauthCredentialsPresent,
  oauthCredentialsDecryptable: result.oauthCredentialsDecryptable,
  error: result.error ?? null,
}, null, 2));

if (!result.connected) process.exit(1);
if (result.oauthCredentialsPresent !== true || result.oauthCredentialsDecryptable !== true) {
  console.error('Existing encrypted Astrocade OAuth credentials were not found or could not be decrypted. No credentials were replaced or deleted.');
  process.exit(1);
}
console.log('Read-only Firestore connectivity and encrypted OAuth credential retrieval passed. No writes were performed.');

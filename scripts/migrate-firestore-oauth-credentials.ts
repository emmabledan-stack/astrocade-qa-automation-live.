import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import { NeonPostgresDurableStore, isConfiguredDatabaseUrl } from '../src/server/neonStore.ts';
import { isConfiguredEncryptionSecret } from '../src/server/storeShared.ts';
import { migrateOAuthCredentialsIfMissing } from '../src/server/firestoreCredentialMigration.ts';

const projectId = process.env.FIRESTORE_PROJECT_ID?.trim() || process.env.FIREBASE_PROJECT_ID?.trim() || '';
const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim() || '';
const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;
const databaseUrl = process.env.DATABASE_URL?.trim() || '';

if (projectId !== 'gen-lang-client-0360512290') {
  throw new Error('FIRESTORE_PROJECT_ID must match the approved existing project.');
}
if (databaseId !== 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197') {
  throw new Error('FIRESTORE_DATABASE_ID must match the approved existing database.');
}
if (!isConfiguredEncryptionSecret(encryptionSecret)) {
  throw new Error('AUTOMATION_TOKEN_KEY is missing or invalid; existing encrypted OAuth credentials cannot be safely read.');
}

const firestore = new FirestoreDurableStore({ projectId, databaseId, encryptionSecret });
const connectivity = await firestore.verifyReadOnlyConnectivity();
if (!connectivity.connected) {
  throw new Error('STAGE 1 FAIL: Firestore read-only connectivity/configuration check failed: ' +
    (connectivity.error || 'unknown error') + '. No credential migration or Firestore write was attempted.');
}
console.log('STAGE 1 PASS: verified existing Firestore database metadata and read-only connectivity; location=' +
  connectivity.locationId + ', type=' + connectivity.databaseType + ', edition=' +
  connectivity.databaseEdition + ', dataAccess=' + connectivity.firestoreDataAccessMode +
  ', freeTier=' + String(connectivity.freeTier) + ', freeTierLimited=' + String(connectivity.freeTierLimited) + '.');

const legacyNeon = isConfiguredDatabaseUrl(databaseUrl)
  ? new NeonPostgresDurableStore({
    connectionString: databaseUrl,
    encryptionSecret,
  })
  : undefined;
let result;
try {
  result = await migrateOAuthCredentialsIfMissing(
    firestore,
    legacyNeon
      ? { loadEncryptedOAuthCredentials: () => legacyNeon!.loadEncryptedOAuthCredentialsReadOnly() }
      : undefined
  );
} catch (error) {
  // Never print the Neon URL, credential material, or raw driver diagnostics.
  if (error instanceof Error && /^(Firestore OAuth credential read failed|Legacy Neon read failed|Firestore create-only OAuth credential write failed|Firestore OAuth credential read-after-write failed)/.test(error.message)) {
    throw error;
  }
  if (error instanceof Error && /existing Firestore OAuth credential document.*preserved/i.test(error.message)) {
    throw new Error('An existing Firestore OAuth credential document is unreadable and was preserved. Neon was not queried and no credential was overwritten.');
  }
  throw new Error(
    legacyNeon
      ? 'OAuth credential migration stopped: the read-only legacy Neon credential read or Firestore read-after-write verification failed. No Neon data was modified.'
      : 'Firestore has no decryptable OAuth credential and DATABASE_URL is unavailable for a read-only legacy Neon check. No Firestore credential was written.'
  );
} finally {
  await legacyNeon?.close().catch(() => undefined);
}
if (result.status === 'already_present') {
  console.log('Existing Firestore encrypted Astrocade OAuth credentials are decryptable. No migration or overwrite was performed.');
} else {
  console.log('Legacy Neon OAuth credentials were read and decrypted, re-encrypted with the existing AUTOMATION_TOKEN_KEY, and verified by Firestore read-after-write. Neon was not modified.');
}

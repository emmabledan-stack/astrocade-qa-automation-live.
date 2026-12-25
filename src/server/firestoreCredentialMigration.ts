import type {
  DurableAutomationStore,
  OAuthCredentialSnapshot,
} from './storeShared.ts';

type CredentialWriter = Pick<
  DurableAutomationStore,
  'loadEncryptedOAuthCredentials' | 'saveEncryptedOAuthCredentials'
> & {
  hasEncryptedOAuthCredentialDocument?: () => Promise<boolean>;
  saveEncryptedOAuthCredentialsIfMissing?: (snapshot: OAuthCredentialSnapshot) => Promise<void>;
};
type CredentialReader = Pick<DurableAutomationStore, 'loadEncryptedOAuthCredentials'>;

type SafeStorageError = Error & { code?: unknown; status?: unknown };

function safeStorageFailureCategory(error: unknown): string {
  const value = error as SafeStorageError;
  const code = typeof value?.code === 'string' ? value.code : '';
  const status = typeof value?.status === 'number' ? value.status : undefined;
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (code === '53000' || /quota|capacity|insufficient storage|resource exhausted/.test(message)) return 'quota_or_capacity_limit';
  if (status === 403 || code === '42501' || /permission denied|forbidden/.test(message)) return 'permission_denied';
  if (status === 409 || code === '23505' || /already exists|conflict/.test(message)) return 'create_only_conflict';
  if (status === 429 || /rate limit/.test(message)) return 'rate_limited';
  if (status === 503 || /timeout|temporarily unavailable|connection reset|service unavailable/.test(message)) return 'service_unavailable';
  return code ? 'storage_error_code_' + code : 'storage_operation_failed';
}

export type FirestoreCredentialMigrationResult =
  | { status: 'already_present' }
  | { status: 'migrated_and_verified' };

/**
 * Preserve an existing Firestore OAuth snapshot. Only when Firestore has no
 * credential document do we read/decrypt the legacy Neon snapshot, save it to
 * Firestore using the same AUTOMATION_TOKEN_KEY, and verify read-after-write.
 * The source store is never modified or cleared.
 */
export async function migrateOAuthCredentialsIfMissing(
  firestore: CredentialWriter,
  legacyNeon?: CredentialReader
): Promise<FirestoreCredentialMigrationResult> {
  if (firestore.hasEncryptedOAuthCredentialDocument &&
      await firestore.hasEncryptedOAuthCredentialDocument()) {
    let existing: OAuthCredentialSnapshot | null;
    try {
      existing = await firestore.loadEncryptedOAuthCredentials();
    } catch {
      throw new Error('An existing Firestore OAuth credential document is unreadable and was preserved; it was not overwritten.');
    }
    if (!existing) {
      throw new Error('An existing Firestore OAuth credential document is present but cannot be decrypted; it was preserved and not overwritten.');
    }
    return { status: 'already_present' };
  }

  let existing: OAuthCredentialSnapshot | null;
  try {
    existing = await firestore.loadEncryptedOAuthCredentials();
  } catch (error) {
    throw new Error('Firestore OAuth credential read failed (' + safeStorageFailureCategory(error) + '); no credential was overwritten.');
  }
  if (existing) return { status: 'already_present' };
  if (!legacyNeon) {
    throw new Error('Firestore has no decryptable OAuth credential snapshot and no legacy Neon source is available.');
  }

  // The Neon store decrypts the existing envelope in memory. Do not write to
  // Firestore unless this source read has fully succeeded.
  let sourceSnapshot: OAuthCredentialSnapshot | null;
  try {
    sourceSnapshot = await legacyNeon.loadEncryptedOAuthCredentials();
  } catch (error) {
    throw new Error('Legacy Neon read failed (' + safeStorageFailureCategory(error) + '); Firestore was not changed and Neon was not modified.');
  }
  if (!sourceSnapshot?.tokens ||
      (!sourceSnapshot.tokens.access_token && !sourceSnapshot.tokens.refresh_token)) {
    throw new Error('Legacy Neon did not contain a decryptable Astrocade OAuth token set with usable token material; Firestore was not changed.');
  }

  try {
    if (firestore.saveEncryptedOAuthCredentialsIfMissing) {
      await firestore.saveEncryptedOAuthCredentialsIfMissing(sourceSnapshot);
    } else {
      // Test doubles and legacy adapters without conditional writes still receive
      // the preceding explicit document-existence check. Production Firestore
      // always supplies the atomic create-only operation.
      await firestore.saveEncryptedOAuthCredentials(sourceSnapshot);
    }
  } catch (error) {
    throw new Error('Firestore create-only OAuth credential write failed (' + safeStorageFailureCategory(error) + '); Neon was not modified.');
  }
  let restored: OAuthCredentialSnapshot | null;
  try {
    restored = await firestore.loadEncryptedOAuthCredentials();
  } catch (error) {
    throw new Error('Firestore OAuth credential read-after-write failed (' + safeStorageFailureCategory(error) + '); Neon was not modified.');
  }
  if (!restored?.tokens ||
      (!restored.tokens.access_token && !restored.tokens.refresh_token) ||
      JSON.stringify(restored) !== JSON.stringify(sourceSnapshot)) {
    throw new Error('Firestore OAuth credential read-after-write verification failed; the Neon source was left unchanged.');
  }
  return { status: 'migrated_and_verified' };
}

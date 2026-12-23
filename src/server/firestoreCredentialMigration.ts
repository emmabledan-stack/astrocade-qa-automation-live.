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

  const existing = await firestore.loadEncryptedOAuthCredentials();
  if (existing) return { status: 'already_present' };
  if (!legacyNeon) {
    throw new Error('Firestore has no decryptable OAuth credential snapshot and no legacy Neon source is available.');
  }

  // The Neon store decrypts the existing envelope in memory. Do not write to
  // Firestore unless this source read has fully succeeded.
  const sourceSnapshot: OAuthCredentialSnapshot | null =
    await legacyNeon.loadEncryptedOAuthCredentials();
  if (!sourceSnapshot?.tokens ||
      (!sourceSnapshot.tokens.access_token && !sourceSnapshot.tokens.refresh_token)) {
    throw new Error('Legacy Neon did not contain a decryptable Astrocade OAuth token set with usable token material; Firestore was not changed.');
  }

  if (firestore.saveEncryptedOAuthCredentialsIfMissing) {
    await firestore.saveEncryptedOAuthCredentialsIfMissing(sourceSnapshot);
  } else {
    // Test doubles and legacy adapters without conditional writes still receive
    // the preceding explicit document-existence check. Production Firestore
    // always supplies the atomic create-only operation.
    await firestore.saveEncryptedOAuthCredentials(sourceSnapshot);
  }
  const restored = await firestore.loadEncryptedOAuthCredentials();
  if (!restored?.tokens ||
      (!restored.tokens.access_token && !restored.tokens.refresh_token) ||
      JSON.stringify(restored) !== JSON.stringify(sourceSnapshot)) {
    throw new Error('Firestore OAuth credential read-after-write verification failed; the Neon source was left unchanged.');
  }
  return { status: 'migrated_and_verified' };
}

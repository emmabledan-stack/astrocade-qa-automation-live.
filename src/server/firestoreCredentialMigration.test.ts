import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateOAuthCredentialsIfMissing } from './firestoreCredentialMigration.ts';

const snapshot = {
  savedAt: '2026-12-23T12:00:00.000Z',
  redirectUri: 'https://example.test/oauth/callback',
  tokens: { access_token: 'never-log-this-token', token_type: 'Bearer' },
} as any;

test('credential migration preserves an existing decryptable Firestore credential without reading or overwriting Neon', async () => {
  let legacyReads = 0;
  let targetWrites = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => snapshot,
    saveEncryptedOAuthCredentials: async () => { targetWrites++; },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => { legacyReads++; return snapshot; },
    saveEncryptedOAuthCredentials: async () => undefined,
  };
  assert.deepEqual(await migrateOAuthCredentialsIfMissing(firestore, neon), { status: 'already_present' });
  assert.equal(legacyReads, 0);
  assert.equal(targetWrites, 0);
});

test('credential migration reads legacy credentials first, writes Firestore, then verifies read-after-write', async () => {
  let target: any = null;
  const operations: string[] = [];
  const firestore = {
    loadEncryptedOAuthCredentials: async () => { operations.push('target-read'); return target; },
    saveEncryptedOAuthCredentials: async (value: any) => { operations.push('target-write'); target = structuredClone(value); },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => { operations.push('legacy-read'); return structuredClone(snapshot); },
    saveEncryptedOAuthCredentials: async () => { throw new Error('Neon must never be written'); },
  };
  assert.deepEqual(await migrateOAuthCredentialsIfMissing(firestore, neon), { status: 'migrated_and_verified' });
  assert.deepEqual(operations, ['target-read', 'legacy-read', 'target-write', 'target-read']);
  assert.deepEqual(target, snapshot);
});

test('credential migration does not write Firestore when the legacy credential read fails', async () => {
  let targetWrites = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => null,
    saveEncryptedOAuthCredentials: async () => { targetWrites++; },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => { throw new Error('Neon quota or connection failure'); },
    saveEncryptedOAuthCredentials: async () => undefined,
  };
  await assert.rejects(() => migrateOAuthCredentialsIfMissing(firestore, neon), /Neon quota/);
  assert.equal(targetWrites, 0);
});

test('credential migration preserves a present but undecryptable Firestore document without consulting Neon', async () => {
  let legacyReads = 0;
  let targetWrites = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => null,
    hasEncryptedOAuthCredentialDocument: async () => true,
    saveEncryptedOAuthCredentials: async () => { targetWrites++; },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => { legacyReads++; return structuredClone(snapshot); },
  };
  await assert.rejects(
    () => migrateOAuthCredentialsIfMissing(firestore, neon),
    /present but cannot be decrypted/
  );
  assert.equal(legacyReads, 0);
  assert.equal(targetWrites, 0);
});

test('credential migration does not overwrite an unreadable existing Firestore credential', async () => {
  let targetWrites = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => { throw new Error('decryption failed'); },
    saveEncryptedOAuthCredentials: async () => { targetWrites++; },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => structuredClone(snapshot),
    saveEncryptedOAuthCredentials: async () => undefined,
  };
  await assert.rejects(() => migrateOAuthCredentialsIfMissing(firestore, neon), /decryption failed/);
  assert.equal(targetWrites, 0);
});

test('credential migration reports a failed read-after-write verification', async () => {
  let reads = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => (++reads === 1 ? null : null),
    saveEncryptedOAuthCredentials: async () => undefined,
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => structuredClone(snapshot),
    saveEncryptedOAuthCredentials: async () => undefined,
  };
  await assert.rejects(() => migrateOAuthCredentialsIfMissing(firestore, neon), /read-after-write verification failed/);
});

test('credential migration refuses to copy a decryptable legacy snapshot without access or refresh token material', async () => {
  let targetWrites = 0;
  const firestore = {
    loadEncryptedOAuthCredentials: async () => null,
    saveEncryptedOAuthCredentials: async () => { targetWrites++; },
  };
  const neon = {
    loadEncryptedOAuthCredentials: async () => ({ savedAt: snapshot.savedAt, redirectUri: snapshot.redirectUri } as any),
  };
  await assert.rejects(
    () => migrateOAuthCredentialsIfMissing(firestore, neon),
    /usable token material/
  );
  assert.equal(targetWrites, 0);
});

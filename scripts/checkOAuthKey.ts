import pg from 'pg';
import { decryptCredentialSnapshot, isConfiguredEncryptionSecret } from '../src/server/storeShared.ts';

async function main() {
  const key = process.env.AUTOMATION_TOKEN_KEY;
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(?:ql)?:\/\//i.test(url)) {
    console.log('RESULT=CONFIG_ERROR DATABASE_URL_MISSING_OR_INVALID');
    process.exitCode = 1;
    return;
  }
  if (!isConfiguredEncryptionSecret(key)) {
    console.log('RESULT=CONFIG_ERROR AUTOMATION_TOKEN_KEY_MISSING_OR_INVALID');
    process.exitCode = 1;
    return;
  }

  const pool = new pg.Pool({
    connectionString: url,
    ssl: /sslmode=disable/i.test(url) ? false : { rejectUnauthorized: true },
    max: 1,
    connectionTimeoutMillis: 12000,
  });
  try {
    const result = await pool.query(
      "SELECT alg, iv, tag, ciphertext FROM oauth_credentials WHERE id = 'astrocade_default' LIMIT 1"
    );
    if (result.rows.length === 0) {
      console.log('RESULT=NO_SAVED_OAUTH_RECORD');
      return;
    }
    const snapshot = decryptCredentialSnapshot(result.rows[0], key, { strictKeyRequired: true });
    if (!snapshot) {
      console.log('RESULT=KEY_MISMATCH_OR_CORRUPT_ENVELOPE');
      process.exitCode = 2;
      return;
    }
    console.log(snapshot.tokens?.access_token
      ? 'RESULT=DECRYPT_OK_ACCESS_TOKEN_PRESENT'
      : 'RESULT=DECRYPT_OK_BUT_ACCESS_TOKEN_MISSING');
  } catch {
    console.log('RESULT=DATABASE_READ_FAILED');
    process.exitCode = 3;
  } finally {
    await pool.end();
  }
}
void main();

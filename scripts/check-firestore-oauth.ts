import { FirestoreDurableStore } from '../src/server/durableStore.ts';
import {
  hasRefreshableOAuthTokens,
  isConfiguredEncryptionSecret,
} from '../src/server/storeShared.ts';

function parseRedirectUri(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.pathname !== '/auth/callback') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const projectId = process.env.FIRESTORE_PROJECT_ID?.trim() ?? '';
  const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim() ?? '';
  const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;

  if (
    projectId !== 'gen-lang-client-0360512290' ||
    databaseId !== 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197' ||
    !isConfiguredEncryptionSecret(encryptionSecret)
  ) {
    console.log('FIRESTORE_OAUTH_READY=false');
    console.log('FIRESTORE_OAUTH_CONFIGURATION_VALID=false');
    process.exitCode = 1;
    return;
  }

  try {
    const store = new FirestoreDurableStore({
      projectId,
      databaseId,
      encryptionSecret,
      oauthMirrorOwnerUid: process.env.FIRESTORE_OAUTH_OWNER_UID,
    });
    const snapshot = await store.loadEncryptedOAuthCredentials();
    const refreshableTokens = hasRefreshableOAuthTokens(snapshot?.tokens);
    const savedAtValid = Boolean(snapshot && Number.isFinite(Date.parse(snapshot.savedAt)));
    const redirectUri = parseRedirectUri(snapshot?.redirectUri);
    const expectedAppUrl = process.env.EXPECTED_APP_URL?.trim();
    let redirectOriginMatches = Boolean(redirectUri);
    if (expectedAppUrl) {
      try {
        redirectOriginMatches = Boolean(
          redirectUri && redirectUri.origin === new URL(expectedAppUrl).origin
        );
      } catch {
        redirectOriginMatches = false;
      }
    }
    const clientRegistered = Boolean(
      snapshot?.clientInformation &&
      typeof snapshot.clientInformation.client_id === 'string' &&
      snapshot.clientInformation.client_id.trim()
    );
    const pendingPkceCleared = Boolean(
      snapshot &&
      !snapshot.pendingState &&
      !snapshot.codeVerifier &&
      !snapshot.pendingAuthUrl
    );
    const ready = Boolean(
      refreshableTokens &&
      savedAtValid &&
      redirectUri &&
      redirectOriginMatches &&
      clientRegistered &&
      pendingPkceCleared
    );
    const pending = Boolean(snapshot?.pendingState || snapshot?.codeVerifier || snapshot?.pendingAuthUrl);
    const savedAtMs = snapshot ? Date.parse(snapshot.savedAt) : Number.NaN;
    const pendingAgeMs = Number.isFinite(savedAtMs) ? Date.now() - savedAtMs : Number.NaN;
    // Match the OAuth server's 15-minute PKCE expiry. Invalid/future timestamps fail closed.
    const pendingFresh = pending && (
      !Number.isFinite(pendingAgeMs) ||
      savedAtMs > Date.now() + 60_000 ||
      pendingAgeMs <= 15 * 60 * 1000
    );

    console.log('FIRESTORE_OAUTH_CONFIGURATION_VALID=true');
    console.log(`FIRESTORE_OAUTH_SNAPSHOT_FOUND=${Boolean(snapshot)}`);
    console.log(`FIRESTORE_OAUTH_REFRESHABLE_TOKEN_PAIR=${refreshableTokens}`);
    console.log(`FIRESTORE_OAUTH_CLIENT_REGISTERED=${clientRegistered}`);
    console.log(`FIRESTORE_OAUTH_REDIRECT_URI_VALID=${Boolean(redirectUri) && redirectOriginMatches}`);
    console.log(`FIRESTORE_OAUTH_PKCE_STATE_CLEARED=${pendingPkceCleared}`);
    console.log(`FIRESTORE_OAUTH_PENDING=${pending}`);
    console.log(`FIRESTORE_OAUTH_PENDING_FRESH=${pendingFresh}`);
    console.log(`FIRESTORE_OAUTH_READY=${ready}`);

    if (process.env.REQUIRE_FIRESTORE_OAUTH === 'true' && !ready) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.log('FIRESTORE_OAUTH_READY=false');
    console.log('FIRESTORE_OAUTH_READ_ERROR=true');
    console.log(`FIRESTORE_OAUTH_READ_ERROR_TYPE=${error instanceof Error ? error.name : 'UnknownError'}`);
    process.exitCode = 1;
  }
}

void main();

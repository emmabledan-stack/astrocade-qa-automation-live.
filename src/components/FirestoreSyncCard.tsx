import { useEffect, useState } from 'react';
import { Cloud, KeyRound, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import type { AutomationDashboardState, GameQaReport } from '../types/astrocade';
import { auth, firebaseConfigured, firebaseProjectId, firestoreDatabaseId, googleProvider } from '../firebase';
import {
  syncDashboardToFirestore,
  syncEncryptedOAuthCredentialEnvelope,
  type FirestoreSyncSummary,
  type RepairAuditSummaryRecord,
} from '../utils/firestoreSync';

interface FirestoreSyncCardProps {
  automation: AutomationDashboardState | null;
  repairAuditRecords: RepairAuditSummaryRecord[];
}

export function FirestoreSyncCard({ automation, repairAuditRecords }: FirestoreSyncCardProps) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [credentialSyncing, setCredentialSyncing] = useState(false);
  const [summary, setSummary] = useState<FirestoreSyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!auth) {
      setAuthReady(true);
      return;
    }
    return onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
  }, []);

  const handleSignIn = async () => {
    setAuthBusy(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      if (!auth) throw new Error('Firebase dashboard sync is not configured. Set VITE_FIREBASE_API_KEY in the app environment.');
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    setAuthBusy(true);
    setSyncError(null);
    try {
      if (!auth) return;
      await signOut(auth);
      setSummary(null);
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSyncEncryptedCredentials = async () => {
    if (!auth || !user || !user.emailVerified) return;
    setCredentialSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const result = await syncEncryptedOAuthCredentialEnvelope(user.uid);
      setSyncNotice(
        `Encrypted OAuth credential envelope uploaded (${result.savedAt}). Raw access tokens, refresh tokens and the encryption key were never sent to the browser.`
      );
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setCredentialSyncing(false);
    }
  };

  const handleSyncNow = async () => {
    if (!auth || !user || !user.emailVerified) return;
    setSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const readinessResponse = await fetch('/api/automation/firestore-readiness', { credentials: 'same-origin' });
      const readiness = await readinessResponse.json() as {
        storageBackend?: string;
        connected?: boolean;
        freeTier?: boolean;
        freeTierLimited?: boolean;
        writeAllowed?: boolean;
        reason?: string | null;
      };
      if (
        !readinessResponse.ok ||
        readiness.storageBackend !== 'firestore' ||
        readiness.connected !== true ||
        (readiness.freeTier !== true && readiness.freeTierLimited !== true) ||
        readiness.writeAllowed !== true
      ) {
        throw new Error(readiness.reason || 'Firestore dashboard writes are disabled until standard free-tier or AI shared-quota eligibility is confirmed. No browser mirror was written.');
      }

      const response = await fetch('/api/qa/direct-inventory/reports', { credentials: 'same-origin' });
      if (!response.ok) {
        throw new Error(`The server could not load Direct Inventory reports (HTTP ${response.status}).`);
      }
      const reportPayload = await response.json() as {
        reports?: Record<string, GameQaReport>;
        durableReportsAvailable?: boolean;
        storageBackend?: string;
      };
      if (reportPayload.storageBackend !== 'firestore' || reportPayload.durableReportsAvailable !== true) {
        throw new Error('The server did not confirm Firestore as the durable report backend. No browser mirror was written.');
      }
      const result = await syncDashboardToFirestore({
        userId: user.uid,
        automation,
        directReports: reportPayload.reports ?? {},
        repairAuditRecords,
      });
      setSummary(result);
      setSyncNotice('Dashboard mirror updated. This does not verify GitHub WIF, worker OAuth decryption, or the server-side credential document.');
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <section id="firestore-dashboard-mirror" className="rounded-lg border border-slate-200 bg-slate-50 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Cloud className="h-4 w-4 shrink-0 text-slate-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-900">Firestore Dashboard Mirror</h3>
            <span className="text-xs font-medium text-slate-600">Browser-authenticated · separate from worker WIF</span>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Project <code className="font-mono">{firebaseProjectId}</code> · Database{' '}
            <code className="font-mono break-all">{firestoreDatabaseId}</code>
          </p>
          {!firebaseConfigured && <p role="status" className="mt-1 text-xs font-medium text-amber-800">Dashboard mirror is not configured: supply the existing Firebase web API key through VITE_FIREBASE_API_KEY. No key is stored in this repository.</p>}
          <p className="mt-1 max-w-3xl text-xs text-slate-600">
            Dashboard summaries are mirrored separately from credentials. A separate write-only handoff can store
            an AES-256-GCM ciphertext envelope; raw OAuth tokens, PKCE verifiers and the encryption key never enter
            the browser. The credential mirror cannot be read by browser clients; the GitHub worker restores it through WIF.
          </p>
          {user && (
            <p className="mt-1 text-xs text-slate-700">
              Signed in as <span className="font-medium">{user.email ?? 'Google account'}</span>
              {summary ? ` · ${summary.needsReviewCount} review · ${summary.directReportsCount} direct reports · ${summary.repairAuditCount} audit` : ''}
            </p>
          )}
          {user && !user.emailVerified && (
            <p className="mt-1 text-xs font-medium text-amber-800">This account is not verified; Firestore rules will deny dashboard writes.</p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {user ? (
            <>
              <button type="button" onClick={() => void handleSyncNow()} disabled={syncing || authBusy || !user.emailVerified || !firebaseConfigured}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer">
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>{syncing ? 'Syncing…' : 'Sync dashboard mirror'}</span>
              </button>
              <button type="button" onClick={() => void handleSyncEncryptedCredentials()} disabled={credentialSyncing || authBusy || syncing || !user.emailVerified || !firebaseConfigured}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 cursor-pointer">
                <KeyRound className={`h-3.5 w-3.5 ${credentialSyncing ? 'animate-pulse' : ''}`} aria-hidden="true" />
                <span>{credentialSyncing ? 'Encrypting & syncing…' : 'Sync encrypted OAuth credentials'}</span>
              </button>
              <button type="button" onClick={() => void handleSignOut()} disabled={authBusy || syncing || credentialSyncing}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 cursor-pointer">
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" /><span>Sign out</span>
              </button>
            </>
          ) : (
            <button type="button" onClick={() => void handleSignIn()} disabled={!authReady || authBusy || !firebaseConfigured}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer">
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" /><span>{authBusy ? 'Signing in…' : 'Sign in with Google'}</span>
            </button>
          )}
        </div>
      </div>
      {syncNotice && <p role="status" className="mt-3 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">{syncNotice}</p>}
      {syncError && <p role="alert" className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 break-words">{syncError}</p>}
    </section>
  );
}

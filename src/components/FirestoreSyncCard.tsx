import { Cloud, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { useCallback, useEffect, useState } from 'react';
import {
  firebaseConfigured,
  firebaseProjectId,
  firestoreDatabaseId,
  getFirebaseAuth,
  googleProvider,
} from '../firebase';
import type { AutomationDashboardState, GameQaReport } from '../types/astrocade';
import {
  loadFirestoreSyncCounts,
  syncDashboardToFirestore,
  type FirestoreSyncSummary,
  type RepairAuditSummaryRecord,
} from '../utils/firestoreSync';

interface FirestoreSyncCardProps {
  automation: AutomationDashboardState | null;
  directReports?: Record<string, GameQaReport>;
  repairAuditRecords: RepairAuditSummaryRecord[];
}

export function FirestoreSyncCard({
  automation,
  directReports = {},
  repairAuditRecords,
}: FirestoreSyncCardProps) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [summary, setSummary] = useState<FirestoreSyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  useEffect(() => {
    const firebaseAuth = getFirebaseAuth();
    if (!firebaseAuth) {
      setAuthReady(true);
      return;
    }
    return onAuthStateChanged(firebaseAuth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
  }, []);

  const refreshCounts = useCallback(async (uid: string) => {
    try {
      const counts = await loadFirestoreSyncCounts(uid);
      setSummary(counts);
      setSyncError(null);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Firestore read failed.');
    }
  }, []);

  useEffect(() => {
    if (!authReady || !user || !user.emailVerified) {
      setSummary(null);
      return;
    }
    void refreshCounts(user.uid);
  }, [authReady, user, refreshCounts]);

  const handleSignIn = async () => {
    const firebaseAuth = getFirebaseAuth();
    if (!firebaseAuth || !firebaseConfigured) {
      setSyncError('Browser sync is not configured. Set VITE_FIREBASE_API_KEY in the app environment.');
      return;
    }
    setAuthBusy(true);
    setSyncError(null);
    try {
      await signInWithPopup(firebaseAuth, googleProvider);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    const firebaseAuth = getFirebaseAuth();
    if (!firebaseAuth) return;
    setAuthBusy(true);
    setSyncError(null);
    try {
      await signOut(firebaseAuth);
      setSummary(null);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Sign-out failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSyncNow = async () => {
    if (!user || !user.emailVerified) {
      setSyncError('A verified Google account is required for dashboard sync.');
      return;
    }
    setSyncing(true);
    setSyncError(null);
    try {
      const result = await syncDashboardToFirestore({
        userId: user.uid,
        automation,
        directReports,
        repairAuditRecords,
      });
      setSummary(result);
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'Firestore sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div id="firestore-sync" className="rounded-lg border border-blue-200 bg-blue-50/50 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Cloud className="h-4 w-4 shrink-0 text-blue-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-900">Dashboard Browser Sync</h3>
            <span className="text-xs font-medium text-blue-700">Client-side sync only</span>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Project <code className="font-mono">{firebaseProjectId}</code> · Database{' '}
            <code className="font-mono break-all">{firestoreDatabaseId}</code>
          </p>
          <p className="mt-1 text-xs text-slate-600">
            Separate from server-side durable storage. This does not verify GitHub Actions WIF,
            worker access, or encrypted OAuth credential restoration.
          </p>
          {user && user.emailVerified ? (
            <p className="mt-1 text-xs text-slate-700">
              Signed in as <span className="font-medium">{user.email}</span>
              {summary
                ? ' · Synced ' + summary.needsReviewCount + ' review case(s), ' +
                  summary.directReportsCount + ' direct report(s), ' +
                  summary.repairAuditCount + ' audit record(s)'
                : ''}
            </p>
          ) : (
            <p className="mt-1 text-xs text-slate-700">
              {firebaseConfigured
                ? 'Sign in with a verified Google account to sync compact QA summaries and audit records.'
                : 'Browser sync is not configured. The server-side WIF path is separate and unaffected.'}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {user ? (
            <>
              <button
                type="button"
                onClick={() => void handleSyncNow()}
                disabled={syncing || authBusy || !user.emailVerified}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={syncing ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} aria-hidden="true" />
                <span>{syncing ? 'Syncing…' : 'Sync to Firestore'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                disabled={authBusy || syncing}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Sign Out</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => void handleSignIn()}
              disabled={!authReady || authBusy || !firebaseConfigured}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
            >
              <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{authBusy ? 'Signing in…' : 'Sign in with Google'}</span>
            </button>
          )}
        </div>
      </div>

      {syncError && (
        <p className="mt-2 rounded border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 break-words">
          {syncError}
        </p>
      )}
    </div>
  );
}

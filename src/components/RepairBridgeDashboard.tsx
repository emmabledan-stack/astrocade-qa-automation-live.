import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Pause,
  Play,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  Square,
  Wrench,
} from 'lucide-react';
import { parseApiJsonResponse } from '../lib/apiJson';
import { FirestoreSyncCard } from './FirestoreSyncCard';
import type { RepairAuditSummaryRecord } from '../utils/firestoreSync';
import type { AutomationDashboardState } from '../types/astrocade';

interface RepairAuditRecord {
  reportId: string;
  gameId: string;
  gameTitle: string;
  visibility: 'private_draft' | 'published';
  qaStatus: string;
  receivedAt: string;
  status:
    | 'received'
    | 'rejected'
    | 'awaiting_verification'
    | 'verified_confirmed'
    | 'repair_in_progress'
    | 'saved'
    | 'retested_passed'
    | 'retested_failed'
    | 'needs_review';
  eligibilityPassed: boolean;
  rejectionReason?: string;
  independentVerificationResult?: {
    verified: boolean;
    draftIdentityConfirmed: boolean;
    detail: string;
    inspectedFiles: string[];
  };
  repairRecord?: any;
  retestReport?: any;
  finalStatus?: string;
  updatedAt: string;
}

interface RepairAuditStore {
  reports: Record<string, RepairAuditRecord>;
  stats: {
    received: number;
    rejected: number;
    awaitingVerification: number;
    confirmedBugs: number;
    repairsInProgress: number;
    saved: number;
    retestedPassed: number;
    retestedFailed: number;
    needsReview: number;
  };
}

function getWorkerBadgeStyle(status: AutomationDashboardState['workerStatus']): string {
  switch (status) {
    case 'running':
      return 'bg-blue-50 text-blue-800 border-blue-200';
    case 'paused':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'failed':
      return 'bg-red-50 text-red-800 border-red-200';
    case 'stopped':
      return 'bg-slate-100 text-slate-700 border-slate-300';
    default:
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
  }
}

export function RepairBridgeDashboard({ authenticationOnlyPreview = false, serverSideOAuthHandoff = false }: { authenticationOnlyPreview?: boolean; serverSideOAuthHandoff?: boolean }) {
  const [store, setStore] = useState<RepairAuditStore | null>(null);
  const [automation, setAutomation] = useState<AutomationDashboardState | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [controlBusy, setControlBusy] = useState<'pause' | 'resume' | 'stop' | null>(null);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [controlFeedback, setControlFeedback] = useState<string | null>(null);
  const [copiedReadyReport, setCopiedReadyReport] = useState(false);
  const [readyReportFallbackJson, setReadyReportFallbackJson] = useState<string | null>(null);

  const fetchDashboardData = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [auditResp, autoResp] = await Promise.all([
        fetch('/api/qa/reports/audit'),
        fetch('/api/automation/status'),
      ]);
      const auditData = await parseApiJsonResponse<RepairAuditStore>(
        auditResp,
        '/api/qa/reports/audit'
      );
      setStore(auditData);

      const autoData = await parseApiJsonResponse<{ automation?: AutomationDashboardState }>(
        autoResp,
        '/api/automation/status'
      );
      if (autoData.automation) {
        setAutomation(autoData.automation);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authenticationOnlyPreview) return;
    void fetchDashboardData();
  }, [authenticationOnlyPreview, fetchDashboardData]);

  useEffect(() => {
    if (authenticationOnlyPreview || automation?.workerStatus !== 'running') return;
    const timer = setInterval(() => {
      void fetchDashboardData();
    }, 2000);
    return () => clearInterval(timer);
  }, [automation?.workerStatus, fetchDashboardData]);

  const handleWorkerControl = async (action: 'pause' | 'resume' | 'stop') => {
    setControlBusy(action);
    setErrorMsg(null);
    setControlFeedback(null);
    try {
      const resp = await fetch(`/api/automation/${action}`, { method: 'POST' });
      const data = await parseApiJsonResponse<{
        automation?: AutomationDashboardState;
        reason?: string;
        error?: string;
      }>(resp, `/api/automation/${action}`);
      if (data.automation) {
        setAutomation(data.automation);
      }
      if (data.reason) {
        setControlFeedback(data.reason);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setControlBusy(null);
    }
  };

  const handleVerifyAndRepair = async (reportId: string) => {
    setIsVerifying(true);
    setErrorMsg(null);
    try {
      const url = `/api/qa/reports/${encodeURIComponent(reportId)}/verify-and-repair`;
      const resp = await fetch(url, {
        method: 'POST',
      });
      await parseApiJsonResponse(resp, url);
      await fetchDashboardData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setIsVerifying(false);
    }
  };

  const handleCopyReadyQueueReport = async () => {
    const payload = {
      schema_version: '1.0.0',
      generated_at: new Date().toISOString(),
      publishing_blocked_in_qa: automation?.publishingBlocked ?? true,
      separate_publishing_active: automation?.separatePublishingActive ?? false,
      storage_backend: automation?.storageStatus.backend ?? 'unknown',
      last_run_report: automation?.lastRunReport ?? null,
      ready_to_publish_count: automation?.readyToPublishCount ?? 0,
      ready_to_publish_queue: automation?.readyToPublishQueue ?? [],
      needs_review_count: automation?.needsReviewCount ?? 0,
      needs_review_items: automation?.needsReviewItems ?? [],
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    setReadyReportFallbackJson(null);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(jsonStr);
        setCopiedReadyReport(true);
        setTimeout(() => setCopiedReadyReport(false), 4000);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {
      setReadyReportFallbackJson(jsonStr);
    }
  };

  const stats = store?.stats ?? {
    received: 0,
    rejected: 0,
    awaitingVerification: 0,
    confirmedBugs: 0,
    repairsInProgress: 0,
    saved: 0,
    retestedPassed: 0,
    retestedFailed: 0,
    needsReview: 0,
  };

  const reportsList = store ? Object.values(store.reports) : [];
  const permanentBanner =
    automation?.permanentNotice ??
    'PUBLISHING PERMANENTLY BLOCKED — PRIVATE-DRAFT QA AND VERIFIED save_draft REPAIRS ONLY.';

  if (authenticationOnlyPreview) {
    return (
      <section
        id="repair-bridge"
        aria-labelledby="repair-bridge-heading"
        className="rounded-lg border border-amber-200 bg-white p-4 sm:p-6"
      >
        <h2 id="repair-bridge-heading" className="text-base font-semibold text-slate-900">
          {serverSideOAuthHandoff ? 'GitHub-centred OAuth handoff' : 'Authentication-only preview'}
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Game inventory, QA, repairs, worker controls and dashboard-summary syncing are disabled here.
          {serverSideOAuthHandoff
            ? ' Complete Astrocade sign-in using the button above. The GitHub runner stores the encrypted OAuth snapshot directly in the existing Firestore database through WIF; browser Firebase sign-in is not required.'
            : ' Complete Firebase sign-in, then use the encrypted OAuth credential handoff below. GitHub WIF must verify credential restoration before game access can resume.'}
        </p>
        {serverSideOAuthHandoff ? (
          <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
            <strong>Server-side encrypted credential persistence is active.</strong>
            <p className="mt-1">Only the Astrocade OAuth start and callback routes are exposed through the temporary email-protected tunnel. Tokens and encryption keys never enter the browser. The workflow independently verifies the saved credential snapshot through Firestore WIF before it closes the tunnel.</p>
          </div>
        ) : (
          <div className="mt-4">
            <FirestoreSyncCard authenticationOnlyPreview automation={null} repairAuditRecords={[]} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      id="repair-bridge"
      aria-labelledby="repair-bridge-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="repair-bridge-heading" className="text-base font-semibold text-slate-900">
              Daily QA Automation &amp; Repair Bridge Dashboard
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-semibold text-blue-700">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Private Drafts Only</span>
            </span>
          </div>
          <p className="mt-0.5 text-sm text-slate-600">
            Daily 05:00 <code className="font-mono text-xs">Europe/London</code> persistent private-draft QA scheduler, concurrency-1 repair worker, and structured audit queue.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchDashboardData()}
          disabled={isLoading}
          className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 text-slate-600 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Refresh Dashboard</span>
        </button>
      </div>

      {/* Permanent Publishing Safety Notice */}
      <div
        role="status"
        data-testid="permanent-publishing-notice"
        className="flex items-center gap-2.5 border-b border-red-200 bg-red-50/80 px-4 py-2.5 text-xs font-semibold text-red-900 sm:px-6"
      >
        <ShieldBan className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
        <span>{permanentBanner}</span>
      </div>

      <div className="p-4 sm:p-6 space-y-6">
        <FirestoreSyncCard
          automation={automation}
          repairAuditRecords={Object.values(store?.reports ?? {}).map((record): RepairAuditSummaryRecord => ({
            reportId: record.reportId,
            gameId: record.gameId,
            gameTitle: record.gameTitle,
            visibility: record.visibility,
            qaStatus: record.qaStatus,
            status: record.status,
            eligibilityPassed: record.eligibilityPassed,
            ...(record.rejectionReason ? { rejectionReason: record.rejectionReason } : {}),
          }))}
        />
        {errorMsg && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-xs text-red-800">
            <strong>Error:</strong> {errorMsg}
          </div>
        )}

        {controlFeedback && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-xs text-blue-900">
            {controlFeedback}
          </div>
        )}

        {automation?.oauthReconnectRequired && (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
            <div>
              <p className="font-semibold">OAuth Reconnection Required</p>
              <p className="mt-0.5">
                The unattended worker paused safely because the stored Astrocade OAuth session expired or was missing. Click <strong>Connect to Astrocade</strong> in the top bar, then click <strong>Resume</strong> below.
              </p>
            </div>
          </div>
        )}

        {/* Stage 4 Schedule, Storage & Worker Controls */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Daily Schedule Card */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <CalendarClock className="h-4 w-4 text-slate-600" aria-hidden="true" />
                <span>Daily UK Schedule</span>
              </span>
              <span className="rounded border border-slate-300 bg-white px-2 py-0.5 font-mono text-[11px] font-medium text-slate-700">
                {automation?.schedule.utcOffset ?? 'Europe/London'}
              </span>
            </div>
            <div className="text-sm font-semibold text-slate-900">
              Every day at 05:00 (5:00 AM) Europe/London
            </div>
            <dl className="space-y-1 text-xs text-slate-600">
              <div className="flex justify-between gap-2">
                <dt>Next Scheduled Run:</dt>
                <dd className="font-mono text-slate-900">
                  {automation?.schedule.nextRunAtLondon ?? 'Loading…'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>London Time Now:</dt>
                <dd className="font-mono text-slate-700">
                  {automation?.schedule.currentLondonTime ?? '—'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>Batch Limit:</dt>
                <dd className="font-mono text-slate-900">
                  Max {automation?.maxBatchSize ?? 10} drafts / {automation?.maxRunMinutes ?? 45}m
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt>External Scheduler:</dt>
                <dd
                  className={`font-medium ${
                    automation?.schedule.externalSchedulerConfigured
                      ? 'text-emerald-700'
                      : 'text-amber-800'
                  }`}
                >
                  {automation?.schedule.externalSchedulerConfigured
                    ? 'Active (05:00 UK)'
                    : 'Paused / Disabled'}
                </dd>
              </div>
            </dl>
            {automation?.schedule.externalSchedulerNote && !automation.schedule.externalSchedulerConfigured && (
              <p className="text-[11px] leading-relaxed text-amber-900 bg-amber-50/80 border border-amber-200 rounded px-2.5 py-1.5">
                {automation.schedule.externalSchedulerNote}
              </p>
            )}
          </div>

          {/* Storage Durability Card */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <Database className="h-4 w-4 text-slate-600" aria-hidden="true" />
                <span>Queue &amp; Audit Persistence</span>
              </span>
              <span
                className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${
                  automation?.storageStatus.isCloudRunDurable
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                    : 'border-amber-200 bg-amber-50 text-amber-800'
                }`}
              >
                {automation?.storageStatus.isCloudRunDurable ? 'Cloud Durable' : 'Local Dev Store'}
              </span>
            </div>
            <div className="text-sm font-semibold text-slate-900">
              {automation?.storageStatus.label ?? 'Checking storage backend…'}
            </div>
            <p className="text-xs leading-relaxed text-slate-600">
              {automation?.storageStatus.detail ??
                'Stores queue order, game progress, OAuth credentials, and audit records.'}
            </p>
          </div>

          {/* Worker Status & Controls Card */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-800">Worker Status (Concurrency: 1)</span>
              <span
                data-testid="automation-worker-status"
                className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-semibold uppercase ${getWorkerBadgeStyle(
                  automation?.workerStatus ?? 'idle'
                )}`}
              >
                {automation?.workerStatus ?? 'idle'}
              </span>
            </div>

            <div className="rounded border border-slate-200 bg-white px-3 py-2 text-xs text-slate-700">
              {automation?.currentGame ? (
                <div>
                  <span className="font-semibold text-slate-900">Processing #{automation.currentGame.orderIndex}:</span>{' '}
                  {automation.currentGame.title}{' '}
                  <span className="font-mono text-[11px] text-slate-500">({automation.currentGame.id})</span>
                </div>
              ) : (
                <span className="text-slate-500">
                  No game currently running. Remaining in queue: {automation?.remainingQueueCount ?? 0}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleWorkerControl('pause')}
                disabled={controlBusy !== null || automation?.workerStatus !== 'running'}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-45 cursor-pointer"
              >
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Pause</span>
              </button>
              <button
                type="button"
                onClick={() => void handleWorkerControl('resume')}
                disabled={
                  controlBusy !== null ||
                  automation?.workerStatus === 'running' ||
                  (automation?.remainingQueueCount ?? 0) === 0
                }
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-emerald-300 bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-45 cursor-pointer"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                onClick={() => void handleWorkerControl('stop')}
                disabled={
                  controlBusy !== null ||
                  (automation?.workerStatus !== 'running' && automation?.workerStatus !== 'paused')
                }
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-red-300 bg-white px-3 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-45 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Stop</span>
              </button>
            </div>
          </div>
        </div>

        {/* Daily Automation Telemetry Counters */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-700">
            Daily Private-Draft Automation Progress
          </h3>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5 lg:grid-cols-10">
            <div className="rounded-lg border border-slate-200 p-3 bg-slate-50/50">
              <div className="text-xs text-slate-500">Drafts Found</div>
              <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
                {automation?.totalPrivateDraftsDiscovered ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-slate-50/50">
              <div className="text-xs text-slate-500">Games Tested</div>
              <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
                {automation?.gamesTested ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-emerald-50/40">
              <div className="text-xs text-emerald-700">Games Passed</div>
              <div className="mt-1 font-mono text-xl font-semibold text-emerald-700 tabular-nums">
                {automation?.gamesPassed ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-red-50/40">
              <div className="text-xs text-red-700">Confirmed Bugs</div>
              <div className="mt-1 font-mono text-xl font-semibold text-red-700 tabular-nums">
                {automation?.confirmedFailures ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-amber-50/40">
              <div className="text-xs text-amber-700">Repairs Tried</div>
              <div className="mt-1 font-mono text-xl font-semibold text-amber-700 tabular-nums">
                {automation?.repairsAttempted ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-blue-50/40">
              <div className="text-xs text-blue-700">Repairs Saved</div>
              <div className="mt-1 font-mono text-xl font-semibold text-blue-700 tabular-nums">
                {automation?.repairsSaved ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-emerald-50/40">
              <div className="text-xs text-emerald-700">Retests Passed</div>
              <div className="mt-1 font-mono text-xl font-semibold text-emerald-700 tabular-nums">
                {automation?.successfulRetests ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-amber-50/40">
              <div className="text-xs text-amber-700">NEEDS REVIEW</div>
              <div className="mt-1 font-mono text-xl font-semibold text-amber-700 tabular-nums">
                {automation?.needsReviewCount ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-slate-50/50">
              <div className="text-xs text-slate-500">Skipped</div>
              <div className="mt-1 font-mono text-xl font-semibold text-slate-700 tabular-nums">
                {automation?.gamesSkipped ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-slate-200 p-3 bg-slate-50/50">
              <div className="text-xs text-slate-500">Queue Left</div>
              <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
                {automation?.remainingQueueCount ?? 0}
              </div>
            </div>
          </div>
        </div>

        {/* Last Run Report & Remaining Queue */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-4 space-y-2">
            <h3 className="text-xs font-semibold text-slate-800">Last Automation Run Report</h3>
            {automation?.lastRunReport ? (
              <div className="space-y-1.5 text-xs text-slate-700">
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                  <span className="font-mono font-semibold text-slate-900">
                    {automation.lastRunReport.slotKey}
                  </span>
                  <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[11px] text-slate-800">
                    {automation.lastRunReport.status}
                  </span>
                </div>
                <p>{automation.lastRunReport.summary}</p>
                <p className="font-mono text-[11px] text-slate-500">
                  Started: {automation.lastRunReport.startedAt}
                  {automation.lastRunReport.completedAt
                    ? ` · Completed: ${automation.lastRunReport.completedAt}`
                    : ''}
                </p>
              </div>
            ) : (
              <p className="text-xs text-slate-500">
                No completed daily scheduled run recorded yet. Scheduled runs will appear here once cron-job.org / GitHub Actions triggers at 05:00 Europe/London.
              </p>
            )}
            <div className="flex justify-between gap-2 border-t border-slate-200/80 pt-2 text-xs font-mono text-slate-600">
              <span>
                Ready to Publish: <strong className="text-emerald-700">{automation?.readyToPublishCount ?? 0}</strong>
              </span>
              <span>
                Needs Review: <strong className="text-amber-700">{automation?.needsReviewCount ?? 0}</strong>
              </span>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/50 p-4 space-y-2">
            <h3 className="text-xs font-semibold text-slate-800">
              Remaining Private-Draft Queue ({automation?.remainingQueueCount ?? 0})
            </h3>
            {automation && automation.remainingQueue.length > 0 ? (
              <ul className="max-h-32 overflow-auto divide-y divide-slate-200 rounded border border-slate-200 bg-white text-xs">
                {automation.remainingQueue.map((item) => (
                  <li key={item.gameId} className="flex items-center justify-between px-3 py-1.5">
                    <span className="truncate font-medium text-slate-800">
                      #{item.orderIndex} {item.title}
                    </span>
                    <span className="ml-2 shrink-0 font-mono text-[11px] text-slate-500">
                      {item.status}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-slate-500">
                Queue is currently empty. When a scheduled run starts, unpublished private drafts are queued in exact top-to-bottom inventory order.
              </p>
            )}
          </div>
        </div>

        {/* READY_TO_PUBLISH & NEEDS_REVIEW Queues (Separate Publishing Remains Inactive) */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div
            data-testid="ready-to-publish-panel"
            className="rounded-lg border border-emerald-200 bg-emerald-50/30 p-4 space-y-3"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-xs font-semibold text-slate-900">
                  READY_TO_PUBLISH Queue ({automation?.readyToPublishCount ?? 0})
                </h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-600">
                  Private drafts verified <code className="font-mono">PASS</code> or{' '}
                  <code className="font-mono">REPAIRED_RETEST_PASSED</code>.{' '}
                  <span className="font-semibold text-red-800">
                    Separate Publishing Automation: {automation?.separatePublishingActive ? 'ACTIVE' : 'INACTIVE'}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleCopyReadyQueueReport()}
                className="shrink-0 inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
              >
                {copiedReadyReport ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                    <span className="text-emerald-700">Copied Summary</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                    <span>Copy Ready Report</span>
                  </>
                )}
              </button>
            </div>

            {readyReportFallbackJson && (
              <div className="space-y-1">
                <p className="text-[11px] text-slate-600">
                  Clipboard unavailable; select and copy the JSON report below:
                </p>
                <textarea
                  readOnly
                  rows={5}
                  value={readyReportFallbackJson}
                  onFocus={(e) => e.currentTarget.select()}
                  className="w-full rounded border border-slate-300 bg-white p-2 font-mono text-[11px] text-slate-800"
                />
              </div>
            )}

            {automation && automation.readyToPublishQueue.length > 0 ? (
              <ul className="max-h-48 overflow-auto divide-y divide-emerald-100 rounded border border-emerald-200 bg-white text-xs">
                {automation.readyToPublishQueue.map((item) => (
                  <li key={item.gameId} className="px-3 py-2 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-slate-900">
                        #{item.orderIndex} {item.title}
                      </span>
                      <span className="shrink-0 rounded border border-emerald-300 bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-800">
                        {item.finalQaStatus}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-500">
                      <span>{item.gameId}</span>
                      <span>Verified: {item.verifiedAt}</span>
                    </div>
                    {item.repaired && item.repairSummary && (
                      <p className="text-[11px] text-blue-800">Repair: {item.repairSummary}</p>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-slate-600">
                No private drafts currently awaiting publishing handoff. Only independently verified{' '}
                <code className="font-mono">PASS</code> / <code className="font-mono">REPAIRED_RETEST_PASSED</code> drafts can enter this queue.
              </p>
            )}
          </div>

          <div
            data-testid="needs-review-panel"
            className="rounded-lg border border-amber-200 bg-amber-50/30 p-4 space-y-3"
          >
            <div>
              <h3 className="text-xs font-semibold text-slate-900">
                NEEDS_REVIEW Held Drafts ({automation?.needsReviewItems.length ?? 0})
              </h3>
              <p className="mt-0.5 text-[11px] text-slate-600">
                Drafts with unsafe repairs, failed post-repair retests, or inconclusive QA checks are held here and blocked from promotion.
              </p>
            </div>
            {automation && automation.needsReviewItems.length > 0 ? (
              <ul className="max-h-48 overflow-auto divide-y divide-amber-100 rounded border border-amber-200 bg-white text-xs">
                {automation.needsReviewItems.map((item) => (
                  <li key={item.gameId} className="px-3 py-2 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-slate-900">
                        #{item.orderIndex} {item.title}
                      </span>
                      <span className="shrink-0 rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-800">
                        NEEDS_REVIEW
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-500">{item.gameId}</div>
                    {item.reason && (
                      <p className="text-[11px] text-amber-900">{item.reason}</p>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-slate-600">
                No private drafts currently flagged for manual review.
              </p>
            )}
          </div>
        </div>

        {/* Persistent Automation Audit Log */}
        <div>
          <h3 className="text-xs font-semibold text-slate-700">
            Persistent Worker Audit Trail ({automation?.auditHistory.length ?? 0})
          </h3>
          {automation && automation.auditHistory.length > 0 ? (
            <div className="mt-2 max-h-56 overflow-auto rounded-lg border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 font-semibold text-slate-700">
                  <tr>
                    <th className="px-3 py-2">Timestamp</th>
                    <th className="px-3 py-2">Action</th>
                    <th className="px-3 py-2">Game</th>
                    <th className="px-3 py-2">Outcome</th>
                    <th className="px-3 py-2">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 bg-white">
                  {automation.auditHistory.map((entry) => (
                    <tr key={entry.id}>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {entry.timestamp}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-nowrap">
                        {entry.action}
                      </td>
                      <td className="px-3 py-2 text-slate-800">
                        {entry.gameTitle ?? entry.gameId ?? '—'}
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                        {entry.status}
                      </td>
                      <td className="px-3 py-2 text-slate-600">{entry.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="mt-2 rounded-lg border border-dashed border-slate-200 p-4 text-center text-xs text-slate-500">
              No scheduled automation audit entries yet.
            </div>
          )}
        </div>

        {/* Existing Stage 2 Repair Bridge Ingestion & Audit Queue */}
        <div className="border-t border-slate-200 pt-5 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-700">
              Manual Repair Ingestion &amp; Audit Queue ({reportsList.length})
            </h3>
            <div className="flex flex-wrap gap-3 font-mono text-[11px] text-slate-500">
              <span>Received: {stats.received}</span>
              <span>Saved: {stats.saved}</span>
              <span>Retest Passed: {stats.retestedPassed}</span>
              <span>Rejected: {stats.rejected}</span>
            </div>
          </div>

          {reportsList.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-sm text-slate-500">
              No structured QA reports received by the manual repair bridge yet. Use <code className="font-mono text-xs">Copy QA Report</code> on any tested game to send a report to the backend.
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                <thead className="bg-slate-50 font-semibold text-slate-700">
                  <tr>
                    <th className="px-4 py-3">Game Title &amp; ID</th>
                    <th className="px-4 py-3">Visibility / Status</th>
                    <th className="px-4 py-3">Bridge Status</th>
                    <th className="px-4 py-3">Eligibility / Rejection Reason</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 bg-white">
                  {reportsList.map((r) => (
                    <tr key={r.reportId} className="hover:bg-slate-50/60">
                      <td className="px-4 py-3 font-medium text-slate-900">
                        <div>{r.gameTitle}</div>
                        <div className="font-mono text-[11px] text-slate-500">{r.gameId}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-800">{r.visibility}</div>
                        <div className="font-mono text-[11px] text-slate-500">QA: {r.qaStatus}</div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                            r.status === 'retested_passed'
                              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                              : r.status === 'rejected'
                                ? 'bg-red-50 text-red-800 border border-red-200'
                                : r.status === 'awaiting_verification'
                                  ? 'bg-blue-50 text-blue-800 border border-blue-200'
                                  : 'bg-amber-50 text-amber-800 border border-amber-200'
                          }`}
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-slate-600 max-w-xs break-words">
                        {r.eligibilityPassed ? (
                          <span className="text-emerald-700 font-medium">Passed eligibility gates</span>
                        ) : (
                          <span className="text-red-700 font-medium">{r.rejectionReason}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right space-x-2">
                        {r.eligibilityPassed && r.status === 'awaiting_verification' && (
                          <button
                            type="button"
                            onClick={() => void handleVerifyAndRepair(r.reportId)}
                            disabled={isVerifying}
                            className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                          >
                            <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{isVerifying ? 'Verifying…' : 'Verify & Repair'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setSelectedReportId(selectedReportId === r.reportId ? null : r.reportId)}
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          <span>{selectedReportId === r.reportId ? 'Hide Audit' : 'Inspect Audit'}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Selected Audit Record Details Drawer */}
        {selectedReportId && store?.reports[selectedReportId] && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-semibold text-slate-800">
                Audit Record Details: {store.reports[selectedReportId].reportId}
              </h4>
              <button
                type="button"
                onClick={() => setSelectedReportId(null)}
                className="text-xs font-medium text-slate-600 hover:underline"
              >
                Close
              </button>
            </div>
            <pre className="max-h-64 overflow-auto rounded bg-white p-3 font-mono text-[11px] text-slate-800 whitespace-pre-wrap border border-slate-200">
              {JSON.stringify(store.reports[selectedReportId], null, 2)}
            </pre>
          </div>
        )}
      </div>
    </section>
  );
}

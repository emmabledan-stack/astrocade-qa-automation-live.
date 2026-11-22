import React, { useState, useEffect, useCallback } from 'react';
import {
  Brain,
  Activity,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Play,
  Clock,
  ShieldAlert,
  Sparkles,
  RefreshCw,
  Terminal,
  Server,
  Cpu,
  ShieldCheck,
  Wifi,
} from 'lucide-react';

export type AiBrainStatus = 'online' | 'idle' | 'analysing' | 'repairing' | 'error';

export interface GeminiHealthSnapshot {
  configured: boolean;
  connectionStatus:
    | 'connected'
    | 'degraded_fallback'
    | 'error'
    | 'unconfigured'
    | 'unverified';
  primaryModel: string;
  fallbackModel: string;
  primaryModelStatus: 'available' | 'failed' | 'unverified';
  fallbackModelStatus: 'available' | 'failed' | 'unverified';
  activeModel: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface AiSystemHealthReport {
  backendHealth: {
    status: 'healthy' | 'degraded' | 'offline' | 'unknown';
    storageBackend: string;
    detail: string;
  };
  geminiHealth: GeminiHealthSnapshot;
  qaEngineHealth: {
    status: 'healthy' | 'degraded' | 'offline' | 'unknown';
    browserConnected: boolean;
    reportsCount: number;
    detail: string;
  };
  repairBridgeHealth: {
    status: 'healthy' | 'degraded' | 'offline' | 'unknown';
    publishingBlocked: true;
    blockedToolsCount: number;
    allowedOnlyPrivateDrafts: true;
    detail: string;
  };
}

export interface AiBrainState {
  status: AiBrainStatus;
  currentGameId: string | null;
  currentGameTitle: string | null;
  currentDiagnosis: string | null;
  bugsIdentified: number;
  harmlessWarningsIgnored?: number;
  repairsAttempted: number;
  successfulRepairs: number;
  failedRepairs: number;
  repairedGameIds?: string[];
  gamesAwaitingInvestigation: string[];
  latestExplanation: string | null;
  latestError: string | null;
  recoveryStatus: string | null;
  lastSuccessfulAnalysisAt: string | null;
  geminiHealth: GeminiHealthSnapshot;
  controlledCandidate?: {
    gameId: string;
    title: string;
    publishedStatus: string;
    draftStatus: string;
    eligible: boolean;
    reason: string;
  } | null;
  activityLog: Array<{
    id: string;
    timestamp: string;
    level: 'info' | 'success' | 'warning' | 'error';
    message: string;
    gameId?: string;
    gameTitle?: string;
  }>;
  updatedAt: string;
}

interface AiBrainDashboardProps {
  apiFetch: (url: string, init?: RequestInit) => Promise<any>;
}

function getStatusBadgeConfig(status: AiBrainStatus): {
  dotClass: string;
  textClass: string;
  label: string;
} {
  switch (status) {
    case 'online':
      return {
        dotClass: 'bg-emerald-400',
        textClass: 'text-emerald-300',
        label: 'ONLINE',
      };
    case 'analysing':
      return {
        dotClass: 'bg-purple-400 animate-ping',
        textClass: 'text-purple-300',
        label: 'ANALYSING',
      };
    case 'repairing':
      return {
        dotClass: 'bg-indigo-400 animate-ping',
        textClass: 'text-indigo-300',
        label: 'REPAIRING',
      };
    case 'error':
      return {
        dotClass: 'bg-rose-500',
        textClass: 'text-rose-300',
        label: 'ERROR',
      };
    default:
      return {
        dotClass: 'bg-amber-400',
        textClass: 'text-amber-300',
        label: 'IDLE',
      };
  }
}

function getSubsystemColor(
  status: string | undefined
): { badge: string; label: string } {
  if (status === 'healthy' || status === 'connected') {
    return {
      badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
      label: status === 'connected' ? 'CONNECTED' : 'HEALTHY',
    };
  }
  if (status === 'degraded' || status === 'degraded_fallback') {
    return {
      badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      label: status === 'degraded_fallback' ? 'FALLBACK ACTIVE' : 'DEGRADED',
    };
  }
  if (status === 'error' || status === 'offline' || status === 'unconfigured') {
    return {
      badge: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      label: status.toUpperCase(),
    };
  }
  return {
    badge: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
    label: (status || 'UNKNOWN').toUpperCase(),
  };
}

export const AiBrainDashboard: React.FC<AiBrainDashboardProps> = ({ apiFetch }) => {
  const [aiState, setAiState] = useState<AiBrainState | null>(null);
  const [systemHealth, setSystemHealth] = useState<AiSystemHealthReport | null>(null);
  const [verifyingGemini, setVerifyingGemini] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [runningAutonomous, setRunningAutonomous] = useState<boolean>(false);

  const fetchAiStatus = useCallback(async () => {
    try {
      const data = await apiFetch('/api/ai/brain/status');
      if (data?.aiBrain) {
        setAiState(data.aiBrain);
      }
      if (data?.systemHealth) {
        setSystemHealth(data.systemHealth);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setAiState((prev) =>
        prev
          ? {
              ...prev,
              status: 'error',
              latestError: err instanceof Error ? err.message : String(err),
            }
          : prev
      );
      setSystemHealth((prev) =>
        prev
          ? {
              ...prev,
              backendHealth: {
                ...prev.backendHealth,
                status: 'offline',
                detail: err instanceof Error ? err.message : String(err),
              },
            }
          : prev
      );
    }
  }, [apiFetch]);

  useEffect(() => {
    void fetchAiStatus();
    const interval = setInterval(() => {
      void fetchAiStatus();
    }, 5000);
    return () => clearInterval(interval);
  }, [fetchAiStatus]);

  const handleVerifyGemini = async () => {
    setVerifyingGemini(true);
    setError(null);
    try {
      const data = await apiFetch('/api/ai/brain/verify-connection', {
        method: 'POST',
      });
      if (data?.aiBrain) setAiState(data.aiBrain);
      if (data?.systemHealth) setSystemHealth(data.systemHealth);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await fetchAiStatus().catch(() => undefined);
    } finally {
      setVerifyingGemini(false);
    }
  };

  const handleRunAutonomous = async () => {
    setRunningAutonomous(true);
    setError(null);
    try {
      const data = await apiFetch('/api/ai/brain/run-autonomous', {
        method: 'POST',
      });
      if (data?.aiBrain) {
        setAiState(data.aiBrain);
      }
      if (data?.systemHealth) {
        setSystemHealth(data.systemHealth);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await fetchAiStatus().catch(() => undefined);
    } finally {
      setRunningAutonomous(false);
    }
  };

  if (!aiState) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 text-slate-300 space-y-3">
        <div className="flex items-center gap-3">
          <Brain className="w-6 h-6 text-purple-400 animate-pulse" />
          <span>Loading Embedded AI Brain intelligence…</span>
        </div>
        {error && (
          <div className="bg-rose-950/50 border border-rose-800/60 rounded-lg p-3 text-rose-200 text-xs flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    );
  }

  const effectiveStatus: AiBrainStatus =
    aiState.geminiHealth?.connectionStatus === 'error' ||
    aiState.geminiHealth?.connectionStatus === 'unconfigured'
      ? 'error'
      : aiState.status;

  const badge = getStatusBadgeConfig(effectiveStatus);
  const successRate =
    aiState.repairsAttempted > 0
      ? Math.round((aiState.successfulRepairs / aiState.repairsAttempted) * 100)
      : 0;

  const backendBadge = getSubsystemColor(systemHealth?.backendHealth.status ?? (error ? 'offline' : 'healthy'));
  const geminiBadge = getSubsystemColor(aiState.geminiHealth?.connectionStatus);
  const qaBadge = getSubsystemColor(systemHealth?.qaEngineHealth.status ?? 'unknown');
  const bridgeBadge = getSubsystemColor(systemHealth?.repairBridgeHealth.status ?? 'healthy');

  const displayError = error || aiState.latestError || aiState.geminiHealth?.lastError;

  return (
    <div className="bg-slate-950 border border-slate-800 rounded-2xl p-6 shadow-2xl text-slate-100 space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-800 pb-5">
        <div className="flex items-center gap-3">
          <div className="p-3 bg-purple-950/60 border border-purple-800/50 rounded-xl text-purple-300 shadow-inner">
            <Brain className="w-7 h-7" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold tracking-tight text-white">Embedded AI Brain</h2>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-medium bg-purple-500/20 text-purple-300 border border-purple-500/30 flex items-center gap-1.5">
                <Sparkles className="w-3 h-3 text-purple-300" />
                {aiState.geminiHealth?.activeModel || aiState.geminiHealth?.primaryModel || 'gemini-4-hydrogen'}
              </span>
            </div>
            <p className="text-sm text-slate-400">
              Autonomous QA diagnostics, bug root-cause analysis, health monitoring, and private-draft repair supervision
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 px-3 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs">
            <span className={`w-2.5 h-2.5 rounded-full ${badge.dotClass}`} />
            <span className={`font-semibold uppercase tracking-wider ${badge.textClass}`}>
              AI Status: {badge.label}
            </span>
          </div>

          <button
            type="button"
            onClick={handleVerifyGemini}
            disabled={verifyingGemini}
            className="flex items-center gap-2 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 disabled:opacity-50 text-slate-200 font-medium text-xs rounded-xl transition-all cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${verifyingGemini ? 'animate-spin' : ''}`} />
            <span>Verify Gemini Health</span>
          </button>

          <button
            type="button"
            onClick={handleRunAutonomous}
            disabled={runningAutonomous || effectiveStatus === 'error'}
            className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 disabled:opacity-50 text-white font-medium text-sm rounded-xl shadow-lg transition-all cursor-pointer"
          >
            {runningAutonomous ? (
              <RefreshCw className="w-4 h-4 animate-spin" />
            ) : (
              <Play className="w-4 h-4 fill-white" />
            )}
            <span>Run Autonomous AI Cycle</span>
          </button>
        </div>
      </div>

      {displayError && (
        <div className="bg-rose-950/40 border border-rose-800/50 rounded-xl p-4 text-rose-200 text-sm flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
          <div className="space-y-1 min-w-0">
            <div className="font-semibold text-rose-100">Latest System / AI Error</div>
            <div className="text-xs text-rose-200 break-words">{displayError}</div>
          </div>
        </div>
      )}

      {/* Subsystem Health Monitoring Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Server className="w-3.5 h-3.5 text-slate-400" />
              Backend API
            </span>
            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${backendBadge.badge}`}>
              {backendBadge.label}
            </span>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            {systemHealth?.backendHealth.detail || 'JSON API responses active.'}
          </p>
        </div>

        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Wifi className="w-3.5 h-3.5 text-purple-400" />
              Gemini Connection
            </span>
            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${geminiBadge.badge}`}>
              {geminiBadge.label}
            </span>
          </div>
          <div className="text-xs text-slate-300 space-y-0.5">
            <div>
              Primary ({aiState.geminiHealth.primaryModel}):{' '}
              <span className="font-semibold text-slate-100">
                {aiState.geminiHealth.primaryModelStatus}
              </span>
            </div>
            <div>
              Fallback ({aiState.geminiHealth.fallbackModel}):{' '}
              <span className="font-semibold text-slate-100">
                {aiState.geminiHealth.fallbackModelStatus}
              </span>
            </div>
          </div>
        </div>

        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-indigo-400" />
              QA Engine
            </span>
            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${qaBadge.badge}`}>
              {qaBadge.label}
            </span>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            {systemHealth?.qaEngineHealth.detail || 'Playwright browser QA status pending.'}
          </p>
        </div>

        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-4 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              Repair Bridge
            </span>
            <span className={`px-2 py-0.5 rounded text-[11px] font-semibold border ${bridgeBadge.badge}`}>
              {bridgeBadge.label}
            </span>
          </div>
          <p className="text-xs text-slate-300 leading-relaxed">
            {systemHealth?.repairBridgeHealth.detail ||
              'Private drafts only; 8 publishing tools locked.'}
          </p>
        </div>
      </div>

      {/* Current Diagnosis & Activity Card */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-slate-900/80 border border-slate-800/80 rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-300 uppercase tracking-wider flex items-center gap-2">
              <Activity className="w-4 h-4 text-purple-400" />
              Active Analysis, Recovery &amp; Latest Explanation
            </h3>
            {aiState.currentGameTitle && (
              <span className="text-xs px-2.5 py-1 bg-slate-800 text-slate-300 rounded-md font-medium">
                Target: {aiState.currentGameTitle}
              </span>
            )}
          </div>

          <div className="bg-slate-950/60 border border-slate-800/60 rounded-lg p-4 space-y-2">
            <p className="text-sm text-purple-300 font-medium">
              <span className="text-slate-400 mr-2">Diagnosis:</span>
              {aiState.currentDiagnosis || 'Idle — awaiting test results or diagnostic trigger.'}
            </p>
            <p className="text-xs text-slate-300 leading-relaxed">
              <span className="text-slate-400 mr-2">Explanation:</span>
              {aiState.latestExplanation || 'No active reasoning output recorded.'}
            </p>
            <div className="pt-2 border-t border-slate-800/70 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
              <div>
                <span className="text-slate-400 mr-1.5">Last Successful AI Analysis:</span>
                <span className="text-slate-200 font-mono">
                  {aiState.lastSuccessfulAnalysisAt
                    ? new Date(aiState.lastSuccessfulAnalysisAt).toLocaleString()
                    : 'Not yet executed'}
                </span>
              </div>
              <div>
                <span className="text-slate-400 mr-1.5">Recovery Status:</span>
                <span className="text-slate-200">
                  {aiState.recoveryStatus || 'Nominal'}
                </span>
              </div>
            </div>
          </div>

          {/* Metrics Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
            <div className="bg-slate-950/40 border border-slate-800/50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-white">{aiState.bugsIdentified}</div>
              <div className="text-xs text-slate-400 mt-0.5">Bugs Identified</div>
            </div>
            <div className="bg-slate-950/40 border border-slate-800/50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-indigo-400">{aiState.repairsAttempted}</div>
              <div className="text-xs text-slate-400 mt-0.5">Repairs Attempted</div>
            </div>
            <div className="bg-slate-950/40 border border-slate-800/50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-emerald-400">{aiState.successfulRepairs}</div>
              <div className="text-xs text-slate-400 mt-0.5">Successful Repairs</div>
            </div>
            <div className="bg-slate-950/40 border border-slate-800/50 rounded-lg p-3 text-center">
              <div className="text-2xl font-bold text-purple-300">{successRate}%</div>
              <div className="text-xs text-slate-400 mt-0.5">Repair Success Rate</div>
            </div>
          </div>
        </div>

        {/* Quick Status Sidebar */}
        <div className="bg-slate-900/80 border border-slate-800/80 rounded-xl p-5 space-y-4">
          <h3 className="text-sm font-semibold text-slate-300 uppercase tracking-wider flex items-center gap-2">
            <Clock className="w-4 h-4 text-purple-400" />
            Investigation &amp; Guardrails
          </h3>

          <div className="space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-400">Failed Repairs:</span>
              <span className="font-bold text-rose-400">{aiState.failedRepairs}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-400">Harmless Warnings Ignored:</span>
              <span className="font-bold text-slate-200">{aiState.harmlessWarningsIgnored ?? 0}</span>
            </div>
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-400">Awaiting Investigation:</span>
              <span className="font-bold text-amber-400">
                {aiState.gamesAwaitingInvestigation.length} games
              </span>
            </div>

            {aiState.controlledCandidate && (
              <div className="bg-slate-950/60 border border-slate-800 rounded-lg p-3 text-xs space-y-1">
                <div className="font-semibold text-purple-300">
                  Next Controlled Draft Candidate
                </div>
                <div className="text-slate-200 font-medium truncate">
                  {aiState.controlledCandidate.title}
                </div>
                <div className="text-slate-400 font-mono text-[11px] truncate">
                  {aiState.controlledCandidate.gameId}
                </div>
              </div>
            )}

            <div className="border-t border-slate-800 pt-3 text-xs text-slate-400 leading-normal">
              <p className="font-semibold text-slate-300 mb-1">Permanent Safety Guardrails</p>
              <ul className="space-y-1 text-slate-400">
                <li>• Publishing remains permanently blocked</li>
                <li>• Only verified private drafts are repair-eligible</li>
                <li>• All 8 prohibited MCP tools locked</li>
              </ul>
            </div>
          </div>
        </div>
      </div>

      {/* Activity Log */}
      <div className="bg-slate-900/80 border border-slate-800/80 rounded-xl p-5 space-y-4">
        <h3 className="text-sm font-semibold text-slate-300 uppercase tracking-wider flex items-center gap-2">
          <Terminal className="w-4 h-4 text-purple-400" />
          AI Brain Activity Log &amp; Reasoning Stream
        </h3>

        <div className="bg-slate-950 border border-slate-900 rounded-xl p-4 max-h-72 overflow-y-auto space-y-2.5 font-mono text-xs">
          {aiState.activityLog.length === 0 ? (
            <div className="text-slate-500 text-center py-4 font-sans">
              No activity logs recorded yet.
            </div>
          ) : (
            aiState.activityLog.map((log) => (
              <div
                key={log.id}
                className="flex items-start gap-3 pb-2.5 border-b border-slate-900/80 last:border-0 last:pb-0"
              >
                <span className="text-slate-500 shrink-0">
                  {new Date(log.timestamp).toLocaleTimeString()}
                </span>
                <span className="shrink-0 mt-0.5">
                  {log.level === 'success' && (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  )}
                  {log.level === 'warning' && (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  {log.level === 'error' && <XCircle className="w-3.5 h-3.5 text-rose-400" />}
                  {log.level === 'info' && <Activity className="w-3.5 h-3.5 text-indigo-400" />}
                </span>
                <div className="flex-1 text-slate-300">
                  {log.gameTitle && (
                    <span className="text-purple-300 font-semibold mr-2">[{log.gameTitle}]</span>
                  )}
                  <span>{log.message}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};

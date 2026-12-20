import { AlertTriangle, CheckCircle2, Clock, ShieldBan, ShieldCheck, XCircle } from 'lucide-react';
import type {
  AcceptanceSummary,
  DiagnosticError,
  DiscoveredMcpTool,
  TestCheckResult,
} from '../types/astrocade';

interface ErrorPanelProps {
  error: DiagnosticError | null;
  localError: string | null;
  oauthExpired?: boolean;
  isBusy?: boolean;
  onReconnect?: () => void;
}

export function ErrorPanel({
  error,
  localError,
  oauthExpired = false,
  isBusy = false,
  onReconnect,
}: ErrorPanelProps) {
  if (!error && !localError) return null;

  return (
    <section
      aria-label="Connection and Authentication Error Details"
      role="alert"
      className="rounded-lg border border-red-200 bg-red-50/70 p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-red-900">
              {error ? `Error during ${error.stage}` : 'Client Diagnostic Error'}
            </h2>
            {error && (
              <span className="font-mono text-xs text-red-700 tabular-nums">
                {new Date(error.timestamp).toLocaleTimeString()}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-red-800 break-words">
            {error ? error.message : localError}
          </p>
          {error?.nextRequirement && (
            <p className="mt-2 text-xs font-medium text-red-900">
              Next requirement: {error.nextRequirement}
            </p>
          )}
          {oauthExpired && onReconnect && (
            <div className="mt-3">
              <button
                type="button"
                onClick={onReconnect}
                disabled={isBusy}
                className="inline-flex min-h-[38px] items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors cursor-pointer"
              >
                Reconnect to Astrocade
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

interface ToolsAndReportSectionProps {
  discoveredTools: DiscoveredMcpTool[];
  checks: TestCheckResult[];
  acceptance: AcceptanceSummary;
  isSimulated: boolean;
}

export function ToolsAndReportSection({
  discoveredTools,
  checks,
  acceptance,
  isSimulated,
}: ToolsAndReportSectionProps) {
  const acceptanceItems = [
    {
      id: 'acc-1',
      label: '1. Authenticate with Astrocade (OAuth 2.0 + PKCE)',
      passed: acceptance.authenticated,
    },
    {
      id: 'acc-2',
      label: '2. Retrieve real game inventory (list_my_games)',
      passed: acceptance.inventoryRetrieved,
    },
    {
      id: 'acc-3',
      label: '3. Retrieve one selected game’s details (pull_game)',
      passed: acceptance.gameDetailsRetrieved,
    },
  ];

  return (
    <section id="report" className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Discovered MCP Tools & Safety Guard */}
      <div className="rounded-lg border border-slate-200 bg-white lg:col-span-5">
        <div className="border-b border-slate-200 px-4 py-4 sm:px-6">
          <h2 className="text-base font-semibold text-slate-900">
            Discovered MCP Tools & Safety Guard
          </h2>
          <p className="mt-0.5 text-sm text-slate-600">
            Publishing is permanently blocked. Only read-only inspection and verified private-draft repairs are permitted.
          </p>
        </div>

        <div className="p-4 sm:p-6">
          {discoveredTools.length === 0 ? (
            <div className="space-y-3">
              <p className="text-sm text-slate-600">
                Connect and authenticate to discover live tools exposed by{' '}
                <code className="font-mono text-xs text-slate-800">https://mcp.astrocade.com/mcp</code>.
              </p>
              <div className="border-t border-slate-100 pt-3 text-xs text-slate-600 space-y-1.5">
                <div className="flex items-center gap-2 text-emerald-700 font-medium">
                  <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Read-only always allowed: list_my_games, pull_game</span>
                </div>
                <div className="flex items-center gap-2 text-amber-700 font-medium">
                  <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Gated: save_draft (eligible private drafts with confirmed bugs only)</span>
                </div>
                <div className="flex items-center gap-2 text-slate-600">
                  <ShieldBan className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                  <span>
                    Permanently blocked: publish_game, create_game, remix_game, restore_version, set_thumbnail
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {discoveredTools.map((tool) => {
                const isGuardedDraftSave = tool.name === 'save_draft';
                const statusLabel = isGuardedDraftSave
                  ? 'Gated (Private Draft Only)'
                  : tool.allowed
                    ? 'Allowed (Read-Only)'
                    : 'Blocked';
                const statusTone = isGuardedDraftSave
                  ? 'text-amber-700'
                  : tool.allowed
                    ? 'text-emerald-700'
                    : 'text-red-700';
                return (
                <li key={tool.name} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-mono text-xs font-semibold text-slate-900">
                      {tool.name}
                    </span>
                    <span className={`text-xs font-semibold shrink-0 ${statusTone}`}>
                      {statusLabel}
                    </span>
                  </div>
                  {tool.description && (
                    <p className="mt-1 text-xs text-slate-600">{tool.description}</p>
                  )}
                  <p className="mt-0.5 text-xs text-slate-500">{tool.guardReason}</p>
                </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {/* Acceptance Criteria & Test Report */}
      <div className="rounded-lg border border-slate-200 bg-white lg:col-span-7">
        <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Connection Test Report
            </h2>
            <p className="mt-0.5 text-sm text-slate-600">
              Acceptance requires all 3 live Astrocade checks to pass.
            </p>
          </div>
          <div
            className={`font-mono text-sm font-semibold tabular-nums ${
              acceptance.allPassed ? 'text-emerald-700' : 'text-slate-700'
            }`}
            data-testid="acceptance-score"
          >
            {acceptance.passedCount}/{acceptance.totalCount} Passed
            {isSimulated ? ' (Simulated excluded)' : ''}
          </div>
        </div>

        <div className="p-4 sm:p-6 space-y-6">
          {/* Strict 3-point Acceptance Summary */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            <div className="text-xs font-semibold text-slate-700">
              Acceptance Criteria
            </div>
            <ul className="mt-2.5 space-y-2">
              {acceptanceItems.map((item) => (
                <li key={item.id} className="flex items-center gap-2.5 text-sm">
                  {item.passed ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                  ) : (
                    <Clock className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                  )}
                  <span className={item.passed ? 'font-medium text-slate-900' : 'text-slate-600'}>
                    {item.label}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {/* Detailed Phase 1-3 Check Log */}
          <div>
            <div className="text-xs font-semibold text-slate-700">
              Step-by-Step Verification Checks
            </div>
            <ul className="mt-2 divide-y divide-slate-100">
              {checks.map((check) => {
                const statusInfo = (() => {
                  switch (check.status) {
                    case 'passed':
                      return { label: 'Passed', tone: 'text-emerald-700', Icon: CheckCircle2 };
                    case 'failed':
                      return { label: 'Failed', tone: 'text-red-700', Icon: XCircle };
                    default:
                      return { label: 'Pending', tone: 'text-slate-500', Icon: Clock };
                  }
                })();
                const StatusIcon = statusInfo.Icon;

                return (
                  <li key={check.id} className="py-3 first:pt-1 last:pb-0">
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <StatusIcon
                          className={`mt-0.5 h-4 w-4 shrink-0 ${statusInfo.tone}`}
                          aria-hidden="true"
                        />
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-slate-900">{check.label}</p>
                          <p className="mt-0.5 text-xs text-slate-600 break-words">
                            {check.detail}
                          </p>
                        </div>
                      </div>
                      <span className={`text-xs font-semibold shrink-0 ${statusInfo.tone}`}>
                        {statusInfo.label}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

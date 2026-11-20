import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Gamepad2,
  HelpCircle,
  MinusCircle,
  Play,
  RefreshCw,
  ShieldAlert,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatQaStatusLabel, generateStructuredQaReportExport } from '../lib/qaEngine';
import type { GameInventoryItem, GameQaReport, QaFinalStatus } from '../types/astrocade';

interface GameQaReportPanelProps {
  selectedGame: GameInventoryItem | null;
  report: GameQaReport | null;
  isTesting: boolean;
  isRepairing: boolean;
  onRunSingleTest: (gameId: string) => void;
  onRepairPrivateDraft: (gameId: string) => void;
}

function getStatusDisplay(status: QaFinalStatus): { label: string; className: string } {
  switch (status) {
    case 'PASS':
      return { label: formatQaStatusLabel(status), className: 'text-emerald-700' };
    case 'REPAIRED_RETEST_PASSED':
      return { label: formatQaStatusLabel(status), className: 'text-blue-700' };
    case 'FAIL':
      return { label: formatQaStatusLabel(status), className: 'text-red-700' };
    case 'NEEDS_REVIEW':
      return { label: formatQaStatusLabel(status), className: 'text-amber-700' };
    default:
      return { label: 'NOT TESTED', className: 'text-slate-600' };
  }
}

export function GameQaReportPanel({
  selectedGame,
  report,
  isTesting,
  isRepairing,
  onRunSingleTest,
  onRepairPrivateDraft,
}: GameQaReportPanelProps) {
  const [copied, setCopied] = useState(false);
  const [fallbackJson, setFallbackJson] = useState<string | null>(null);

  if (!selectedGame) {
    return (
      <section
        id="qa-report"
        aria-labelledby="qa-report-heading"
        className="rounded-lg border border-slate-200 bg-white p-6 text-center"
      >
        <Gamepad2 className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
        <h2 id="qa-report-heading" className="mt-3 text-base font-semibold text-slate-900">
          Detailed Game QA Report
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Select a game from the inventory to run real Playwright gameplay testing and inspect screenshots, errors, and repair logs.
        </p>
      </section>
    );
  }

  const finalStatus: QaFinalStatus = report?.finalStatus ?? 'NOT_TESTED';
  const statusDisplay = getStatusDisplay(finalStatus);
  const canRepairPrivateDraft =
    Boolean(report) &&
    report!.finalStatus === 'FAIL' &&
    report!.bugsDiscovered.length > 0 &&
    report!.isPrivateDraft;

  const handleCopyReport = async () => {
    const structured = generateStructuredQaReportExport(selectedGame, report);
    const jsonStr = JSON.stringify(structured, null, 2);
    setFallbackJson(null);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(jsonStr);
        setCopied(true);
        setTimeout(() => setCopied(false), 4000);
      } else {
        throw new Error('Clipboard API unavailable');
      }
    } catch {
      setFallbackJson(jsonStr);
    }
  };

  return (
    <section
      id="qa-report"
      aria-labelledby="qa-report-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="qa-report-heading" className="text-base font-semibold text-slate-900">
              Gameplay QA Report: {selectedGame.title}
            </h2>
            <span className={`text-xs font-bold ${statusDisplay.className}`} data-testid="qa-final-status">
              · {statusDisplay.label}
            </span>
          </div>
          <p className="mt-0.5 font-mono text-xs text-slate-500 break-all">
            ID: {selectedGame.id} · {selectedGame.isPrivateDraft ? 'Private Draft (Repair Eligible)' : `${selectedGame.publishedStatus} (Read-Only QA)`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleCopyReport}
            className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                <span className="text-emerald-700">QA report copied. Paste it into ChatGPT.</span>
              </>
            ) : (
              <>
                <Copy className="h-4 w-4 text-slate-500" aria-hidden="true" />
                <span>Copy QA Report</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => onRunSingleTest(selectedGame.id)}
            disabled={isTesting || isRepairing}
            className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
          >
            {report ? (
              <RefreshCw className={`h-4 w-4 ${isTesting ? 'animate-spin' : ''}`} aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {isTesting ? 'Testing in Chromium…' : report ? 'Retest Gameplay' : 'Run Real Gameplay QA'}
            </span>
          </button>

          {canRepairPrivateDraft && (
            <button
              type="button"
              onClick={() => onRepairPrivateDraft(selectedGame.id)}
              disabled={isTesting || isRepairing}
              className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
            >
              <Wrench className="h-4 w-4" aria-hidden="true" />
              <span>{isRepairing ? 'Repairing Draft…' : 'Repair Private Draft & Retest'}</span>
            </button>
          )}
        </div>
      </div>

      <div className="p-4 sm:p-6 space-y-4">
        {fallbackJson && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-900">
                Clipboard access failed. Please select and copy the JSON report below:
              </span>
              <button
                type="button"
                onClick={() => setFallbackJson(null)}
                className="text-xs font-medium text-amber-800 hover:underline"
              >
                Close
              </button>
            </div>
            <textarea
              readOnly
              value={fallbackJson}
              onClick={(e) => (e.target as HTMLTextAreaElement).select()}
              className="w-full h-40 font-mono text-xs p-2.5 rounded border border-amber-300 bg-white text-slate-800 focus:outline-none"
            />
          </div>
        )}
        {!report && !isTesting && (
          <div className="py-6 text-center text-sm text-slate-600">
            This game has not been tested in the Chromium gameplay runner yet. Click{' '}
            <strong>Run Real Gameplay QA</strong> to launch it, simulate inputs, and capture screenshots.
          </div>
        )}

        {isTesting && (
          <div className="space-y-3 py-4" aria-busy="true">
            <p className="text-sm font-medium text-slate-800">
              Launching "{selectedGame.title}" in headless Chromium and running touch, pointer, and keyboard gameplay probes…
            </p>
            <div className="h-8 animate-pulse rounded bg-slate-100" />
            <div className="h-24 animate-pulse rounded bg-slate-100" />
          </div>
        )}

        {report && !isTesting && (
          <div className="space-y-6">
            {/* Execution Truthfulness & Telemetry Summary */}
            <div className="grid grid-cols-1 gap-4 rounded-lg border border-slate-200 bg-slate-50/60 p-4 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <div className="text-xs text-slate-500">Execution Mode</div>
                <div className="mt-1 text-xs font-semibold text-slate-900">
                  {report.executionMode === 'genuine_browser_hosted'
                    ? 'Genuine Browser (Hosted URL)'
                    : report.executionMode === 'genuine_browser_bundle'
                      ? 'Genuine Browser (Pulled Bundle)'
                      : 'Failed to Launch'}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Real Gameplay Executed</div>
                <div
                  className={`mt-1 text-xs font-semibold ${
                    report.realGameplayExecuted ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {report.realGameplayExecuted ? 'Yes — Interactive inputs verified' : 'No — Static/Launch Failure'}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Loading Result & Duration</div>
                <div className="mt-1 font-mono text-xs text-slate-900 tabular-nums">
                  {report.loadingResult} · {(report.durationMs / 1000).toFixed(1)}s
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">Controls Exercised</div>
                <div className="mt-1 font-mono text-xs text-slate-900">
                  {report.controlsTested.length > 0 ? report.controlsTested.join(', ') : 'None'}
                </div>
              </div>
            </div>

            {report.playableUrl && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <span className="font-mono break-all">Target URL: {report.playableUrl}</span>
                <a
                  href={report.playableUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline shrink-0"
                >
                  <span>Open Hosted Page</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </div>
            )}

            {report.discoveredControls && (
              <div className="rounded-lg border border-slate-200 bg-slate-50/50 px-3.5 py-2.5 text-xs text-slate-600">
                <span className="font-semibold text-slate-800">Discovered Controls:</span>{' '}
                <span>
                  Keys:{' '}
                  <code className="font-mono text-slate-800">
                    {report.discoveredControls.actionKeys.length > 0
                      ? report.discoveredControls.actionKeys.join(', ')
                      : 'none declared'}
                  </code>{' '}
                  · Pointer/Touch:{' '}
                  <code className="font-mono text-slate-800">
                    {report.discoveredControls.pointerSupported || report.discoveredControls.touchSupported
                      ? 'detected'
                      : 'none declared'}
                  </code>{' '}
                  · Pause:{' '}
                  <code className="font-mono text-slate-800">
                    {report.discoveredControls.pauseControls.length > 0
                      ? report.discoveredControls.pauseControls.join(', ')
                      : 'none'}
                  </code>{' '}
                  · Restart:{' '}
                  <code className="font-mono text-slate-800">
                    {report.discoveredControls.restartControls.length > 0
                      ? report.discoveredControls.restartControls.join(', ')
                      : 'none'}
                  </code>
                </span>
              </div>
            )}

            {/* Features Tested */}
            <div>
              <h3 className="text-xs font-semibold text-slate-700">
                Features & Gameplay Checks Executed
              </h3>
              <ul className="mt-2 divide-y divide-slate-100 rounded-lg border border-slate-200">
                {report.featuresTested.map((step) => {
                  const stepStatus = step.status ?? (step.passed ? 'passed' : 'failed');
                  return (
                    <li key={step.id} className="flex items-start justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex items-start gap-2.5 min-w-0">
                        {stepStatus === 'passed' ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                        ) : stepStatus === 'inconclusive' ? (
                          <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                        ) : stepStatus === 'not_applicable' ? (
                          <MinusCircle className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                        ) : (
                          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                        )}
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-xs font-semibold text-slate-900">{step.name}</p>
                            {stepStatus === 'inconclusive' && (
                              <span className="font-mono text-[11px] font-semibold text-amber-700">
                                INCONCLUSIVE
                              </span>
                            )}
                            {stepStatus === 'not_applicable' && (
                              <span className="font-mono text-[11px] font-medium text-slate-500">
                                N/A
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-xs text-slate-600 break-words">{step.detail}</p>
                        </div>
                      </div>
                      <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0">
                        {step.durationMs}ms
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* Captured Screenshots */}
            <div>
              <h3 className="text-xs font-semibold text-slate-700">
                Captured Browser Screenshots ({report.screenshots.length})
              </h3>
              {report.screenshots.length === 0 ? (
                <p className="mt-1.5 text-xs text-slate-500">No screenshots captured.</p>
              ) : (
                <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {report.screenshots.map((shot) => (
                    <a
                      key={shot.id}
                      href={shot.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="group overflow-hidden rounded-lg border border-slate-200 bg-slate-50"
                    >
                      <img
                        src={shot.url}
                        alt={`${report.title} — ${shot.label}`}
                        referrerPolicy="no-referrer"
                        className="aspect-video w-full object-cover bg-slate-900"
                      />
                      <div className="flex items-center justify-between px-2.5 py-2 text-xs">
                        <span className="font-medium text-slate-800 truncate">{shot.label}</span>
                        <ExternalLink className="h-3 w-3 text-slate-400 group-hover:text-blue-600 shrink-0" aria-hidden="true" />
                      </div>
                    </a>
                  ))}
                </div>
              )}
            </div>

            {/* Inconclusive Observations (Needs Review — NOT automatic failures) */}
            {report.reviewReasons && report.reviewReasons.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-amber-900">
                  <HelpCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Needs Review — Unverified or Inconclusive Checks ({report.reviewReasons.length})</span>
                </div>
                <ul className="space-y-1 text-xs text-amber-900">
                  {report.reviewReasons.map((reason, idx) => (
                    <li key={idx} className="break-words">
                      • {reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Errors & Confirmed Bugs Discovered */}
            {(report.bugsDiscovered.length > 0 ||
              report.pageErrors.length > 0 ||
              report.consoleErrors.length > 0 ||
              report.networkErrors.length > 0) && (
              <div className="rounded-lg border border-red-200 bg-red-50/60 p-4 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-red-900">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Confirmed Bugs & Runtime Errors ({report.bugsDiscovered.length})</span>
                </div>
                <ul className="space-y-1.5 text-xs text-red-900">
                  {report.bugsDiscovered.map((bug) => (
                    <li key={bug.id} className="break-words">
                      <span className="font-mono font-semibold uppercase">
                        [{bug.severity} · {bug.category}]
                      </span>{' '}
                      {bug.message}
                    </li>
                  ))}
                </ul>
                {report.consoleErrors.length > 0 && (
                  <div className="border-t border-red-200 pt-2">
                    <div className="text-xs font-semibold text-red-900">Console Errors</div>
                    <pre className="mt-1 max-h-32 overflow-auto font-mono text-xs text-red-800 whitespace-pre-wrap">
                      {report.consoleErrors.join('\n')}
                    </pre>
                  </div>
                )}
                {report.networkErrors.length > 0 && (
                  <div className="border-t border-red-200 pt-2">
                    <div className="text-xs font-semibold text-red-900">Asset / Network Errors</div>
                    <pre className="mt-1 max-h-32 overflow-auto font-mono text-xs text-red-800 whitespace-pre-wrap">
                      {report.networkErrors.join('\n')}
                    </pre>
                  </div>
                )}
              </div>
            )}

            {/* Private-Draft Repair & Retest Record */}
            {report.repairRecord && (
              <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                    <ShieldAlert className="h-4 w-4 text-blue-700 shrink-0" aria-hidden="true" />
                    <span>Private-Draft Repair & Retest Record</span>
                  </div>
                  <span className="font-mono text-xs text-slate-500">
                    {new Date(report.repairRecord.timestamp).toLocaleTimeString()}
                  </span>
                </div>
                {report.repairRecord.rootCause && (
                  <p className="text-xs text-slate-700">
                    <strong>Root Cause:</strong> {report.repairRecord.rootCause}
                  </p>
                )}
                <p className="text-xs text-slate-700">
                  <strong>Action:</strong> {report.repairRecord.summary}
                </p>
                {report.repairRecord.patchedFiles.length > 0 && (
                  <ul className="space-y-1 font-mono text-xs text-slate-600">
                    {report.repairRecord.patchedFiles.map((pf) => (
                      <li key={pf.name}>
                        Patched {pf.name} ({pf.originalBytes} B → {pf.patchedBytes} B) · Saved to draft:{' '}
                        {report.repairRecord?.savedToAstrocade ? 'Yes' : 'No'}
                      </li>
                    ))}
                  </ul>
                )}
                {report.retestReport && (
                  <p
                    className={`text-xs font-semibold ${
                      report.retestReport.passed ? 'text-emerald-700' : 'text-amber-700'
                    }`}
                  >
                    Retest Result: {report.retestReport.summary}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

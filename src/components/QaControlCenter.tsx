import {
  CheckCircle2,
  Cpu,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  BatchQueueState,
  BrowserRunnerStatus,
  GameInventoryItem,
  McpStatus,
  QaSummaryMetrics,
} from '../types/astrocade';

interface QaControlCenterProps {
  browserRunner: BrowserRunnerStatus;
  mcpStatus: McpStatus;
  batchState: BatchQueueState;
  qaSummary: QaSummaryMetrics;
  games: GameInventoryItem[];
  autoRepair: boolean;
  batchSize: number;
  isBusy: boolean;
  onChangeAutoRepair: (val: boolean) => void;
  onChangeBatchSize: (size: number) => void;
  onCheckBrowserHealth: () => void;
  onStartOrResumeBatch: () => void;
  onPauseBatch: () => void;
  onStopBatch: () => void;
  onResetProgress: () => void;
  onTestSeaside: (game: GameInventoryItem) => void;
}

export function QaControlCenter({
  browserRunner,
  mcpStatus,
  batchState,
  qaSummary,
  games,
  autoRepair,
  batchSize,
  isBusy,
  onChangeAutoRepair,
  onChangeBatchSize,
  onCheckBrowserHealth,
  onStartOrResumeBatch,
  onPauseBatch,
  onStopBatch,
  onResetProgress,
  onTestSeaside,
}: QaControlCenterProps) {
  const isRunning = batchState.status === 'running';
  const isPaused = batchState.status === 'paused';
  const progressPct =
    qaSummary.totalDiscovered > 0
      ? Math.round((qaSummary.tested / qaSummary.totalDiscovered) * 100)
      : 0;

  const firstPrivateDraft =
    games.find((g) => g.title.toLowerCase().includes('seaside sandcastle') && g.isPrivateDraft) ??
    games.find((g) => g.isPrivateDraft) ??
    games.find((g) => g.title.toLowerCase().includes('seaside sandcastle'));

  const canStartBatch = games.length > 0 && mcpStatus === 'connected' && !isRunning;

  return (
    <section
      id="qa-engine"
      aria-labelledby="qa-engine-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <h2 id="qa-engine-heading" className="text-base font-semibold text-slate-900">
            Phase 2: Automated Gameplay QA Engine
          </h2>
          <p className="mt-0.5 text-sm text-slate-600">
            Launches real games in headless Chromium, discovers actual controls, classifies outcomes as PASS / FAIL / NEEDS REVIEW, and repairs confirmed bugs in private drafts only.
          </p>
        </div>

        <button
          type="button"
          onClick={onCheckBrowserHealth}
          disabled={isBusy}
          className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className="h-4 w-4 text-slate-600" aria-hidden="true" />
          <span>Verify Browser Runner</span>
        </button>
      </div>

      <div className="p-4 sm:p-6 space-y-6">
        {/* Runtime Status Row */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500">
              <span>Browser Automation Runtime</span>
              <Cpu className="h-4 w-4 text-slate-400" aria-hidden="true" />
            </div>
            <div className="mt-2 flex items-center gap-2">
              {browserRunner.connected ? (
                <>
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                  <span className="text-sm font-semibold text-emerald-700" data-testid="browser-runner-status">
                    Connected · {browserRunner.engine} {browserRunner.browserVersion ? `(${browserRunner.browserVersion})` : ''}
                  </span>
                </>
              ) : (
                <>
                  <XCircle className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                  <span className="text-sm font-semibold text-red-700" data-testid="browser-runner-status">
                    {browserRunner.error ? 'Runner Error' : 'Not Verified Yet'}
                  </span>
                </>
              )}
            </div>
            <p className="mt-1 font-mono text-xs text-slate-500 break-all">
              {browserRunner.error
                ? browserRunner.error
                : `Touch: ${browserRunner.touchSupported ? 'Enabled' : 'Disabled'} · Binary: ${browserRunner.executablePath ?? 'container Chromium'}`}
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4">
            <div className="flex items-center justify-between text-xs font-medium text-slate-500">
              <span>Batch Queue & Current Game</span>
              <span className="font-mono tabular-nums text-slate-700">
                Batch {batchState.currentBatchIndex}/{batchState.totalBatches}
              </span>
            </div>
            <div className="mt-2 text-sm font-semibold text-slate-900">
              {isRunning
                ? `Testing: ${batchState.currentGameTitle || 'Preparing next game…'}`
                : isPaused
                  ? `Paused (${qaSummary.tested}/${qaSummary.totalDiscovered} completed)`
                  : batchState.status === 'completed'
                    ? `Batch Complete (${qaSummary.tested}/${qaSummary.totalDiscovered})`
                    : batchState.status === 'stopped'
                      ? `Stopped (${qaSummary.tested}/${qaSummary.totalDiscovered} saved)`
                      : 'Idle — Ready to test inventory'}
            </div>
            <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full bg-blue-600 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 font-mono text-xs text-slate-500 tabular-nums">
              <span className="whitespace-nowrap">{progressPct}% complete</span>
              <span>Progress auto-saved after each game</span>
            </div>
          </div>
        </div>

        {/* 7-Metric QA Telemetry Grid */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Discovered</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
              {qaSummary.totalDiscovered}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Tested</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-900 tabular-nums">
              {qaSummary.tested}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Passed</div>
            <div className="mt-1 font-mono text-xl font-semibold text-emerald-700 tabular-nums">
              {qaSummary.passed}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Needs Review</div>
            <div className="mt-1 font-mono text-xl font-semibold text-amber-700 tabular-nums">
              {qaSummary.needsReview}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Failed</div>
            <div className="mt-1 font-mono text-xl font-semibold text-red-700 tabular-nums">
              {qaSummary.failed}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Repaired</div>
            <div className="mt-1 font-mono text-xl font-semibold text-blue-700 tabular-nums">
              {qaSummary.repaired}
            </div>
          </div>
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="text-xs text-slate-500">Awaiting</div>
            <div className="mt-1 font-mono text-xl font-semibold text-slate-700 tabular-nums">
              {qaSummary.awaiting}
            </div>
          </div>
        </div>

        {/* Stage 3 Proof Game + Full Batch Controls */}
        <div className="flex flex-col gap-4 border-t border-slate-200 pt-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
              <span>Batch size</span>
              <select
                value={batchSize}
                onChange={(e) => onChangeBatchSize(Number(e.target.value))}
                disabled={isRunning}
                className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                <option value={5}>5</option>
                <option value={10}>10</option>
                <option value={25}>25</option>
              </select>
            </label>

            <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={autoRepair}
                onChange={(e) => onChangeAutoRepair(e.target.checked)}
                disabled={isRunning}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              <Wrench className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span>Auto-repair eligible private drafts (confirmed FAIL bugs only)</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {firstPrivateDraft && (
              <button
                type="button"
                onClick={() => onTestSeaside(firstPrivateDraft)}
                disabled={isBusy || isRunning}
                className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-blue-600 bg-blue-50 px-4 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-100 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                <span>Test {firstPrivateDraft.title}</span>
              </button>
            )}

            {!isRunning ? (
              <button
                type="button"
                onClick={onStartOrResumeBatch}
                disabled={!canStartBatch || isBusy}
                className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                <span>
                  {isPaused || (qaSummary.tested > 0 && qaSummary.awaiting > 0)
                    ? `Resume Batch QA (${qaSummary.awaiting} left)`
                    : 'Start Full Batch QA'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onPauseBatch}
                className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-amber-400 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
              >
                <Pause className="h-4 w-4" aria-hidden="true" />
                <span>Pause Batch</span>
              </button>
            )}

            {(isRunning || isPaused) && (
              <button
                type="button"
                onClick={onStopBatch}
                className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 transition-colors whitespace-nowrap cursor-pointer sm:text-sm"
              >
                <Square className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Stop</span>
              </button>
            )}

            {qaSummary.tested > 0 && !isRunning && (
              <button
                type="button"
                onClick={onResetProgress}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset Saved QA</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

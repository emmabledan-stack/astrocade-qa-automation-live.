import { CheckCircle2, RefreshCw, XCircle } from 'lucide-react';
import type { CompatibilityReport } from '../types/astrocade';

interface CompatibilityPanelProps {
  report: CompatibilityReport | null;
  loading: boolean;
  onRecheck: () => void;
}

export function CompatibilityPanel({ report, loading, onRecheck }: CompatibilityPanelProps) {
  return (
    <section
      id="compatibility"
      aria-labelledby="compatibility-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <h2 id="compatibility-heading" className="text-base font-semibold text-slate-900">
            Phase 1: Compatibility Verification
          </h2>
          <p className="mt-0.5 text-sm text-slate-600">
            Live server-side probe of Astrocade Streamable HTTP MCP transport and OAuth 2.0 discovery metadata.
          </p>
        </div>

        <button
          type="button"
          onClick={onRecheck}
          disabled={loading}
          className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>{loading ? 'Probing…' : 'Run Compatibility Check'}</span>
        </button>
      </div>

      <div className="p-4 sm:p-6">
        {!report && loading && (
          <div className="space-y-3" aria-busy="true">
            <div className="h-10 animate-pulse rounded bg-slate-100" />
            <div className="h-10 animate-pulse rounded bg-slate-100" />
            <div className="h-10 animate-pulse rounded bg-slate-100" />
          </div>
        )}

        {report && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 text-xs text-slate-600">
              <div className="flex items-center gap-2 font-medium">
                {report.overallCompatible ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 text-emerald-700" aria-hidden="true" />
                    <span className="text-emerald-700">
                      Environment Verified Compatible (HTTP MCP + OAuth 2.0 PKCE + DCR)
                    </span>
                  </>
                ) : (
                  <>
                    <XCircle className="h-4 w-4 text-red-700" aria-hidden="true" />
                    <span className="text-red-700">
                      Compatibility Blocker Detected
                    </span>
                  </>
                )}
              </div>
              <span className="font-mono tabular-nums text-slate-500">
                Checked {new Date(report.checkedAt).toLocaleTimeString()}
              </span>
            </div>

            <div className="divide-y divide-slate-100">
              {report.items.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between sm:gap-6"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                      {item.supported ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
                      ) : (
                        <XCircle className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
                      )}
                      <span>{item.label}</span>
                    </div>
                    <p className="mt-1 pl-6 text-xs text-slate-600 break-words">{item.detail}</p>
                    {item.endpoint && (
                      <p className="mt-1 pl-6 font-mono text-xs text-slate-500 break-all">
                        {item.endpoint}
                      </p>
                    )}
                  </div>
                  <span
                    className={`pl-6 text-xs font-semibold sm:pl-0 shrink-0 ${
                      item.supported ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {item.supported ? 'Supported' : 'Unsupported'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

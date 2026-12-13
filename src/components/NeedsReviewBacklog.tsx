import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

type ReviewItem = {
  gameId: string;
  title: string;
  orderIndex: number;
  reason?: string;
  completedAt?: string;
  repairAttempted?: boolean;
  repairSaved?: boolean;
  retestPassed?: boolean | null;
};

type Props = {
  apiFetch: (url: string) => Promise<any>;
};

export function NeedsReviewBacklog({ apiFetch }: Props) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await apiFetch('/api/automation/status');
      setItems(Array.isArray(data?.automation?.needsReviewItems) ? data.automation.needsReviewItems : []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  return (
    <section aria-labelledby="review-backlog-heading" className="rounded-lg border border-amber-200 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-amber-100 px-4 py-4 sm:px-6">
        <div>
          <h2 id="review-backlog-heading" className="flex items-center gap-2 text-base font-semibold text-slate-900">
            <AlertTriangle className="h-4 w-4 text-amber-700" aria-hidden="true" />
            Needs Review — Persistent Backlog
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            These games are held for human attention. Daily QA runs will not silently re-queue or erase them.
          </p>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={loading}
          className="inline-flex min-h-[38px] items-center gap-2 rounded-md border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
        </button>
      </div>
      <div className="p-4 sm:p-6">
        {error && <p role="alert" className="mb-3 rounded-md bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        {loading ? (
          <p className="text-sm text-slate-500">Loading saved review cases…</p>
        ) : items.length === 0 ? (
          <p className="rounded-md bg-slate-50 p-4 text-sm text-slate-600">No outstanding review cases are currently recorded.</p>
        ) : (
          <>
            <p className="mb-3 text-sm font-semibold text-amber-800">{items.length} game(s) awaiting review</p>
            <div className="space-y-3">
              {items.map((item) => (
                <article key={item.gameId} className="rounded-md border border-slate-200 p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
                    <span className="rounded-full bg-amber-100 px-2 py-1 text-[11px] font-semibold text-amber-900">NEEDS REVIEW</span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[11px] text-slate-500">{item.gameId}</p>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{item.reason || 'No review reason was recorded.'}</p>
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
                    <span>Repair attempted: {item.repairAttempted ? 'Yes' : 'No'}</span>
                    <span>Draft saved: {item.repairSaved ? 'Yes' : 'No'}</span>
                    <span>Retest: {item.retestPassed === true ? 'Passed' : item.retestPassed === false ? 'Failed' : 'Not confirmed'}</span>
                    {item.completedAt && <span>Flagged: {new Date(item.completedAt).toLocaleString()}</span>}
                  </div>
                </article>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

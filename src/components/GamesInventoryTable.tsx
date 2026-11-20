import { Eye, Play, PlugZap, RefreshCw, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatQaStatusLabel } from '../lib/qaEngine';
import type {
  BatchItemStatus,
  GameInventoryItem,
  GameQaReport,
  OAuthStatus,
  QaFinalStatus,
} from '../types/astrocade';

interface GamesInventoryTableProps {
  games: GameInventoryItem[];
  inventoryLoaded?: boolean;
  selectedGameId: string | null;
  oauthStatus: OAuthStatus;
  oauthExpired?: boolean;
  loading: boolean;
  isSimulated: boolean;
  qaReports: Record<string, GameQaReport>;
  itemStatuses: Record<string, BatchItemStatus>;
  testingGameId: string | null;
  onSelectGame: (game: GameInventoryItem) => void;
  onRunGameQa: (game: GameInventoryItem) => void;
  onRefreshInventory: () => void;
  onConnect: () => void;
  onToggleSimulatedPreview: () => void;
}

type QaFilter = 'all' | 'awaiting' | 'passed' | 'failed' | 'repaired' | 'needs_review';

function getQaStatusStyle(status: QaFinalStatus, isRunning: boolean): { text: string; tone: string } {
  if (isRunning) {
    return { text: 'RUNNING…', tone: 'text-blue-700' };
  }
  switch (status) {
    case 'PASS':
      return { text: formatQaStatusLabel(status), tone: 'text-emerald-700' };
    case 'REPAIRED_RETEST_PASSED':
      return { text: formatQaStatusLabel(status), tone: 'text-blue-700' };
    case 'FAIL':
      return { text: formatQaStatusLabel(status), tone: 'text-red-700' };
    case 'NEEDS_REVIEW':
      return { text: formatQaStatusLabel(status), tone: 'text-amber-700' };
    default:
      return { text: 'NOT TESTED', tone: 'text-slate-500' };
  }
}

export function GamesInventoryTable({
  games,
  inventoryLoaded = false,
  selectedGameId,
  oauthStatus,
  oauthExpired = false,
  loading,
  isSimulated,
  qaReports,
  itemStatuses,
  testingGameId,
  onSelectGame,
  onRunGameQa,
  onRefreshInventory,
  onConnect,
  onToggleSimulatedPreview,
}: GamesInventoryTableProps) {
  const [query, setQuery] = useState('');
  const [qaFilter, setQaFilter] = useState<QaFilter>('all');

  const filteredGames = useMemo(() => {
    const q = query.trim().toLowerCase();
    return games.filter((g) => {
      if (q && !g.title.toLowerCase().includes(q) && !g.id.toLowerCase().includes(q)) {
        return false;
      }
      if (qaFilter === 'all') return true;
      const report = qaReports[g.id];
      const finalStatus = report?.finalStatus ?? 'NOT_TESTED';
      if (qaFilter === 'awaiting') return finalStatus === 'NOT_TESTED';
      if (qaFilter === 'passed') return finalStatus === 'PASS';
      if (qaFilter === 'failed') return finalStatus === 'FAIL';
      if (qaFilter === 'repaired') return finalStatus === 'REPAIRED_RETEST_PASSED';
      if (qaFilter === 'needs_review') return finalStatus === 'NEEDS_REVIEW';
      return true;
    });
  }, [games, query, qaFilter, qaReports]);

  const isAuthenticated = oauthStatus === 'authenticated';

  const filterTabs: Array<{ id: QaFilter; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'awaiting', label: 'Awaiting' },
    { id: 'passed', label: 'Passed' },
    { id: 'failed', label: 'Failed' },
    { id: 'repaired', label: 'Repaired' },
    { id: 'needs_review', label: 'Needs Review' },
  ];

  return (
    <section
      id="inventory"
      aria-labelledby="inventory-heading"
      className="rounded-lg border border-slate-200 bg-white"
    >
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div>
          <div className="flex items-center gap-2">
            <h2 id="inventory-heading" className="text-base font-semibold text-slate-900">
              Game Inventory & QA Status
            </h2>
            {isSimulated && (
              <span className="text-xs font-semibold text-amber-700">
                · Simulated Preview Data
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-slate-600">
            Live catalog from <code className="font-mono text-xs text-slate-800">list_my_games</code>. Select any game to inspect source files or run real Chromium gameplay QA.
          </p>
        </div>

        {isAuthenticated && !isSimulated && (
          <button
            type="button"
            onClick={onRefreshInventory}
            disabled={loading}
            className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{loading ? 'Refreshing…' : 'Refresh Inventory'}</span>
          </button>
        )}
      </div>

      {/* Filter & Search Bar */}
      {games.length > 0 && (
        <div className="space-y-3 border-b border-slate-200 bg-slate-50/70 px-4 py-3 sm:px-6">
          <div className="relative">
            <label htmlFor="game-search-input" className="sr-only">
              Filter games by title or ID
            </label>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              id="game-search-input"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter games by title or game ID..."
              className="w-full rounded-lg border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-600/20"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1">
            {filterTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setQaFilter(tab.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  qaFilter === tab.id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Loading skeleton */}
      {loading && games.length === 0 && (
        <div className="space-y-3 p-4 sm:p-6" aria-busy="true">
          <div className="h-10 animate-pulse rounded bg-slate-100" />
          <div className="h-10 animate-pulse rounded bg-slate-100" />
          <div className="h-10 animate-pulse rounded bg-slate-100" />
        </div>
      )}

      {/* Empty / Disconnected state */}
      {!loading && games.length === 0 && (
        <div className="px-4 py-10 text-center sm:px-6">
          <p className="text-sm font-medium text-slate-900">
            {oauthExpired
              ? 'Astrocade OAuth session expired'
              : !isAuthenticated
                ? 'Not connected to Astrocade'
                : inventoryLoaded
                  ? 'No games returned for this Astrocade account.'
                  : 'Game inventory not loaded yet'}
          </p>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">
            {oauthExpired
              ? 'Your previous Astrocade OAuth session expired or was revoked. Reconnect to reload your game inventory.'
              : !isAuthenticated
                ? 'Authenticate via official Astrocade OAuth to load your real game inventory.'
                : inventoryLoaded
                  ? 'The list_my_games tool succeeded and returned 0 games. Create a game in Astrocade first or refresh.'
                  : 'OAuth is authenticated; waiting to connect MCP and load list_my_games.'}
          </p>
          <div className="mt-5 flex flex-col items-center justify-center gap-3 sm:flex-row">
            {!isAuthenticated ? (
              <button
                type="button"
                onClick={onConnect}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 transition-colors cursor-pointer"
              >
                <PlugZap className="h-4 w-4" aria-hidden="true" />
                <span>{oauthExpired ? 'Reconnect to Astrocade' : 'Connect to Astrocade'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onRefreshInventory}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                <span>Refresh Inventory</span>
              </button>
            )}
            {!isSimulated && !isAuthenticated && (
              <button
                type="button"
                onClick={onToggleSimulatedPreview}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 transition-colors cursor-pointer"
              >
                <Eye className="h-4 w-4 text-slate-500" aria-hidden="true" />
                <span>Preview Simulated UI</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Populated Desktop Table */}
      {filteredGames.length > 0 && (
        <>
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-semibold text-slate-600">
                  <th scope="col" className="px-4 py-3 sm:pl-6">
                    Game Title
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Game ID
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Visibility
                  </th>
                  <th scope="col" className="px-4 py-3">
                    QA Status
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    Plays
                  </th>
                  <th scope="col" className="px-4 py-3 text-right sm:pr-6">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredGames.map((game) => {
                  const isSelected = selectedGameId === game.id;
                  const report = qaReports[game.id];
                  const isRunning = itemStatuses[game.id] === 'running' || testingGameId === game.id;
                  const qaDisplay = getQaStatusStyle(report?.finalStatus ?? 'NOT_TESTED', isRunning);

                  return (
                    <tr
                      key={game.id}
                      className={`transition-colors ${
                        isSelected ? 'bg-blue-50/60' : 'hover:bg-slate-50/80'
                      }`}
                    >
                      <td className="px-4 py-3 font-medium text-slate-900 sm:pl-6">
                        {game.title}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-slate-600 whitespace-nowrap">
                        {game.id}
                      </td>
                      <td className="px-4 py-3 text-xs whitespace-nowrap">
                        <span className={game.isPrivateDraft ? 'font-medium text-amber-700' : 'text-slate-600'}>
                          {game.isPrivateDraft ? 'Private Draft' : game.publishedStatus}
                        </span>
                      </td>
                      <td className={`px-4 py-3 font-mono text-xs font-semibold whitespace-nowrap ${qaDisplay.tone}`}>
                        {qaDisplay.text}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                        {game.playCount !== null ? game.playCount.toLocaleString() : '—'}
                      </td>
                      <td className="px-4 py-3 text-right sm:pr-6 whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onSelectGame(game)}
                            className={`inline-flex min-h-[34px] items-center justify-center rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                              isSelected
                                ? 'bg-blue-600 text-white'
                                : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                            }`}
                          >
                            {isSelected ? 'Selected' : 'Select'}
                          </button>
                          {!isSimulated && isAuthenticated && (
                            <button
                              type="button"
                              onClick={() => onRunGameQa(game)}
                              disabled={isRunning}
                              aria-label={`Run QA for ${game.title}`}
                              className="inline-flex min-h-[34px] items-center justify-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 transition-colors whitespace-nowrap cursor-pointer"
                            >
                              <Play className="h-3 w-3" aria-hidden="true" />
                              <span>{report ? 'Retest' : 'Run QA'}</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Stacked List (< 640px) */}
          <div className="divide-y divide-slate-200 sm:hidden">
            {filteredGames.map((game) => {
              const isSelected = selectedGameId === game.id;
              const report = qaReports[game.id];
              const isRunning = itemStatuses[game.id] === 'running' || testingGameId === game.id;
              const qaDisplay = getQaStatusStyle(report?.finalStatus ?? 'NOT_TESTED', isRunning);

              return (
                <div
                  key={game.id}
                  className={`p-4 ${isSelected ? 'bg-blue-50/60' : 'bg-white'}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-slate-900 break-words">{game.title}</p>
                      <p className="mt-0.5 font-mono text-xs text-slate-500 break-all">{game.id}</p>
                    </div>
                    <span className={`font-mono text-xs font-semibold shrink-0 ${qaDisplay.tone}`}>
                      {qaDisplay.text}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center justify-between text-xs text-slate-600">
                    <span>{game.isPrivateDraft ? 'Private Draft' : game.publishedStatus}</span>
                    <span className="font-mono tabular-nums">
                      {game.playCount !== null ? `${game.playCount.toLocaleString()} plays` : '—'}
                    </span>
                  </div>
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectGame(game)}
                      className={`flex min-h-[44px] flex-1 items-center justify-center rounded-lg px-3 py-2 text-xs font-medium transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-blue-600 text-white'
                          : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      {isSelected ? 'Selected' : 'Select'}
                    </button>
                    {!isSimulated && isAuthenticated && (
                      <button
                        type="button"
                        onClick={() => onRunGameQa(game)}
                        disabled={isRunning}
                        className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{report ? 'Retest QA' : 'Run QA'}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {games.length > 0 && filteredGames.length === 0 && (
        <div className="px-4 py-8 text-center text-sm text-slate-600">
          No games match the current search or QA filter.
        </div>
      )}
    </section>
  );
}

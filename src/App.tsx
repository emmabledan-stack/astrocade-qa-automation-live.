import { EyeOff, ShieldBan } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CompatibilityPanel } from './components/CompatibilityPanel';
import { GameInspectorPanel } from './components/GameInspectorPanel';
import { GameQaReportPanel } from './components/GameQaReportPanel';
import { GamesInventoryTable } from './components/GamesInventoryTable';
import { QaControlCenter } from './components/QaControlCenter';
import { NeedsReviewBacklog } from './components/NeedsReviewBacklog';
import { AiBrainDashboard } from './components/AiBrainDashboard';
import { RepairBridgeDashboard } from './components/RepairBridgeDashboard';
import { StatusCards } from './components/StatusCards';
import { ErrorPanel, ToolsAndReportSection } from './components/ToolsAndReportSection';
import { TopBar } from './components/TopBar';
import {
  ASTROCADE_MCP_ENDPOINT,
  evaluateAcceptanceCriteria,
  getSimulatedGameDetails,
  SIMULATED_PREVIEW_GAMES,
} from './lib/mcpSafety';
import {
  mergeDiagnosticState,
  runSequencedAppBootstrap,
} from './lib/connectionBootstrap';
import { isTrustedOAuthMessageOrigin } from './lib/oauthMessageOrigin';
import { parseApiJsonResponse } from './lib/apiJson';
import { createInitialBatchState, summarizeQaReports } from './lib/qaEngine';
import type {
  CompatibilityReport,
  GameInventoryItem,
  PulledGameDetails,
  TesterStateResponse,
} from './types/astrocade';

const INITIAL_STATE: TesterStateResponse = {
  connectionStatus: 'disconnected',
  oauthStatus: 'unauthenticated',
  oauthExpired: false,
  mcpStatus: 'disconnected',
  readOnlyEnforced: false,
  publishingBlocked: true,
  mcpEndpoint: ASTROCADE_MCP_ENDPOINT,
  redirectUri: typeof window !== 'undefined' ? `${window.location.origin}/auth/callback` : '',
  clientRegistered: false,
  discoveredTools: [],
  games: [],
  inventoryLoaded: false,
  selectedGame: null,
  checks: [
    {
      id: 'compatibility',
      label: 'Phase 1: HTTP MCP & OAuth Metadata Discovery',
      phase: 'phase1',
      status: 'pending',
      detail: 'Checking server-side HTTP transport & OAuth discovery support…',
    },
    {
      id: 'oauth_auth',
      label: 'Phase 2: Astrocade OAuth 2.0 + PKCE Authentication',
      phase: 'phase2',
      status: 'pending',
      detail: 'Awaiting user sign-in and authorization via Astrocade OAuth.',
    },
    {
      id: 'mcp_connect',
      label: 'Phase 3a: Streamable HTTP MCP Session & Tool Discovery',
      phase: 'phase3',
      status: 'pending',
      detail: 'Connects to mcp.astrocade.com/mcp and verifies tools.',
    },
    {
      id: 'list_my_games',
      label: 'Phase 3b: Retrieve Real Game Inventory (list_my_games)',
      phase: 'phase3',
      status: 'pending',
      detail: 'Awaiting execution of read-only list_my_games tool.',
    },
    {
      id: 'pull_game',
      label: 'Phase 3c: Retrieve Selected Game Details (pull_game)',
      phase: 'phase3',
      status: 'pending',
      detail: 'Select one game from inventory to retrieve its files.',
    },
    {
      id: 'save_draft',
      label: 'Phase 3d: Verify guarded save_draft tool availability',
      phase: 'phase3',
      status: 'pending',
      detail: 'Checks whether the MCP server exposes save_draft; execution remains restricted to confirmed private unpublished draft repairs.',
    },
  ],
  acceptance: evaluateAcceptanceCriteria({
    isAuthenticated: false,
    hasRealInventory: false,
    hasRealPulledGame: false,
  }),
  lastError: null,
  browserRunner: {
    connected: false,
    engine: 'Playwright Headless Chromium',
    touchSupported: true,
  },
  qaReports: {},
  batchState: createInitialBatchState([], {}, 10, false),
  qaSummary: summarizeQaReports([], {}),
};

export default function App() {
  const [state, setState] = useState<TesterStateResponse>(INITIAL_STATE);
  const [compatibility, setCompatibility] = useState<CompatibilityReport | null>(null);
  const [compatibilityLoading, setCompatibilityLoading] = useState<boolean>(true);
  const [inventoryLoading, setInventoryLoading] = useState<boolean>(false);
  const [pullLoading, setPullLoading] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [browserCheckLoading, setBrowserCheckLoading] = useState<boolean>(false);
  const [testingGameId, setTestingGameId] = useState<string | null>(null);
  const [repairingGameId, setRepairingGameId] = useState<string | null>(null);
  const [autoRepairPrivateDrafts, setAutoRepairPrivateDrafts] = useState<boolean>(false);
  const [batchSize, setBatchSize] = useState<number>(10);
  const [localError, setLocalError] = useState<string | null>(null);
  const [oauthBootstrapNotice, setOauthBootstrapNotice] = useState<string | null>(null);
  const [authenticationOnlyPreview, setAuthenticationOnlyPreview] = useState<boolean | null>(null);
  const [serverSideOAuthHandoff, setServerSideOAuthHandoff] = useState<boolean>(false);
  const [pendingAuthUrlFallback, setPendingAuthUrlFallback] = useState<string | null>(null);
  const [directInventoryBusy, setDirectInventoryBusy] = useState<boolean>(false);
  const [directInventoryAutoRepair, setDirectInventoryAutoRepair] = useState<boolean>(true);
  const [directInventoryMaxGames, setDirectInventoryMaxGames] = useState<number>(10);
  const [directInventoryResult, setDirectInventoryResult] = useState<any>(null);

  const [selectedCandidate, setSelectedCandidate] = useState<GameInventoryItem | null>(null);
  const [isSimulated, setIsSimulated] = useState<boolean>(false);
  const [simulatedPulledGame, setSimulatedPulledGame] = useState<PulledGameDetails | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  const bootstrapSeqRef = useRef<number>(0);
  const connectInFlightRef = useRef<Promise<void> | null>(null);

  const apiFetch = useCallback(
    async (
      url: string,
      init?: RequestInit,
      options?: { diagnosticMerge?: boolean }
    ) => {
      const headers = new Headers(init?.headers);
      if (sessionIdRef.current) {
        headers.set('x-astrocade-session', sessionIdRef.current);
      }
      const res = await fetch(url, {
        ...init,
        headers,
        credentials: 'include',
      });
      let data: any;
      try {
        data = await parseApiJsonResponse<any>(res, url);
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
      }
      if (typeof data?.sessionId === 'string') {
        sessionIdRef.current = data.sessionId;
      }
      if (data?.state) {
        if (options?.diagnosticMerge) {
          setState((prev) => mergeDiagnosticState(prev, data.state));
        } else {
          setState(data.state);
        }
      }
      return data;
    },
    []
  );

  const selectDefaultCandidate = useCallback((loadedGames: GameInventoryItem[]) => {
    if (loadedGames.length > 0) {
      const seaside = loadedGames.find((g) =>
        g.title.toLowerCase().includes('seaside sandcastle')
      );
      setSelectedCandidate((prev) => prev ?? seaside ?? loadedGames[0]);
    }
  }, []);

  const runCompatibilityCheck = useCallback(async () => {
    setCompatibilityLoading(true);
    try {
      const data = await apiFetch('/api/compatibility', undefined, { diagnosticMerge: true });
      if (data?.report) {
        setCompatibility(data.report);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setCompatibilityLoading(false);
    }
  }, [apiFetch]);

  const checkBrowserHealth = useCallback(async () => {
    setBrowserCheckLoading(true);
    try {
      await apiFetch('/api/qa/browser-health', undefined, { diagnosticMerge: true });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBrowserCheckLoading(false);
    }
  }, [apiFetch]);

  useEffect(() => {
    let cancelled = false;
    const seq = ++bootstrapSeqRef.current;
    const isCancelled = () => cancelled || bootstrapSeqRef.current !== seq;

    const runNormalBootstrap = () => {
      setAuthenticationOnlyPreview(false);
      setServerSideOAuthHandoff(false);
      void runSequencedAppBootstrap({
        // Keep startup read-only until infrastructure/OAuth checks are verified and this flag is deliberately enabled.
        allowAutomaticMcpAccess: import.meta.env.VITE_ENABLE_STARTUP_ASTROCADE_ACCESS === 'true',
        isCancelled,
        fetchStatus: () => apiFetch('/api/status'),
        runCompatibility: () => runCompatibilityCheck(),
        runBrowserHealth: () => checkBrowserHealth(),
        connectMcp: async () => {
          setState((prev) => ({
            ...prev,
            mcpStatus: 'connecting',
            connectionStatus: 'connecting',
          }));
          try {
            return await apiFetch('/api/mcp/connect', { method: 'POST' });
          } catch (err) {
            setLocalError(err instanceof Error ? err.message : String(err));
            throw err;
          }
        },
        loadInventory: async () => {
          setInventoryLoading(true);
          try {
            const data = await apiFetch('/api/mcp/games', { method: 'POST' });
            selectDefaultCandidate(data?.state?.games ?? []);
            return data;
          } catch (err) {
            setLocalError(err instanceof Error ? err.message : String(err));
            throw err;
          } finally {
            setInventoryLoading(false);
          }
        },
      }).catch((err) => {
        if (!isCancelled()) {
          setLocalError(err instanceof Error ? err.message : String(err));
        }
      });
    };

    // Detect authentication-only preview mode before attempting compatibility,
    // browser-runner, MCP or inventory checks.
    void apiFetch('/api/health').then((health) => {
      if (isCancelled()) return;
      if (health?.oauthBootstrapMode === 'authentication_only_encrypted_preview' || health?.oauthBootstrapMode === 'github_oauth_handoff') {
        const githubHandoff = health?.oauthBootstrapMode === 'github_oauth_handoff';
        setAuthenticationOnlyPreview(true);
        setServerSideOAuthHandoff(githubHandoff);
        setCompatibility(null);
        setCompatibilityLoading(false);
        setBrowserCheckLoading(false);
        setState((prev) => ({
          ...prev,
          readOnlyEnforced: true,
          publishingBlocked: true,
          oauthStatus: health?.oauthStatus === 'authenticated' ? 'authenticated' : 'unauthenticated',
          oauthExpired: health?.oauthExpired === true,
          connectionStatus: 'disconnected',
          mcpStatus: 'disconnected',
          inventoryLoaded: false,
          games: [],
          discoveredTools: [],
          lastError: null,
        }));
        return;
      }
      runNormalBootstrap();
    }, (error) => {
      if (isCancelled()) return;
      // If the server mode cannot be verified, do not fall back to normal
      // dashboard bootstrap. Keep all controls disabled until a refresh can
      // establish whether this is an authentication-only preview.
      setLocalError(error instanceof Error ? error.message : 'Could not verify server mode. Refresh before using dashboard controls.');
    });

    return () => {
      cancelled = true;
    };
  }, [apiFetch, runCompatibilityCheck, checkBrowserHealth, selectDefaultCandidate]);

  // Poll /api/status while full-inventory batch QA is actively running
  useEffect(() => {
    if (state.batchState.status !== 'running') return;
    const timer = setInterval(() => {
      void apiFetch('/api/status').catch(() => undefined);
    }, 1500);
    return () => clearInterval(timer);
  }, [state.batchState.status, apiFetch]);

  const connectAndFetchInventory = useCallback(async () => {
    if (connectInFlightRef.current) {
      return connectInFlightRef.current;
    }

    const task = (async () => {
      setInventoryLoading(true);
      setLocalError(null);
      setState((prev) => ({
        ...prev,
        mcpStatus: prev.mcpStatus === 'connected' ? 'connected' : 'connecting',
        connectionStatus: prev.mcpStatus === 'connected' ? prev.connectionStatus : 'connecting',
      }));
      try {
        await apiFetch('/api/mcp/connect', { method: 'POST' });
        const data = await apiFetch('/api/mcp/games', { method: 'POST' });
        const loadedGames: GameInventoryItem[] = data?.state?.games ?? [];
        selectDefaultCandidate(loadedGames);
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : String(err));
      } finally {
        setInventoryLoading(false);
        connectInFlightRef.current = null;
      }
    })();

    connectInFlightRef.current = task;
    return task;
  }, [apiFetch, selectDefaultCandidate]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthMessageOrigin(event.origin, window.location.origin)) return;

      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        if (typeof event.data.sessionId === 'string') {
          sessionIdRef.current = event.data.sessionId;
        }
        setAuthBusy(false);
        setPendingAuthUrlFallback(null);
        setIsSimulated(false);
        setSimulatedPulledGame(null);
        if (event.data?.previewOAuthHandoff === true) {
          setState((prev) => ({
            ...prev,
            oauthStatus: 'authenticated',
            oauthExpired: false,
            connectionStatus: 'disconnected',
            mcpStatus: 'disconnected',
            inventoryLoaded: false,
            games: [],
            discoveredTools: [],
            lastError: null,
            publishingBlocked: true,
          }));
          setLocalError(null);
          setOauthBootstrapNotice(
            'Astrocade authorization succeeded in this preview process. Use “Sync encrypted OAuth credentials” to save the encrypted credential mirror before the preview restarts. Inventory, QA, repair and worker actions remain disabled until GitHub WIF verifies the saved credentials.'
          );
          return;
        }
        setOauthBootstrapNotice(null);
        // OAuth success establishes the authenticated session only. Inventory access
        // remains a separate, explicit user action in the inventory panel.
        void apiFetch('/api/status').catch((err) => {
          setLocalError(err instanceof Error ? err.message : String(err));
        });
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setAuthBusy(false);
        setPendingAuthUrlFallback(null);
        setLocalError(event.data?.error || 'Astrocade OAuth authorization failed.');
        void apiFetch('/api/status').catch(() => undefined);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [apiFetch]);

  const handleConnect = async () => {
    setAuthBusy(true);
    setLocalError(null);
    setPendingAuthUrlFallback(null);
    setIsSimulated(false);
    setSimulatedPulledGame(null);

    // Open synchronously inside the click gesture. Browsers commonly block
    // window.open() after an awaited fetch because the user activation expires.
    const authPopup = window.open(
      'about:blank',
      'astrocade_oauth_popup',
      'width=560,height=720,resizable=yes,scrollbars=yes'
    );

    try {
      const data = await apiFetch('/api/oauth/start', { method: 'POST' });
      const authorizationUrl: string = data?.authorizationUrl ?? '';

      if (!authorizationUrl) {
        // A missing popup URL can mean an existing authenticated session. Refresh
        // status only; never turn the Connect action into an implicit inventory read.
        authPopup?.close();
        setAuthBusy(false);
        await apiFetch('/api/status');
        return;
      }

      if (authPopup) {
        authPopup.location.href = authorizationUrl;
        authPopup.focus();
      } else {
        setAuthBusy(false);
        setPendingAuthUrlFallback(authorizationUrl);
        setLocalError(
          'Popup was blocked by the browser. Use the direct Astrocade authorization link below to sign in.'
        );
      }
    } catch (err) {
      authPopup?.close();
      setAuthBusy(false);
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDisconnect = async () => {
    setAuthBusy(true);
    setLocalError(null);
    setPendingAuthUrlFallback(null);
    setSelectedCandidate(null);
    setIsSimulated(false);
    setSimulatedPulledGame(null);
    try {
      await apiFetch('/api/disconnect', { method: 'POST' });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setAuthBusy(false);
    }
  };

  const handlePullGame = async (gameId: string) => {
    if (isSimulated) {
      const match = SIMULATED_PREVIEW_GAMES.find((g) => g.id === gameId);
      if (match) {
        setSimulatedPulledGame(getSimulatedGameDetails(match));
      }
      return;
    }

    setPullLoading(true);
    setLocalError(null);
    try {
      await apiFetch(`/api/mcp/games/${encodeURIComponent(gameId)}/pull`, {
        method: 'POST',
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPullLoading(false);
    }
  };

  const handleRunSingleGameQa = async (gameOrId: GameInventoryItem | string) => {
    const targetId = typeof gameOrId === 'string' ? gameOrId : gameOrId.id;
    const targetObj =
      typeof gameOrId === 'string'
        ? state.games.find((g) => g.id === gameOrId) ?? null
        : gameOrId;
    if (targetObj) {
      setSelectedCandidate(targetObj);
    }

    setTestingGameId(targetId);
    setLocalError(null);
    try {
      await apiFetch(`/api/qa/games/${encodeURIComponent(targetId)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoRepairPrivateDrafts }),
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setTestingGameId(null);
    }
  };

  const handleRepairPrivateDraft = async (gameId: string) => {
    setRepairingGameId(gameId);
    setLocalError(null);
    try {
      await apiFetch(`/api/qa/games/${encodeURIComponent(gameId)}/repair`, {
        method: 'POST',
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setRepairingGameId(null);
    }
  };

  const handleStartBatch = async () => {
    setLocalError(null);
    try {
      await apiFetch('/api/qa/batch/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchSize, autoRepairPrivateDrafts }),
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDirectInventoryRun = async () => {
    setDirectInventoryBusy(true);
    setLocalError(null);
    try {
      const data = await apiFetch('/api/qa/direct-inventory/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          autoRepair: directInventoryAutoRepair,
          maxGames: directInventoryMaxGames,
        }),
      });
      setDirectInventoryResult(data?.result ?? null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setDirectInventoryBusy(false);
    }
  };

  const handlePauseBatch = async () => {
    try {
      await apiFetch('/api/qa/batch/pause', { method: 'POST' });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopBatch = async () => {
    try {
      await apiFetch('/api/qa/batch/stop', { method: 'POST' });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetBatch = async () => {
    try {
      await apiFetch('/api/qa/batch/reset', { method: 'POST' });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleSimulatedPreview = () => {
    if (isSimulated) {
      setIsSimulated(false);
      setSimulatedPulledGame(null);
      setSelectedCandidate(null);
    } else {
      setIsSimulated(true);
      setSelectedCandidate(SIMULATED_PREVIEW_GAMES[0]);
      setSimulatedPulledGame(null);
    }
  };

  const displayedGames = isSimulated ? SIMULATED_PREVIEW_GAMES : state.games;
  const displayedPulledGame = isSimulated ? simulatedPulledGame : state.selectedGame;
  const displayedAcceptance = isSimulated
    ? evaluateAcceptanceCriteria({
        isAuthenticated: false,
        hasRealInventory: false,
        hasRealPulledGame: false,
        isSimulated: true,
      })
    : state.acceptance;

  const selectedQaReport =
    !isSimulated && selectedCandidate
      ? state.qaReports[selectedCandidate.id] ?? null
      : null;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <TopBar
        readOnlyEnforced={authenticationOnlyPreview === true}
        connectionStatus={state.connectionStatus}
        oauthStatus={state.oauthStatus}
        isBusy={authBusy || inventoryLoading || authenticationOnlyPreview === null}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
      />

      {oauthBootstrapNotice && (
        <div role="status" className="mx-auto mt-4 max-w-7xl rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
          {oauthBootstrapNotice}
        </div>
      )}

      {authenticationOnlyPreview === null ? (
        <main className="mx-auto max-w-7xl px-4 py-10 sm:px-6">
          <p role="status" className="rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-600">
            Checking secure connection mode before enabling dashboard controls…
          </p>
          {localError && (
            <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              {localError} Dashboard controls remain disabled until server mode can be verified.
            </p>
          )}
        </main>
      ) : authenticationOnlyPreview ? (
        <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
          <section id="overview" className="space-y-3">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">Astrocade OAuth handoff</h1>
            <p className="max-w-3xl text-sm text-slate-600">
              {serverSideOAuthHandoff
                ? 'This temporary GitHub Actions session is limited to Astrocade OAuth. The callback writes the encrypted credential snapshot directly to the existing Firestore database through WIF. Game inventory, MCP, QA, repairs, worker controls and publishing are unavailable.'
                : 'This preview is temporarily limited to authentication and encrypted credential transfer. Game inventory, MCP, QA, repairs, worker controls and publishing are unavailable until GitHub verifies the saved credentials through the existing Firestore database.'}
            </p>
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-900">
              Publishing blocked · Game access blocked · Encrypted credential handoff only
            </div>
          </section>
          <RepairBridgeDashboard authenticationOnlyPreview serverSideOAuthHandoff={serverSideOAuthHandoff} />
        </main>
      ) : (
        <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {/* Page Header + Absolute Publishing Safety Indicator */}
        <section id="overview" className="space-y-4">
          <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-slate-900 text-balance sm:text-3xl">
                Astrocade Automated Gameplay QA
              </h1>
              <p className="mt-1 max-w-2xl text-sm text-slate-600">
                Real Chromium gameplay testing, bug detection, and private-draft repair across your Astrocade inventory via{' '}
                <code className="font-mono text-xs text-slate-800">{state.mcpEndpoint}</code>.
              </p>
            </div>

            <div className="flex items-start gap-2 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 sm:items-center lg:shrink-0">
              <ShieldBan className="mt-0.5 h-4 w-4 text-red-700 shrink-0 sm:mt-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                Publishing Permanently Blocked · QA &amp; Private-Draft{' '}
                <code className="font-mono text-slate-900">save_draft</code> Only
              </span>
            </div>
          </div>

          {isSimulated && (
            <div className="flex flex-col gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <span className="font-semibold">Simulated Preview Mode:</span>{' '}
                <span>
                  Displaying sample placeholder games for UI layout verification. No real Astrocade authentication, browser QA, or MCP calls have occurred.
                </span>
              </div>
              <button
                type="button"
                onClick={handleToggleSimulatedPreview}
                className="inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 hover:bg-amber-100 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Exit Simulated Preview</span>
              </button>
            </div>
          )}

          {pendingAuthUrlFallback && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
              <p className="font-medium">Direct Astrocade OAuth Authorization Link</p>
              <p className="mt-1 text-xs text-blue-900">
                Your browser blocked the popup window. Open the official Astrocade sign-in URL in a new tab or window:
              </p>
              <a
                href={pendingAuthUrlFallback}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex min-h-[40px] items-center justify-center rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700"
              >
                Open Astrocade OAuth Sign-In
              </a>
            </div>
          )}

          <ErrorPanel
            error={state.lastError}
            localError={localError}
            oauthExpired={state.oauthExpired}
            isBusy={authBusy || inventoryLoading}
            onReconnect={handleConnect}
          />

          <StatusCards
            connectionStatus={state.connectionStatus}
            oauthStatus={state.oauthStatus}
            oauthExpired={state.oauthExpired}
            mcpStatus={state.mcpStatus}
            gamesCount={displayedGames.length}
            mcpEndpoint={state.mcpEndpoint}
            isSimulated={isSimulated}
            clientIdPreview={state.clientIdPreview}
            isBusy={authBusy || inventoryLoading}
            onReconnect={handleConnect}
          />
        </section>

        {/* Independent inventory workflow: never resumes or writes the legacy QA queue. */}
        <section id="direct-inventory-qa" className="space-y-4 rounded-xl border border-blue-200 bg-white p-5 shadow-sm">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Direct Inventory Test &amp; Repair</h2>
              <p className="mt-1 max-w-3xl text-sm text-slate-600">
                Reads a fresh Astrocade inventory and tests private unpublished drafts directly. This run has separate reports and does not resume, reset, or update the old QA queue.
              </p>
            </div>
            <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-3 py-1 text-xs font-semibold text-red-800">
              Publishing blocked
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={directInventoryAutoRepair}
                onChange={(event) => setDirectInventoryAutoRepair(event.target.checked)}
                disabled={directInventoryBusy}
                className="h-4 w-4 rounded border-slate-300"
              />
              Fix confirmed gameplay errors automatically
            </label>
            <label className="inline-flex items-center gap-2 text-sm text-slate-700">
              Max drafts this run
              <select
                value={directInventoryMaxGames}
                onChange={(event) => setDirectInventoryMaxGames(Number(event.target.value))}
                disabled={directInventoryBusy}
                className="rounded-md border border-slate-300 bg-white px-2 py-1.5"
              >
                {[1, 5, 10, 15, 20, 25].map((count) => <option key={count} value={count}>{count}</option>)}
              </select>
            </label>
            <button
              type="button"
              onClick={handleDirectInventoryRun}
              disabled={directInventoryBusy || state.mcpStatus !== 'connected' || isSimulated}
              className="inline-flex min-h-[40px] items-center justify-center rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {directInventoryBusy ? 'Testing inventory…' : 'Test & Repair from Inventory'}
            </button>
          </div>
          {directInventoryResult && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
              <p className="text-sm font-semibold text-slate-900">
                Run {directInventoryResult.status} · {directInventoryResult.testedCount} tested
              </p>
              <div className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                <div><span className="block text-xs text-slate-500">Eligible drafts</span><strong>{directInventoryResult.eligibleDraftCount}</strong></div>
                <div><span className="block text-xs text-slate-500">Passed</span><strong>{directInventoryResult.passedCount}</strong></div>
                <div><span className="block text-xs text-slate-500">Repaired &amp; retested</span><strong>{directInventoryResult.repairedCount}</strong></div>
                <div><span className="block text-xs text-slate-500">Needs review</span><strong>{directInventoryResult.needsReviewCount}</strong></div>
              </div>
              <p className="mt-3 text-xs text-slate-600">
                Queue independent: {String(directInventoryResult.queueIndependent)} · Publishing blocked: {String(directInventoryResult.publishingBlocked)}
              </p>
              {Array.isArray(directInventoryResult.errors) && directInventoryResult.errors.length > 0 && (
                <ul className="mt-2 list-disc pl-5 text-xs text-amber-800">
                  {directInventoryResult.errors.map((error: string, index: number) => <li key={index}>{error}</li>)}
                </ul>
              )}
            </div>
          )}
        </section>

        {/* Phase 2 Automated Gameplay QA Control Center */}
        <QaControlCenter
          browserRunner={state.browserRunner}
          mcpStatus={state.mcpStatus}
          batchState={state.batchState}
          qaSummary={state.qaSummary}
          games={state.games}
          autoRepair={autoRepairPrivateDrafts}
          batchSize={batchSize}
          isBusy={browserCheckLoading || testingGameId !== null}
          onChangeAutoRepair={setAutoRepairPrivateDrafts}
          onChangeBatchSize={setBatchSize}
          onCheckBrowserHealth={checkBrowserHealth}
          onStartOrResumeBatch={handleStartBatch}
          onPauseBatch={handlePauseBatch}
          onStopBatch={handleStopBatch}
          onResetProgress={handleResetBatch}
          onTestSeaside={(game) => handleRunSingleGameQa(game)}
        />

        {/* Persistent review cases survive later daily queue refreshes */}
        <NeedsReviewBacklog apiFetch={apiFetch} />

        {/* Game Inventory + Source File Inspector */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <GamesInventoryTable
              games={displayedGames}
              inventoryLoaded={state.inventoryLoaded}
              selectedGameId={selectedCandidate?.id ?? null}
              oauthStatus={state.oauthStatus}
              oauthExpired={state.oauthExpired}
              loading={inventoryLoading}
              isSimulated={isSimulated}
              qaReports={state.qaReports}
              itemStatuses={state.batchState.itemStatuses}
              testingGameId={testingGameId}
              onSelectGame={(game) => setSelectedCandidate(game)}
              onRunGameQa={(game) => handleRunSingleGameQa(game)}
              onRefreshInventory={connectAndFetchInventory}
              onConnect={handleConnect}
              onToggleSimulatedPreview={handleToggleSimulatedPreview}
            />
          </div>

          <div className="lg:col-span-5">
            <GameInspectorPanel
              selectedCandidate={selectedCandidate}
              pulledGame={displayedPulledGame}
              loading={pullLoading}
              isSimulated={isSimulated}
              onPullGame={handlePullGame}
            />
          </div>
        </div>

        {/* Detailed Per-Game Gameplay QA Report & Screenshots */}
        <GameQaReportPanel
          selectedGame={isSimulated ? null : selectedCandidate}
          report={selectedQaReport}
          isTesting={Boolean(selectedCandidate && testingGameId === selectedCandidate.id)}
          isRepairing={Boolean(selectedCandidate && repairingGameId === selectedCandidate.id)}
          onRunSingleTest={(id) => handleRunSingleGameQa(id)}
          onRepairPrivateDraft={(id) => handleRepairPrivateDraft(id)}
        />

        {/* Embedded AI Brain Dashboard */}
        <AiBrainDashboard apiFetch={apiFetch} />

        {/* Stage 2 Automatic Repair Bridge Dashboard */}
        <RepairBridgeDashboard authenticationOnlyPreview={false} />

        {/* Phase 1 Compatibility Probe */}
        <CompatibilityPanel
          report={compatibility}
          loading={compatibilityLoading}
          onRecheck={runCompatibilityCheck}
        />

        {/* Discovered Tools & Connection Acceptance Report */}
        <ToolsAndReportSection
          discoveredTools={state.discoveredTools}
          checks={state.checks}
          acceptance={displayedAcceptance}
          isSimulated={isSimulated}
        />
      </main>
      )}
    </div>
  );
}

import type { TesterStateResponse } from '../types/astrocade';

export function shouldAutoConnectMcp(state: TesterStateResponse): boolean {
  return (
    state.oauthStatus === 'authenticated' &&
    !state.oauthExpired &&
    state.mcpStatus !== 'connected'
  );
}

export function shouldAutoLoadInventory(state: TesterStateResponse): boolean {
  return (
    state.oauthStatus === 'authenticated' &&
    !state.oauthExpired &&
    state.mcpStatus === 'connected' &&
    !state.inventoryLoaded
  );
}

/**
 * Merges a background diagnostic response (/api/compatibility or /api/qa/browser-health)
 * into current client state without letting an older snapshot regress newer OAuth,
 * MCP connection, or loaded-inventory progress.
 */
export function mergeDiagnosticState(
  prev: TesterStateResponse,
  incoming: TesterStateResponse
): TesterStateResponse {
  // Always honor confirmed expiration from server
  if (incoming.oauthExpired) {
    return incoming;
  }

  const keepPrevConnection =
    prev.oauthStatus === 'authenticated' &&
    (prev.mcpStatus === 'connected' || prev.connectionStatus === 'connected') &&
    incoming.mcpStatus !== 'connected';

  const keepPrevInventory = Boolean(prev.inventoryLoaded) && !incoming.inventoryLoaded;

  if (!keepPrevConnection && !keepPrevInventory) {
    return incoming;
  }

  const incomingChecksById = new Map(incoming.checks.map((c) => [c.id, c]));
  const mergedChecks = prev.checks.map((prevCheck) => {
    const nextCheck = incomingChecksById.get(prevCheck.id);
    if (!nextCheck) return prevCheck;
    if (prevCheck.id === 'compatibility') {
      return nextCheck;
    }
    if (prevCheck.status === 'passed' && nextCheck.status === 'pending') {
      return prevCheck;
    }
    return nextCheck;
  });

  return {
    ...incoming,
    connectionStatus: keepPrevConnection ? prev.connectionStatus : incoming.connectionStatus,
    oauthStatus:
      prev.oauthStatus === 'authenticated' && incoming.oauthStatus === 'unauthenticated'
        ? prev.oauthStatus
        : incoming.oauthStatus,
    mcpStatus: keepPrevConnection ? prev.mcpStatus : incoming.mcpStatus,
    discoveredTools: keepPrevConnection ? prev.discoveredTools : incoming.discoveredTools,
    mcpSessionIdPreview: keepPrevConnection ? prev.mcpSessionIdPreview : incoming.mcpSessionIdPreview,
    games: keepPrevInventory ? prev.games : incoming.games,
    inventoryLoaded: keepPrevInventory ? prev.inventoryLoaded : incoming.inventoryLoaded,
    selectedGame: keepPrevInventory && prev.selectedGame ? prev.selectedGame : incoming.selectedGame,
    acceptance:
      keepPrevConnection || keepPrevInventory
        ? {
            ...prev.acceptance,
            authenticated: prev.acceptance.authenticated || incoming.acceptance.authenticated,
            inventoryRetrieved:
              prev.acceptance.inventoryRetrieved || incoming.acceptance.inventoryRetrieved,
            gameDetailsRetrieved:
              prev.acceptance.gameDetailsRetrieved || incoming.acceptance.gameDetailsRetrieved,
          }
        : incoming.acceptance,
    checks: mergedChecks,
  };
}

export interface BootstrapStepResponse {
  state?: TesterStateResponse;
  sessionId?: string;
}

export interface AppBootstrapDeps {
  fetchStatus: () => Promise<BootstrapStepResponse>;
  runCompatibility: () => Promise<void>;
  runBrowserHealth: () => Promise<void>;
  connectMcp: () => Promise<BootstrapStepResponse>;
  loadInventory: () => Promise<BootstrapStepResponse>;
  /** Explicit opt-in after infrastructure and OAuth preflight; disabled by default. */
  allowAutomaticMcpAccess?: boolean;
  isCancelled?: () => boolean;
}

export interface AppBootstrapResult {
  statusFetched: boolean;
  sessionId?: string;
  mcpConnectCalled: boolean;
  inventoryLoadCalled: boolean;
  cancelled: boolean;
}

export async function runSequencedAppBootstrap(
  deps: AppBootstrapDeps
): Promise<AppBootstrapResult> {
  const isCancelled = deps.isCancelled ?? (() => false);
  const result: AppBootstrapResult = {
    statusFetched: false,
    mcpConnectCalled: false,
    inventoryLoadCalled: false,
    cancelled: false,
  };

  if (isCancelled()) {
    result.cancelled = true;
    return result;
  }

  // A & B: Fetch /api/status first so sessionId and auth state are established before any other request
  const statusData = await deps.fetchStatus();
  result.statusFetched = true;
  result.sessionId = statusData.sessionId;

  if (isCancelled()) {
    result.cancelled = true;
    return result;
  }

  // C: Trigger compatibility & browser-health diagnostics only after session initialisation
  const diagnosticsPromise = Promise.allSettled([
    deps.runCompatibility(),
    deps.runBrowserHealth(),
  ]);

  let currentState = statusData.state;
  const allowAutomaticMcpAccess = deps.allowAutomaticMcpAccess === true;

  // D: Startup MCP access is disabled unless the deployment explicitly opts in
  // after its infrastructure and OAuth preflight checks have passed.
  if (allowAutomaticMcpAccess && currentState && shouldAutoConnectMcp(currentState)) {
    result.mcpConnectCalled = true;
    try {
      const connectData = await deps.connectMcp();
      if (connectData.state) {
        currentState = connectData.state;
      }
      if (connectData.sessionId) {
        result.sessionId = connectData.sessionId;
      }
    } catch {
      await diagnosticsPromise;
      return result;
    }
  }

  if (isCancelled()) {
    await diagnosticsPromise;
    result.cancelled = true;
    return result;
  }

  // E: Startup inventory access shares the same explicit opt-in as MCP connection.
  if (allowAutomaticMcpAccess && currentState && shouldAutoLoadInventory(currentState)) {
    result.inventoryLoadCalled = true;
    try {
      await deps.loadInventory();
    } catch {
      // Single guarded attempt; error surfaced by caller without looping
    }
  }

  await diagnosticsPromise;
  return result;
}

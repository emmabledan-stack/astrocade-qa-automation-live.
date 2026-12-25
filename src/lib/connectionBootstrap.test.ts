import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeDiagnosticState,
  runSequencedAppBootstrap,
  shouldAutoConnectMcp,
  shouldAutoLoadInventory,
} from './connectionBootstrap.ts';
import { evaluateAcceptanceCriteria } from './mcpSafety.ts';
import { createInitialBatchState, summarizeQaReports } from './qaEngine.ts';
import type { TesterStateResponse } from '../types/astrocade.ts';

function makeState(overrides: Partial<TesterStateResponse> = {}): TesterStateResponse {
  return {
    connectionStatus: 'disconnected',
    oauthStatus: 'unauthenticated',
    oauthExpired: false,
    mcpStatus: 'disconnected',
    readOnlyEnforced: false,
    publishingBlocked: true,
    mcpEndpoint: 'https://mcp.astrocade.com/mcp',
    redirectUri: 'http://localhost:3000/auth/callback',
    clientRegistered: false,
    discoveredTools: [],
    games: [],
    inventoryLoaded: false,
    selectedGame: null,
    checks: [
      { id: 'compatibility', label: 'Phase 1', phase: 'phase1', status: 'pending', detail: '' },
      { id: 'oauth_auth', label: 'Phase 2', phase: 'phase2', status: 'pending', detail: '' },
      { id: 'mcp_connect', label: 'Phase 3a', phase: 'phase3', status: 'pending', detail: '' },
      { id: 'list_my_games', label: 'Phase 3b', phase: 'phase3', status: 'pending', detail: '' },
      { id: 'pull_game', label: 'Phase 3c', phase: 'phase3', status: 'pending', detail: '' },
    ],
    acceptance: evaluateAcceptanceCriteria({
      isAuthenticated: false,
      hasRealInventory: false,
      hasRealPulledGame: false,
    }),
    lastError: null,
    browserRunner: {
      connected: true,
      engine: 'Playwright Headless Chromium',
      touchSupported: true,
    },
    qaReports: {},
    batchState: createInitialBatchState([], {}, 10, false),
    qaSummary: summarizeQaReports([], {}),
    ...overrides,
  };
}

test('runSequencedAppBootstrap fetches /api/status first, then diagnostics, then auto-connects MCP and loads inventory', async () => {
  const callOrder: string[] = [];

  const result = await runSequencedAppBootstrap({
    allowAutomaticMcpAccess: true,
    fetchStatus: async () => {
      callOrder.push('status');
      return {
        sessionId: 'restored-sid-1',
        state: makeState({
          oauthStatus: 'authenticated',
          mcpStatus: 'disconnected',
          inventoryLoaded: false,
        }),
      };
    },
    runCompatibility: async () => {
      callOrder.push('compatibility');
    },
    runBrowserHealth: async () => {
      callOrder.push('browser-health');
    },
    connectMcp: async () => {
      callOrder.push('mcp-connect');
      return {
        sessionId: 'restored-sid-1',
        state: makeState({
          oauthStatus: 'authenticated',
          mcpStatus: 'connected',
          connectionStatus: 'connected',
          inventoryLoaded: false,
        }),
      };
    },
    loadInventory: async () => {
      callOrder.push('mcp-games');
      return {
        sessionId: 'restored-sid-1',
        state: makeState({
          oauthStatus: 'authenticated',
          mcpStatus: 'connected',
          connectionStatus: 'connected',
          inventoryLoaded: true,
          games: [
            {
              id: 'game-1',
              title: 'Seaside Sandcastle',
              publishedStatus: 'draft',
              draftStatus: 'private',
              playCount: 0,
            },
          ],
        }),
      };
    },
  });

  // Step A/B strictly completes first so sessionId exists before C/D/E (no duplicate sessions)
  assert.equal(callOrder[0], 'status');
  assert.ok(callOrder.indexOf('compatibility') > callOrder.indexOf('status'));
  assert.ok(callOrder.indexOf('browser-health') > callOrder.indexOf('status'));
  assert.ok(callOrder.indexOf('mcp-connect') > callOrder.indexOf('status'));
  assert.ok(callOrder.indexOf('mcp-games') > callOrder.indexOf('mcp-connect'));
  assert.equal(result.sessionId, 'restored-sid-1');
  assert.equal(result.mcpConnectCalled, true);
  assert.equal(result.inventoryLoadCalled, true);
});

test('startup does not connect to Astrocade or load inventory without explicit opt-in', async () => {
  let connectCalls = 0;
  let inventoryCalls = 0;
  const authenticatedState = makeState({
    oauthStatus: 'authenticated',
    mcpStatus: 'disconnected',
    inventoryLoaded: false,
  });

  const result = await runSequencedAppBootstrap({
    fetchStatus: async () => ({ sessionId: 'restored-session', state: authenticatedState }),
    runCompatibility: async () => undefined,
    runBrowserHealth: async () => undefined,
    connectMcp: async () => {
      connectCalls++;
      return { state: authenticatedState };
    },
    loadInventory: async () => {
      inventoryCalls++;
      return { state: authenticatedState };
    },
  });

  assert.equal(connectCalls, 0);
  assert.equal(inventoryCalls, 0);
  assert.equal(result.mcpConnectCalled, false);
  assert.equal(result.inventoryLoadCalled, false);
});

test('does not loop or re-fetch inventory when account legitimately has 0 games (inventoryLoaded = true)', async () => {
  let inventoryCalls = 0;

  const emptyLoadedState = makeState({
    oauthStatus: 'authenticated',
    mcpStatus: 'connected',
    connectionStatus: 'connected',
    games: [],
    inventoryLoaded: true,
  });

  assert.equal(shouldAutoConnectMcp(emptyLoadedState), false);
  assert.equal(shouldAutoLoadInventory(emptyLoadedState), false);

  const result = await runSequencedAppBootstrap({
    fetchStatus: async () => ({ sessionId: 'sid-empty', state: emptyLoadedState }),
    runCompatibility: async () => undefined,
    runBrowserHealth: async () => undefined,
    connectMcp: async () => {
      throw new Error('Should not reconnect when already connected');
    },
    loadInventory: async () => {
      inventoryCalls++;
      return { state: emptyLoadedState };
    },
  });

  assert.equal(inventoryCalls, 0);
  assert.equal(result.mcpConnectCalled, false);
  assert.equal(result.inventoryLoadCalled, false);
});

test('stops cleanly without retry loops when MCP connect fails or OAuth is expired', async () => {
  let connectAttempts = 0;
  let inventoryAttempts = 0;

  const result = await runSequencedAppBootstrap({
    allowAutomaticMcpAccess: true,
    fetchStatus: async () => ({
      sessionId: 'sid-1',
      state: makeState({ oauthStatus: 'authenticated', mcpStatus: 'disconnected' }),
    }),
    runCompatibility: async () => undefined,
    runBrowserHealth: async () => undefined,
    connectMcp: async () => {
      connectAttempts++;
      throw new Error('HTTP 401 Unauthorized');
    },
    loadInventory: async () => {
      inventoryAttempts++;
      return {};
    },
  });

  assert.equal(connectAttempts, 1);
  assert.equal(inventoryAttempts, 0);
  assert.equal(result.mcpConnectCalled, true);
  assert.equal(result.inventoryLoadCalled, false);
});

test('mergeDiagnosticState prevents stale compatibility response from overwriting connected MCP and loaded inventory', () => {
  const current = makeState({
    oauthStatus: 'authenticated',
    mcpStatus: 'connected',
    connectionStatus: 'connected',
    inventoryLoaded: true,
    games: [
      {
        id: 'game-99',
        title: 'Neon Runner',
        publishedStatus: 'draft',
        draftStatus: 'private',
        playCount: 3,
      },
    ],
    checks: [
      { id: 'compatibility', label: 'Phase 1', phase: 'phase1', status: 'pending', detail: 'Pending' },
      { id: 'oauth_auth', label: 'Phase 2', phase: 'phase2', status: 'passed', detail: 'Restored' },
      { id: 'mcp_connect', label: 'Phase 3a', phase: 'phase3', status: 'passed', detail: 'Connected' },
      { id: 'list_my_games', label: 'Phase 3b', phase: 'phase3', status: 'passed', detail: '1 game' },
    ],
  });

  const staleDiagnostic = makeState({
    oauthStatus: 'authenticated',
    mcpStatus: 'disconnected',
    connectionStatus: 'disconnected',
    inventoryLoaded: false,
    games: [],
    checks: [
      { id: 'compatibility', label: 'Phase 1', phase: 'phase1', status: 'passed', detail: 'Compatible!' },
      { id: 'oauth_auth', label: 'Phase 2', phase: 'phase2', status: 'passed', detail: 'Restored' },
      { id: 'mcp_connect', label: 'Phase 3a', phase: 'phase3', status: 'pending', detail: 'Pending' },
      { id: 'list_my_games', label: 'Phase 3b', phase: 'phase3', status: 'pending', detail: 'Pending' },
    ],
  });

  const merged = mergeDiagnosticState(current, staleDiagnostic);
  assert.equal(merged.mcpStatus, 'connected');
  assert.equal(merged.connectionStatus, 'connected');
  assert.equal(merged.inventoryLoaded, true);
  assert.equal(merged.games.length, 1);
  assert.equal(merged.checks.find((c) => c.id === 'compatibility')?.status, 'passed');
  assert.equal(merged.checks.find((c) => c.id === 'mcp_connect')?.status, 'passed');
});

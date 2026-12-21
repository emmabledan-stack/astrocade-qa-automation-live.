import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AutomationWorker,
  createDefaultAutomationDependencies,
  DEFAULT_WORKER_MAX_BATCH_SIZE,
  MAX_WORKER_BATCH_SIZE,
  OAuthExpiredError,
  resolveWorkerMaxBatchSize,
  getWorkerGeminiQuotaDeferralReason,
  resolveWorkerMaxRunMinutes,
  MAX_WORKER_RUN_MINUTES,
  WORKER_BRIDGE_RESOLVE_TIMEOUT_MS,
  type AutomationDependencies,
  type AutomationExecutionBridge,
} from './automationWorker';
import { LocalAtomicDurableStore } from './durableStore';
import { assertQaToolAllowed } from '../lib/mcpSafety';
import type { GameInventoryItem, GameQaReport, PulledGameDetails } from '../types/astrocade';

const SCHEDULER_SECRET = 'test-daily-qa-secret-value';

function createTempStoreDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'astrocade-stage4-test-'));
}

function makePassReport(game: GameInventoryItem): GameQaReport {
  return {
    gameId: game.id,
    title: game.title,
    isPrivateDraft: true,
    publishedStatus: game.publishedStatus,
    draftStatus: game.draftStatus,
    gameCategory: 'timing_arcade',
    executionMode: 'genuine_browser_bundle',
    realGameplayExecuted: true,
    loadingResult: 'loaded',
    controlsTested: ['pointer', 'keyboard'],
    featuresTested: [
      { id: 'load', name: 'Load', passed: true, status: 'passed', detail: 'OK', durationMs: 20 },
    ],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: [],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'PASS',
    testedAt: new Date().toISOString(),
    durationMs: 25,
  };
}

function makeFailReport(game: GameInventoryItem): GameQaReport {
  return {
    ...makePassReport(game),
    finalStatus: 'FAIL',
    pageErrors: ['ReferenceError: brokenFn is not defined'],
    bugsDiscovered: [
      {
        id: 'bug-1',
        severity: 'critical',
        category: 'runtime_error',
        message: 'Uncaught ReferenceError: brokenFn is not defined',
      },
    ],
  };
}

function buildMockDeps(params: {
  dir: string;
  bridge: AutomationExecutionBridge;
  runGameplayTest?: AutomationDependencies['runGameplayTest'];
  generateRepair?: AutomationDependencies['generateRepair'];
  persistedSaveTransform?: (filesMap: Record<string, string>) => Record<string, string>;
}): AutomationDependencies {
  const store = new LocalAtomicDurableStore({
    dir: params.dir,
    encryptionSecret: 'unit-test-aes-key-material',
    isTestDir: true,
  });

  const persistedDraftFiles = new Map<string, Record<string, string>>();
  const testBridge: AutomationExecutionBridge = {
    ...params.bridge,
    pullGameForQa: async (gameId) => {
      const pulled = await params.bridge.pullGameForQa(gameId);
      const persisted = persistedDraftFiles.get(gameId);
      return persisted ? { ...pulled, filesMap: { ...persisted } } : pulled;
    },
    saveDraftForQa: async (saveParams) => {
      await params.bridge.saveDraftForQa(saveParams);
      persistedDraftFiles.set(
        saveParams.game.id,
        params.persistedSaveTransform
          ? { ...params.persistedSaveTransform(saveParams.filesMap) }
          : { ...saveParams.filesMap }
      );
    },
  };

  return {
    store,
    resolveBridge: async () => testBridge,
    runGameplayTest:
      params.runGameplayTest ??
      (async ({ game }) => makePassReport(game)),
    generateRepair:
      params.generateRepair ??
      (async ({ filesMap }) => ({
        canSafelyRepair: true,
        method: 'deterministic',
        rootCause: 'Missing brokenFn stub',
        summary: 'Define brokenFn cleanly.',
        patchedFilesMap: {
          ...filesMap,
          'index.html': '<!doctype html><html><body>Fixed</body></html>',
        },
        patchedFileRecords: [
          { name: 'index.html', summary: 'Fixed', originalBytes: 40, patchedBytes: 45 },
        ],
      })),
    getLocalBaseUrl: () => 'http://127.0.0.1:3000',
    getSchedulerSecret: () => SCHEDULER_SECRET,
    isExternalSchedulerConfigured: () => false,
    maxTransientRetries: 3,
    retryBaseDelayMs: 5,
    lockTtlMs: 60_000,
  };
}

test('Worker filters unpublished private drafts strictly, preserves top-to-bottom order, enforces concurrency=1, and passes fresh syncTokens per game', async () => {
  const dir = createTempStoreDir();
  try {
    const inventory: GameInventoryItem[] = [
      {
        id: 'pub-original',
        title: '1 Published Game',
        publishedStatus: 'Published',
        draftStatus: 'No Draft',
        playCount: 100,
        isPrivateDraft: false,
      },
      {
        id: 'draft-first',
        title: '2 First Private Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      {
        id: 'pub-with-edits',
        title: '3 Published With Pending Edits',
        publishedStatus: 'Published',
        draftStatus: 'Has Draft',
        playCount: 50,
        isPrivateDraft: true,
        rawMetadata: { published: true, unpublished_edits: true },
      },
      {
        id: 'ambiguous-vis',
        title: '4 Missing Visibility',
        publishedStatus: 'Unknown',
        draftStatus: 'Unknown',
        playCount: 0,
      },
      {
        id: 'draft-second',
        title: '5 Second Broken Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
    ];

    const callOrder: string[] = [];
    const savedSyncTokens: Array<{ gameId: string; syncToken: string }> = [];
    let draftSecondRepaired = false;

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => inventory,
      pullGameForQa: async (gameId): Promise<PulledGameDetails> => {
        callOrder.push(`pull:${gameId}`);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: {
            'index.html': draftSecondRepaired ? '<html>Fixed</html>' : '<html>Initial</html>',
          },
          syncToken: `sync-for-${gameId}`,
        };
      },
      saveDraftForQa: async ({ game, syncToken }) => {
        callOrder.push(`save:${game.id}`);
        savedSyncTokens.push({ gameId: game.id, syncToken });
        if (game.id === 'draft-second') {
          draftSecondRepaired = true;
        }
      },
    };

    const deps = buildMockDeps({
      dir,
      bridge,
      runGameplayTest: async ({ game, labelPrefix }) => {
        if (game.id === 'draft-second' && labelPrefix !== 'AutoRetest') {
          return makeFailReport(game);
        }
        return makePassReport(game);
      },
    });

    const worker = new AutomationWorker(deps);
    const res = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-01T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(res.accepted, true);
    assert.equal(res.httpStatus, 202);
    assert.equal(res.state.totalPrivateDraftsDiscovered, 2);
    assert.equal(res.state.gamesTested, 2);
    assert.equal(res.state.confirmedFailures, 1);
    assert.equal(res.state.repairsAttempted, 1);
    assert.equal(res.state.repairsSaved, 1);
    assert.equal(res.state.successfulRetests, 1);
    assert.equal(res.state.gamesPassed, 2);
    assert.equal(res.state.workerStatus, 'idle');

    // Top-to-bottom order + ONLY private drafts touched
    assert.deepEqual(callOrder, [
      'pull:draft-first',
      'pull:draft-second',
      'save:draft-second',
      'pull:draft-second',
    ]);
    assert.deepEqual(savedSyncTokens, [
      { gameId: 'draft-second', syncToken: 'sync-for-draft-second' },
    ]);

    // Duplicate same-day trigger rejected cleanly (409)
    const dup = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-01T13:05:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(dup.accepted, false);
    assert.equal(dup.httpStatus, 409);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Startup recovery preserves a running worker when another process still owns the durable lease', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    await store.saveState({
      version: 1,
      workerStatus: 'running',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-02@05:00-Europe/London',
      activeRun: {
        runId: 'run-live-1',
        triggerSource: 'scheduler',
        slotKey: '2026-08-02@05:00-Europe/London',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
        totalGamesInInventory: 2,
        privateDraftsDiscovered: 2,
        gamesTested: 0,
        gamesPassed: 0,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Live run owned by another process',
      },
      lastRunReport: null,
      queue: [
        {
          gameId: 'g-live',
          title: 'Live Draft',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    await store.acquireLock('other-live-worker', 60_000);
    const worker = new AutomationWorker(buildMockDeps({
      dir,
      bridge: {
        ensureAuthenticatedAndListGames: async () => [],
        pullGameForQa: async () => { throw new Error('Must not run during startup recovery'); },
        saveDraftForQa: async () => { throw new Error('Must not save during startup recovery'); },
      },
    }));

    const recovered = await worker.recoverOnStartup();
    assert.equal(recovered.workerStatus, 'running');
    assert.equal(recovered.remainingQueueCount, 1);
    assert.equal(recovered.activeRun?.summary, 'Live run owned by another process');
    assert.equal(recovered.auditHistory.some((entry) => entry.action === 'worker_recovered'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Startup recovery reconciles a stale running run record when the worker is paused and lease-free', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    await store.saveState({
      version: 1,
      workerStatus: 'paused',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-12-20@12:00-Europe/London',
      activeRun: {
        runId: 'stale-paused-run',
        triggerSource: 'scheduler',
        slotKey: '2026-12-20@12:00-Europe/London',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
        totalGamesInInventory: 354,
        privateDraftsDiscovered: 354,
        gamesTested: 0,
        gamesPassed: 0,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Stale run metadata from a prior process',
      },
      lastRunReport: null,
      queue: [
        {
          gameId: 'queued-draft-1',
          title: 'Queued Draft 1',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    const worker = new AutomationWorker(buildMockDeps({
      dir,
      bridge: {
        ensureAuthenticatedAndListGames: async () => [],
        pullGameForQa: async () => { throw new Error('Startup reconciliation must not test games'); },
        saveDraftForQa: async () => { throw new Error('Startup reconciliation must not save drafts'); },
      },
    }));

    const recovered = await worker.recoverOnStartup();
    assert.equal(recovered.workerStatus, 'paused');
    assert.equal(recovered.activeRun?.status, 'paused');
    assert.match(recovered.activeRun?.summary ?? '', /Reconciled stale running run metadata/);
    assert.equal(recovered.remainingQueueCount, 1);
    assert.equal(recovered.auditHistory.some((entry) => entry.action === 'worker_recovered'), true);

    const persisted = await store.loadState();
    assert.equal(persisted.activeRun?.status, 'paused');
    assert.equal(persisted.queue[0]?.status, 'queued');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Crash/restart recovery restores orphaned running item to queued and resumes remaining queue without repeating completed items', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    await store.saveState({
      version: 1,
      workerStatus: 'running',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-02@05:00-Europe/London',
      activeRun: {
        runId: 'run-crashed-1',
        triggerSource: 'scheduler',
        slotKey: '2026-08-02@05:00-Europe/London',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
        totalGamesInInventory: 3,
        privateDraftsDiscovered: 3,
        gamesTested: 1,
        gamesPassed: 1,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'In progress',
      },
      lastRunReport: null,
      queue: [
        {
          gameId: 'g-already-done',
          title: 'Completed Earlier',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'passed',
          attempts: 1,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: true,
        },
        {
          gameId: 'g-interrupted',
          title: 'Interrupted Mid-Game',
          orderIndex: 2,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'running',
          attempts: 1,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
        {
          gameId: 'g-still-queued',
          title: 'Still Waiting',
          orderIndex: 3,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    const pulledIds: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [
        { id: 'g-already-done', title: 'Completed Earlier', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
        { id: 'g-interrupted', title: 'Interrupted Mid-Game', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
        { id: 'g-still-queued', title: 'Still Waiting', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      ],
      pullGameForQa: async (gameId) => {
        pulledIds.push(gameId);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const workerAfterRestart = new AutomationWorker(buildMockDeps({ dir, bridge }));
    const recoveredState = await workerAfterRestart.recoverOnStartup();
    assert.equal(recoveredState.workerStatus, 'paused');
    assert.equal(recoveredState.remainingQueueCount, 2);

    const resumed = await workerAfterRestart.resumeWorker({ waitForCompletion: true });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.state.workerStatus, 'idle');
    // Must NEVER repeat g-already-done!
    assert.deepEqual(pulledIds, ['g-interrupted', 'g-still-queued']);
    assert.equal(resumed.state.gamesTested, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Failed retest marks game NEEDS_REVIEW (never REPAIRED_RETEST_PASSED) and prevents repeated save_draft loops', async () => {
  const dir = createTempStoreDir();
  try {
    let saveCalls = 0;
    const draft: GameInventoryItem = {
      id: 'draft-stubborn',
      title: 'Stubborn Broken Draft',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    };

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [draft],
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: draft.title,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>Still Broken</html>' },
        syncToken: `fresh-${gameId}`,
      }),
      saveDraftForQa: async () => {
        saveCalls++;
      },
    };

    const worker = new AutomationWorker(
      buildMockDeps({
        dir,
        bridge,
        // Both initial test AND retest fail!
        runGameplayTest: async ({ game }) => makeFailReport(game),
      })
    );

    const res = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-03T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(saveCalls, 1);
    assert.equal(res.state.repairsAttempted, 1);
    assert.equal(res.state.repairsSaved, 1);
    assert.equal(res.state.successfulRetests, 0);
    assert.equal(res.state.needsReviewCount, 1);
    assert.equal(res.state.lastRunReport?.retestsSucceeded, 0);
    assert.equal(res.state.lastRunReport?.needsReviewCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('No-op and partial save_draft results are not counted as saved repairs', async () => {
  const scenarios = [
    {
      name: 'no-op save',
      persisted: { 'index.html': '<html>Still Broken</html>' },
    },
    {
      name: 'partial save',
      persisted: { 'index.html': '<html>Fixed</html>' },
    },
  ];

  for (const scenario of scenarios) {
    const dir = createTempStoreDir();
    try {
      const draft: GameInventoryItem = {
        id: `draft-${scenario.name.replace(/\s+/g, '-')}`,
        title: scenario.name,
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      };
      let saveCalls = 0;
      let gameplayCalls = 0;
      const bridge: AutomationExecutionBridge = {
        ensureAuthenticatedAndListGames: async () => [draft],
        pullGameForQa: async (gameId) => ({
          id: gameId,
          title: draft.title,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html', 'game.js'],
          filesPreview: [],
          filesMap: {
            'index.html': '<html>Still Broken</html>',
            'game.js': 'function start(){ throw new Error("broken"); }',
          },
          syncToken: `fresh-${gameId}`,
        }),
        saveDraftForQa: async () => {
          saveCalls += 1;
        },
      };
      const deps = buildMockDeps({
        dir,
        bridge,
        runGameplayTest: async ({ game }) => {
          gameplayCalls += 1;
          return makeFailReport(game);
        },
        persistedSaveTransform: () => scenario.persisted,
      });
      const worker = new AutomationWorker(deps);

      const result = await worker.triggerScheduledRun({
        providedSecret: SCHEDULER_SECRET,
        now: new Date('2026-08-04T13:00:00.000Z'),
        waitForCompletion: true,
      });

      assert.equal(saveCalls, 1, `${scenario.name}: one save attempt`);
      assert.equal(gameplayCalls, 1, `${scenario.name}: must not retest an unverified save`);
      assert.equal(result.state.repairsAttempted, 1);
      assert.equal(result.state.repairsSaved, 0, `${scenario.name}: must not count as saved`);
      assert.equal(result.state.successfulRetests, 0);
      assert.equal(result.state.needsReviewCount, 1);
      const persistedState = await deps.store.loadState();
      assert.equal(persistedState?.queue[0].status, 'needs_review');
      assert.equal(persistedState?.queue[0].repairSaved, false);
      assert.match(persistedState?.queue[0].lastError ?? '', /Persisted repair verification failed/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Chromium retest receives the exact re-pulled persisted file set, not the in-memory proposal', async () => {
  const dir = createTempStoreDir();
  try {
    const draft: GameInventoryItem = {
      id: 'draft-exact-retest',
      title: 'Exact Persisted Retest Draft',
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    };
    const proposedFiles = { 'index.html': '<html>Fixed proposal</html>' };
    const persistedFiles = {
      ...proposedFiles,
      'persisted-revision.txt': 'revision-from-post-save-pull',
    };
    const gameplaySnapshots: Array<Record<string, string>> = [];
    let gameplayCalls = 0;
    let saveCalls = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [draft],
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: draft.title,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>Broken original</html>' },
        syncToken: `fresh-${gameId}`,
      }),
      saveDraftForQa: async () => {
        saveCalls += 1;
      },
    };
    const worker = new AutomationWorker(buildMockDeps({
      dir,
      bridge,
      persistedSaveTransform: () => persistedFiles,
      runGameplayTest: async ({ game, filesMap }) => {
        gameplayCalls += 1;
        gameplaySnapshots.push({ ...filesMap });
        return gameplayCalls === 1 ? makeFailReport(game) : makePassReport(game);
      },
      generateRepair: async () => ({
        canSafelyRepair: true,
        method: 'deterministic',
        rootCause: 'Confirmed broken original markup.',
        summary: 'Replace broken markup with the repaired private-draft version.',
        patchedFilesMap: proposedFiles,
        patchedFileRecords: [
          { name: 'index.html', summary: 'Fixed markup', originalBytes: 28, patchedBytes: 29 },
        ],
      }),
    }));

    const result = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-05T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(saveCalls, 1);
    assert.equal(gameplayCalls, 2);
    assert.deepEqual(gameplaySnapshots[0], { 'index.html': '<html>Broken original</html>' });
    assert.deepEqual(gameplaySnapshots[1], persistedFiles);
    assert.equal(result.state.repairsSaved, 1);
    assert.equal(result.state.successfulRetests, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Transient network error retries with backoff, and expired OAuth pauses safely requesting reconnection & encrypted snapshot persists', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({
      dir,
      encryptionSecret: 'test-aes-256-key',
      isTestDir: true,
    });

    // Encrypted OAuth snapshot roundtrip
    await store.saveEncryptedOAuthCredentials({
      savedAt: new Date().toISOString(),
      redirectUri: 'https://example.com/auth/callback',
      tokens: { access_token: 'secret-access-token', token_type: 'bearer', refresh_token: 'secret-refresh' },
    });
    const rawDiskFile = fs.readFileSync(path.join(dir, 'oauth-credentials.enc.json'), 'utf8');
    assert.equal(rawDiskFile.includes('secret-access-token'), false);
    const decrypted = await store.loadEncryptedOAuthCredentials();
    assert.equal(decrypted?.tokens?.access_token, 'secret-access-token');

    // Transient retry then OAuth expiry on second draft
    let g1PullAttempts = 0;
    let authRestored = false;
    const drafts: GameInventoryItem[] = [
      { id: 'draft-flaky', title: 'Flaky Network Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-after-oauth', title: 'After OAuth', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        if (gameId === 'draft-flaky') {
          g1PullAttempts++;
          if (g1PullAttempts < 2) {
            throw new Error('HTTP 503 network timeout');
          }
        }
        if (gameId === 'draft-after-oauth' && !authRestored) {
          throw new OAuthExpiredError('401 Unauthorized: token expired');
        }
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const deps = buildMockDeps({ dir, bridge });
    const worker = new AutomationWorker({ ...deps, store });

    const run1 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-04T13:00:00.000Z'),
      waitForCompletion: true,
    });

    // Flaky game succeeded on retry 2; second game triggered clean OAuth pause
    assert.equal(g1PullAttempts, 2);
    assert.equal(run1.state.gamesPassed, 1);
    assert.equal(run1.state.workerStatus, 'paused');
    assert.equal(run1.state.oauthReconnectRequired, true);
    assert.equal(run1.state.remainingQueueCount, 1);

    // Reconnect OAuth and resume cleanly
    authRestored = true;
    await worker.notifyOAuthReconnected();
    const resumed = await worker.resumeWorker({ waitForCompletion: true });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.state.oauthReconnectRequired, false);
    assert.equal(resumed.state.workerStatus, 'idle');
    assert.equal(resumed.state.gamesPassed, 2);
    assert.equal(resumed.state.remainingQueueCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Concurrent worker lock prevents overlapping runs and permanent publishing block raises error', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const locked = await store.acquireLock('other-active-worker', 60_000);
    assert.equal(locked, true);

    const worker = new AutomationWorker({
      ...buildMockDeps({
        dir,
        bridge: {
          ensureAuthenticatedAndListGames: async () => [],
          pullGameForQa: async () => {
            throw new Error('Should not run');
          },
          saveDraftForQa: async () => undefined,
        },
      }),
      store,
    });

    const overlap = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-05T13:00:00.000Z'),
    });
    assert.equal(overlap.accepted, false);
    assert.equal(overlap.httpStatus, 409);

    assert.throws(
      () => assertQaToolAllowed('publish_game', { isPrivateDraftEligible: true, hasConfirmedBug: true }),
      /permanently forbidden/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PASS and REPAIRED_RETEST_PASSED drafts promote to READY_TO_PUBLISH while NEEDS_REVIEW / inconclusive drafts hold cleanly with publishing inactive', async () => {
  const dir = createTempStoreDir();
  try {
    const drafts: GameInventoryItem[] = [
      { id: 'draft-pass', title: 'Clean Pass Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-repaired', title: 'Repaired Retest Pass Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-inconclusive', title: 'Inconclusive Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-unsafe', title: 'Unsafe Repair Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: gameId,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>OK</html>' },
        syncToken: `tok-${gameId}`,
      }),
      saveDraftForQa: async () => undefined,
    };

    const deps = buildMockDeps({
      dir,
      bridge,
      runGameplayTest: async ({ game, labelPrefix }) => {
        if (game.id === 'draft-repaired' && labelPrefix !== 'AutoRetest') {
          return makeFailReport(game);
        }
        if (game.id === 'draft-inconclusive') {
          return {
            ...makePassReport(game),
            finalStatus: 'NEEDS_REVIEW',
            reviewReasons: ['No interactive start control responded reliably.'],
          };
        }
        if (game.id === 'draft-unsafe') {
          return makeFailReport(game);
        }
        return makePassReport(game);
      },
      generateRepair: async ({ game, filesMap }) => {
        if (game.id === 'draft-unsafe') {
          return {
            canSafelyRepair: false,
            method: 'none',
            rootCause: 'Ambiguous failure across third-party script',
            summary: 'Requires manual developer inspection.',
            patchedFilesMap: {},
            patchedFileRecords: [],
            reasonIfSkipped: 'Cannot safely auto-patch without introducing regression risk.',
          };
        }
        return {
          canSafelyRepair: true,
          method: 'deterministic',
          rootCause: 'Missing brokenFn',
          summary: 'Added defensive guard for brokenFn.',
          patchedFilesMap: { ...filesMap, 'index.html': '<html>Patched</html>' },
          patchedFileRecords: [{ name: 'index.html', summary: 'Guarded brokenFn', originalBytes: 16, patchedBytes: 20 }],
        };
      },
    });

    const worker = new AutomationWorker(deps);
    const res = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-06T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(res.state.publishingBlocked, true);
    assert.equal(res.state.separatePublishingActive, false);
    assert.equal(res.state.readyToPublishCount, 2);
    assert.deepEqual(
      res.state.readyToPublishQueue.map((item) => ({
        gameId: item.gameId,
        finalQaStatus: item.finalQaStatus,
        repaired: item.repaired,
        verifiedVisibility: item.verifiedVisibility,
      })),
      [
        { gameId: 'draft-pass', finalQaStatus: 'PASS', repaired: false, verifiedVisibility: 'private_draft' },
        { gameId: 'draft-repaired', finalQaStatus: 'REPAIRED_RETEST_PASSED', repaired: true, verifiedVisibility: 'private_draft' },
      ]
    );
    assert.equal(res.state.needsReviewCount, 2);
    assert.deepEqual(
      res.state.needsReviewItems.map((i) => i.gameId),
      ['draft-inconclusive', 'draft-unsafe']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cross-process controlSignal pause and maxRunMinutes time budget checkpoint cleanly without repeating finished games', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const drafts: GameInventoryItem[] = [
      { id: 'draft-1', title: 'Draft 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-2', title: 'Draft 2', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'draft-3', title: 'Draft 3', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const pulled: string[] = [];

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        // Simulate external dashboard operator clicking Pause after draft-1 begins!
        if (gameId === 'draft-1') {
          await store.setControlSignal('pause');
        }
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
    });

    const first = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-07T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(first.state.workerStatus, 'paused');
    assert.equal(first.state.gamesTested, 1);
    assert.equal(first.state.remainingQueueCount, 2);
    assert.deepEqual(pulled, ['draft-1']);

    // A same-day workflow retry must resume this paused queue, not reject the
    // already-claimed daily slot or repeat the completed first draft.
    const resumed = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-07T13:05:00.000Z'),
      forceSlot: true,
      waitForCompletion: true,
    });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.httpStatus, 202);
    assert.equal(resumed.state.workerStatus, 'idle');
    assert.equal(resumed.state.gamesTested, 3);
    assert.equal(resumed.state.readyToPublishCount, 3);
    assert.deepEqual(pulled, ['draft-1', 'draft-2', 'draft-3']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cancelled-run orphan with expired lease safely resumes the same daily slot without resetting queue', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const drafts: GameInventoryItem[] = [
      { id: 'orphan-1', title: 'Orphan 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'orphan-2', title: 'Orphan 2', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const pulled: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };
    const firstWorker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
      maxBatchSize: 1,
    });
    const first = await firstWorker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-13T05:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(first.state.workerStatus, 'paused');
    assert.equal(first.state.remainingQueueCount, 1);
    assert.deepEqual(pulled, ['orphan-1']);

    // Recreate the durable state left when the runner is killed after trigger acceptance:
    // completed work stays completed, but the run record still says running and has no live lease.
    const persisted = await store.loadState();
    persisted.workerStatus = 'running';
    if (persisted.activeRun) persisted.activeRun.status = 'running';
    await store.saveState(persisted);

    const resumeWorker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
      maxBatchSize: 10,
    });
    const resumed = await resumeWorker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-13T05:05:00.000Z'),
      forceSlot: true,
      waitForCompletion: true,
    });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.state.workerStatus, 'idle');
    assert.equal(resumed.state.maxBatchSize, 10);
    assert.equal(resumed.state.remainingQueueCount, 0);
    assert.deepEqual(pulled, ['orphan-1', 'orphan-2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WORKER_MAX_MINUTES_PER_RUN soft time-budget checkpoints queue as paused and resumes remaining items', async () => {
  const dir = createTempStoreDir();
  try {
    const drafts: GameInventoryItem[] = [
      { id: 'budget-1', title: 'Budget 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'budget-2', title: 'Budget 2', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const pulled: string[] = [];

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        // Spend ~35ms so a tiny maxRunMinutes (0.0005m = 30ms) triggers budget checkpoint after game 1
        await new Promise((resolve) => setTimeout(resolve, 35));
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      maxRunMinutes: 0.0004,
    });

    const run1 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-08T13:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(run1.state.workerStatus, 'paused');
    assert.equal(run1.state.gamesTested, 1);
    assert.equal(run1.state.remainingQueueCount, 1);
    assert.deepEqual(pulled, ['budget-1']);

    // Resume on a generous budget finishes budget-2 only
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const worker2 = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
      maxRunMinutes: 55,
    });
    const run2 = await worker2.resumeWorker({ waitForCompletion: true });
    assert.equal(run2.resumed, true);
    assert.equal(run2.state.workerStatus, 'idle');
    assert.equal(run2.state.gamesTested, 2);
    assert.deepEqual(pulled, ['budget-1', 'budget-2']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Subsequent scheduled run resumes paused unfinished queue in top-to-bottom order before starting a new inventory scan', async () => {
  const dir = createTempStoreDir();
  try {
    const drafts: GameInventoryItem[] = [
      { id: 'seq-1', title: 'Seq 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'seq-2', title: 'Seq 2', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'seq-3', title: 'Seq 3', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const pulled: string[] = [];

    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        // Pause externally after seq-1 starts so seq-2 & seq-3 remain queued
        if (gameId === 'seq-1' && pulled.length === 1) {
          await store.setControlSignal('pause');
        }
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
    });

    // Day 1 scheduled run processes seq-1, then pauses with seq-2 and seq-3 pending
    const day1 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-10T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(day1.accepted, true);
    assert.equal(day1.state.workerStatus, 'paused');
    assert.equal(day1.state.remainingQueueCount, 2);
    assert.deepEqual(pulled, ['seq-1']);
    const originalRunId = day1.state.activeRun?.runId;
    assert.ok(originalRunId);

    // Same-day duplicate trigger still blocked (409)
    const sameDayDup = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-10T13:30:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(sameDayDup.accepted, false);
    assert.equal(sameDayDup.httpStatus, 409);

    // Day 2 scheduled run MUST resume seq-2 then seq-3 without discarding queue or repeating seq-1
    const day2 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-11T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(day2.accepted, true);
    assert.equal(day2.state.workerStatus, 'idle');
    assert.equal(day2.state.gamesTested, 3);
    assert.equal(day2.state.remainingQueueCount, 0);
    assert.equal(day2.state.lastRunReport?.runId, originalRunId);
    assert.deepEqual(pulled, ['seq-1', 'seq-2', 'seq-3']);

    // Day 3 scheduled run starts a fresh full inventory scan after unfinished queue completed
    const day3 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-12T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(day3.accepted, true);
    assert.equal(day3.state.workerStatus, 'idle');
    assert.notEqual(day3.state.lastRunReport?.runId, originalRunId);
    assert.deepEqual(pulled, ['seq-1', 'seq-2', 'seq-3', 'seq-1', 'seq-2', 'seq-3']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Triggering scheduled run directly after crash without recoverOnStartup safely resumes unfinished queue in order', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    await store.saveState({
      version: 1,
      workerStatus: 'running', // simulates hard crash leaving running state & zero active lock
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-13@05:00-Europe/London',
      activeRun: {
        runId: 'crash-run-direct',
        triggerSource: 'scheduler',
        slotKey: '2026-08-13@05:00-Europe/London',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
        totalGamesInInventory: 3,
        privateDraftsDiscovered: 3,
        gamesTested: 1,
        gamesPassed: 1,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Crashed mid-run',
      },
      lastRunReport: null,
      queue: [
        {
          gameId: 'c-1',
          title: 'Completed 1',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'passed',
          attempts: 1,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: true,
        },
        {
          gameId: 'c-2',
          title: 'Interrupted 2',
          orderIndex: 2,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'running',
          attempts: 1,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: true,
        },
        {
          gameId: 'c-3',
          title: 'Queued 3',
          orderIndex: 3,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    const pulled: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [
        { id: 'c-1', title: 'Completed 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
        { id: 'c-2', title: 'Interrupted 2', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
        { id: 'c-3', title: 'Queued 3', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      ],
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
    });

    const nextDay = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-14T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(nextDay.accepted, true);
    assert.equal(nextDay.state.workerStatus, 'idle');
    assert.equal(nextDay.state.gamesTested, 3);
    assert.deepEqual(pulled, ['c-2', 'c-3']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Interrupted mid-repair item cannot be saved twice and pauses with ambiguous recovery report', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    await store.saveState({
      version: 1,
      workerStatus: 'running',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-15@05:00-Europe/London',
      activeRun: {
        runId: 'run-mid-repair',
        triggerSource: 'scheduler',
        slotKey: '2026-08-15@05:00-Europe/London',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'running',
        totalGamesInInventory: 2,
        privateDraftsDiscovered: 2,
        gamesTested: 1,
        gamesPassed: 0,
        confirmedFailures: 1,
        repairsAttempted: 1,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Interrupted during save_draft',
      },
      lastRunReport: null,
      queue: [
        {
          gameId: 'rep-1',
          title: 'Mid-Repair Draft',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'running',
          attempts: 1,
          repairAttempted: true,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: true,
        },
        {
          gameId: 'rep-2',
          title: 'Queued After Repair',
          orderIndex: 2,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    let saveCalls = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [
        { id: 'rep-1', title: 'Mid-Repair Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
        { id: 'rep-2', title: 'Queued After Repair', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      ],
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: gameId,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>OK</html>' },
        syncToken: `tok-${gameId}`,
      }),
      saveDraftForQa: async () => {
        saveCalls++;
      },
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
    });

    const recovered = await worker.recoverOnStartup();
    assert.equal(recovered.workerStatus, 'paused');
    assert.equal(recovered.needsReviewCount, 1);
    assert.equal(recovered.needsReviewItems[0]?.gameId, 'rep-1');
    assert.match(recovered.activeRun?.errorMessage ?? '', /Ambiguous recovery/);

    // Subsequent scheduled run must pause cleanly without discarding queue or calling saveDraftForQa again
    const nextTrigger = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-16T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(nextTrigger.accepted, false);
    assert.equal(nextTrigger.httpStatus, 409);
    assert.equal(saveCalls, 0);
    assert.equal(nextTrigger.state.workerStatus, 'paused');
    assert.equal(nextTrigger.state.remainingQueueCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ambiguous persisted queue/run state pauses cleanly without discarding queue items or modifying games', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    // Queue has unfinished items, but activeRun is unexpectedly null (ambiguous metadata)
    await store.saveState({
      version: 1,
      workerStatus: 'paused',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-17@05:00-Europe/London',
      activeRun: null,
      lastRunReport: null,
      queue: [
        {
          gameId: 'ambig-q-1',
          title: 'Orphaned Queue Item',
          orderIndex: 1,
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          visibility: 'private_draft',
          status: 'queued',
          attempts: 0,
          repairAttempted: false,
          repairSaved: false,
          retestPassed: null,
          syncTokenVerified: false,
        },
      ],
      auditHistory: [],
      updatedAt: new Date().toISOString(),
    });

    let listCalled = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => {
        listCalled++;
        return [];
      },
      pullGameForQa: async () => {
        throw new Error('Should not pull during ambiguous recovery');
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
    });

    const res = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-08-18T13:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(res.accepted, false);
    assert.equal(res.httpStatus, 409);
    assert.match(res.reason, /Ambiguous recovery/);
    assert.equal(res.state.workerStatus, 'paused');
    assert.equal(res.state.remainingQueueCount, 1);
    assert.equal(listCalled, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Explicit resume reindexes duplicate queue order values without losing items or repair state', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const now = new Date('2026-08-16T04:00:00.000Z'); // 05:00 Europe/London
    const ids = ['01MA0000000000000000000001', '01MZ0000000000000000000001', '01MB0000000000000000000001'];
    const games = ids.map((id) => ({
      id, title: id, publishedStatus: 'Unpublished', draftStatus: 'Has Draft',
      playCount: 0, isPrivateDraft: true,
    }));
    await store.saveState({
      version: 1,
      workerStatus: 'paused',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-16@05:00-Europe/London',
      activeRun: {
        runId: 'run-duplicate-order-index',
        triggerSource: 'scheduler',
        slotKey: '2026-08-16@05:00-Europe/London',
        startedAt: now.toISOString(),
        updatedAt: now.toISOString(),
        status: 'paused',
        totalGamesInInventory: 3,
        privateDraftsDiscovered: 3,
        gamesTested: 0,
        gamesPassed: 0,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Ambiguous recovery: invalid or duplicate orderIndex in persisted queue; paused for inspection.',
        errorMessage: 'Ambiguous recovery: invalid or duplicate orderIndex in persisted queue; paused for inspection.',
      },
      lastRunReport: null,
      queue: [
        { gameId: ids[0], title: ids[0], orderIndex: 1, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', visibility: 'private_draft', status: 'queued', attempts: 2, repairAttempted: false, repairSaved: false, retestPassed: null, syncTokenVerified: false },
        { gameId: ids[1], title: ids[1], orderIndex: 1, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', visibility: 'private_draft', status: 'queued', attempts: 1, repairAttempted: false, repairSaved: false, retestPassed: null, syncTokenVerified: false },
        { gameId: ids[2], title: ids[2], orderIndex: 2, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', visibility: 'private_draft', status: 'queued', attempts: 0, repairAttempted: false, repairSaved: false, retestPassed: null, syncTokenVerified: false },
      ],
      auditHistory: [],
      updatedAt: now.toISOString(),
    });

    const pulled: string[] = [];
    let saveCalls = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => games,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        return { id: gameId, title: gameId, retrievalStatus: 'retrieved', fileNames: ['index.html'], filesPreview: [], filesMap: { 'index.html': '<html>OK</html>' }, syncToken: `tok-${gameId}` };
      },
      saveDraftForQa: async () => { saveCalls++; },
    };
    const worker = new AutomationWorker({ ...buildMockDeps({ dir, bridge }), store });
    const withoutExplicitResume = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now,
      forceSlot: true,
      waitForCompletion: true,
    });
    assert.equal(withoutExplicitResume.accepted, false, 'queue metadata must not be changed without the explicit resume input');
    assert.equal(withoutExplicitResume.state.workerStatus, 'paused');
    assert.equal(pulled.length, 0);

    const result = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now,
      resumeStoppedQueue: true,
      forceSlot: true,
      waitForCompletion: true,
    });

    assert.equal(result.accepted, true);
    assert.equal(result.state.workerStatus, 'idle');
    assert.equal(result.state.gamesTested, 3);
    assert.equal(result.state.remainingQueueCount, 0);
    assert.deepEqual(pulled, [ids[1], ids[0], ids[2]], 'duplicate prior indices use stable ULID-descending tie-break order');
    const persistedState = await store.loadState();
    assert.deepEqual(persistedState.queue.map((item) => item.orderIndex), [1, 2, 3]);
    assert.deepEqual(
      Object.fromEntries(persistedState.queue.map((item) => [item.gameId, item.attempts])),
      { [ids[0]]: 3, [ids[1]]: 2, [ids[2]]: 1 },
      'existing attempt counts are preserved and only incremented for the items processed'
    );
    assert.ok(result.state.auditHistory.some((entry) => entry.action === 'queue_order_reindexed'));
    assert.equal(saveCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('New inventory plus retained review backlog always receives unique sequential queue indices', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const now = new Date('2026-08-17T04:00:00.000Z'); // next 05:00 Europe/London slot
    const reviewItem = {
      gameId: 'retained-review-game',
      title: 'Retained Review Game',
      orderIndex: 1,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      visibility: 'private_draft',
      status: 'needs_review' as const,
      attempts: 4,
      repairAttempted: true,
      repairAttempts: 2,
      repairSaved: false,
      retestPassed: false,
      retestStatus: 'NEEDS_REVIEW' as const,
      syncTokenVerified: true,
      publishReadinessStatus: 'needs_review' as const,
      lastError: 'Previous repair requires manual review.',
    };
    await store.saveState({
      version: 1,
      workerStatus: 'idle',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-16@05:00-Europe/London',
      activeRun: null,
      lastRunReport: null,
      queue: [reviewItem],
      auditHistory: [],
      updatedAt: now.toISOString(),
    });
    const inventory = [
      { id: 'new-private-draft', title: 'New Private Draft', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: reviewItem.gameId, title: reviewItem.title, publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const pulled: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => inventory,
      pullGameForQa: async (gameId) => {
        pulled.push(gameId);
        return { id: gameId, title: gameId, retrievalStatus: 'retrieved', fileNames: ['index.html'], filesPreview: [], filesMap: { 'index.html': '<html>OK</html>' }, syncToken: `tok-${gameId}` };
      },
      saveDraftForQa: async () => { throw new Error('A passing draft should not be saved.'); },
    };
    const worker = new AutomationWorker({ ...buildMockDeps({ dir, bridge }), store });
    const result = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now,
      waitForCompletion: true,
    });
    const persistedState = await store.loadState();
    assert.equal(result.accepted, true);
    assert.equal(result.state.gamesTested, 1);
    assert.deepEqual(pulled, ['new-private-draft'], 'retained review item must not be re-queued as fresh work');
    assert.deepEqual(persistedState.queue.map((item) => item.orderIndex), [1, 2]);
    assert.deepEqual(persistedState.queue.map((item) => item.gameId), ['new-private-draft', 'retained-review-game']);
    const retained = persistedState.queue.find((item) => item.gameId === reviewItem.gameId);
    assert.equal(retained?.status, 'needs_review');
    assert.equal(retained?.attempts, 4);
    assert.equal(retained?.repairAttempted, true);
    assert.equal(retained?.repairSaved, false);
    assert.equal(retained?.retestPassed, false);
    assert.equal(retained?.lastError, reviewItem.lastError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Explicit queue-order recovery still refuses duplicate game IDs', async () => {
  const dir = createTempStoreDir();
  try {
    const store = new LocalAtomicDurableStore({ dir, encryptionSecret: 'unit-test-aes-key-material', isTestDir: true });
    const now = new Date('2026-08-16T04:00:00.000Z');
    const queueItem = {
      gameId: 'duplicate-game',
      title: 'Duplicate Game',
      orderIndex: 1,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      visibility: 'private_draft',
      status: 'queued' as const,
      attempts: 0,
      repairAttempted: false,
      repairSaved: false,
      retestPassed: null,
      syncTokenVerified: false,
    };
    await store.saveState({
      version: 1,
      workerStatus: 'paused',
      oauthReconnectRequired: false,
      lastScheduledSlotKey: '2026-08-16@05:00-Europe/London',
      activeRun: {
        runId: 'run-duplicate-game-id',
        triggerSource: 'scheduler',
        slotKey: '2026-08-16@05:00-Europe/London',
        startedAt: now.toISOString(),
        updatedAt: now.toISOString(),
        status: 'paused',
        totalGamesInInventory: 2,
        privateDraftsDiscovered: 2,
        gamesTested: 0,
        gamesPassed: 0,
        confirmedFailures: 0,
        repairsAttempted: 0,
        repairsSaved: 0,
        retestsSucceeded: 0,
        needsReviewCount: 0,
        oauthReconnectRequired: false,
        summary: 'Ambiguous recovery: invalid or duplicate orderIndex in persisted queue; paused for inspection.',
        errorMessage: 'Ambiguous recovery: invalid or duplicate orderIndex in persisted queue; paused for inspection.',
      },
      lastRunReport: null,
      queue: [{ ...queueItem }, { ...queueItem }],
      auditHistory: [],
      updatedAt: now.toISOString(),
    });
    let pullCalls = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [],
      pullGameForQa: async () => { pullCalls++; throw new Error('Must not pull duplicate game IDs.'); },
      saveDraftForQa: async () => { throw new Error('Must not save duplicate game IDs.'); },
    };
    const worker = new AutomationWorker({ ...buildMockDeps({ dir, bridge }), store });
    const result = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now,
      resumeStoppedQueue: true,
      forceSlot: true,
      waitForCompletion: true,
    });
    assert.equal(result.accepted, false);
    assert.equal(result.httpStatus, 409);
    assert.match(result.reason, /duplicate or missing gameId/i);
    assert.equal(result.state.workerStatus, 'paused');
    assert.equal(result.state.remainingQueueCount, 2);
    assert.equal(pullCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Controlled batch limits bound processing per run, checkpoint cleanly as paused, and process all drafts across successive runs without duplicates', async () => {
  const dir = createTempStoreDir();
  try {
    assert.equal(resolveWorkerMaxBatchSize(undefined), DEFAULT_WORKER_MAX_BATCH_SIZE);
    assert.equal(resolveWorkerMaxBatchSize(0), DEFAULT_WORKER_MAX_BATCH_SIZE);
    assert.equal(resolveWorkerMaxBatchSize(-5), DEFAULT_WORKER_MAX_BATCH_SIZE);
    assert.equal(resolveWorkerMaxBatchSize(999), 25);
    assert.equal(resolveWorkerMaxBatchSize(25), 25);
    assert.equal(MAX_WORKER_BATCH_SIZE, 25);
    assert.equal(resolveWorkerMaxBatchSize(3), 3);
    assert.equal(resolveWorkerMaxRunMinutes(undefined), 55);
    assert.equal(resolveWorkerMaxRunMinutes(60), 60);
    assert.equal(resolveWorkerMaxRunMinutes(999), MAX_WORKER_RUN_MINUTES);
    assert.equal(WORKER_BRIDGE_RESOLVE_TIMEOUT_MS, 75_000);
    assert.ok(WORKER_BRIDGE_RESOLVE_TIMEOUT_MS > 30_000 + 30_000, 'worker bridge deadline must exceed the maximum sequential MCP connect and discovery deadlines');

    const drafts: GameInventoryItem[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `batch-draft-${idx + 1}`,
      title: `Batch Draft ${idx + 1}`,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    }));

    const pulledOrder: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulledOrder.push(gameId);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      maxBatchSize: 2,
    });

    // Day 1: Batch #1 processes items 1-2, pauses cleanly with 3 remaining
    const batch1 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-01T04:00:00.000Z'), // 05:00 BST
      waitForCompletion: true,
    });
    assert.equal(batch1.accepted, true);
    assert.equal(batch1.state.workerStatus, 'paused');
    assert.equal(batch1.state.maxBatchSize, 2);
    assert.equal(batch1.state.gamesTested, 2);
    assert.equal(batch1.state.gamesPassed, 2);
    assert.equal(batch1.state.remainingQueueCount, 3);
    assert.equal(batch1.state.lastBatch?.batchNumber, 1);
    assert.equal(batch1.state.lastBatch?.processedInBatch, 2);
    assert.equal(batch1.state.lastBatch?.stopReason, 'batch_limit_reached');
    assert.deepEqual(pulledOrder, ['batch-draft-1', 'batch-draft-2']);

    // Same-day duplicate scheduled trigger without forceSlot is rejected cleanly (409)
    const sameDayDup = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-01T04:10:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(sameDayDup.accepted, false);
    assert.equal(sameDayDup.httpStatus, 409);

    // Day 2: Batch #2 processes items 3-4, pauses cleanly with 1 remaining
    const batch2 = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-02T04:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(batch2.accepted, true);
    assert.equal(batch2.state.workerStatus, 'paused');
    assert.equal(batch2.state.gamesTested, 4);
    assert.equal(batch2.state.remainingQueueCount, 1);
    assert.equal(batch2.state.lastBatch?.batchNumber, 2);
    assert.equal(batch2.state.lastBatch?.processedInBatch, 2);
    assert.equal(batch2.state.lastBatch?.stopReason, 'batch_limit_reached');
    assert.deepEqual(pulledOrder, [
      'batch-draft-1',
      'batch-draft-2',
      'batch-draft-3',
      'batch-draft-4',
    ]);

    // Manual resumeWorker also strictly honors maxBatchSize (processes item 5 and completes)
    const batch3 = await worker.resumeWorker({ waitForCompletion: true });
    assert.equal(batch3.resumed, true);
    assert.equal(batch3.state.workerStatus, 'idle');
    assert.equal(batch3.state.gamesTested, 5);
    assert.equal(batch3.state.gamesPassed, 5);
    assert.equal(batch3.state.remainingQueueCount, 0);
    assert.equal(batch3.state.readyToPublishCount, 5);
    assert.equal(batch3.state.lastRunReport?.status, 'completed');
    assert.equal(batch3.state.lastBatch?.stopReason, 'completed');
    assert.equal(batch3.state.publishingBlocked, true);
    assert.equal(batch3.state.separatePublishingActive, false);
    assert.deepEqual(pulledOrder, [
      'batch-draft-1',
      'batch-draft-2',
      'batch-draft-3',
      'batch-draft-4',
      'batch-draft-5',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Worker completes a full 25-private-draft batch when the 25-game limit is configured', async () => {
  const dir = createTempStoreDir();
  try {
    const drafts: GameInventoryItem[] = Array.from({ length: 25 }, (_, index) => ({
      id: `twenty-five-draft-${index + 1}`,
      title: `Twenty-Five Draft ${index + 1}`,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      playCount: 0,
      isPrivateDraft: true,
    }));
    const pulledOrder: string[] = [];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => {
        pulledOrder.push(gameId);
        return {
          id: gameId,
          title: gameId,
          retrievalStatus: 'retrieved',
          fileNames: ['index.html'],
          filesPreview: [],
          filesMap: { 'index.html': '<html>OK</html>' },
          syncToken: `tok-${gameId}`,
        };
      },
      saveDraftForQa: async () => undefined,
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      maxBatchSize: 25,
      maxRunMinutes: 55,
      maxRepairsPerBatch: 25,
    });
    const result = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-19T05:00:00.000Z'),
      waitForCompletion: true,
    });

    assert.equal(result.accepted, true);
    assert.equal(result.state.workerStatus, 'idle');
    assert.equal(result.state.maxBatchSize, 25);
    assert.equal(result.state.gamesTested, 25);
    assert.equal(result.state.gamesPassed, 25);
    assert.equal(result.state.remainingQueueCount, 0);
    assert.equal(result.state.lastBatch?.processedInBatch, 25);
    assert.equal(result.state.publishingBlocked, true);
    assert.equal(result.state.separatePublishingActive, false);
    assert.equal(pulledOrder.length, 25);
    assert.equal(new Set(pulledOrder).size, 25);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Pre-repair & pre-save visibility checks protect games published mid-run, and lease loss before save_draft aborts mutation', async () => {
  const dir = createTempStoreDir();
  try {
    let listCount = 0;
    let saveCalls = 0;
    const store = new LocalAtomicDurableStore({
      dir,
      encryptionSecret: 'unit-test-aes-key-material',
      isTestDir: true,
    });

    const drafts: GameInventoryItem[] = [
      {
        id: 'day1-draft',
        title: 'Day 1 Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      {
        id: 'becomes-published-midrun',
        title: 'Published Mid-Run',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
      {
        id: 'lease-lost-before-save',
        title: 'Lease Lost Draft',
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        playCount: 0,
        isPrivateDraft: true,
      },
    ];

    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => {
        listCount++;
        if (listCount === 1) {
          return drafts;
        }
        // Day 2: second draft was published externally before Batch 2 ran!
        return [
          drafts[0],
          {
            id: 'becomes-published-midrun',
            title: 'Published Mid-Run',
            publishedStatus: 'Published',
            draftStatus: 'Has Draft',
            playCount: 12,
            isPrivateDraft: false,
            rawMetadata: { published: true, unpublished_edits: true },
          },
          drafts[2],
        ];
      },
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: gameId,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>Broken</html>' },
        syncToken: `tok-${gameId}`,
      }),
      saveDraftForQa: async () => {
        saveCalls++;
      },
    };

    // Day 1: process day1-draft cleanly with maxBatchSize=1
    const batch1Worker = new AutomationWorker({
      ...buildMockDeps({ dir, bridge }),
      store,
      maxBatchSize: 1,
    });
    const batch1Res = await batch1Worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-02T04:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(batch1Res.state.workerStatus, 'paused');
    assert.equal(batch1Res.state.remainingQueueCount, 2);

    // Day 2: skips becomes-published-midrun (now Published), then loses lock right before save_draft on lease-lost-before-save
    const batch2Worker = new AutomationWorker({
      ...buildMockDeps({
        dir,
        bridge,
        runGameplayTest: async ({ game }) => makeFailReport(game),
        generateRepair: async ({ filesMap }) => {
          // Simulate lock stolen during slow AI analysis before save_draft
          await store.releaseLock((await store.getLockHolder()) ?? '');
          await store.acquireLock('competing-worker', 60_000);
          return {
            canSafelyRepair: true,
            method: 'deterministic',
            rootCause: 'Broken function',
            summary: 'Fix',
            patchedFilesMap: { ...filesMap, 'index.html': '<html>Fixed</html>' },
            patchedFileRecords: [],
          };
        },
      }),
      store,
      maxBatchSize: 10,
    });

    const res = await batch2Worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-03T04:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(saveCalls, 0);
    assert.equal(res.state.gamesSkipped, 1);
    assert.equal(res.state.lockHolderId, 'competing-worker');

    // Once competing worker releases the lock, startup recovery safely finalizes the interrupted mid-repair item as NEEDS_REVIEW without calling save_draft
    await store.releaseLock('competing-worker');
    const recoveredAfterLeaseLoss = await batch2Worker.recoverOnStartup();
    assert.equal(recoveredAfterLeaseLoss.workerStatus, 'paused');
    assert.equal(recoveredAfterLeaseLoss.needsReviewItems[0]?.gameId, 'lease-lost-before-save');
    assert.equal(saveCalls, 0);

    // Also confirm a fresh run when list_my_games returns Published (even with unpublished_edits) skips without pull or save
    const dir2 = createTempStoreDir();
    try {
      let pulledPublished = 0;
      let savedPublished = 0;
      const workerPub = new AutomationWorker(
        buildMockDeps({
          dir: dir2,
          bridge: {
            ensureAuthenticatedAndListGames: async () => [
              {
                id: 'pub-edits',
                title: 'Published Original With Edits',
                publishedStatus: 'Published',
                draftStatus: 'Has Draft',
                playCount: 99,
                isPrivateDraft: true,
                rawMetadata: { published: true, unpublished_edits: true },
              },
              {
                id: 'priv-ok',
                title: 'Private OK',
                publishedStatus: 'Unpublished',
                draftStatus: 'Has Draft',
                playCount: 0,
                isPrivateDraft: true,
              },
            ],
            pullGameForQa: async (gameId) => {
              if (gameId === 'pub-edits') pulledPublished++;
              return {
                id: gameId,
                title: gameId,
                retrievalStatus: 'retrieved',
                fileNames: ['index.html'],
                filesPreview: [],
                filesMap: { 'index.html': '<html>OK</html>' },
                syncToken: `tok-${gameId}`,
              };
            },
            saveDraftForQa: async () => {
              savedPublished++;
            },
          },
        })
      );
      const resPub = await workerPub.triggerScheduledRun({
        providedSecret: SCHEDULER_SECRET,
        now: new Date('2026-09-04T04:00:00.000Z'),
        waitForCompletion: true,
      });
      assert.equal(pulledPublished, 0);
      assert.equal(savedPublished, 0);
      assert.equal(resPub.state.totalPrivateDraftsDiscovered, 1);
      assert.equal(resPub.state.gamesPassed, 1);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Repair safety rejects speculative unexecuted gameplay failures, enforces per-batch repair limit, and records original+repaired evidence', async () => {
  const dir = createTempStoreDir();
  try {
    const drafts: GameInventoryItem[] = [
      { id: 'speculative-fail', title: 'Speculative Fail', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'real-fix-1', title: 'Real Fix 1', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'real-fix-2-limit', title: 'Real Fix 2 Limit', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'after-limit-queued', title: 'After Limit Queued', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];

    let saveCalls = 0;
    let repairGenCalls = 0;
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => drafts,
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: gameId,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<html>Initial</html>' },
        syncToken: `tok-${gameId}`,
      }),
      saveDraftForQa: async () => {
        saveCalls++;
      },
    };

    const worker = new AutomationWorker({
      ...buildMockDeps({
        dir,
        bridge,
        runGameplayTest: async ({ game, labelPrefix }) => {
          if (game.id === 'speculative-fail') {
            return {
              ...makeFailReport(game),
              executionMode: 'failed_to_launch',
              realGameplayExecuted: false,
            };
          }
          if (labelPrefix === 'AutoRetest') {
            return makePassReport(game);
          }
          return makeFailReport(game);
        },
        generateRepair: async ({ filesMap }) => {
          repairGenCalls++;
          return {
            canSafelyRepair: true,
            method: 'ai_assisted',
            providerUsed: 'openrouter',
            rootCause: 'Missing brokenFn',
            summary: 'Patched brokenFn.',
            patchedFilesMap: { ...filesMap, 'index.html': '<html>Patched</html>' },
            patchedFileRecords: [{ name: 'index.html', summary: 'Patched brokenFn', originalBytes: 20, patchedBytes: 20 }],
          };
        },
      }),
      maxBatchSize: 10,
      maxRepairsPerBatch: 1,
    });

    const res = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-09-05T04:00:00.000Z'),
      waitForCompletion: true,
    });

    // Game 1 skipped repair because failed_to_launch / !realGameplayExecuted -> NEEDS_REVIEW
    // Game 2 repaired + saved + retested -> READY_TO_PUBLISH (hits maxRepairsPerBatch=1)
    // Game 3 hit per-batch repair limit -> NEEDS_REVIEW & pauses cleanly, leaving Game 4 queued!
    assert.equal(repairGenCalls, 1);
    assert.equal(saveCalls, 1);
    assert.equal(res.state.workerStatus, 'paused');
    assert.equal(res.state.lastBatch?.stopReason, 'repair_limit_reached');
    assert.equal(res.state.remainingQueueCount, 1);
    assert.equal(res.state.readyToPublishCount, 1);
    assert.equal(res.state.readyToPublishQueue[0]?.gameId, 'real-fix-1');
    assert.equal(res.state.readyToPublishQueue[0]?.finalQaStatus, 'REPAIRED_RETEST_PASSED');
    assert.equal(res.state.readyToPublishQueue[0]?.qaReportSummary?.repairRecord?.savedToAstrocade, true);
    assert.equal(res.state.readyToPublishQueue[0]?.qaReportSummary?.repairRecord?.provider, 'openrouter');
    assert.equal(res.state.readyToPublishQueue[0]?.qaReportSummary?.retestReport?.passed, true);
    assert.equal(res.state.readyToPublishQueue[0]?.qaReportSummary?.bugsDiscovered.length, 1);
    assert.deepEqual(
      res.state.needsReviewItems.map((i) => i.gameId),
      ['speculative-fail', 'real-fix-2-limit']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GitHub Actions workflow enforces identical controlled-batch rules without resumePausedQueue override or publishing', () => {
  const workflowPath = path.resolve(process.cwd(), '.github/workflows/daily-astrocade-qa.yml');
  const yml = fs.readFileSync(workflowPath, 'utf8');
  assert.equal(yml.includes('resumePausedQueue'), false);
  assert.equal(yml.includes('publish_game'), false);
  assert.equal(/^\s*schedule:/m.test(yml), false, 'Daily cron schedule must remain disabled while queue is held');
  assert.match(
    yml,
    /AUTOMATION_SCHEDULER_ENABLED:\s*\$\{\{\s*github\.event_name\s*==\s*'workflow_dispatch'\s*&&\s*inputs\.resume_stopped_queue\s*&&\s*'true'\s*\|\|\s*'false'\s*\}\}/,
    'Only an explicitly clicked workflow_dispatch may enable this one-run worker process'
  );
  assert.match(yml, /AUTOMATION_MANUAL_STOP_OVERRIDE:\s*\$\{\{\s*github\.event_name\s*==\s*'workflow_dispatch'\s*&&\s*inputs\.resume_stopped_queue\s*&&\s*'true'\s*\|\|\s*'false'\s*\}\}/);
  assert.match(yml, /resume_stopped_queue:\s*\n\s*description:/);
  assert.match(yml, /--data '\{"resumeStoppedQueue": true\}'/);
  assert.match(yml, /EXTERNAL_SCHEDULER_CONFIGURED:\s*'false'/);
  assert.match(yml, /WORKER_MAX_BATCH_SIZE:\s*'25'/);
  assert.match(yml, /x\.automation\?\.maxBatchSize===25/);
  assert.match(yml, /Worker lease is still active/);
  assert.match(yml, /for attempt in \$\(seq 1 15\)/);
  assert.match(yml, /WORKER_MAX_MINUTES_PER_RUN:\s*'55'/);
  assert.match(yml, /timeout-minutes:\s*65/);
  assert.match(yml, /DEADLINE=\$\(\(SECONDS \+ 3300\)\)/);
  assert.match(yml, /--data '\{"resumeStoppedQueue": true\}'/);
  assert.match(yml, /TZ=Europe\/London date \+%H/);
  assert.match(yml, /batch_limit_reached/);
});

test('Stopped or scheduler-held queue rejects automatic restarts while preserving completed and queued items', async () => {
  const dir = createTempStoreDir();
  const prevEnabled = process.env.AUTOMATION_SCHEDULER_ENABLED;
  const prevExternal = process.env.EXTERNAL_SCHEDULER_CONFIGURED;
  try {
    delete process.env.AUTOMATION_SCHEDULER_ENABLED;
    process.env.EXTERNAL_SCHEDULER_CONFIGURED = 'true';

    const store = new LocalAtomicDurableStore({
      dir,
      encryptionSecret: 'unit-test-aes-key-material',
      isTestDir: true,
    });
    const defaultDeps = createDefaultAutomationDependencies(store);
    assert.equal(defaultDeps.isSchedulerDisabled?.(), true);
    assert.equal(defaultDeps.isExternalSchedulerConfigured(), false);

    // Seed a stopped queue with 1 passed and 2 remaining queued drafts
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => [
        {
          id: 'held-1',
          title: 'Held Draft 1',
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          playCount: 0,
          isPrivateDraft: true,
          rawMetadata: { published: false, visibility: 'private', has_draft: true },
        },
        {
          id: 'held-2',
          title: 'Held Draft 2',
          publishedStatus: 'Unpublished',
          draftStatus: 'Has Draft',
          playCount: 0,
          isPrivateDraft: true,
          rawMetadata: { published: false, visibility: 'private', has_draft: true },
        },
      ],
      pullGameForQa: async (id) => ({
        id,
        title: id,
        publishedStatus: 'Unpublished',
        draftStatus: 'Has Draft',
        visibility: 'private',
        syncToken: `tok-${id}`,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html', 'game.js'],
        filesPreview: [],
        filesMap: { 'index.html': '<!doctype html>', 'game.js': 'window.ok=true;' },
      }),
      saveDraftForQa: async () => {
        throw new Error('save_draft should not run');
      },
    };

    const worker = new AutomationWorker({
      store,
      resolveBridge: async () => bridge,
      runGameplayTest: async ({ game }) => makePassReport(game),
      generateRepair: async () => {
        throw new Error('No repairs expected');
      },
      getLocalBaseUrl: () => 'http://127.0.0.1:3000',
      getSchedulerSecret: () => SCHEDULER_SECRET,
      isExternalSchedulerConfigured: () => true,
      maxBatchSize: 1,
      retryBaseDelayMs: 0,
    });

    const first = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-10T05:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(first.accepted, true);
    assert.equal(first.state.remainingQueueCount, 1);

    // Stop explicitly and confirm next-day scheduled trigger is blocked with all data preserved
    const stopped = await worker.stopWorker();
    assert.equal(stopped.workerStatus, 'stopped');
    assert.equal(stopped.lockHolderId, null);

    const nextDayBlocked = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-11T05:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(nextDayBlocked.accepted, false);
    assert.equal(nextDayBlocked.httpStatus, 409);
    assert.equal(nextDayBlocked.state.workerStatus, 'stopped');
    assert.equal(nextDayBlocked.state.lockHolderId, null);
    assert.equal(nextDayBlocked.state.gamesPassed, 1);
    assert.equal(nextDayBlocked.state.remainingQueueCount, 1);
    assert.equal(nextDayBlocked.state.publishingBlocked, true);
    assert.equal(nextDayBlocked.state.separatePublishingActive, false);

    // Even a worker using default config (AUTOMATION_SCHEDULER_ENABLED !== 'true') blocks triggers
    const envHeldWorker = new AutomationWorker({
      ...defaultDeps,
      resolveBridge: async () => bridge,
      runGameplayTest: async ({ game }) => makePassReport(game),
      getSchedulerSecret: () => SCHEDULER_SECRET,
    });
    const envBlocked = await envHeldWorker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-12T05:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(envBlocked.accepted, false);
    assert.equal(envBlocked.httpStatus, 409);
    assert.equal(envBlocked.state.schedule.externalSchedulerConfigured, false);
    assert.equal(envBlocked.state.remainingQueueCount, 1);

    // A one-off workflow_dispatch may bypass only the environment scheduler flag.
    // It must never override a persisted operator stop-hold.
    const manualDispatchWorker = new AutomationWorker({
      ...defaultDeps,
      isSchedulerDisabled: () => false,
      resolveBridge: async () => bridge,
      runGameplayTest: async ({ game }) => makePassReport(game),
      getSchedulerSecret: () => SCHEDULER_SECRET,
    });
    const manualStillHeld = await manualDispatchWorker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-12T06:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(manualStillHeld.accepted, false);
    assert.equal(manualStillHeld.httpStatus, 409);
    assert.match(manualStillHeld.reason, /explicitly stopped by operator/i);
    assert.equal(manualStillHeld.state.workerStatus, 'stopped');
    assert.equal(manualStillHeld.state.remainingQueueCount, 1);
    assert.equal(manualStillHeld.state.publishingBlocked, true);

    // An explicit manual workflow confirmation can resume the preserved queue,
    // but only when the server process has the one-run override enabled.
    const manualApprovedWorker = new AutomationWorker({
      ...defaultDeps,
      isSchedulerDisabled: () => false,
      isManualStopOverrideEnabled: () => true,
      resolveBridge: async () => bridge,
      runGameplayTest: async ({ game }) => makePassReport(game),
      getSchedulerSecret: () => SCHEDULER_SECRET,
    });
    const manuallyResumed = await manualApprovedWorker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      forceSlot: true,
      resumeStoppedQueue: true,
      now: new Date('2026-12-10T06:00:00.000Z'),
      waitForCompletion: true,
    });
    assert.equal(manuallyResumed.accepted, true);
    assert.equal(manuallyResumed.state.workerStatus, 'idle');
    assert.equal(manuallyResumed.state.gamesPassed, 2);
    assert.equal(manuallyResumed.state.remainingQueueCount, 0);
    assert.equal(manuallyResumed.state.publishingBlocked, true);
    assert.equal(manuallyResumed.state.separatePublishingActive, false);
  } finally {
    if (prevEnabled === undefined) delete process.env.AUTOMATION_SCHEDULER_ENABLED;
    else process.env.AUTOMATION_SCHEDULER_ENABLED = prevEnabled;
    if (prevExternal === undefined) delete process.env.EXTERNAL_SCHEDULER_CONFIGURED;
    else process.env.EXTERNAL_SCHEDULER_CONFIGURED = prevExternal;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('Dashboard polling during an active worker preserves the in-memory run object and checkpoint counters', async () => {
  const dir = createTempStoreDir();
  let releaseGameplay!: () => void;
  let signalGameplayStarted!: () => void;
  const gameplayGate = new Promise<void>((resolve) => { releaseGameplay = resolve; });
  const gameplayStarted = new Promise<void>((resolve) => { signalGameplayStarted = resolve; });
  try {
    const inventory: GameInventoryItem[] = [
      { id: 'poll-first', title: 'Poll First', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
      { id: 'poll-second', title: 'Poll Second', publishedStatus: 'Unpublished', draftStatus: 'Has Draft', playCount: 0, isPrivateDraft: true },
    ];
    const bridge: AutomationExecutionBridge = {
      ensureAuthenticatedAndListGames: async () => inventory,
      pullGameForQa: async (gameId) => ({
        id: gameId,
        title: gameId,
        retrievalStatus: 'retrieved',
        fileNames: ['index.html'],
        filesPreview: [],
        filesMap: { 'index.html': '<!doctype html><html><body>OK</body></html>' },
        syncToken: `sync-${gameId}`,
      }),
      saveDraftForQa: async () => { throw new Error('No repair expected for passing drafts'); },
    };
    const worker = new AutomationWorker({
      ...buildMockDeps({
        dir,
        bridge,
        runGameplayTest: async ({ game }) => {
          if (game.id === 'poll-first') {
            signalGameplayStarted();
            await gameplayGate;
          }
          return makePassReport(game);
        },
      }),
      maxBatchSize: 1,
    });

    const trigger = await worker.triggerScheduledRun({
      providedSecret: SCHEDULER_SECRET,
      now: new Date('2026-12-13T05:00:00.000Z'),
      waitForCompletion: false,
    });
    assert.equal(trigger.accepted, true);
    await gameplayStarted;

    // This is the same read path used by /api/automation/status while the worker runs.
    const live = await worker.getDashboardState();
    assert.equal(live.workerStatus, 'running');
    assert.equal(live.maxBatchSize, 1);
    assert.equal(live.currentGame?.id, 'poll-first');

    releaseGameplay();
    let checkpoint = await worker.getDashboardState();
    for (let attempt = 0; attempt < 100 && checkpoint.workerStatus === 'running'; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      checkpoint = await worker.getDashboardState();
    }

    assert.equal(checkpoint.workerStatus, 'paused');
    assert.equal(checkpoint.remainingQueueCount, 1);
    assert.equal(checkpoint.activeRun?.gamesTested, 1);
    assert.equal(checkpoint.activeRun?.maxBatchSize, 1);
    assert.equal(checkpoint.activeRun?.lastBatch?.processedInBatch, 1);
    assert.equal(checkpoint.publishingBlocked, true);
    assert.equal(checkpoint.separatePublishingActive, false);
  } finally {
    releaseGameplay?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('worker defers further Gemini diagnosis after explicit quota exhaustion and preserves exact reason', () => {
  const reason = 'Gemini quota/rate-limit reached; stopped safely without saving.';
  assert.equal(getWorkerGeminiQuotaDeferralReason({
    canSafelyRepair: false,
    method: 'none',
    rootCause: 'Gemini repair service unavailable (project_quota_exhausted).',
    summary: 'RESOURCE_EXHAUSTED: project quota exceeded.',
    patchedFilesMap: {},
    patchedFileRecords: [],
    reasonIfSkipped: reason,
  }), reason);
  assert.equal(getWorkerGeminiQuotaDeferralReason({
    canSafelyRepair: false,
    method: 'none',
    rootCause: 'No source defect found.',
    summary: 'Review required.',
    patchedFilesMap: {},
    patchedFileRecords: [],
  }), null);
});

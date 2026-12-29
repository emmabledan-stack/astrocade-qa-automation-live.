import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  ApiResponseError,
  createStructuredApiError,
  parseApiJsonResponse,
} from '../lib/apiJson.ts';
import {
  assertQaToolAllowed,
  assertReadOnlyTool,
  PERMANENTLY_BLOCKED_TOOLS,
  sanitizeDiagnosticText,
} from '../lib/mcpSafety.ts';
import type { GameInventoryItem, GameQaReport } from '../types/astrocade.ts';
import { createAiBrainService, hasConfiguredSecondaryAiProvider } from './aiBrainService.ts';
import { apiJsonErrorHandler, apiNotFoundHandler } from './apiMiddleware.ts';
import { generateTargetedPrivateDraftRepair } from './repairService.ts';

test('secondary provider detection recognizes numbered Groq and OrcaRouter account keys', () => {
  assert.equal(hasConfiguredSecondaryAiProvider({ GROQ_API_KEY2: 'configured' }), true);
  assert.equal(hasConfiguredSecondaryAiProvider({ ORCAROUTER_API_KEY3: 'configured' }), true);
  assert.equal(hasConfiguredSecondaryAiProvider({ THETA_ENABLE_FALLBACK: 'true', THETA_API_KEY: 'configured', THETA_MODEL: 'glm_5_3_flash' }), true);
  assert.equal(hasConfiguredSecondaryAiProvider({ THETA_ENABLE_FALLBACK: 'false', THETA_API_KEY: 'configured', THETA_MODEL: 'glm_5_3_flash' }), false);
  assert.equal(hasConfiguredSecondaryAiProvider({ GROQ_API_KEY1: '  ', ORCAROUTER_API_KEY2: '' }), false);
});

const MOCK_DISCOVERED_MODELS = [
  {
    name: 'models/gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    supportedActions: ['generateContent', 'countTokens'],
    thinking: true,
  },
  {
    name: 'models/gemini-3.1-flash-lite',
    displayName: 'Gemini 3.1 Flash Lite',
    supportedActions: ['generateContent', 'countTokens'],
  },
  {
    name: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    supportedActions: ['generateContent', 'countTokens'],
  },
];

function makeDraftGame(overrides: Partial<GameInventoryItem> = {}): GameInventoryItem {
  return {
    id: 'draft-001',
    title: 'Sample Private Draft',
    publishedStatus: 'private',
    draftStatus: 'Has Draft',
    playCount: 0,
    updatedAt: '2026-11-22T00:00:00Z',
    isPrivateDraft: true,
    rawMetadata: {
      visibility: 'private',
      published: false,
      is_published: false,
    },
    ...overrides,
  };
}

function makePublishedGame(overrides: Partial<GameInventoryItem> = {}): GameInventoryItem {
  return {
    id: 'pub-001',
    title: 'Published Hit Game',
    publishedStatus: 'public',
    draftStatus: 'No Draft',
    playCount: 150,
    updatedAt: '2026-11-22T00:00:00Z',
    isPrivateDraft: false,
    rawMetadata: {
      visibility: 'public',
      published: true,
      is_published: true,
    },
    ...overrides,
  };
}

function makeQaReport(overrides: Partial<GameQaReport> = {}): GameQaReport {
  return {
    gameId: 'draft-001',
    title: 'Sample Private Draft',
    isPrivateDraft: true,
    publishedStatus: 'private',
    draftStatus: 'Has Draft',
    gameCategory: 'timing_arcade',
    executionMode: 'genuine_browser_bundle',
    realGameplayExecuted: true,
    loadingResult: 'loaded',
    controlsTested: ['Space', 'ArrowLeft', 'ArrowRight'],
    featuresTested: [
      {
        id: 'step-hud-1',
        name: 'HUD layout check',
        passed: false,
        detail: 'LIVES overlaps LEVEL on 390x844.',
        durationMs: 120,
      },
    ],
    screenshots: [],
    consoleErrors: [],
    pageErrors: [],
    networkErrors: [],
    bugsDiscovered: [
      {
        id: 'bug-hud-1',
        severity: 'major',
        category: 'feature_failure',
        message: 'LIVES label overlaps LEVEL HUD label on mobile viewport.',
        evidence: 'Bounding boxes intersect at y=18..34',
      },
    ],
    repairRecord: null,
    retestReport: null,
    finalStatus: 'FAIL',
    testedAt: '2026-11-22T01:00:00Z',
    durationMs: 2400,
    ...overrides,
  };
}

test('1. API Reliability: successful JSON responses parse cleanly', async () => {
  const res = new Response(JSON.stringify({ ok: true, status: 'idle' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
  const parsed = await parseApiJsonResponse<{ ok: boolean; status: string }>(
    res,
    '/api/ai/brain/status'
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 'idle');
});

test('2a. API Reliability: HTML returned unexpectedly from API endpoint is detected with clear error', async () => {
  const htmlRes = new Response('<!doctype html><html><body>SPA Fallback</body></html>', {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });

  await assert.rejects(
    () => parseApiJsonResponse(htmlRes, '/api/ai/brain/status'),
    (err: unknown) => {
      assert.ok(err instanceof ApiResponseError);
      assert.equal(err.isHtmlResponse, true);
      assert.equal(err.errorCode, 'HTML_INSTEAD_OF_JSON');
      assert.match(err.message, /HTML page instead of JSON/i);
      assert.doesNotMatch(err.message, /Unexpected token/i);
      return true;
    }
  );
});

test('2b. API Reliability: Express /api catch-all and error handler return structured sanitized JSON', async () => {
  const app = express();
  app.use(express.json());
  app.get('/api/ok', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/api/boom', () => {
    const err = new Error('Boom with AIzaSyDummySecretKey1234567890 and postgres://user:pass@host/db');
    err.stack = 'Error: Boom\n    at secretHandler (/app/applet/server.ts:42:9)';
    throw err;
  });
  app.use('/api', apiNotFoundHandler);
  app.use(apiJsonErrorHandler);

  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;

    const missingResp = await fetch(`${base}/api/nonexistent/route`);
    assert.equal(missingResp.status, 404);
    assert.match(missingResp.headers.get('content-type') || '', /application\/json/i);
    const missingJson = await missingResp.json();
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.errorCode, 'API_ROUTE_NOT_FOUND');

    const badJsonResp = await fetch(`${base}/api/ok`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    });
    assert.equal(badJsonResp.status, 400);
    const badJsonPayload = await badJsonResp.json();
    assert.equal(badJsonPayload.ok, false);
    assert.equal(badJsonPayload.errorCode, 'INVALID_REQUEST_JSON');

    const boomResp = await fetch(`${base}/api/boom`);
    assert.equal(boomResp.status, 500);
    const boomText = await boomResp.text();
    const boomJson = JSON.parse(boomText);
    assert.equal(boomJson.ok, false);
    assert.doesNotMatch(boomText, /AIzaSyDummySecretKey/);
    assert.doesNotMatch(boomText, /user:pass@host/);
    assert.doesNotMatch(boomText, /\/app\/applet\/server\.ts/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const structured = createStructuredApiError({
    status: 502,
    errorCode: 'TEST_ERR',
    message: 'Failed at /app/applet/src/server/aiBrainService.ts\n    at foo (/app/applet/bar.ts:1:1)',
  });
  assert.equal(structured.ok, false);
  assert.doesNotMatch(structured.error, /\/app\/applet/);
});

test('3. Missing or invalid Gemini API credentials keep AI in error state (never online/active)', async () => {
  const missingKeyBrain = createAiBrainService({
    getApiKey: () => undefined,
    persistToDisk: false,
  });

  const initState = missingKeyBrain.getState();
  assert.equal(initState.status, 'error');
  assert.equal(initState.geminiHealth.configured, false);
  assert.equal(initState.geminiHealth.connectionStatus, 'unconfigured');
  assert.equal(initState.geminiHealth.discoveryStatus, 'unconfigured');

  const verifyMissing = await missingKeyBrain.verifyGeminiConnection();
  assert.equal(verifyMissing.connectionStatus, 'unconfigured');
  assert.equal(missingKeyBrain.getState().status, 'error');

  const evalMissing = await missingKeyBrain.evaluateGameEvidence({
    game: makeDraftGame(),
    report: makeQaReport(),
  });
  assert.equal(evalMissing.analysisSucceeded, false);
  assert.equal(missingKeyBrain.getState().status, 'error');

  // Invalid credential (401/403 API_KEY_INVALID) during discovery / invocation
  const invalidKeyBrain = createAiBrainService({
    getApiKey: () => 'AIzaSyFakeInvalidKey1234567890',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => {
      const err: any = new Error('API_KEY_INVALID for key AIzaSyFakeInvalidKey1234567890');
      err.status = 401;
      throw err;
    },
  });

  const verifyInvalid = await invalidKeyBrain.verifyGeminiConnection();
  assert.equal(verifyInvalid.connectionStatus, 'error');
  assert.equal(invalidKeyBrain.getState().status, 'error');
  assert.doesNotMatch(invalidKeyBrain.getState().latestError || '', /AIzaSyFakeInvalidKey/);
});

test('4. Universal model discovery & automatic failover switches to next compatible model cleanly', async () => {
  const modelsCalled: string[] = [];
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [], wait: async () => undefined },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async ({ model }) => {
      modelsCalled.push(model);
      if (model === 'gemini-4-hydrogen') {
        const err: any = new Error('503 Service Unavailable');
        err.status = 503;
        throw err;
      }
      return { text: 'OK' };
    },
  });

  const health = await brain.verifyGeminiConnection({ checkFallbackAvailability: true });
  assert.deepEqual(modelsCalled, ['gemini-4-hydrogen', 'gemini-2.5-flash']);
  assert.equal(health.discoveryStatus, 'ready');
  assert.equal(health.discoveredModelsCount, 3);
  assert.equal(health.connectionStatus, 'degraded_fallback');
  assert.equal(health.primaryModel, 'gemini-4-hydrogen');
  assert.equal(health.fallbackModel, 'gemini-2.5-flash');
  assert.equal(health.primaryModelStatus, 'failed');
  assert.equal(health.fallbackModelStatus, 'available');
  assert.equal(health.activeModel, 'gemini-2.5-flash');
  assert.equal(health.selectedModel, 'gemini-2.5-flash');
  assert.equal(health.automaticRecoveryActive, true);
  assert.ok(health.lastSuccessfulRequestAt);
  assert.equal(brain.getState().status, 'online');
});

test('5. Complete Gemini unavailability / quota exhaustion enters safe degraded state and resumes when model recovers', async () => {
  let serviceDown = true;
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [], wait: async () => undefined },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async ({ model }) => {
      if (serviceDown) {
        const err: any = new Error(`429 RESOURCE_EXHAUSTED quota limit for ${model}`);
        err.status = 429;
        throw err;
      }
      return { text: 'OK' };
    },
  });

  const failedEval = await brain.evaluateGameEvidence({
    game: makeDraftGame(),
    report: makeQaReport(),
  });

  assert.equal(failedEval.analysisSucceeded, false);
  const degraded = brain.getState();
  assert.equal(degraded.status, 'error');
  assert.equal(degraded.geminiHealth.connectionStatus, 'quota_limited');
  assert.ok(degraded.geminiHealth.quotaError);
  assert.equal(degraded.geminiHealth.activeModel, null);
  assert.equal(degraded.lastSuccessfulAnalysisAt, null);

  // Now simulate Gemini quota/model availability recovering: verify resumes ONLINE state cleanly
  serviceDown = false;
  const recovered = await brain.verifyGeminiConnection({ forceDiscovery: true });
  assert.equal(recovered.connectionStatus, 'connected');
  assert.equal(recovered.activeModel, 'gemini-4-hydrogen');
  assert.equal(recovered.quotaError, null);
  assert.equal(brain.getState().status, 'online');
});

test('5b. 404 model_not_found triggers discovery refresh and switches to newly listed compatible model', async () => {
  let listCount = 0;
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => {
      listCount += 1;
      if (listCount === 1) {
        return [{ name: 'models/gemini-4-hydrogen', supportedActions: ['generateContent'] }];
      }
      return [{ name: 'models/gemini-2.5-flash', supportedActions: ['generateContent'] }];
    },
    invokeModel: async ({ model }) => {
      if (model === 'gemini-4-hydrogen') {
        const err: any = new Error('404 NOT_FOUND: model removed');
        err.status = 404;
        throw err;
      }
      return { text: 'OK' };
    },
  });

  const health = await brain.verifyGeminiConnection();
  assert.equal(listCount, 2);
  assert.equal(health.connectionStatus, 'degraded_fallback');
  assert.equal(health.activeModel, 'gemini-2.5-flash');
  assert.equal(health.automaticRecoveryActive, true);
});

test('6. Missing QA evidence prevents unnecessary AI repair and returns insufficient evidence', async () => {
  let modelInvoked = false;
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => {
      modelInvoked = true;
      return { text: '{}' };
    },
  });

  const emptyReport = makeQaReport({
    bugsDiscovered: [],
    pageErrors: [],
    consoleErrors: [],
    networkErrors: [],
    screenshots: [],
    finalStatus: 'PASS',
  });

  const result = await brain.evaluateGameEvidence({
    game: makeDraftGame(),
    report: emptyReport,
  });

  assert.equal(modelInvoked, false);
  assert.equal(result.evidenceSufficient, false);
  assert.equal(result.isGenuineBug, false);
  assert.equal(result.recommendedAction, 'ignore');
});

test('7. Harmless warnings vs genuine bugs are cleanly distinguished and duplicate concurrent analysis calls deduplicate', async () => {
  let invokeCount = 0;
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => {
      invokeCount += 1;
      return {
        text: JSON.stringify({
          isGenuineBug: false,
          evidenceSufficient: true,
          harmlessWarnings: ['favicon.ico 404', 'Non-blocking audio autoplay notice'],
          diagnosis: 'Only harmless browser warnings observed; gameplay passes.',
          recommendedAction: 'ignore',
          explanation: 'No actionable gameplay or HUD defect.',
        }),
      };
    },
  });

  const warningOnlyReport = makeQaReport({
    finalStatus: 'NEEDS_REVIEW',
    bugsDiscovered: [],
    consoleErrors: ['Failed to load resource: favicon.ico 404'],
  });

  const [eval1, eval2] = await Promise.all([
    brain.evaluateGameEvidence({ game: makeDraftGame(), report: warningOnlyReport }),
    brain.evaluateGameEvidence({ game: makeDraftGame(), report: warningOnlyReport }),
  ]);

  assert.equal(invokeCount, 1);
  assert.equal(eval1.analysisSucceeded, true);
  assert.equal(eval2.analysisSucceeded, true);
  assert.equal(eval1.isGenuineBug, false);
  assert.equal(eval1.recommendedAction, 'ignore');
  assert.equal(brain.getState().harmlessWarningsIgnored, 2);
  assert.ok(brain.getState().lastSuccessfulAnalysisAt);
  assert.ok(brain.getState().geminiHealth.lastSuccessfulRequestAt);

  const genuineBrain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => ({
      text: JSON.stringify({
        isGenuineBug: true,
        evidenceSufficient: true,
        harmlessWarnings: [],
        diagnosis: 'HUD LIVES and LEVEL overlap in mobile viewport.',
        recommendedAction: 'repair',
        explanation: 'Confirmed HUD collision in private draft.',
      }),
    }),
  });

  const bugEval = await genuineBrain.evaluateGameEvidence({
    game: makeDraftGame(),
    report: makeQaReport(),
  });
  assert.equal(bugEval.isGenuineBug, true);
  assert.equal(bugEval.recommendedAction, 'repair');
  assert.equal(genuineBrain.getState().bugsIdentified, 1);
  assert.equal(genuineBrain.getState().status, 'online');
});

test('8. Duplicate repair prevention blocks repeated repair attempts on already-repaired draft', async () => {
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => ({
      text: JSON.stringify({
        isGenuineBug: true,
        evidenceSufficient: true,
        harmlessWarnings: [],
        diagnosis: 'Confirmed bug',
        recommendedAction: 'repair',
        explanation: 'Model suggested repair.',
      }),
    }),
  });

  const draft = makeDraftGame({ id: 'draft-dup-1' });
  const firstGate = brain.beginRepair(draft);
  assert.equal(firstGate.allowed, true);
  assert.equal(brain.getState().status, 'repairing');

  brain.recordRepairAttempt(draft.id, draft.title, true, 'Fixed HUD spacing', {
    retestPassed: true,
  });
  assert.equal(brain.hasAlreadyRepaired(draft.id), true);

  const secondGate = brain.beginRepair(draft);
  assert.equal(secondGate.allowed, false);
  assert.match(secondGate.reason || '', /Duplicate repair prevented/i);

  const secondEval = await brain.evaluateGameEvidence({
    game: draft,
    report: makeQaReport({ gameId: draft.id }),
  });
  assert.equal(secondEval.recommendedAction, 'review');
  assert.match(secondEval.diagnosis, /Duplicate repair prevented/i);
});

test('9. Published-game repair rejection across AI Brain and repairService', async () => {
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
    retryOptions: { retryDelaysMs: [] },
    listModels: async () => MOCK_DISCOVERED_MODELS,
    invokeModel: async () => ({
      text: JSON.stringify({
        isGenuineBug: true,
        evidenceSufficient: true,
        harmlessWarnings: [],
        diagnosis: 'Layout bug found',
        recommendedAction: 'repair',
        explanation: 'Model tried to suggest repair.',
      }),
    }),
  });

  const published = makePublishedGame();
  const publishedWithDraftEdits = makePublishedGame({
    id: 'pub-002',
    publishedStatus: 'Published',
    draftStatus: 'Has Draft',
    isPrivateDraft: true,
    rawMetadata: { visibility: 'public', published: true, unpublished_edits: true },
  });

  for (const game of [published, publishedWithDraftEdits]) {
    const evalRes = await brain.evaluateGameEvidence({
      game,
      report: makeQaReport({ gameId: game.id, isPrivateDraft: false }),
    });
    assert.equal(evalRes.recommendedAction, 'review');
    assert.match(evalRes.diagnosis, /Published\/non-draft game repair rejected/i);

    const gate = brain.beginRepair(game);
    assert.equal(gate.allowed, false);

    const proposal = await generateTargetedPrivateDraftRepair({
      game,
      filesMap: { 'index.html': '<html></html>' },
      bugs: makeQaReport().bugsDiscovered,
      consoleErrors: [],
      pageErrors: [],
    });
    assert.equal(proposal.canSafelyRepair, false);
  }
});

test('10. Private-draft eligibility checks select strictly first verified private draft', () => {
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
  });

  const inventory: GameInventoryItem[] = [
    makePublishedGame({ id: 'g1', title: 'Published 1' }),
    makeDraftGame({
      id: 'g2-ambiguous',
      title: 'Ambiguous Game',
      publishedStatus: 'Unknown',
      rawMetadata: {},
    }),
    makeDraftGame({ id: 'g3-eligible', title: 'First Valid Draft' }),
    makeDraftGame({ id: 'g4-second', title: 'Second Valid Draft' }),
  ];

  const candidate = brain.selectControlledCandidate(inventory);
  assert.ok(candidate);
  assert.equal(candidate.gameId, 'g3-eligible');
  assert.equal(candidate.eligible, true);
});

test('11. Failed repairs and unsuccessful retests never report success or add to repairedGameIds', () => {
  const brain = createAiBrainService({
    getApiKey: () => 'test-key-present',
    persistToDisk: false,
  });

  const draft = makeDraftGame({ id: 'draft-fail-retest' });
  assert.equal(brain.beginRepair(draft).allowed, true);

  brain.recordRepairAttempt(
    draft.id,
    draft.title,
    true,
    'Saved draft but retest still detected HUD overlap',
    { retestPassed: false }
  );

  const state = brain.getState();
  assert.equal(state.repairsAttempted, 1);
  assert.equal(state.successfulRepairs, 0);
  assert.equal(state.failedRepairs, 1);
  assert.equal(state.repairedGameIds.includes(draft.id), false);
  assert.equal(state.gamesAwaitingInvestigation.includes(draft.id), true);
});

test('12. Safety verification: all 8 prohibited MCP tools remain permanently blocked', () => {
  const expectedBlocked = [
    'publish_game',
    'create_game',
    'remix_game',
    'restore_version',
    'set_thumbnail',
    'delete_game',
    'update_game',
    'upload_asset',
  ];

  assert.equal(PERMANENTLY_BLOCKED_TOOLS.size, 8);
  for (const tool of expectedBlocked) {
    assert.ok(PERMANENTLY_BLOCKED_TOOLS.has(tool));
    assert.throws(() => assertReadOnlyTool(tool));
    assert.throws(() =>
      assertQaToolAllowed(tool, { isPrivateDraftEligible: true, hasConfirmedBug: true })
    );
  }

  const sanitized = sanitizeDiagnosticText(
    'Failed GEMINI_API_KEY=AIzaSySecret12345\n    at internal (/app/applet/server.ts:99:1)'
  );
  assert.doesNotMatch(sanitized, /AIzaSySecret12345/);
  assert.doesNotMatch(sanitized, /\/app\/applet/);
});


test('OrcaRouter-only credentials are recognised as a configured secondary AI fallback', () => {
  const previous = {
    groq: process.env.GROQ_API_KEY,
    thetaEnabled: process.env.THETA_ENABLE_FALLBACK,
    thetaKey: process.env.THETA_API_KEY,
    thetaModel: process.env.THETA_MODEL,
    orcarouter: process.env.ORCAROUTER_API_KEY,
  };
  delete process.env.GROQ_API_KEY;
  process.env.THETA_ENABLE_FALLBACK = 'false';
  delete process.env.THETA_API_KEY;
  delete process.env.THETA_MODEL;
  process.env.ORCAROUTER_API_KEY = 'test-orcarouter-key';
  try {
    const brain = createAiBrainService({
      getApiKey: () => undefined,
      persistToDisk: false,
    });
    const state = brain.getState();
    assert.equal(state.geminiHealth.configured, false);
    assert.equal(state.geminiHealth.connectionStatus, 'unverified');
    assert.equal(state.status, 'idle');
    assert.match(state.geminiHealth.lastError || '', /secondary AI fallback is configured/i);
  } finally {
    if (previous.groq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previous.groq;
    if (previous.thetaEnabled === undefined) delete process.env.THETA_ENABLE_FALLBACK;
    else process.env.THETA_ENABLE_FALLBACK = previous.thetaEnabled;
    if (previous.thetaKey === undefined) delete process.env.THETA_API_KEY;
    else process.env.THETA_API_KEY = previous.thetaKey;
    if (previous.thetaModel === undefined) delete process.env.THETA_MODEL;
    else process.env.THETA_MODEL = previous.thetaModel;
    if (previous.orcarouter === undefined) delete process.env.ORCAROUTER_API_KEY;
    else process.env.ORCAROUTER_API_KEY = previous.orcarouter;
  }
});

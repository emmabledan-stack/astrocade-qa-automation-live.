import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RawGeminiModelEntry } from './geminiDiscovery.ts';
import { createAiBrainService } from './aiBrainService.ts';
import {
  type AiBrainChatGroundingData,
  buildAiBrainChatGroundingContext,
  createAiBrainChatService,
  MAX_CHAT_MESSAGE_LENGTH,
  validateChatMessageInput,
} from './aiBrainChat.ts';
import { LocalAtomicDurableStore } from './durableStore.ts';
import { NeonPostgresDurableStore, type PostgresQueryExecutor } from './neonStore.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockModels(): RawGeminiModelEntry[] {
  return [
    {
      name: 'models/gemini-3.6-flash',
      displayName: 'Gemini 3.6 Flash',
      supportedGenerationMethods: ['generateContent'],
    },
    {
      name: 'models/gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      supportedGenerationMethods: ['generateContent'],
    },
  ];
}

function makeSampleGroundingData(options?: { emptyInventory?: boolean }): AiBrainChatGroundingData {
  const empty = Boolean(options?.emptyInventory);
  return {
    connectionStatus: empty ? 'disconnected' : 'connected',
    oauthStatus: empty ? 'unauthenticated' : 'authenticated',
    mcpStatus: empty ? 'disconnected' : 'connected',
    inventoryLoaded: !empty,
    games: empty
      ? []
      : [
          {
            id: '01M7YG66S3X8GG0ARPPVRGTFGM',
            title: 'Badminton Shuttle Rally',
            publishedStatus: 'unpublished',
            draftStatus: 'private_draft',
            playCount: 4,
            updatedAt: '2026-11-20T10:00:00.000Z',
            isPrivateDraft: true,
          },
          {
            id: '01PUB123456',
            title: 'Public Galaxy Runner',
            publishedStatus: 'published',
            draftStatus: 'published',
            playCount: 120,
            updatedAt: '2026-11-19T08:00:00.000Z',
            isPrivateDraft: false,
          },
        ],
    qaSummary: {
      totalDiscovered: empty ? 0 : 2,
      tested: empty ? 0 : 1,
      passed: 0,
      failed: empty ? 0 : 1,
      repaired: 0,
      needsReview: 0,
      awaiting: empty ? 0 : 1,
    },
    qaReports: empty
      ? {}
      : {
          '01M7YG66S3X8GG0ARPPVRGTFGM': {
            gameId: '01M7YG66S3X8GG0ARPPVRGTFGM',
            title: 'Badminton Shuttle Rally',
            isPrivateDraft: true,
            publishedStatus: 'unpublished',
            draftStatus: 'private_draft',
            gameCategory: 'timing_arcade' as const,
            executionMode: 'genuine_browser_hosted' as const,
            realGameplayExecuted: true,
            loadingResult: 'loaded' as const,
            controlsTested: ['ArrowLeft', 'ArrowRight'],
            featuresTested: [],
            screenshots: [],
            consoleErrors: [],
            pageErrors: [],
            networkErrors: [],
            bugsDiscovered: [
              {
                id: 'bug-hud-1',
                severity: 'major' as const,
                category: 'feature_failure' as const,
                message: 'LIVES and LEVEL HUD labels overlap at 390px mobile width.',
                evidence: 'hudOverlapPx=14',
              },
            ],
            repairRecord: {
              attempted: true,
              eligiblePrivateDraft: true,
              applied: true,
              savedToAstrocade: true,
              method: 'deterministic' as const,
              summary: 'Adjusted HUD flex wrap spacing to eliminate LIVES/LEVEL overlap.',
              patchedFiles: [],
              timestamp: '2026-11-20T11:00:00.000Z',
            },
            retestReport: {
              ran: true,
              passed: true,
              summary: 'Desktop 1280x720 and Mobile 390x844 verified clean.',
              testedAt: '2026-11-20T11:05:00.000Z',
            },
            finalStatus: 'REPAIRED_RETEST_PASSED' as const,
            testedAt: '2026-11-20T10:55:00.000Z',
            durationMs: 4200,
          },
        },
    repairAudit: {
      stats: {
        received: empty ? 0 : 1,
        rejected: 0,
        awaitingVerification: 0,
        confirmedBugs: empty ? 0 : 1,
        repairsInProgress: 0,
        saved: empty ? 0 : 1,
        retestedPassed: empty ? 0 : 1,
        retestedFailed: 0,
        needsReview: 0,
      },
      records: empty
        ? []
        : [
            {
              reportId: 'rep-001',
              gameId: '01M7YG66S3X8GG0ARPPVRGTFGM',
              gameTitle: 'Badminton Shuttle Rally',
              visibility: 'private_draft' as const,
              qaStatus: 'REPAIRED_RETEST_PASSED',
              receivedAt: '2026-11-20T11:00:00.000Z',
              status: 'retested_passed' as const,
              eligibilityPassed: true,
              updatedAt: '2026-11-20T11:05:00.000Z',
            },
          ],
    },
    automation: null,
    systemHealth: {
      backendHealth: {
        status: 'healthy' as const,
        storageBackend: 'postgres_neon',
        detail: 'Express API operational.',
      },
      geminiHealth: {
        configured: true,
        connectionStatus: 'connected' as const,
        discoveryStatus: 'ready' as const,
        discoveredModelsCount: 2,
        discoveredModels: [],
        selectedModel: 'gemini-3.6-flash',
        primaryModel: 'gemini-3.6-flash',
        fallbackModel: 'gemini-2.5-flash',
        fallbackModels: ['gemini-2.5-flash'],
        primaryModelStatus: 'available' as const,
        fallbackModelStatus: 'available' as const,
        activeModel: 'gemini-3.6-flash',
        automaticRecoveryActive: false,
        lastCheckedAt: null,
        lastDiscoveryAt: null,
        lastSuccessfulRequestAt: null,
        lastError: null,
        quotaError: null,
      },
      qaEngineHealth: {
        status: 'healthy' as const,
        browserConnected: true,
        reportsCount: empty ? 0 : 1,
        detail: 'Playwright Chromium ready.',
      },
      repairBridgeHealth: {
        status: 'healthy' as const,
        publishingBlocked: true as const,
        blockedToolsCount: 8,
        allowedOnlyPrivateDrafts: true as const,
        detail: '8 publishing tools locked.',
      },
    },
  };
}

test('AI Brain Chat sends and receives grounded responses and persists conversation history across reload', async () => {
  const dir = makeTempDir('ai-chat-1-');
  try {
    let capturedSystemInstruction = '';
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const aiBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async (req) => {
        capturedSystemInstruction = req.systemInstruction;
        return {
          text: 'Badminton Shuttle Rally had a LIVES/LEVEL HUD overlap at 390px and passed retest after repair.',
        };
      },
      retryOptions: { retryDelaysMs: [1] },
    });

    const chat = createAiBrainChatService({ aiBrain, store });
    const grounding = buildAiBrainChatGroundingContext(makeSampleGroundingData());
    const sendRes = await chat.sendMessage({
      message: 'What happened with Badminton Shuttle Rally?',
      clientMessageId: 'msg-1',
      groundingContextText: grounding,
    });

    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.httpStatus, 200);
    assert.ok(sendRes.conversation);
    assert.equal(sendRes.conversation.messages.length, 2);
    assert.equal(sendRes.assistantMessage?.modelUsed, 'gemini-3.6-flash');
    assert.equal(sendRes.assistantMessage?.usedFallback, false);
    assert.match(capturedSystemInstruction, /Badminton Shuttle Rally/);
    assert.match(capturedSystemInstruction, /LIVES and LEVEL HUD labels overlap/);
    assert.match(capturedSystemInstruction, /Chat is strictly read-only/);

    // Reload from disk with a fresh chat service instance
    const reloadedStore = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const reloadedChat = createAiBrainChatService({ aiBrain, store: reloadedStore });
    const list = await reloadedChat.listConversations();
    assert.equal(list.length, 1);
    assert.equal(list[0].messageCount, 2);

    const loaded = await reloadedChat.getConversation(sendRes.conversation.id);
    assert.ok(loaded);
    assert.equal(loaded.messages[0].content, 'What happened with Badminton Shuttle Rally?');
    assert.match(loaded.messages[1].content, /Badminton Shuttle Rally/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI Brain Chat keeps separate conversations isolated and supports New Chat and Clear Chat', async () => {
  const dir = makeTempDir('ai-chat-2-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const aiBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async () => ({ text: 'Grounded response.' }),
      retryOptions: { retryDelaysMs: [1] },
    });
    const chat = createAiBrainChatService({ aiBrain, store });

    const convA = await chat.createConversation('Thread Alpha');
    const convB = await chat.createConversation('Thread Beta');

    await chat.sendMessage({
      conversationId: convA.id,
      message: 'Question for Alpha',
      groundingContextText: 'Context A',
    });
    await chat.sendMessage({
      conversationId: convB.id,
      message: 'Question for Beta',
      groundingContextText: 'Context B',
    });

    const loadedA = await chat.getConversation(convA.id);
    const loadedB = await chat.getConversation(convB.id);
    assert.equal(loadedA?.messages.length, 2);
    assert.equal(loadedB?.messages.length, 2);
    assert.equal(loadedA?.messages[0].content, 'Question for Alpha');
    assert.equal(loadedB?.messages[0].content, 'Question for Beta');

    // Clear only Thread Alpha; Thread Beta must remain intact
    const clearedA = await chat.clearConversation(convA.id);
    assert.equal(clearedA?.messages.length, 0);
    assert.equal(clearedA?.messageCount, 0);

    const checkB = await chat.getConversation(convB.id);
    assert.equal(checkB?.messages.length, 2);

    const deletedB = await chat.deleteConversation(convB.id);
    assert.equal(deletedB, true);
    const remaining = await chat.listConversations();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, convA.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI Brain Chat reports missing API key, unavailable models, and quota limits without corrupting history', async () => {
  const dir = makeTempDir('ai-chat-errors-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });

    // 1. Missing API Key
    const unconfiguredBrain = createAiBrainService({
      getApiKey: () => undefined,
      persistToDisk: false,
    });
    const chatMissingKey = createAiBrainChatService({ aiBrain: unconfiguredBrain, store });
    const conv = await chatMissingKey.createConversation('Error Resilience Thread');
    const missingRes = await chatMissingKey.sendMessage({
      conversationId: conv.id,
      message: 'Hello?',
      groundingContextText: 'ctx',
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.httpStatus, 503);
    assert.equal(missingRes.errorCode, 'GEMINI_API_KEY_MISSING');
    assert.equal((await chatMissingKey.getConversation(conv.id))?.messages.length, 0);

    // 2. Quota Exceeded (429)
    const quotaBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async () => {
        throw Object.assign(new Error('429 Resource exhausted quota limit'), { status: 429 });
      },
      retryOptions: { retryDelaysMs: [1] },
    });
    const chatQuota = createAiBrainChatService({ aiBrain: quotaBrain, store });
    const quotaRes = await chatQuota.sendMessage({
      conversationId: conv.id,
      message: 'Check status',
      groundingContextText: 'ctx',
    });
    assert.equal(quotaRes.ok, false);
    assert.equal(quotaRes.httpStatus, 429);
    assert.equal(quotaRes.errorCode, 'GEMINI_QUOTA_EXCEEDED');
    assert.equal(quotaBrain.getState().geminiHealth.connectionStatus, 'quota_limited');
    assert.equal((await chatQuota.getConversation(conv.id))?.messages.length, 0);

    // 3. Unavailable (503 across all models)
    const unavailableBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async () => {
        throw Object.assign(new Error('503 Service Unavailable'), { status: 503 });
      },
      retryOptions: { retryDelaysMs: [1] },
    });
    const chatUnavail = createAiBrainChatService({ aiBrain: unavailableBrain, store });
    const unavailRes = await chatUnavail.sendMessage({
      conversationId: conv.id,
      message: 'Check status',
      groundingContextText: 'ctx',
    });
    assert.equal(unavailRes.ok, false);
    assert.equal(unavailRes.httpStatus, 503);
    assert.equal(unavailRes.errorCode, 'GEMINI_UNAVAILABLE');
    assert.equal((await chatUnavail.getConversation(conv.id))?.messages.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI Brain Chat automatically fails over to next discovered compatible Gemini model', async () => {
  const dir = makeTempDir('ai-chat-fallback-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const attemptedModels: string[] = [];
    const aiBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async (req) => {
        attemptedModels.push(req.model);
        if (req.model === 'gemini-3.6-flash') {
          throw Object.assign(new Error('503 Model overloaded'), { status: 503 });
        }
        return { text: 'Answered using fallback model.' };
      },
      retryOptions: { retryDelaysMs: [1] },
    });

    const chat = createAiBrainChatService({ aiBrain, store });
    const res = await chat.sendMessage({
      message: 'Summarize QA status',
      groundingContextText: 'ctx',
    });

    assert.equal(res.ok, true);
    assert.ok(attemptedModels.includes('gemini-3.6-flash'));
    assert.ok(attemptedModels.includes('gemini-2.5-flash'));
    assert.equal(res.assistantMessage?.modelUsed, 'gemini-2.5-flash');
    assert.equal(res.assistantMessage?.usedFallback, true);
    assert.equal(aiBrain.getState().geminiHealth.automaticRecoveryActive, true);
    assert.equal(aiBrain.getState().geminiHealth.connectionStatus, 'degraded_fallback');
    assert.equal(aiBrain.getState().geminiHealth.selectedModel, 'gemini-2.5-flash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI Brain Chat rejects invalid, empty, and oversized messages and invalid conversation IDs', async () => {
  const dir = makeTempDir('ai-chat-validate-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    let invokeCount = 0;
    const aiBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async () => {
        invokeCount++;
        return { text: 'Should not run' };
      },
    });
    const chat = createAiBrainChatService({ aiBrain, store });

    assert.equal(validateChatMessageInput('').ok, false);
    assert.equal(validateChatMessageInput('   \n\t  ').ok, false);
    assert.equal(validateChatMessageInput(123).ok, false);
    assert.equal(validateChatMessageInput('x'.repeat(MAX_CHAT_MESSAGE_LENGTH + 1)).ok, false);
    assert.equal(validateChatMessageInput('x'.repeat(MAX_CHAT_MESSAGE_LENGTH)).ok, true);

    const emptyRes = await chat.sendMessage({ message: '   ', groundingContextText: 'ctx' });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.httpStatus, 400);

    const oversizedRes = await chat.sendMessage({
      message: 'a'.repeat(MAX_CHAT_MESSAGE_LENGTH + 5),
      groundingContextText: 'ctx',
    });
    assert.equal(oversizedRes.ok, false);
    assert.equal(oversizedRes.httpStatus, 400);
    assert.equal(oversizedRes.errorCode, 'CHAT_MESSAGE_TOO_LONG');

    const badConvRes = await chat.sendMessage({
      conversationId: '../bad/id',
      message: 'Valid question',
      groundingContextText: 'ctx',
    });
    assert.equal(badConvRes.ok, false);
    assert.equal(badConvRes.httpStatus, 400);
    assert.equal(badConvRes.errorCode, 'INVALID_CONVERSATION_ID');

    const missingConvRes = await chat.sendMessage({
      conversationId: 'chat-does-not-exist',
      message: 'Valid question',
      groundingContextText: 'ctx',
    });
    assert.equal(missingConvRes.ok, false);
    assert.equal(missingConvRes.httpStatus, 404);
    assert.equal(missingConvRes.errorCode, 'CHAT_CONVERSATION_NOT_FOUND');

    assert.equal(invokeCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AI Brain Chat prevents duplicate and concurrent double-submissions for same clientMessageId', async () => {
  const dir = makeTempDir('ai-chat-dedupe-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    let invokeCount = 0;
    const aiBrain = createAiBrainService({
      getApiKey: () => 'AIza-test-key-123456',
      persistToDisk: false,
      listModels: async () => makeMockModels(),
      invokeModel: async () => {
        invokeCount++;
        await new Promise((r) => setTimeout(r, 25));
        return { text: 'Single grounded answer.' };
      },
      retryOptions: { retryDelaysMs: [1] },
    });
    const chat = createAiBrainChatService({ aiBrain, store });
    const conv = await chat.createConversation('Dedupe Test');

    const [r1, r2] = await Promise.all([
      chat.sendMessage({
        conversationId: conv.id,
        message: 'How many drafts exist?',
        clientMessageId: 'cmsg-unique-1',
        groundingContextText: 'ctx',
      }),
      chat.sendMessage({
        conversationId: conv.id,
        message: 'How many drafts exist?',
        clientMessageId: 'cmsg-unique-1',
        groundingContextText: 'ctx',
      }),
    ]);

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(invokeCount, 1);

    // Retry sequentially with the same clientMessageId
    const r3 = await chat.sendMessage({
      conversationId: conv.id,
      message: 'How many drafts exist?',
      clientMessageId: 'cmsg-unique-1',
      groundingContextText: 'ctx',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.deduplicated, true);
    assert.equal(invokeCount, 1);
    assert.equal((await chat.getConversation(conv.id))?.messages.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Grounding context truthfully reports missing inventory and read-only safety instructions', () => {
  const emptyContext = buildAiBrainChatGroundingContext(
    makeSampleGroundingData({ emptyInventory: true })
  );
  assert.match(emptyContext, /Inventory Loaded: NO — game inventory has not been loaded yet/);
  assert.match(emptyContext, /QA Test Reports: None recorded yet/);
  assert.match(emptyContext, /publishingBlocked=true/);

  const populatedContext = buildAiBrainChatGroundingContext(makeSampleGroundingData());
  assert.match(populatedContext, /Badminton Shuttle Rally/);
  assert.match(populatedContext, /REPAIRED_RETEST_PASSED/);
  assert.match(populatedContext, /Public Galaxy Runner/);

  // Verify aiBrainChat.ts itself contains zero MCP write or automation mutation invocations
  const sourceText = fs.readFileSync(
    path.resolve(process.cwd(), 'src/server/aiBrainChat.ts'),
    'utf8'
  );
  for (const forbidden of [
    'publish_game',
    'save_draft',
    'create_game',
    'remix_game',
    'delete_game',
    'triggerScheduledRun',
    'repairSingleGame',
  ]) {
    assert.equal(
      sourceText.includes(forbidden),
      false,
      `aiBrainChat.ts must remain strictly read-only and never reference ${forbidden}`
    );
  }
});

test('NeonPostgresDurableStore chat methods issue parameterized Postgres SQL queries cleanly', async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const mockExecutor: PostgresQueryExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM ai_brain_chat_conversations c')) {
        return {
          rows: [
            {
              id: 'chat-pg-1',
              title: 'Postgres Thread',
              created_at: '2026-11-22T00:00:00.000Z',
              updated_at: '2026-11-22T00:05:00.000Z',
              message_count: 2,
              last_message_preview: 'Verified from Neon',
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_brain_chat_conversations\n         WHERE id = $1')) {
        return {
          rows: [
            {
              id: 'chat-pg-1',
              title: 'Postgres Thread',
              created_at: '2026-11-22T00:00:00.000Z',
              updated_at: '2026-11-22T00:05:00.000Z',
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM ai_brain_chat_messages')) {
        return {
          rows: [
            {
              id: 'u-1',
              conversation_id: 'chat-pg-1',
              role: 'user',
              content: 'Hello Postgres',
              model_used: null,
              used_fallback: false,
              created_at: '2026-11-22T00:01:00.000Z',
            } as unknown as T,
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('DELETE FROM ai_brain_chat_conversations')) {
        return { rows: [{ id: 'chat-pg-1' } as unknown as T], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };

  const store = new NeonPostgresDurableStore({
    connectionString: 'postgres://user:pass@localhost:5432/db',
    encryptionSecret: '1234567890abcdef1234567890abcdef',
    queryExecutor: mockExecutor,
  });

  const created = await store.createChatConversation({
    id: 'chat-pg-1',
    title: 'Postgres Thread',
  });
  assert.equal(created.id, 'chat-pg-1');

  const appended = await store.appendChatMessages({
    conversationId: 'chat-pg-1',
    title: 'Postgres Thread',
    messages: [
      {
        id: 'u-1',
        conversationId: 'chat-pg-1',
        role: 'user',
        content: 'Hello Postgres',
        modelUsed: null,
        usedFallback: false,
        createdAt: '2026-11-22T00:01:00.000Z',
      },
    ],
  });
  assert.equal(appended.messages.length, 1);

  const list = await store.listChatConversations(25);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Postgres Thread');

  const cleared = await store.clearChatConversation('chat-pg-1');
  assert.equal(cleared?.messageCount, 0);

  const deleted = await store.deleteChatConversation('chat-pg-1');
  assert.equal(deleted, true);

  assert.ok(queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS ai_brain_chat_conversations')));
  assert.ok(queries.some((q) => q.sql.includes('CREATE TABLE IF NOT EXISTS ai_brain_chat_messages')));
  assert.ok(queries.some((q) => q.sql.includes('INSERT INTO ai_brain_chat_messages')));
});


test('AI Brain Chat isolates conversation listing and access by browser session', async () => {
  const dir = makeTempDir('ai-chat-session-isolation-');
  try {
    const store = new LocalAtomicDurableStore({ dir, isTestDir: true });
    const aiBrain = createAiBrainService({ getApiKey: () => 'AIza-test-key-123456', persistToDisk: false, listModels: async () => makeMockModels(), invokeModel: async () => ({ text: 'Session-scoped response.' }), retryOptions: { retryDelaysMs: [1] } });
    const sessionA = 'browser-session-alpha';
    const sessionB = 'browser-session-beta';
    const chat = createAiBrainChatService({ aiBrain, store });
    const conversationA = await chat.createConversation('Private A', sessionA);
    const conversationB = await chat.createConversation('Private B', sessionB);
    assert.equal((await chat.listConversations(50, sessionA)).length, 1);
    assert.equal((await chat.listConversations(50, sessionA))[0].id, conversationA.id);
    assert.equal(await chat.getConversation(conversationA.id, sessionB), null);
    assert.equal(await chat.clearConversation(conversationA.id, sessionB), null);
    assert.equal(await chat.deleteConversation(conversationA.id, sessionB), false);
    const deniedSend = await chat.sendMessage({ conversationId: conversationA.id, message: 'Cross-session access', ownerSessionId: sessionB, groundingContextText: 'ctx' });
    assert.equal(deniedSend.ok, false);
    assert.equal(deniedSend.httpStatus, 404);
    const allowedSend = await chat.sendMessage({ conversationId: conversationA.id, message: 'My own conversation', ownerSessionId: sessionA, groundingContextText: 'ctx' });
    assert.equal(allowedSend.ok, true);
    assert.equal((await chat.getConversation(conversationA.id, sessionA))?.messages.length, 2);
    assert.equal(await chat.getConversation(conversationB.id, sessionA), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

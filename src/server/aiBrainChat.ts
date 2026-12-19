import crypto from 'node:crypto';
import {
  isPrivateDraftEligible,
  PERMANENTLY_BLOCKED_TOOLS,
  sanitizeDiagnosticText,
} from '../lib/mcpSafety.ts';
import type {
  AiBrainChatConversation,
  AiBrainChatConversationDetail,
  AiBrainChatMessage,
  AutomationDashboardState,
  GameInventoryItem,
  GameQaReport,
  QaSummaryMetrics,
} from '../types/astrocade.ts';
import {
  aiBrainService,
  type AiBrainService,
  type AiSystemHealthReport,
} from './aiBrainService.ts';
import { defaultDurableStore } from './automationWorker.ts';
import { LocalAtomicDurableStore } from './durableStore.ts';
import type { RepairAuditRecord } from './repairBridge.ts';
import type { DurableAutomationStore } from './storeShared.ts';

export const MAX_CHAT_MESSAGE_LENGTH = 2000;
export const CONVERSATION_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;
export const CLIENT_MESSAGE_ID_REGEX = /^[a-zA-Z0-9_.:-]{3,120}$/;

export interface AiBrainChatGroundingData {
  connectionStatus: string;
  oauthStatus: string;
  mcpStatus: string;
  inventoryLoaded: boolean;
  games: GameInventoryItem[];
  qaSummary: QaSummaryMetrics;
  qaReports: Record<string, GameQaReport>;
  repairAudit: {
    stats: {
      received: number;
      rejected: number;
      awaitingVerification: number;
      confirmedBugs: number;
      repairsInProgress: number;
      saved: number;
      retestedPassed: number;
      retestedFailed: number;
      needsReview: number;
    };
    records: RepairAuditRecord[];
  };
  automation?: AutomationDashboardState | null;
  systemHealth: AiSystemHealthReport;
}

export interface ChatValidationSuccess {
  ok: true;
  message: string;
}

export interface ChatValidationFailure {
  ok: false;
  error: string;
  errorCode: 'INVALID_CHAT_MESSAGE' | 'CHAT_MESSAGE_TOO_LONG';
}

export function validateChatMessageInput(
  raw: unknown
): ChatValidationSuccess | ChatValidationFailure {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: 'Chat message must be a non-empty text string.',
      errorCode: 'INVALID_CHAT_MESSAGE',
    };
  }

  // Strip null bytes and non-printable ASCII control chars except newline and tab
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();

  if (!cleaned) {
    return {
      ok: false,
      error: 'Please enter a non-empty question before sending.',
      errorCode: 'INVALID_CHAT_MESSAGE',
    };
  }

  if (cleaned.length > MAX_CHAT_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `Message exceeds the ${MAX_CHAT_MESSAGE_LENGTH}-character limit (${cleaned.length} characters). Please shorten your question.`,
      errorCode: 'CHAT_MESSAGE_TOO_LONG',
    };
  }

  return {
    ok: true,
    message: cleaned,
  };
}

export function validateConversationId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!CONVERSATION_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function validateClientMessageId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!CLIENT_MESSAGE_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function deriveConversationTitle(firstMessage: string): string {
  const normalized = sanitizeDiagnosticText(firstMessage.replace(/\s+/g, ' ').trim());
  if (!normalized) return 'New QA Chat';
  if (normalized.length <= 52) return normalized;
  return `${normalized.slice(0, 49).trimEnd()}...`;
}

export function buildAiBrainChatGroundingContext(data: AiBrainChatGroundingData): string {
  const aiState = data.systemHealth ? aiBrainService.getState() : null;
  const gHealth = data.systemHealth.geminiHealth;

  const privateDrafts = data.games.filter((g) => isPrivateDraftEligible(g));
  const publishedGames = data.games.filter(
    (g) => (g.publishedStatus || '').toLowerCase() === 'published'
  );

  const inventoryLines =
    data.games.length === 0
      ? [
          `Inventory Loaded: ${data.inventoryLoaded ? 'yes (0 games in account)' : 'NO — game inventory has not been loaded yet in the current session.'}`,
        ]
      : [
          `Inventory Loaded: yes (${data.games.length} total games: ${privateDrafts.length} private draft(s), ${publishedGames.length} published)`,
          ...data.games.slice(0, 40).map((g, idx) => {
            const draftFlag = isPrivateDraftEligible(g) ? 'PRIVATE_DRAFT' : 'PUBLISHED_OR_NON_DRAFT';
            return `  ${idx + 1}. "${sanitizeDiagnosticText(g.title)}" | id=${g.id} | visibility=${draftFlag} | publishedStatus=${g.publishedStatus} | draftStatus=${g.draftStatus} | playCount=${g.playCount ?? 'unknown'} | updatedAt=${g.updatedAt ?? 'unknown'}`;
          }),
        ];
  if (data.games.length > 40) {
    inventoryLines.push(`  ...and ${data.games.length - 40} additional game(s) omitted for brevity.`);
  }

  const reportEntries = Object.values(data.qaReports);
  const qaReportLines =
    reportEntries.length === 0
      ? ['QA Test Reports: None recorded yet in current QA manager store.']
      : [
          `QA Summary: totalDiscovered=${data.qaSummary.totalDiscovered}, tested=${data.qaSummary.tested}, passed=${data.qaSummary.passed}, failed=${data.qaSummary.failed}, repaired=${data.qaSummary.repaired}, needsReview=${data.qaSummary.needsReview}, awaiting=${data.qaSummary.awaiting}`,
          ...reportEntries.slice(0, 30).map((rep) => {
            const bugs = rep.bugsDiscovered
              .slice(0, 4)
              .map(
                (b) =>
                  `[${b.severity}/${b.category}] ${sanitizeDiagnosticText(b.message)}${
                    b.evidence ? ` (Evidence: ${sanitizeDiagnosticText(b.evidence).slice(0, 120)})` : ''
                  }`
              )
              .join('; ');
            const repairPart = rep.repairRecord
              ? ` | repair(attempted=${rep.repairRecord.attempted}, applied=${rep.repairRecord.applied}, saved=${rep.repairRecord.savedToAstrocade}, summary="${sanitizeDiagnosticText(rep.repairRecord.summary).slice(0, 140)}")`
              : '';
            const retestPart = rep.retestReport
              ? ` | retest(ran=${rep.retestReport.ran}, passed=${rep.retestReport.passed}, summary="${sanitizeDiagnosticText(rep.retestReport.summary).slice(0, 140)}")`
              : '';
            return `  - "${sanitizeDiagnosticText(rep.title)}" (id=${rep.gameId}, isPrivateDraft=${rep.isPrivateDraft}): finalStatus=${rep.finalStatus}, loading=${rep.loadingResult}, testedAt=${rep.testedAt}, bugs=${rep.bugsDiscovered.length}${bugs ? ` => ${bugs}` : ''}, consoleErrors=${rep.consoleErrors.length}, pageErrors=${rep.pageErrors.length}, networkErrors=${rep.networkErrors.length}${repairPart}${retestPart}`;
          }),
        ];

  const auditLines =
    data.repairAudit.records.length === 0
      ? [
          `Repair Bridge Audit: 0 stored audit records (stats: received=${data.repairAudit.stats.received}, saved=${data.repairAudit.stats.saved}, retestedPassed=${data.repairAudit.stats.retestedPassed}, needsReview=${data.repairAudit.stats.needsReview}, rejected=${data.repairAudit.stats.rejected}).`,
        ]
      : [
          `Repair Bridge Audit Stats: received=${data.repairAudit.stats.received}, confirmedBugs=${data.repairAudit.stats.confirmedBugs}, saved=${data.repairAudit.stats.saved}, retestedPassed=${data.repairAudit.stats.retestedPassed}, retestedFailed=${data.repairAudit.stats.retestedFailed}, needsReview=${data.repairAudit.stats.needsReview}, rejected=${data.repairAudit.stats.rejected}`,
          ...data.repairAudit.records.slice(0, 20).map((rec) => {
            const reason = rec.rejectionReason
              ? ` | rejectionReason="${sanitizeDiagnosticText(rec.rejectionReason).slice(0, 140)}"`
              : '';
            return `  - reportId=${rec.reportId} | game="${sanitizeDiagnosticText(rec.gameTitle)}" (${rec.gameId}) | visibility=${rec.visibility} | status=${rec.status} | qaStatus=${rec.qaStatus} | updatedAt=${rec.updatedAt}${reason}`;
          }),
        ];

  const automation = data.automation;
  const automationLines = automation
    ? [
        `Daily Automation Worker: workerStatus=${automation.workerStatus}, storage=${automation.storageStatus.backend}, oauthReconnectRequired=${automation.oauthReconnectRequired}, schedule=${automation.schedule.targetTime} ${automation.schedule.timezone} (next: ${automation.schedule.nextRunAtLondon})`,
        `Worker Counters: privateDraftsDiscovered=${automation.totalPrivateDraftsDiscovered}, tested=${automation.gamesTested}, passed=${automation.gamesPassed}, confirmedFailures=${automation.confirmedFailures}, repairsAttempted=${automation.repairsAttempted}, repairsSaved=${automation.repairsSaved}, successfulRetests=${automation.successfulRetests}, needsReview=${automation.needsReviewCount}, readyToPublishCount=${automation.readyToPublishCount}`,
        automation.lastRunReport
          ? `Last Scheduled/Worker Run: runId=${automation.lastRunReport.runId}, status=${automation.lastRunReport.status}, summary="${sanitizeDiagnosticText(automation.lastRunReport.summary)}", completedAt=${automation.lastRunReport.completedAt ?? 'in_progress'}`
          : 'Last Scheduled/Worker Run: none recorded yet.',
        automation.readyToPublishQueue.length > 0
          ? `READY_TO_PUBLISH Queue (${automation.readyToPublishQueue.length}): ${automation.readyToPublishQueue
              .slice(0, 15)
              .map((q) => `"${sanitizeDiagnosticText(q.title)}" (${q.gameId}, status=${q.finalQaStatus})`)
              .join('; ')}`
          : 'READY_TO_PUBLISH Queue: empty.',
      ]
    : ['Daily Automation Worker: unavailable in current context snapshot.'];

  const modelSummary = gHealth.discoveredModels
    .slice(0, 10)
    .map((m) => `${m.id}[${m.runtimeStatus}${m.supportsVision ? ',vision' : ''}]`)
    .join(', ');

  const recentLogs = (aiState?.activityLog ?? [])
    .slice(0, 8)
    .map((l) => `  - [${l.timestamp}] (${l.level}) ${sanitizeDiagnosticText(l.message)}`)
    .join('\n');

  return [
    '=== ASTROCADE SESSION & CONNECTION ===',
    `ConnectionStatus=${data.connectionStatus}, OAuthStatus=${data.oauthStatus}, McpStatus=${data.mcpStatus}`,
    '',
    '=== EMBEDDED AI BRAIN & GEMINI HEALTH ===',
    `GeminiConfigured=${gHealth.configured}, ConnectionStatus=${gHealth.connectionStatus}, DiscoveryStatus=${gHealth.discoveryStatus}`,
    `SelectedModel=${gHealth.selectedModel ?? 'none'}, PrimaryModel=${gHealth.primaryModel ?? 'none'} (${gHealth.primaryModelStatus}), FallbackModel=${gHealth.fallbackModel ?? 'none'} (${gHealth.fallbackModelStatus})`,
    `AutomaticRecoveryActive=${gHealth.automaticRecoveryActive}, DiscoveredCompatibleCount=${gHealth.discoveredModelsCount}`,
    `DiscoveredModels=${modelSummary || 'none'}`,
    `LastSuccessfulGeminiRequest=${gHealth.lastSuccessfulRequestAt ?? 'never'}, LastError=${gHealth.lastError ?? 'none'}, QuotaError=${gHealth.quotaError ?? 'none'}`,
    `Subsystems: Backend=${data.systemHealth.backendHealth.status} (${data.systemHealth.backendHealth.storageBackend}), QAEngine=${data.systemHealth.qaEngineHealth.status} (browserConnected=${data.systemHealth.qaEngineHealth.browserConnected}, reportsCount=${data.systemHealth.qaEngineHealth.reportsCount}), RepairBridge=${data.systemHealth.repairBridgeHealth.status} (publishingBlocked=true, blockedToolsCount=${PERMANENTLY_BLOCKED_TOOLS.size})`,
    '',
    '=== GAME INVENTORY ===',
    ...inventoryLines,
    '',
    '=== QA TEST REPORTS ===',
    ...qaReportLines,
    '',
    '=== REPAIR BRIDGE AUDIT ===',
    ...auditLines,
    '',
    '=== AUTOMATION WORKER & QUEUE ===',
    ...automationLines,
    '',
    '=== RECENT AI BRAIN LOGS ===',
    recentLogs || '  None recorded.',
  ].join('\n');
}

export interface SendChatMessageResult {
  ok: boolean;
  httpStatus: number;
  conversation?: AiBrainChatConversationDetail;
  userMessage?: AiBrainChatMessage;
  assistantMessage?: AiBrainChatMessage;
  deduplicated?: boolean;
  error?: string;
  errorCode?: string;
}

export class AiBrainChatService {
  private readonly aiBrain: AiBrainService;
  private readonly store: DurableAutomationStore;
  private readonly fallbackStore: LocalAtomicDurableStore;
  private readonly inFlightByKey = new Map<string, Promise<SendChatMessageResult>>();
  private readonly completedClientMessages = new Map<
    string,
    { conversationId: string; userMessageId: string; assistantMessageId: string }
  >();

  constructor(options?: {
    aiBrain?: AiBrainService;
    store?: DurableAutomationStore;
    fallbackStore?: LocalAtomicDurableStore;
  }) {
    this.aiBrain = options?.aiBrain ?? aiBrainService;
    this.store = options?.store ?? defaultDurableStore;
    this.fallbackStore = options?.fallbackStore ?? new LocalAtomicDurableStore();
  }

  private getChatStore(): Required<
    Pick<
      DurableAutomationStore,
      | 'listChatConversations'
      | 'createChatConversation'
      | 'getChatConversation'
      | 'appendChatMessages'
      | 'clearChatConversation'
      | 'deleteChatConversation'
    >
  > {
    const s = this.store;
    if (
      typeof s.listChatConversations === 'function' &&
      typeof s.createChatConversation === 'function' &&
      typeof s.getChatConversation === 'function' &&
      typeof s.appendChatMessages === 'function' &&
      typeof s.clearChatConversation === 'function' &&
      typeof s.deleteChatConversation === 'function'
    ) {
      return {
        listChatConversations: s.listChatConversations.bind(s),
        createChatConversation: s.createChatConversation.bind(s),
        getChatConversation: s.getChatConversation.bind(s),
        appendChatMessages: s.appendChatMessages.bind(s),
        clearChatConversation: s.clearChatConversation.bind(s),
        deleteChatConversation: s.deleteChatConversation.bind(s),
      };
    }

    const fb = this.fallbackStore;
    return {
      listChatConversations: fb.listChatConversations.bind(fb),
      createChatConversation: fb.createChatConversation.bind(fb),
      getChatConversation: fb.getChatConversation.bind(fb),
      appendChatMessages: fb.appendChatMessages.bind(fb),
      clearChatConversation: fb.clearChatConversation.bind(fb),
      deleteChatConversation: fb.deleteChatConversation.bind(fb),
    };
  }

  public getStorageBackendLabel(): string {
    return this.store.getStorageStatus().backend;
  }

  private getConversationPrefix(ownerSessionId?: string): string | null {
    if (!ownerSessionId) return null;
    const ownerKey = crypto.createHash('sha256').update(ownerSessionId).digest('hex').slice(0, 20);
    return `chat-${ownerKey}-`;
  }

  private canAccessConversation(conversationId: string, ownerSessionId?: string): boolean {
    const prefix = this.getConversationPrefix(ownerSessionId);
    return prefix === null || conversationId.startsWith(prefix);
  }

  private createConversationId(ownerSessionId?: string): string {
    const namespace = this.getConversationPrefix(ownerSessionId) ?? 'chat-';
    return `${namespace}${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  }

  public async listConversations(limit = 50, ownerSessionId?: string): Promise<AiBrainChatConversation[]> {
    const conversations = await this.getChatStore().listChatConversations(limit, ownerSessionId);
    return ownerSessionId ? conversations.filter((item) => this.canAccessConversation(item.id, ownerSessionId)) : conversations;
  }

  public async createConversation(title?: string, ownerSessionId?: string): Promise<AiBrainChatConversation> {
    const id = this.createConversationId(ownerSessionId);
    const safeTitle =
      typeof title === 'string' && title.trim().length > 0
        ? sanitizeDiagnosticText(title.trim()).slice(0, 120)
        : 'New QA Chat';
    return this.getChatStore().createChatConversation({ id, title: safeTitle, ownerSessionId });
  }

  public async getConversation(
    conversationId: string,
    ownerSessionId?: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const validId = validateConversationId(conversationId);
    if (!validId || !this.canAccessConversation(validId, ownerSessionId)) return null;
    return this.getChatStore().getChatConversation(validId, ownerSessionId);
  }

  public async clearConversation(
    conversationId: string,
    ownerSessionId?: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const validId = validateConversationId(conversationId);
    if (!validId || !this.canAccessConversation(validId, ownerSessionId)) return null;
    for (const [key, value] of this.completedClientMessages.entries()) {
      if (value.conversationId === validId) {
        this.completedClientMessages.delete(key);
      }
    }
    return this.getChatStore().clearChatConversation(validId, ownerSessionId);
  }

  public async deleteConversation(conversationId: string, ownerSessionId?: string): Promise<boolean> {
    const validId = validateConversationId(conversationId);
    if (!validId || !this.canAccessConversation(validId, ownerSessionId)) return false;
    for (const [key, value] of this.completedClientMessages.entries()) {
      if (value.conversationId === validId) {
        this.completedClientMessages.delete(key);
      }
    }
    return this.getChatStore().deleteChatConversation(validId, ownerSessionId);
  }

  public async sendMessage(params: {
    conversationId?: unknown;
    message: unknown;
    clientMessageId?: unknown;
    ownerSessionId?: string;
    groundingContextText: string;
  }): Promise<SendChatMessageResult> {
    const msgCheck = validateChatMessageInput(params.message);
    if (!msgCheck.ok) {
      return {
        ok: false,
        httpStatus: 400,
        error: msgCheck.error,
        errorCode: msgCheck.errorCode,
      };
    }

    const chatStore = this.getChatStore();
    let targetConversationId: string;
    let createNew = false;
    let existingConv: AiBrainChatConversationDetail | null = null;

    if (params.conversationId !== undefined && params.conversationId !== null && params.conversationId !== '') {
      const validConvId = validateConversationId(params.conversationId);
      if (!validConvId) {
        return {
          ok: false,
          httpStatus: 400,
          error: 'Invalid conversationId format.',
          errorCode: 'INVALID_CONVERSATION_ID',
        };
      }
      targetConversationId = validConvId;
      if (!this.canAccessConversation(targetConversationId, params.ownerSessionId)) {
        return { ok: false, httpStatus: 404, error: 'Chat conversation not found or access denied.', errorCode: 'CHAT_CONVERSATION_NOT_FOUND' };
      }
      existingConv = await chatStore.getChatConversation(targetConversationId, params.ownerSessionId);
      if (!existingConv) {
        return {
          ok: false,
          httpStatus: 404,
          error: 'Chat conversation not found or access denied.',
          errorCode: 'CHAT_CONVERSATION_NOT_FOUND',
        };
      }
    } else {
      targetConversationId = this.createConversationId(params.ownerSessionId);
      createNew = true;
    }

    let clientMsgId: string | null = null;
    if (params.clientMessageId !== undefined && params.clientMessageId !== null && params.clientMessageId !== '') {
      clientMsgId = validateClientMessageId(params.clientMessageId);
      if (!clientMsgId) {
        return {
          ok: false,
          httpStatus: 400,
          error: 'Invalid clientMessageId format.',
          errorCode: 'INVALID_CLIENT_MESSAGE_ID',
        };
      }
    }

    const dedupeKey = `${targetConversationId}:${
      clientMsgId ?? `msg:${crypto.createHash('sha256').update(msgCheck.message).digest('hex').slice(0, 24)}`
    }`;

    const existingFlight = this.inFlightByKey.get(dedupeKey);
    if (existingFlight) {
      const res = await existingFlight;
      return res.ok ? { ...res, deduplicated: true } : res;
    }

    if (clientMsgId && existingConv) {
      const expectedUserMsgId = `u-${clientMsgId}`;
      const expectedAssistantMsgId = `a-${clientMsgId}`;
      const dupUser = existingConv.messages.find((m) => m.id === expectedUserMsgId);
      const dupAssistant = existingConv.messages.find((m) => m.id === expectedAssistantMsgId);
      if (dupUser && dupAssistant) {
        return {
          ok: true,
          httpStatus: 200,
          conversation: existingConv,
          userMessage: dupUser,
          assistantMessage: dupAssistant,
          deduplicated: true,
        };
      }
    }

    const task = this.executeSendMessage({
      targetConversationId,
      createNew,
      existingConv,
      userMessageText: msgCheck.message,
      clientMsgId,
      dedupeKey,
      ownerSessionId: params.ownerSessionId,
      groundingContextText: params.groundingContextText,
    }).finally(() => {
      this.inFlightByKey.delete(dedupeKey);
    });

    this.inFlightByKey.set(dedupeKey, task);
    return task;
  }

  private async executeSendMessage(params: {
    targetConversationId: string;
    createNew: boolean;
    existingConv: AiBrainChatConversationDetail | null;
    userMessageText: string;
    clientMsgId: string | null;
    dedupeKey: string;
    ownerSessionId?: string;
    groundingContextText: string;
  }): Promise<SendChatMessageResult> {
    const chatStore = this.getChatStore();
    const existingConv = params.existingConv;

    const priorTurns = (existingConv?.messages ?? []).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const aiRes = await this.aiBrain.generateChatReply({
      conversationHistory: priorTurns,
      userMessage: params.userMessageText,
      groundingContextText: params.groundingContextText,
    });

    if (!aiRes.ok || !aiRes.reply) {
      const httpStatus =
        aiRes.errorCode === 'GEMINI_QUOTA_EXCEEDED'
          ? 429
          : aiRes.errorCode === 'GEMINI_API_KEY_MISSING' ||
              aiRes.errorCode === 'GEMINI_UNAVAILABLE'
            ? 503
            : aiRes.errorCode === 'GEMINI_AUTH_ERROR'
              ? 401
              : 502;
      return {
        ok: false,
        httpStatus,
        error:
          aiRes.error ||
          'Embedded AI Brain could not generate a response right now. Existing conversation history was preserved.',
        errorCode: aiRes.errorCode || 'GEMINI_CHAT_FAILED',
      };
    }

    const nowMs = Date.now();
    const userCreatedAt = new Date(nowMs).toISOString();
    const assistantCreatedAt = new Date(nowMs + 1).toISOString();
    const baseSuffix = `${nowMs.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

    const userMsg: AiBrainChatMessage = {
      id: params.clientMsgId ? `u-${params.clientMsgId}` : `u-${baseSuffix}`,
      conversationId: params.targetConversationId,
      role: 'user',
      content: params.userMessageText,
      modelUsed: null,
      usedFallback: false,
      createdAt: userCreatedAt,
    };

    const assistantMsg: AiBrainChatMessage = {
      id: params.clientMsgId ? `a-${params.clientMsgId}` : `a-${baseSuffix}`,
      conversationId: params.targetConversationId,
      role: 'assistant',
      content: aiRes.reply,
      modelUsed: aiRes.modelUsed,
      usedFallback: aiRes.usedFallbackModel,
      createdAt: assistantCreatedAt,
    };

    const nextTitle =
      !existingConv || existingConv.title === 'New QA Chat'
        ? deriveConversationTitle(params.userMessageText)
        : existingConv.title;

    const updatedConv = await chatStore.appendChatMessages({
      conversationId: params.targetConversationId,
      title: nextTitle,
      messages: [userMsg, assistantMsg],
      ownerSessionId: params.ownerSessionId,
    });

    if (params.clientMsgId) {
      if (this.completedClientMessages.size > 200) {
        const oldestKey = this.completedClientMessages.keys().next().value;
        if (oldestKey) this.completedClientMessages.delete(oldestKey);
      }
      this.completedClientMessages.set(params.dedupeKey, {
        conversationId: params.targetConversationId,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
      });
    }

    return {
      ok: true,
      httpStatus: 200,
      conversation: updatedConv,
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      deduplicated: false,
    };
  }
}

export function createAiBrainChatService(options?: {
  aiBrain?: AiBrainService;
  store?: DurableAutomationStore;
  fallbackStore?: LocalAtomicDurableStore;
}): AiBrainChatService {
  return new AiBrainChatService(options);
}

export const aiBrainChatService = new AiBrainChatService();

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  isPrivateDraftEligible,
  PERMANENTLY_BLOCKED_TOOLS,
  sanitizeDiagnosticText,
  verifyStrictPrivateUnpublishedDraft,
} from '../lib/mcpSafety.ts';
import type {
  GameInventoryItem,
  GameQaReport,
} from '../types/astrocade.ts';
import {
  type DiscoveredGeminiModelSummary,
  type GeminiDiscoveryStatus,
  GeminiModelRegistry,
  type GeminiTaskCapability,
  type RawGeminiModelEntry,
  toDiscoveredModelSummary,
} from './geminiDiscovery.ts';
import {
  classifyGeminiError,
  generateWithGeminiModelFallback,
  type GeminiRetryOptions,
  InvalidGeminiResponseError,
} from './geminiRetry.ts';
import { readScreenshotBuffer } from './qaStore.ts';
import { GroqProviderError } from './groqFallback.ts';
import { ThetaProviderError } from './thetaFallback.ts';
import { OpenRouterProviderError } from './aiProviderFallback.ts';
import { generateWithAiFallback } from './aiProviderFallback.ts';

export type AiBrainStatus = 'online' | 'idle' | 'analysing' | 'repairing' | 'error';

export type GeminiConnectionStatus =
  | 'connected'
  | 'degraded_fallback'
  | 'quota_limited'
  | 'unavailable'
  | 'error'
  | 'unconfigured'
  | 'unverified';

export type ModelHealthStatus =
  | 'available'
  | 'failed'
  | 'quota_limited'
  | 'unavailable'
  | 'none'
  | 'unverified';

export type SubsystemHealthStatus = 'healthy' | 'degraded' | 'offline' | 'unknown';

export interface GeminiHealthSnapshot {
  configured: boolean;
  connectionStatus: GeminiConnectionStatus;
  discoveryStatus: GeminiDiscoveryStatus;
  discoveredModelsCount: number;
  discoveredModels: DiscoveredGeminiModelSummary[];
  selectedModel: string | null;
  primaryModel: string | null;
  fallbackModel: string | null;
  fallbackModels: string[];
  primaryModelStatus: ModelHealthStatus;
  fallbackModelStatus: ModelHealthStatus;
  activeModel: string | null;
  automaticRecoveryActive: boolean;
  lastCheckedAt: string | null;
  lastDiscoveryAt: string | null;
  lastSuccessfulRequestAt: string | null;
  lastError: string | null;
  quotaError: string | null;
}

export interface AiBrainActivityLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
  gameId?: string;
  gameTitle?: string;
}

export interface ControlledCandidatePreview {
  gameId: string;
  title: string;
  publishedStatus: string;
  draftStatus: string;
  isPrivateDraft: boolean;
  eligible: boolean;
  reason: string;
}

export interface AiBrainState {
  status: AiBrainStatus;
  currentGameId: string | null;
  currentGameTitle: string | null;
  currentDiagnosis: string | null;
  bugsIdentified: number;
  harmlessWarningsIgnored: number;
  repairsAttempted: number;
  successfulRepairs: number;
  failedRepairs: number;
  repairedGameIds: string[];
  gamesAwaitingInvestigation: string[];
  latestExplanation: string | null;
  latestError: string | null;
  recoveryStatus: string | null;
  lastSuccessfulAnalysisAt: string | null;
  geminiHealth: GeminiHealthSnapshot;
  controlledCandidate: ControlledCandidatePreview | null;
  activityLog: AiBrainActivityLogEntry[];
  updatedAt: string;
}

export interface AiSystemHealthReport {
  backendHealth: {
    status: SubsystemHealthStatus;
    storageBackend: string;
    detail: string;
  };
  geminiHealth: GeminiHealthSnapshot;
  qaEngineHealth: {
    status: SubsystemHealthStatus;
    browserConnected: boolean;
    reportsCount: number;
    detail: string;
  };
  repairBridgeHealth: {
    status: SubsystemHealthStatus;
    publishingBlocked: true;
    blockedToolsCount: number;
    allowedOnlyPrivateDrafts: true;
    detail: string;
  };
}

export interface EvaluateGameEvidenceResult {
  analysisSucceeded: boolean;
  modelUsed: string | null;
  usedFallbackModel: boolean;
  evidenceSufficient: boolean;
  isGenuineBug: boolean;
  harmlessWarnings: string[];
  diagnosis: string;
  recommendedAction: 'repair' | 'review' | 'ignore';
  explanation: string;
  error?: string;
}

export interface GeminiInvokeRequest {
  model: string;
  contents: unknown;
  systemInstruction: string;
  responseMimeType?: string;
  responseSchema?: unknown;
  thinkingLow?: boolean;
  timeoutMs?: number;
}

export interface AiBrainServiceOptions {
  getApiKey?: () => string | undefined;
  listModels?: (apiKey: string) => Promise<RawGeminiModelEntry[]>;
  invokeModel?: (req: GeminiInvokeRequest) => Promise<{ text?: string }>;
  readScreenshot?: (screenshotId: string) => Buffer | null;
  retryOptions?: Omit<GeminiRetryOptions, 'models'>;
  discoveryCacheTtlMs?: number;
  discoveryCooldownMs?: number;
  persistToDisk?: boolean;
  stateFilePath?: string;
}

const DEFAULT_AI_BRAIN_STATE_FILE = path.resolve(
  process.cwd(),
  '.qa-data',
  'ai-brain-state.json'
);

function isValidApiKeyValue(raw: string | undefined): raw is string {
  const trimmed = raw?.trim() ?? '';
  return trimmed.length > 0 && trimmed !== 'MY_GEMINI_API_KEY';
}

function normalizeStateForPersistence(state: AiBrainState): AiBrainState {
  return {
    ...state,
    activityLog: state.activityLog.slice(0, 100),
  };
}

export class AiBrainService {
  private readonly getApiKey: () => string | undefined;
  private readonly invokeModelOverride?: (req: GeminiInvokeRequest) => Promise<{ text?: string }>;
  private readonly readScreenshot: (screenshotId: string) => Buffer | null;
  private readonly retryOptions?: Omit<GeminiRetryOptions, 'models'>;
  private readonly persistToDisk: boolean;
  private readonly stateFilePath: string;
  private readonly registry: GeminiModelRegistry;
  private state: AiBrainState;
  private verifyInFlight: Promise<GeminiHealthSnapshot> | null = null;
  private readonly analysisInFlightByGame = new Map<string, Promise<EvaluateGameEvidenceResult>>();

  constructor(options: AiBrainServiceOptions = {}) {
    this.getApiKey = options.getApiKey ?? (() => process.env.GEMINI_API_KEY);
    this.invokeModelOverride = options.invokeModel;
    this.readScreenshot = options.readScreenshot ?? readScreenshotBuffer;
    this.retryOptions = options.retryOptions;
    this.persistToDisk = options.persistToDisk ?? true;
    this.stateFilePath = options.stateFilePath ?? DEFAULT_AI_BRAIN_STATE_FILE;

    this.registry = new GeminiModelRegistry({
      getApiKey: this.getApiKey,
      listModels: options.listModels,
      cacheTtlMs: options.discoveryCacheTtlMs,
      cooldownMs: options.discoveryCooldownMs,
    });

    this.state = this.createInitialState();
    if (this.persistToDisk) {
      this.loadPersistedState();
    }
    this.syncCredentialStatus();
  }

  private createInitialState(): AiBrainState {
    const configured = isValidApiKeyValue(this.getApiKey());
    const now = new Date().toISOString();

    return {
      status: configured ? 'idle' : 'error',
      currentGameId: null,
      currentGameTitle: null,
      currentDiagnosis: null,
      bugsIdentified: 0,
      harmlessWarningsIgnored: 0,
      repairsAttempted: 0,
      successfulRepairs: 0,
      failedRepairs: 0,
      repairedGameIds: [],
      gamesAwaitingInvestigation: [],
      latestExplanation:
        'Embedded AI Brain initialized and standing by for dynamic Gemini model discovery and QA supervision.',
      latestError: configured
        ? null
        : 'GEMINI_API_KEY is missing or unconfigured on the server.',
      recoveryStatus: configured
        ? 'Awaiting automatic Gemini model discovery.'
        : 'Configure GEMINI_API_KEY in server environment secrets.',
      lastSuccessfulAnalysisAt: null,
      geminiHealth: {
        configured,
        connectionStatus: configured ? 'unverified' : 'unconfigured',
        discoveryStatus: configured ? 'idle' : 'unconfigured',
        discoveredModelsCount: 0,
        discoveredModels: [],
        selectedModel: null,
        primaryModel: null,
        fallbackModel: null,
        fallbackModels: [],
        primaryModelStatus: 'unverified',
        fallbackModelStatus: 'unverified',
        activeModel: null,
        automaticRecoveryActive: false,
        lastCheckedAt: null,
        lastDiscoveryAt: null,
        lastSuccessfulRequestAt: null,
        lastError: configured
          ? null
          : 'GEMINI_API_KEY is missing or unconfigured on the server.',
        quotaError: null,
      },
      controlledCandidate: null,
      activityLog: [
        {
          id: `log-init-${Date.now()}`,
          timestamp: now,
          level: configured ? 'info' : 'error',
          message: configured
            ? 'Embedded AI Brain initialized inside Astrocade QA Automation engine (universal model discovery enabled).'
            : 'Embedded AI Brain offline: GEMINI_API_KEY is missing or unconfigured.',
        },
      ],
      updatedAt: now,
    };
  }

  private loadPersistedState(): void {
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AiBrainState>;
      if (!parsed || typeof parsed !== 'object') return;

      this.state = {
        ...this.state,
        bugsIdentified: typeof parsed.bugsIdentified === 'number' ? parsed.bugsIdentified : 0,
        harmlessWarningsIgnored:
          typeof parsed.harmlessWarningsIgnored === 'number'
            ? parsed.harmlessWarningsIgnored
            : 0,
        repairsAttempted: typeof parsed.repairsAttempted === 'number' ? parsed.repairsAttempted : 0,
        successfulRepairs:
          typeof parsed.successfulRepairs === 'number' ? parsed.successfulRepairs : 0,
        failedRepairs: typeof parsed.failedRepairs === 'number' ? parsed.failedRepairs : 0,
        repairedGameIds: Array.isArray(parsed.repairedGameIds)
          ? parsed.repairedGameIds.filter((id): id is string => typeof id === 'string')
          : [],
        gamesAwaitingInvestigation: Array.isArray(parsed.gamesAwaitingInvestigation)
          ? parsed.gamesAwaitingInvestigation.filter((id): id is string => typeof id === 'string')
          : [],
        lastSuccessfulAnalysisAt:
          typeof parsed.lastSuccessfulAnalysisAt === 'string'
            ? parsed.lastSuccessfulAnalysisAt
            : null,
        geminiHealth: {
          ...this.state.geminiHealth,
          lastSuccessfulRequestAt:
            typeof parsed.geminiHealth?.lastSuccessfulRequestAt === 'string'
              ? parsed.geminiHealth.lastSuccessfulRequestAt
              : null,
        },
        latestExplanation:
          typeof parsed.latestExplanation === 'string'
            ? parsed.latestExplanation
            : this.state.latestExplanation,
        activityLog: Array.isArray(parsed.activityLog)
          ? parsed.activityLog.slice(0, 100)
          : this.state.activityLog,
      };
    } catch {
      // Ignore corrupt persisted state and proceed cleanly with fresh state
    }
  }

  private persist(): void {
    if (!this.persistToDisk) return;
    try {
      const dir = path.dirname(this.stateFilePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.stateFilePath}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(normalizeStateForPersistence(this.state), null, 2),
        'utf8'
      );
      fs.renameSync(tmp, this.stateFilePath);
    } catch {
      // Persistence errors must never crash diagnostic flows
    }
  }

  private syncDiscoveryFieldsIntoSnapshot(): void {
    const regSnap = this.registry.getStatusSnapshot();
    this.state.geminiHealth.discoveryStatus = regSnap.discoveryStatus;
    this.state.geminiHealth.discoveredModelsCount = regSnap.compatibleModelsCount;
    this.state.geminiHealth.discoveredModels = regSnap.models.slice(0, 12).map(toDiscoveredModelSummary);
    this.state.geminiHealth.primaryModel = regSnap.primaryModel;
    this.state.geminiHealth.fallbackModel =
      this.state.geminiHealth.automaticRecoveryActive &&
      this.state.geminiHealth.activeModel &&
      this.state.geminiHealth.activeModel !== regSnap.primaryModel
        ? this.state.geminiHealth.activeModel
        : regSnap.fallbackModel;
    this.state.geminiHealth.fallbackModels = regSnap.fallbackModels;
    this.state.geminiHealth.lastDiscoveryAt = regSnap.lastDiscoveredAt;
    if (!this.state.geminiHealth.selectedModel && regSnap.activeModel) {
      this.state.geminiHealth.selectedModel = regSnap.activeModel;
    }
  }

  private syncCredentialStatus(): void {
    const configured = isValidApiKeyValue(this.getApiKey());
    this.state.geminiHealth.configured = configured;
    if (!configured && (process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) {
      // Gemini remains marked unconfigured, but a configured secondary fallback is available for a degraded state.
      if (
        this.state.geminiHealth.connectionStatus !== 'degraded_fallback' ||
        !this.state.geminiHealth.activeModel?.startsWith('groq:') && !this.state.geminiHealth.activeModel?.startsWith('theta:') && !this.state.geminiHealth.activeModel?.startsWith('openrouter:')
      ) {
        this.state.status = 'idle';
        this.state.geminiHealth.connectionStatus = 'unverified';
        this.state.geminiHealth.discoveryStatus = 'unconfigured';
        this.state.geminiHealth.lastError = 'GEMINI_API_KEY is not configured; a secondary AI fallback is configured for text tasks.';
      }
      return;
    }

    if (!configured) {
      this.state.status = 'error';
      this.state.geminiHealth.connectionStatus = 'unconfigured';
      this.state.geminiHealth.discoveryStatus = 'unconfigured';
      this.state.geminiHealth.discoveredModelsCount = 0;
      this.state.geminiHealth.discoveredModels = [];
      this.state.geminiHealth.selectedModel = null;
      this.state.geminiHealth.primaryModel = null;
      this.state.geminiHealth.fallbackModel = null;
      this.state.geminiHealth.fallbackModels = [];
      this.state.geminiHealth.primaryModelStatus = 'unverified';
      this.state.geminiHealth.fallbackModelStatus = 'unverified';
      this.state.geminiHealth.activeModel = null;
      this.state.geminiHealth.automaticRecoveryActive = false;
      this.state.geminiHealth.lastError =
        'GEMINI_API_KEY is missing or unconfigured on the server.';
      this.state.latestError = this.state.geminiHealth.lastError;
      this.state.recoveryStatus = 'Configure GEMINI_API_KEY in server environment secrets.';
    } else if (this.state.geminiHealth.connectionStatus === 'unconfigured') {
      this.state.status = 'idle';
      this.state.geminiHealth.connectionStatus = 'unverified';
      this.state.geminiHealth.discoveryStatus = 'idle';
      this.state.geminiHealth.lastError = null;
      this.state.latestError = null;
    }
  }

  private computeStandingStatus(): AiBrainStatus {
    const conn = this.state.geminiHealth.connectionStatus;
    if (
      !this.state.geminiHealth.configured ||
      conn === 'error' ||
      conn === 'unconfigured' ||
      conn === 'quota_limited' ||
      conn === 'unavailable'
    ) {
      return 'error';
    }
    if (conn === 'connected' || conn === 'degraded_fallback') {
      return 'online';
    }
    return 'idle';
  }

  public getState(): AiBrainState {
    this.syncCredentialStatus();
    return {
      ...this.state,
      geminiHealth: {
        ...this.state.geminiHealth,
        discoveredModels: [...this.state.geminiHealth.discoveredModels],
        fallbackModels: [...this.state.geminiHealth.fallbackModels],
      },
      repairedGameIds: [...this.state.repairedGameIds],
      gamesAwaitingInvestigation: [...this.state.gamesAwaitingInvestigation],
      activityLog: [...this.state.activityLog],
    };
  }

  public getHealthReport(params: {
    storageBackend: string;
    browserConnected: boolean;
    reportsCount: number;
  }): AiSystemHealthReport {
    this.syncCredentialStatus();
    const g = this.state.geminiHealth;
    return {
      backendHealth: {
        status: 'healthy',
        storageBackend: params.storageBackend,
        detail: `Express API server operational (${params.storageBackend}).`,
      },
      geminiHealth: {
        ...g,
        discoveredModels: [...g.discoveredModels],
        fallbackModels: [...g.fallbackModels],
      },
      qaEngineHealth: {
        status: params.browserConnected ? 'healthy' : 'degraded',
        browserConnected: params.browserConnected,
        reportsCount: params.reportsCount,
        detail: params.browserConnected
          ? `Playwright headless Chromium ready (${params.reportsCount} report(s) stored).`
          : 'Headless Chromium browser runner not yet verified or unavailable.',
      },
      repairBridgeHealth: {
        status: 'healthy',
        publishingBlocked: true,
        blockedToolsCount: PERMANENTLY_BLOCKED_TOOLS.size,
        allowedOnlyPrivateDrafts: true,
        detail: `Private-draft-only save_draft gate active (${PERMANENTLY_BLOCKED_TOOLS.size} publishing/mutating tools permanently blocked).`,
      },
    };
  }

  public hasAlreadyRepaired(gameId: string): boolean {
    return this.state.repairedGameIds.includes(gameId);
  }

  public selectControlledCandidate(games: GameInventoryItem[]): ControlledCandidatePreview | null {
    for (const game of games) {
      const strict = verifyStrictPrivateUnpublishedDraft(game);
      if (strict.eligible && isPrivateDraftEligible(game)) {
        const preview: ControlledCandidatePreview = {
          gameId: game.id,
          title: game.title,
          publishedStatus: game.publishedStatus,
          draftStatus: game.draftStatus,
          isPrivateDraft: true,
          eligible: true,
          reason: strict.reason,
        };
        this.state.controlledCandidate = preview;
        this.state.updatedAt = new Date().toISOString();
        return preview;
      }
    }
    this.state.controlledCandidate = null;
    this.state.updatedAt = new Date().toISOString();
    return null;
  }

  private log(
    level: AiBrainActivityLogEntry['level'],
    message: string,
    gameId?: string,
    gameTitle?: string
  ): void {
    const entry: AiBrainActivityLogEntry = {
      id: `ai-log-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: new Date().toISOString(),
      level,
      message: sanitizeDiagnosticText(message),
      gameId,
      gameTitle,
    };
    this.state.activityLog.unshift(entry);
    if (this.state.activityLog.length > 100) {
      this.state.activityLog = this.state.activityLog.slice(0, 100);
    }
    this.state.updatedAt = new Date().toISOString();
  }

  public async ensureDiscoveredCandidateModels(options?: {
    capability?: GeminiTaskCapability;
    forceRefresh?: boolean;
  }): Promise<string[]> {
    const capability = options?.capability ?? 'text_json';
    const discovery = await this.registry.discoverModels({
      forceRefresh: options?.forceRefresh,
    });
    this.syncDiscoveryFieldsIntoSnapshot();

    if (!discovery.success || discovery.compatibleModels.length === 0) {
      if (discovery.error) {
        this.state.geminiHealth.lastError = discovery.error;
      }
      this.persist();
      return [];
    }

    const candidates = this.registry.getOrderedCandidatesForTask(capability);
    return candidates.map((m) => m.id);
  }

  private async invokeGemini(req: GeminiInvokeRequest): Promise<{ text?: string }> {
    if (this.invokeModelOverride) {
      return this.invokeModelOverride(req);
    }
    const apiKey = this.getApiKey()?.trim();
    if (!isValidApiKeyValue(apiKey)) {
      throw new Error('GEMINI_API_KEY is missing or unconfigured.');
    }
    const timeoutMs = req.timeoutMs ?? 25_000;
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    const config: Record<string, unknown> = {
      systemInstruction: req.systemInstruction,
    };
    if (req.responseMimeType) {
      config.responseMimeType = req.responseMimeType;
    }
    if (req.responseSchema) {
      config.responseSchema = req.responseSchema;
    }
    if (req.thinkingLow && req.model.startsWith('gemini-4')) {
      config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        ai.models.generateContent({
          model: req.model,
          contents: req.contents as any,
          config,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(`Gemini request timed out after ${timeoutMs}ms (model: ${req.model})`)
            );
          }, timeoutMs);
        }),
      ]);
      return { text: res.text };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private applyAllModelsFailedState(err: unknown, contextLabel: string): string {
    const classified = classifyGeminiError(err);
    const providerLabel = err instanceof GroqProviderError ? 'Groq' : err instanceof ThetaProviderError ? 'Theta' : err instanceof OpenRouterProviderError ? 'OpenRouter' : 'Gemini';
    const providerQuotaError = (err instanceof GroqProviderError && err.quotaLimited) || (err instanceof ThetaProviderError && err.quotaLimited) || (err instanceof OpenRouterProviderError && err.quotaLimited);
    const providerAuthError = (err instanceof GroqProviderError && err.authError) || (err instanceof ThetaProviderError && err.authError) || (err instanceof OpenRouterProviderError && err.authError);
    const safeErr = sanitizeDiagnosticText(
      err instanceof Error ? err.message : classified.message
    );
    const now = new Date().toISOString();

    this.state.status = 'error';
    this.state.geminiHealth.lastCheckedAt = now;
    this.state.geminiHealth.activeModel = null;
    this.state.geminiHealth.selectedModel = null;
    this.state.geminiHealth.automaticRecoveryActive = false;
    this.state.geminiHealth.lastError = safeErr;
    this.state.latestError = safeErr;

    if (classified.isAuthError || providerAuthError) {
      this.state.geminiHealth.connectionStatus = 'error';
      this.state.geminiHealth.quotaError = null;
      this.state.recoveryStatus =
        `${providerLabel} API authentication/permission error. Verify the configured provider API key in repository secrets.`;
    } else if (classified.isQuotaError || providerQuotaError) {
      this.state.geminiHealth.connectionStatus = 'quota_limited';
      this.state.geminiHealth.quotaError = safeErr;
      if (this.state.geminiHealth.primaryModel) {
        this.state.geminiHealth.primaryModelStatus = 'quota_limited';
      }
      if (this.state.geminiHealth.fallbackModel) {
        this.state.geminiHealth.fallbackModelStatus = 'quota_limited';
      }
      this.state.recoveryStatus =
        `${providerLabel} quota or rate limit reached. Stopped safely without retries or paid-call escalation; QA results are preserved.`;
    } else {
      this.state.geminiHealth.connectionStatus = 'unavailable';
      this.state.geminiHealth.quotaError = null;
      if (this.state.geminiHealth.primaryModel) {
        this.state.geminiHealth.primaryModelStatus = 'unavailable';
      }
      if (this.state.geminiHealth.fallbackModel) {
        this.state.geminiHealth.fallbackModelStatus = 'unavailable';
      }
      this.state.recoveryStatus =
        `All configured AI providers unavailable (${contextLabel}). Existing QA results preserved.`;
    }

    this.syncDiscoveryFieldsIntoSnapshot();
    this.persist();
    return safeErr;
  }

  private async activateSecondaryFallback(contextLabel: string, primaryError?: unknown): Promise<boolean> {
    if (!(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) return false;
    try {
      const fallback = await generateWithAiFallback<string>({
        systemInstruction: 'You are a connectivity probe. Reply with exactly OK.',
        contents: 'Reply with exactly OK.',
        timeoutMs: 10_000,
      });
      const now = new Date().toISOString();
      const primaryClass = primaryError ? classifyGeminiError(primaryError) : null;
      this.state.status = 'online';
      this.state.geminiHealth.lastCheckedAt = now;
      this.state.geminiHealth.lastSuccessfulRequestAt = now;
      this.state.geminiHealth.activeModel = `${fallback.provider}:${fallback.model}`;
      this.state.geminiHealth.selectedModel = `${fallback.provider}:${fallback.model}`;
      this.state.geminiHealth.fallbackModel = `${fallback.provider}:${fallback.model}`;
      this.state.geminiHealth.fallbackModelStatus = 'available';
      this.state.geminiHealth.connectionStatus = 'degraded_fallback';
      this.state.geminiHealth.automaticRecoveryActive = true;
      this.state.geminiHealth.lastError = primaryClass?.message ?? null;
      this.state.geminiHealth.quotaError = primaryClass?.isQuotaError ? primaryClass.message : null;
      this.state.latestError = null;
      this.state.recoveryStatus = `Gemini unavailable during ${contextLabel}; ${fallback.provider} fallback verified online using ${fallback.model}. No automatic retries within a provider are enabled.`;
      this.log('success', this.state.recoveryStatus);
      this.persist();
      return true;
    } catch (fallbackError) {
      const fallbackMessage = sanitizeDiagnosticText(
        fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
      );
      this.state.recoveryStatus = `Gemini and all configured secondary AI fallbacks were unavailable during ${contextLabel}: ${fallbackMessage}`;
      this.log('warning', this.state.recoveryStatus);
      this.persist();
      return false;
    }
  }

  public async verifyGeminiConnection(options?: {
    checkFallbackAvailability?: boolean;
    forceDiscovery?: boolean;
  }): Promise<GeminiHealthSnapshot> {
    if (this.verifyInFlight) {
      return this.verifyInFlight;
    }
    const task = this.runVerifyGeminiConnection(options).finally(() => {
      this.verifyInFlight = null;
    });
    this.verifyInFlight = task;
    return task;
  }

  private async runVerifyGeminiConnection(options?: {
    checkFallbackAvailability?: boolean;
    forceDiscovery?: boolean;
  }): Promise<GeminiHealthSnapshot> {
    this.syncCredentialStatus();
    const now = new Date().toISOString();

    if (!this.state.geminiHealth.configured) {
      if (await this.activateSecondaryFallback('Gemini credential check')) {
        return { ...this.state.geminiHealth };
      }
      this.state.status = 'error';
      this.state.geminiHealth.lastCheckedAt = now;
      this.log('error', 'Gemini verification failed: GEMINI_API_KEY is not configured.');
      this.persist();
      return { ...this.state.geminiHealth };
    }

    const discovery = await this.registry.discoverModels({
      forceRefresh: options?.forceDiscovery,
      resetCooldowns: Boolean(options?.forceDiscovery),
      bypassMinInterval: Boolean(options?.forceDiscovery),
    });
    this.syncDiscoveryFieldsIntoSnapshot();

    if (!discovery.success || discovery.compatibleModels.length === 0) {
      const safeErr =
        discovery.error ??
        'No compatible Gemini content-generation models were discovered for this API key.';
      const errObj = new Error(safeErr);
      this.applyAllModelsFailedState(errObj, 'model discovery');
      this.log('error', `Gemini discovery failed: ${safeErr}`);
      return { ...this.state.geminiHealth };
    }

    const orderedCandidates = this.registry
      .getOrderedCandidatesForTask('health_check')
      .map((m) => m.id);
    const primaryDiscovered =
      this.state.geminiHealth.primaryModel ?? orderedCandidates[0] ?? null;
    const fallbackDiscovered =
      this.state.geminiHealth.fallbackModel ??
      orderedCandidates.find((m) => m !== primaryDiscovered) ??
      null;

    if (!primaryDiscovered) {
      const safeErr = 'No compatible text-generation Gemini model found after filtering.';
      this.applyAllModelsFailedState(new Error(safeErr), 'capability filtering');
      return { ...this.state.geminiHealth };
    }

    this.log(
      'info',
      `Discovered ${discovery.compatibleModels.length} compatible Gemini model(s) (primary: ${primaryDiscovered}${fallbackDiscovered ? `, fallback: ${fallbackDiscovered}` : ''}).`
    );

    const failedModels = new Map<string, string>();

    try {
      const { model: modelUsed, usedFallback } = await generateWithGeminiModelFallback(
        (model) =>
          this.invokeGemini({
            model,
            contents: 'Respond with OK.',
            systemInstruction: 'Return only OK.',
            thinkingLow: true,
            timeoutMs: 10_000,
          }),
        {
          retryDelaysMs: [500],
          ...this.retryOptions,
          models: orderedCandidates,
          onModelFailed: (record, classified) => {
            failedModels.set(record.model, classified.message);
            this.registry.markModelFailed(record.model, classified.message, {
              permanent: classified.category === 'model_not_found',
            });
          },
          onModelNotFound: async () => {
            const refreshed = await this.registry.discoverModels({
              forceRefresh: true,
              bypassMinInterval: true,
            });
            return refreshed.compatibleModels.map((m) => m.id);
          },
        }
      );

      this.registry.markModelSucceeded(modelUsed);
      this.syncDiscoveryFieldsIntoSnapshot();

      const checkedAt = new Date().toISOString();
      this.state.geminiHealth.lastCheckedAt = checkedAt;
      this.state.geminiHealth.lastSuccessfulRequestAt = checkedAt;
      this.state.geminiHealth.lastError = null;
      this.state.geminiHealth.quotaError = null;
      this.state.geminiHealth.activeModel = modelUsed;
      this.state.geminiHealth.selectedModel = modelUsed;
      this.state.latestError = null;

      if (!usedFallback && modelUsed === primaryDiscovered) {
        this.state.geminiHealth.primaryModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'connected';
        this.state.geminiHealth.automaticRecoveryActive = false;

        if (!fallbackDiscovered) {
          this.state.geminiHealth.fallbackModelStatus = 'none';
          this.state.recoveryStatus = `Discovered model ${modelUsed} verified online.`;
        } else if (options?.checkFallbackAvailability) {
          try {
            await this.invokeGemini({
              model: fallbackDiscovered,
              contents: 'Respond with OK.',
              systemInstruction: 'Return only OK.',
              thinkingLow: fallbackDiscovered.startsWith('gemini-4'),
              timeoutMs: 10_000,
            });
            this.state.geminiHealth.fallbackModelStatus = 'available';
            this.state.recoveryStatus = `Primary (${primaryDiscovered}) and fallback (${fallbackDiscovered}) verified online from ${discovery.compatibleModels.length} discovered models.`;
          } catch (fbErr) {
            const fbClass = classifyGeminiError(fbErr);
            this.state.geminiHealth.fallbackModelStatus = fbClass.isQuotaError
              ? 'quota_limited'
              : 'failed';
            this.registry.markModelFailed(fallbackDiscovered, fbClass.message);
            this.syncDiscoveryFieldsIntoSnapshot();
            this.state.recoveryStatus = `Primary (${primaryDiscovered}) verified online; standby fallback (${fallbackDiscovered}) failed check.`;
          }
        } else {
          this.state.recoveryStatus = `Discovered primary model ${modelUsed} verified online.`;
        }
      } else {
        const primaryErr = failedModels.get(primaryDiscovered) ?? '';
        const primaryClass = classifyGeminiError(new Error(primaryErr));
        this.state.geminiHealth.primaryModelStatus = primaryClass.isQuotaError
          ? 'quota_limited'
          : 'failed';
        this.state.geminiHealth.fallbackModel = modelUsed;
        this.state.geminiHealth.fallbackModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'degraded_fallback';
        this.state.geminiHealth.automaticRecoveryActive = true;
        this.state.recoveryStatus = `Automatic recovery active: primary ${primaryDiscovered} failed; switched to compatible model ${modelUsed}.`;
      }

      this.state.status = 'online';
      this.log('success', this.state.recoveryStatus);
      this.persist();
      return { ...this.state.geminiHealth };
    } catch (err) {
      if (await this.activateSecondaryFallback('Gemini health verification', err)) {
        return { ...this.state.geminiHealth };
      }
      const safeErr = this.applyAllModelsFailedState(err, 'health verification');
      this.log('error', `Gemini connection failed: ${safeErr}`);
      return { ...this.state.geminiHealth };
    }
  }

  public async evaluateGameEvidence(params: {
    game: GameInventoryItem;
    report: GameQaReport;
    filesMap?: Record<string, string>;
  }): Promise<EvaluateGameEvidenceResult> {
    const existingFlight = this.analysisInFlightByGame.get(params.game.id);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = this.runEvaluateGameEvidence(params).finally(() => {
      this.analysisInFlightByGame.delete(params.game.id);
    });
    this.analysisInFlightByGame.set(params.game.id, promise);
    return promise;
  }

  private async runEvaluateGameEvidence(params: {
    game: GameInventoryItem;
    report: GameQaReport;
    filesMap?: Record<string, string>;
  }): Promise<EvaluateGameEvidenceResult> {
    const { game, report, filesMap } = params;
    this.syncCredentialStatus();

    const strictDraftCheck = verifyStrictPrivateUnpublishedDraft(game);
    const eligibleDraft = isPrivateDraftEligible(game) && strictDraftCheck.eligible;

    const hasEvidence =
      report.bugsDiscovered.length > 0 ||
      report.pageErrors.length > 0 ||
      report.consoleErrors.length > 0 ||
      report.networkErrors.length > 0 ||
      report.screenshots.length > 0 ||
      report.finalStatus === 'FAIL';

    if (!hasEvidence) {
      const standing = this.computeStandingStatus();
      this.state.status = standing;
      this.state.currentGameId = game.id;
      this.state.currentGameTitle = game.title;
      this.state.currentDiagnosis = 'Missing or insufficient QA evidence; no bugs confirmed.';
      this.state.latestExplanation =
        'QA report contained zero discovered bugs, errors, or screenshots. Repair skipped safely.';
      this.log(
        'info',
        `Skipped AI repair proposal for "${game.title}" due to missing/passing QA evidence.`,
        game.id,
        game.title
      );
      this.persist();
      return {
        analysisSucceeded: true,
        modelUsed: null,
        usedFallbackModel: false,
        evidenceSufficient: false,
        isGenuineBug: false,
        harmlessWarnings: [],
        diagnosis: this.state.currentDiagnosis,
        recommendedAction: 'ignore',
        explanation: this.state.latestExplanation,
      };
    }

    if (!this.state.geminiHealth.configured && !(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) {
      const msg = 'GEMINI_API_KEY is missing or unconfigured on the server.';
      this.state.status = 'error';
      this.state.currentGameId = game.id;
      this.state.currentGameTitle = game.title;
      this.state.currentDiagnosis = `AI analysis blocked: ${msg}`;
      this.state.latestError = msg;
      this.state.recoveryStatus = 'Configure GEMINI_API_KEY to enable Gemini diagnostics.';
      this.log('error', `Cannot analyze "${game.title}": ${msg}`, game.id, game.title);
      this.persist();
      return {
        analysisSucceeded: false,
        modelUsed: null,
        usedFallbackModel: false,
        evidenceSufficient: true,
        isGenuineBug: false,
        harmlessWarnings: [],
        diagnosis: this.state.currentDiagnosis,
        recommendedAction: 'review',
        explanation: 'AI Brain cannot analyze QA evidence while Gemini credentials are missing.',
        error: msg,
      };
    }

    this.state.status = 'analysing';
    this.state.currentGameId = game.id;
    this.state.currentGameTitle = game.title;
    this.state.currentDiagnosis = `Analyzing QA evidence for "${game.title}" (${report.bugsDiscovered.length} issue(s))…`;
    this.log(
      'info',
      `AI Brain started evidence analysis for "${game.title}"`,
      game.id,
      game.title
    );

    try {
      const screenshotParts: Array<{ inlineData: { mimeType: string; data: string } }> = [];
      for (const screenshot of report.screenshots.slice(0, 3)) {
        const buf = this.readScreenshot(screenshot.id);
        if (buf && buf.length > 0) {
          screenshotParts.push({
            inlineData: {
              mimeType: 'image/png',
              data: buf.toString('base64'),
            },
          });
        }
      }

      const requiresVision = screenshotParts.length > 0;
      let candidateModels = await this.ensureDiscoveredCandidateModels({
        capability: requiresVision ? 'multimodal_vision' : 'text_json',
      });

      let attachScreenshots = requiresVision;
      if (candidateModels.length === 0 && requiresVision) {
        // Fallback safely to text-only evidence if only text-capable models exist
        candidateModels = await this.ensureDiscoveredCandidateModels({
          capability: 'text_json',
        });
        if (candidateModels.length > 0) {
          attachScreenshots = false;
          this.log(
            'warning',
            `Selected models for "${game.title}" do not advertise vision support; analyzing textual QA logs and source only.`,
            game.id,
            game.title
          );
        }
      }

      if (candidateModels.length === 0 && !(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) {
        const noModelMsg =
          this.state.geminiHealth.lastError ||
          'No compatible Gemini content-generation models available from discovery.';
        const safeErr = this.applyAllModelsFailedState(
          new Error(noModelMsg),
          'evidence evaluation'
        );
        this.state.currentDiagnosis = `AI analysis deferred safely: ${safeErr}`;
        this.log(
          'error',
          `Cannot analyze "${game.title}": ${safeErr}`,
          game.id,
          game.title
        );
        return {
          analysisSucceeded: false,
          modelUsed: null,
          usedFallbackModel: false,
          evidenceSufficient: true,
          isGenuineBug: false,
          harmlessWarnings: [],
          diagnosis: this.state.currentDiagnosis,
          recommendedAction: 'review',
          explanation:
            'No compatible Gemini models were available from model discovery. QA report preserved safely.',
          error: safeErr,
        };
      }

      const errorContext = [
        ...report.bugsDiscovered.map(
          (b) =>
            `[BUG / ${b.severity.toUpperCase()} / ${b.category}] ${b.message} (Evidence: ${b.evidence || 'none'})`
        ),
        ...report.pageErrors.map((e) => `[PAGE ERROR] ${e}`),
        ...report.consoleErrors.map((e) => `[CONSOLE ERROR] ${e}`),
        ...report.networkErrors.map((e) => `[NETWORK ERROR] ${e}`),
        ...(report.reviewReasons ?? []).map((r) => `[REVIEW REASON] ${r}`),
      ].join('\n');

      const featureSummary = report.featuresTested
        .map((f) => `- ${f.name}: ${f.passed ? 'PASS' : 'FAIL'} (${f.detail})`)
        .join('\n');

      const fileSummary = filesMap
        ? Object.entries(filesMap)
            .map(([k, v]) => `--- FILE: ${k} (${v.length} bytes) ---\n${v.slice(0, 4000)}`)
            .join('\n\n')
            .slice(0, 25000)
        : 'Source files not provided in prompt context.';

      const prompt = `You are the core AI intelligence brain inside an automated Astrocade QA testing system.
Game: "${game.title}" (ID: ${game.id}, PublishedStatus: ${game.publishedStatus}, DraftStatus: ${game.draftStatus}, EligiblePrivateDraft: ${eligibleDraft})
QA Test Status: ${report.finalStatus} (RealGameplayExecuted: ${report.realGameplayExecuted})
Feature Checks:
${featureSummary || 'None'}

Discovered Bugs & Errors:
${errorContext || 'None'}

Source Code Excerpts:
${fileSummary}

Task:
1. Distinguish genuine actionable bugs (HUD text overlaps, character sprite collisions, runtime JS errors, broken controls, failed start flows) from harmless warnings (benign telemetry/analytics logs, favicon 404, non-blocking warnings).
2. List any harmless warnings separately in harmlessWarnings.
3. Verify whether the QA evidence is sufficient (evidenceSufficient).
4. Recommend 'repair' ONLY if isGenuineBug is true, evidenceSufficient is true, and EligiblePrivateDraft is true. Recommend 'review' if published/uncertain, or 'ignore' if only harmless warnings exist.
5. Provide a clear technical diagnosis and explanation.

Return strict JSON matching the schema.`;

      const parts: Array<
        | { text: string }
        | { inlineData: { mimeType: string; data: string } }
      > = attachScreenshots ? [...screenshotParts] : [];
      parts.push({
        text: `${prompt}\n\nAttached PNG screenshots: ${attachScreenshots ? screenshotParts.length : 0}.`,
      });

      const primaryCandidate = candidateModels[0] ?? 'gemini-unavailable';

      interface ParsedAnalysisPayload {
        isGenuineBug?: boolean;
        evidenceSufficient?: boolean;
        harmlessWarnings?: string[];
        diagnosis?: string;
        recommendedAction?: 'repair' | 'review' | 'ignore';
        explanation?: string;
      }

      let modelUsed = '';
      let parsed: ParsedAnalysisPayload;
      let usedFallback = false;
      try {
        const generated =
        await generateWithGeminiModelFallback<ParsedAnalysisPayload>(
          async (model) => {
            const response = await this.invokeGemini({
              model,
              contents: { parts },
              systemInstruction:
                'You are a rigorous QA intelligence engine. Distinguish genuine bugs from harmless warnings objectively and return valid JSON.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  isGenuineBug: { type: Type.BOOLEAN },
                  evidenceSufficient: { type: Type.BOOLEAN },
                  harmlessWarnings: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                  diagnosis: { type: Type.STRING },
                  recommendedAction: {
                    type: Type.STRING,
                    description: "'repair', 'review', or 'ignore'",
                  },
                  explanation: { type: Type.STRING },
                },
                required: [
                  'isGenuineBug',
                  'evidenceSufficient',
                  'harmlessWarnings',
                  'diagnosis',
                  'recommendedAction',
                  'explanation',
                ],
              },
            });

            const rawText = response.text?.trim() ?? '';
            if (!rawText) {
              throw new InvalidGeminiResponseError(
                `Gemini model "${model}" returned an empty response body.`
              );
            }
            try {
              const obj = JSON.parse(rawText) as ParsedAnalysisPayload;
              if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
                throw new InvalidGeminiResponseError(
                  `Gemini model "${model}" returned non-object JSON payload.`
                );
              }
              return obj;
            } catch (parseErr) {
              if (parseErr instanceof InvalidGeminiResponseError) throw parseErr;
              throw new InvalidGeminiResponseError(
                `Gemini model "${model}" returned malformed JSON response.`
              );
            }
          },
          {
            ...this.retryOptions,
            models: candidateModels,
            onModelFailed: (record, classified) => {
              this.registry.markModelFailed(record.model, classified.message, {
                permanent: classified.category === 'model_not_found',
              });
            },
            onModelNotFound: async () => {
              const refreshed = await this.registry.discoverModels({
                forceRefresh: true,
                bypassMinInterval: true,
              });
              const cap: GeminiTaskCapability = attachScreenshots
                ? 'multimodal_vision'
                : 'text_json';
              const nextCandidates = this.registry
                .getOrderedCandidatesForTask(cap)
                .map((m) => m.id);
              return nextCandidates.length > 0
                ? nextCandidates
                : refreshed.compatibleModels.map((m) => m.id);
            },
          }
        );
        modelUsed = generated.model;
        parsed = generated.result;
        usedFallback = generated.usedFallback;
      } catch (geminiError) {
        if (!(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) throw geminiError;
        const fallback = await generateWithAiFallback<string>({
          systemInstruction: 'You are a rigorous QA intelligence engine. Distinguish genuine bugs from harmless warnings objectively and return valid JSON only.',
          contents: { parts },
          jsonMode: true,
        });
        const fallbackPayload = JSON.parse(fallback.result) as ParsedAnalysisPayload;
        if (!fallbackPayload || typeof fallbackPayload !== 'object' || Array.isArray(fallbackPayload)) {
          throw new Error('Secondary provider returned a non-object JSON QA analysis payload.');
        }
        modelUsed = `${fallback.provider}:${fallback.model}`;
        parsed = fallbackPayload;
        usedFallback = true;
        this.log('warning', `Gemini unavailable for "${game.title}"; ${fallback.provider} fallback completed the text-based QA diagnosis.`, game.id, game.title);
      }
      if (!modelUsed.startsWith('groq:') && !modelUsed.startsWith('theta:') && !modelUsed.startsWith('openrouter:')) {
        this.registry.markModelSucceeded(modelUsed);
        this.syncDiscoveryFieldsIntoSnapshot();
      }

      const usedFallbackModel = usedFallback || modelUsed !== primaryCandidate;
      const now = new Date().toISOString();

      this.state.geminiHealth.lastCheckedAt = now;
      this.state.geminiHealth.lastSuccessfulRequestAt = now;
      this.state.geminiHealth.lastError = null;
      this.state.geminiHealth.quotaError = null;
      this.state.geminiHealth.activeModel = modelUsed;
      this.state.geminiHealth.selectedModel = modelUsed;

      if (usedFallbackModel) {
        this.state.geminiHealth.primaryModelStatus = 'failed';
        this.state.geminiHealth.fallbackModel = modelUsed;
        this.state.geminiHealth.fallbackModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'degraded_fallback';
        this.state.geminiHealth.automaticRecoveryActive = true;
        this.state.recoveryStatus = `Automatic recovery active: primary ${primaryCandidate} unavailable; analysis completed using ${modelUsed}.`;
      } else {
        this.state.geminiHealth.primaryModelStatus = 'available';
        if (this.state.geminiHealth.fallbackModel) {
          this.state.geminiHealth.fallbackModelStatus = 'available';
        }
        this.state.geminiHealth.connectionStatus = 'connected';
        this.state.geminiHealth.automaticRecoveryActive = false;
        this.state.recoveryStatus = `Discovered model ${modelUsed} operational.`;
      }

      const harmlessWarnings = Array.isArray(parsed.harmlessWarnings)
        ? parsed.harmlessWarnings.filter((w): w is string => typeof w === 'string')
        : [];
      const isGenuineBug = Boolean(parsed.isGenuineBug);
      const evidenceSufficient =
        typeof parsed.evidenceSufficient === 'boolean' ? parsed.evidenceSufficient : true;

      let recommendedAction: 'repair' | 'review' | 'ignore' =
        parsed.recommendedAction === 'repair' ||
        parsed.recommendedAction === 'review' ||
        parsed.recommendedAction === 'ignore'
          ? parsed.recommendedAction
          : isGenuineBug
            ? 'review'
            : 'ignore';

      // Permanent safety overrides regardless of model output
      let safetyNote = '';
      if (!isGenuineBug || !evidenceSufficient) {
        if (recommendedAction === 'repair') {
          recommendedAction = 'ignore';
          safetyNote = ' [Safety override: no genuine actionable bug confirmed]';
        }
      } else if (!eligibleDraft && recommendedAction === 'repair') {
        recommendedAction = 'review';
        safetyNote = ` [Safety override: published/non-draft game repair rejected (${strictDraftCheck.reason})]`;
      } else if (this.hasAlreadyRepaired(game.id) && recommendedAction === 'repair') {
        recommendedAction = 'review';
        safetyNote = ' [Safety override: duplicate repair prevented for already-repaired draft]';
      }

      const diagnosis = sanitizeDiagnosticText(
        (parsed.diagnosis ||
          (isGenuineBug ? 'Confirmed bug identified.' : 'No genuine actionable bug found.')) +
          safetyNote
      );
      const explanation = sanitizeDiagnosticText(
        parsed.explanation || 'AI completed diagnostic analysis.'
      );

      this.state.currentDiagnosis = diagnosis;
      this.state.latestExplanation = explanation;
      this.state.latestError = null;
      this.state.lastSuccessfulAnalysisAt = now;
      if (isGenuineBug && report.bugsDiscovered.length > 0) {
        this.state.bugsIdentified += report.bugsDiscovered.length;
      }
      if (harmlessWarnings.length > 0) {
        this.state.harmlessWarningsIgnored += harmlessWarnings.length;
      }
      this.state.status = 'online';

      this.log(
        isGenuineBug ? 'success' : 'info',
        `AI (${modelUsed}) diagnosed "${game.title}": ${diagnosis} [Action: ${recommendedAction}]`,
        game.id,
        game.title
      );
      this.persist();

      return {
        analysisSucceeded: true,
        modelUsed,
        usedFallbackModel,
        evidenceSufficient,
        isGenuineBug,
        harmlessWarnings,
        diagnosis,
        recommendedAction,
        explanation,
      };
    } catch (err) {
      const msg = this.applyAllModelsFailedState(err, 'evidence analysis');
      this.state.currentDiagnosis = `AI analysis failed safely: ${msg}`;
      this.log('error', `AI diagnosis failed for "${game.title}": ${msg}`, game.id, game.title);
      this.persist();

      return {
        analysisSucceeded: false,
        modelUsed: null,
        usedFallbackModel: false,
        evidenceSufficient: true,
        isGenuineBug: false,
        harmlessWarnings: [],
        diagnosis: this.state.currentDiagnosis,
        recommendedAction: 'review',
        explanation:
          'Primary and configured fallback AI providers could not complete diagnostic analysis. Existing QA results preserved without unverified repairs.',
        error: msg,
      };
    }
  }

  public async generateChatReply(params: {
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
    userMessage: string;
    groundingContextText: string;
  }): Promise<{
    ok: boolean;
    reply?: string;
    modelUsed: string | null;
    usedFallbackModel: boolean;
    connectionStatus: GeminiConnectionStatus;
    error?: string;
    errorCode?:
      | 'GEMINI_API_KEY_MISSING'
      | 'GEMINI_QUOTA_EXCEEDED'
      | 'GEMINI_UNAVAILABLE'
      | 'GEMINI_AUTH_ERROR'
      | 'GEMINI_CHAT_FAILED';
  }> {
    this.syncCredentialStatus();

    if (!this.state.geminiHealth.configured && !(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) {
      const msg = 'GEMINI_API_KEY is missing or unconfigured on the server.';
      this.state.status = 'error';
      this.state.latestError = msg;
      this.state.geminiHealth.lastError = msg;
      this.state.recoveryStatus = 'Configure GEMINI_API_KEY in server environment secrets.';
      this.log('error', `AI Chat blocked: ${msg}`);
      this.persist();
      return {
        ok: false,
        modelUsed: null,
        usedFallbackModel: false,
        connectionStatus: this.state.geminiHealth.connectionStatus,
        error: msg,
        errorCode: 'GEMINI_API_KEY_MISSING',
      };
    }

    const candidateModels = await this.ensureDiscoveredCandidateModels({
      capability: 'text_json',
    });

    if (candidateModels.length === 0 && !(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) {
      const noModelMsg =
        this.state.geminiHealth.lastError ||
        'No compatible Gemini content-generation models are currently available from model discovery.';
      const safeErr = this.applyAllModelsFailedState(new Error(noModelMsg), 'AI chat');
      const conn = this.state.geminiHealth.connectionStatus;
      this.log('error', `AI Chat unavailable: ${safeErr}`);
      return {
        ok: false,
        modelUsed: null,
        usedFallbackModel: false,
        connectionStatus: conn,
        error: safeErr,
        errorCode:
          conn === 'quota_limited'
            ? 'GEMINI_QUOTA_EXCEEDED'
            : conn === 'error'
              ? 'GEMINI_AUTH_ERROR'
              : 'GEMINI_UNAVAILABLE',
      };
    }

    const primaryCandidate = candidateModels[0] ?? 'gemini-unavailable';
    const recentHistory = params.conversationHistory.slice(-16);
    const contents = [
      ...recentHistory.map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.content }],
      })),
      {
        role: 'user',
        parts: [{ text: params.userMessage }],
      },
    ];

    const systemInstruction = `You are the Embedded AI Brain inside the Astrocade QA Automation application.
You help the user understand real data from this application through a natural, clear, technical-but-accessible conversation.

STRICT GROUNDING & HONESTY RULES:
1. Base all factual answers ONLY on the live application context provided below and the current conversation history.
2. NEVER invent, guess, or extrapolate game titles, game IDs, QA test outcomes, bugs, console errors, repairs, retest outcomes, or model/connection statuses.
3. If the inventory has not been loaded yet, or a requested game/report/record is missing or unavailable in the context, state that clearly and honestly.

STRICT READ-ONLY CHAT SAFETY:
4. Chat is strictly read-only. You MUST NEVER claim to publish, create, remix, restore, rename, thumbnail, delete, update, upload assets to, or repair any game, nor trigger autonomous QA runs or scheduled automation from chat.
5. All 8 prohibited MCP operations (publish_game, create_game, remix_game, restore_version, set_thumbnail, delete_game, update_game, upload_asset) remain permanently blocked, and save_draft may ONLY run through the separately authorized QA workflow outside chat.
6. If the user asks you to perform any mutating action, refuse politely, clarify that chat is strictly read-only, and still provide any helpful diagnostic explanation grounded in the context.

LIVE APPLICATION CONTEXT SNAPSHOT:
${params.groundingContextText}`;

    try {
      let modelUsed = '';
      let replyText = '';
      let usedFallback = false;
      try {
        const generated =
        await generateWithGeminiModelFallback<string>(
          async (model) => {
            const response = await this.invokeGemini({
              model,
              contents,
              systemInstruction,
              thinkingLow: model.startsWith('gemini-4'),
              timeoutMs: 25_000,
            });
            const text = response.text?.trim() ?? '';
            if (!text) {
              throw new InvalidGeminiResponseError(
                `Gemini model "${model}" returned an empty chat response.`
              );
            }
            return text;
          },
          {
            ...this.retryOptions,
            models: candidateModels,
            onModelFailed: (record, classified) => {
              this.registry.markModelFailed(record.model, classified.message, {
                permanent: classified.category === 'model_not_found',
              });
            },
            onModelNotFound: async () => {
              const refreshed = await this.registry.discoverModels({
                forceRefresh: true,
                bypassMinInterval: true,
              });
              const nextCandidates = this.registry
                .getOrderedCandidatesForTask('text_json')
                .map((m) => m.id);
              return nextCandidates.length > 0
                ? nextCandidates
                : refreshed.compatibleModels.map((m) => m.id);
            },
          }
        );
        modelUsed = generated.model;
        replyText = generated.result;
        usedFallback = generated.usedFallback;
      } catch (geminiError) {
        if (!(process.env.GROQ_API_KEY?.trim() || (process.env.THETA_ENABLE_FALLBACK === 'true' && process.env.THETA_API_KEY?.trim() && process.env.THETA_MODEL?.trim()) || process.env.OPENROUTER_API_KEY?.trim())) throw geminiError;
        const fallback = await generateWithAiFallback<string>({
          systemInstruction,
          contents,
        });
        modelUsed = `${fallback.provider}:${fallback.model}`;
        replyText = fallback.result;
        usedFallback = true;
        this.log('warning', `Gemini unavailable for AI chat; ${fallback.provider} fallback responded using ${fallback.model}.`);
      }
      if (!modelUsed.startsWith('groq:') && !modelUsed.startsWith('theta:') && !modelUsed.startsWith('openrouter:')) {
        this.registry.markModelSucceeded(modelUsed);
        this.syncDiscoveryFieldsIntoSnapshot();
      }

      const usedFallbackModel = usedFallback || modelUsed !== primaryCandidate;
      const now = new Date().toISOString();
      this.state.geminiHealth.lastCheckedAt = now;
      this.state.geminiHealth.lastSuccessfulRequestAt = now;
      this.state.geminiHealth.lastError = null;
      this.state.geminiHealth.quotaError = null;
      this.state.geminiHealth.activeModel = modelUsed;
      this.state.geminiHealth.selectedModel = modelUsed;
      this.state.latestError = null;

      if (usedFallbackModel) {
        this.state.geminiHealth.primaryModelStatus = 'failed';
        this.state.geminiHealth.fallbackModel = modelUsed;
        this.state.geminiHealth.fallbackModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'degraded_fallback';
        this.state.geminiHealth.automaticRecoveryActive = true;
        this.state.recoveryStatus = `Automatic recovery active: primary ${primaryCandidate} unavailable; chat completed using ${modelUsed}.`;
      } else {
        this.state.geminiHealth.primaryModelStatus = 'available';
        if (this.state.geminiHealth.fallbackModel) {
          this.state.geminiHealth.fallbackModelStatus = 'available';
        }
        this.state.geminiHealth.connectionStatus = 'connected';
        this.state.geminiHealth.automaticRecoveryActive = false;
        this.state.recoveryStatus = `Discovered model ${modelUsed} operational.`;
      }

      this.state.status = 'online';
      this.log(
        'info',
        `AI Chat responded via ${modelUsed}${usedFallbackModel ? ' (automatic fallback)' : ''}.`
      );
      this.persist();

      return {
        ok: true,
        reply: sanitizeDiagnosticText(replyText),
        modelUsed,
        usedFallbackModel,
        connectionStatus: this.state.geminiHealth.connectionStatus,
      };
    } catch (err) {
      const classified = classifyGeminiError(err);
      const safeErr = this.applyAllModelsFailedState(err, 'AI chat');
      this.log('error', `AI Chat request failed safely: ${safeErr}`);
      this.persist();

      return {
        ok: false,
        modelUsed: null,
        usedFallbackModel: false,
        connectionStatus: this.state.geminiHealth.connectionStatus,
        error: safeErr,
        errorCode: classified.isAuthError
          ? 'GEMINI_AUTH_ERROR'
          : classified.isQuotaError
            ? 'GEMINI_QUOTA_EXCEEDED'
            : 'GEMINI_UNAVAILABLE',
      };
    }
  }

  public recordExternalGeminiSuccess(modelId: string): void {
    this.registry.markModelSucceeded(modelId);
    this.syncDiscoveryFieldsIntoSnapshot();
    const now = new Date().toISOString();
    this.state.geminiHealth.activeModel = modelId;
    this.state.geminiHealth.selectedModel = modelId;
    this.state.geminiHealth.lastSuccessfulRequestAt = now;
    this.state.geminiHealth.lastCheckedAt = now;
    this.state.geminiHealth.lastError = null;
    this.state.geminiHealth.quotaError = null;
    if (this.state.geminiHealth.primaryModel === modelId) {
      this.state.geminiHealth.primaryModelStatus = 'available';
      this.state.geminiHealth.connectionStatus = 'connected';
      this.state.geminiHealth.automaticRecoveryActive = false;
    } else {
      this.state.geminiHealth.fallbackModel = modelId;
      this.state.geminiHealth.fallbackModelStatus = 'available';
      this.state.geminiHealth.connectionStatus = 'degraded_fallback';
      this.state.geminiHealth.automaticRecoveryActive = true;
    }
    if (this.state.status === 'error') {
      this.state.status = 'online';
    }
    this.persist();
  }

  public recordExternalModelFailure(
    modelId: string,
    message: string,
    permanent = false
  ): void {
    this.registry.markModelFailed(modelId, message, { permanent });
    this.syncDiscoveryFieldsIntoSnapshot();
  }

  public async refreshAfterModelNotFound(): Promise<string[]> {
    const refreshed = await this.registry.discoverModels({
      forceRefresh: true,
      bypassMinInterval: true,
    });
    this.syncDiscoveryFieldsIntoSnapshot();
    return refreshed.compatibleModels.map((m) => m.id);
  }

  public beginRepair(game: GameInventoryItem): { allowed: boolean; reason?: string } {
    const strictCheck = verifyStrictPrivateUnpublishedDraft(game);
    if (!isPrivateDraftEligible(game) || !strictCheck.eligible) {
      const reason = `Published/non-draft repair rejected for "${game.title}": ${strictCheck.reason}`;
      this.log('warning', reason, game.id, game.title);
      this.persist();
      return { allowed: false, reason };
    }
    if (this.hasAlreadyRepaired(game.id)) {
      const reason = `Duplicate repair prevented for "${game.title}" (${game.id}): already repaired in AI Brain history.`;
      this.log('warning', reason, game.id, game.title);
      this.persist();
      return { allowed: false, reason };
    }

    this.state.status = 'repairing';
    this.state.currentGameId = game.id;
    this.state.currentGameTitle = game.title;
    this.log(
      'info',
      `AI Brain supervising private-draft repair for "${game.title}".`,
      game.id,
      game.title
    );
    this.persist();
    return { allowed: true };
  }

  public recordRepairAttempt(
    gameId: string,
    gameTitle: string,
    success: boolean,
    summary: string,
    options?: { retestPassed?: boolean }
  ): void {
    const cleanSummary = sanitizeDiagnosticText(summary);
    const retestPassed = options?.retestPassed ?? success;
    this.state.repairsAttempted++;

    if (success && retestPassed) {
      this.state.successfulRepairs++;
      if (!this.state.repairedGameIds.includes(gameId)) {
        this.state.repairedGameIds.push(gameId);
      }
      this.state.latestError = null;
      this.state.recoveryStatus = `Repair and retest succeeded for "${gameTitle}".`;
      this.log(
        'success',
        `AI successfully repaired "${gameTitle}": ${cleanSummary}`,
        gameId,
        gameTitle
      );
    } else {
      this.state.failedRepairs++;
      this.state.latestError = cleanSummary;
      this.state.recoveryStatus = `Repair or retest failed for "${gameTitle}"; flagged for manual review without retrying.`;
      this.recordAwaitingInvestigation(gameId, gameTitle);
      this.log(
        'error',
        `AI repair/retest failed for "${gameTitle}": ${cleanSummary}`,
        gameId,
        gameTitle
      );
    }

    this.state.status = this.computeStandingStatus();
    this.state.updatedAt = new Date().toISOString();
    this.persist();
  }

  public recordAwaitingInvestigation(gameId: string, gameTitle: string): void {
    if (!this.state.gamesAwaitingInvestigation.includes(gameId)) {
      this.state.gamesAwaitingInvestigation.push(gameId);
      this.log(
        'warning',
        `Game "${gameTitle}" flagged awaiting further AI investigation.`,
        gameId,
        gameTitle
      );
      this.persist();
    }
  }
}

export function createAiBrainService(options?: AiBrainServiceOptions): AiBrainService {
  return new AiBrainService(options);
}

export const aiBrainService = new AiBrainService();

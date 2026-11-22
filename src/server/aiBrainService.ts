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
  DEFAULT_GEMINI_REPAIR_MODELS,
  generateWithGeminiModelFallback,
  type GeminiRetryOptions,
} from './geminiRetry.ts';
import { readScreenshotBuffer } from './qaStore.ts';

export type AiBrainStatus = 'online' | 'idle' | 'analysing' | 'repairing' | 'error';

export type GeminiConnectionStatus =
  | 'connected'
  | 'degraded_fallback'
  | 'error'
  | 'unconfigured'
  | 'unverified';

export type ModelHealthStatus = 'available' | 'failed' | 'unverified';

export type SubsystemHealthStatus = 'healthy' | 'degraded' | 'offline' | 'unknown';

export interface GeminiHealthSnapshot {
  configured: boolean;
  connectionStatus: GeminiConnectionStatus;
  primaryModel: string;
  fallbackModel: string;
  primaryModelStatus: ModelHealthStatus;
  fallbackModelStatus: ModelHealthStatus;
  activeModel: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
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
  invokeModel?: (req: GeminiInvokeRequest) => Promise<{ text?: string }>;
  readScreenshot?: (screenshotId: string) => Buffer | null;
  retryOptions?: Omit<GeminiRetryOptions, 'models'>;
  models?: readonly string[];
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
  private readonly models: readonly string[];
  private readonly persistToDisk: boolean;
  private readonly stateFilePath: string;
  private state: AiBrainState;
  private verifyInFlight: Promise<GeminiHealthSnapshot> | null = null;

  constructor(options: AiBrainServiceOptions = {}) {
    this.getApiKey = options.getApiKey ?? (() => process.env.GEMINI_API_KEY);
    this.invokeModelOverride = options.invokeModel;
    this.readScreenshot = options.readScreenshot ?? readScreenshotBuffer;
    this.retryOptions = options.retryOptions;
    this.models =
      options.models && options.models.length > 0
        ? options.models
        : DEFAULT_GEMINI_REPAIR_MODELS;
    this.persistToDisk = options.persistToDisk ?? true;
    this.stateFilePath = options.stateFilePath ?? DEFAULT_AI_BRAIN_STATE_FILE;

    this.state = this.createInitialState();
    if (this.persistToDisk) {
      this.loadPersistedState();
    }
    this.syncCredentialStatus();
  }

  private createInitialState(): AiBrainState {
    const primaryModel = this.models[0] ?? 'gemini-4-hydrogen';
    const fallbackModel = this.models[1] ?? 'gemini-3.1-flash-lite';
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
        'Embedded AI Brain initialized and standing by to supervise QA diagnostics and private draft repair.',
      latestError: configured
        ? null
        : 'GEMINI_API_KEY is missing or unconfigured on the server.',
      recoveryStatus: configured
        ? 'Awaiting initial Gemini connection check or QA evidence.'
        : 'Configure GEMINI_API_KEY in server environment secrets.',
      lastSuccessfulAnalysisAt: null,
      geminiHealth: {
        configured,
        connectionStatus: configured ? 'unverified' : 'unconfigured',
        primaryModel,
        fallbackModel,
        primaryModelStatus: 'unverified',
        fallbackModelStatus: 'unverified',
        activeModel: null,
        lastCheckedAt: null,
        lastError: configured
          ? null
          : 'GEMINI_API_KEY is missing or unconfigured on the server.',
      },
      controlledCandidate: null,
      activityLog: [
        {
          id: `log-init-${Date.now()}`,
          timestamp: now,
          level: configured ? 'info' : 'error',
          message: configured
            ? 'Embedded AI Brain initialized inside Astrocade QA Automation engine.'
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

  private syncCredentialStatus(): void {
    const configured = isValidApiKeyValue(this.getApiKey());
    this.state.geminiHealth.configured = configured;
    if (!configured) {
      this.state.status = 'error';
      this.state.geminiHealth.connectionStatus = 'unconfigured';
      this.state.geminiHealth.primaryModelStatus = 'unverified';
      this.state.geminiHealth.fallbackModelStatus = 'unverified';
      this.state.geminiHealth.activeModel = null;
      this.state.geminiHealth.lastError =
        'GEMINI_API_KEY is missing or unconfigured on the server.';
      this.state.latestError = this.state.geminiHealth.lastError;
      this.state.recoveryStatus = 'Configure GEMINI_API_KEY in server environment secrets.';
    } else if (this.state.geminiHealth.connectionStatus === 'unconfigured') {
      this.state.status = 'idle';
      this.state.geminiHealth.connectionStatus = 'unverified';
      this.state.geminiHealth.lastError = null;
      this.state.latestError = null;
    }
  }

  private computeStandingStatus(): AiBrainStatus {
    const conn = this.state.geminiHealth.connectionStatus;
    if (!this.state.geminiHealth.configured || conn === 'error' || conn === 'unconfigured') {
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
      geminiHealth: { ...this.state.geminiHealth },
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
      geminiHealth: { ...g },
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
            reject(new Error(`Gemini request timed out after ${timeoutMs}ms (model: ${req.model})`));
          }, timeoutMs);
        }),
      ]);
      return { text: res.text };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public async verifyGeminiConnection(options?: {
    checkFallbackAvailability?: boolean;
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
  }): Promise<GeminiHealthSnapshot> {
    this.syncCredentialStatus();
    const now = new Date().toISOString();
    const primaryModel = this.models[0] ?? 'gemini-4-hydrogen';
    const fallbackModel = this.models[1] ?? 'gemini-3.1-flash-lite';

    if (!this.state.geminiHealth.configured) {
      this.state.status = 'error';
      this.state.geminiHealth.lastCheckedAt = now;
      this.log('error', 'Gemini verification failed: GEMINI_API_KEY is not configured.');
      this.persist();
      return { ...this.state.geminiHealth };
    }

    try {
      const { model: modelUsed } = await generateWithGeminiModelFallback(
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
          models: this.models,
        }
      );

      this.state.geminiHealth.lastCheckedAt = new Date().toISOString();
      this.state.geminiHealth.lastError = null;
      this.state.geminiHealth.activeModel = modelUsed;
      this.state.latestError = null;

      if (modelUsed === primaryModel) {
        this.state.geminiHealth.primaryModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'connected';
        this.state.recoveryStatus = `Primary model ${primaryModel} verified online.`;

        if (options?.checkFallbackAvailability && fallbackModel) {
          try {
            await this.invokeGemini({
              model: fallbackModel,
              contents: 'Respond with OK.',
              systemInstruction: 'Return only OK.',
              timeoutMs: 10_000,
            });
            this.state.geminiHealth.fallbackModelStatus = 'available';
            this.state.recoveryStatus = `Primary (${primaryModel}) and fallback (${fallbackModel}) both verified online.`;
          } catch {
            this.state.geminiHealth.fallbackModelStatus = 'failed';
          }
        }
      } else {
        this.state.geminiHealth.primaryModelStatus = 'failed';
        this.state.geminiHealth.fallbackModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'degraded_fallback';
        this.state.recoveryStatus = `Primary model ${primaryModel} failed; recovered via fallback ${modelUsed}.`;
      }

      this.state.status = 'online';
      this.log('success', this.state.recoveryStatus);
      this.persist();
      return { ...this.state.geminiHealth };
    } catch (err) {
      const safeErr = sanitizeDiagnosticText(
        err instanceof Error ? err.message : String(err)
      );
      this.state.status = 'error';
      this.state.geminiHealth.lastCheckedAt = new Date().toISOString();
      this.state.geminiHealth.connectionStatus = 'error';
      this.state.geminiHealth.primaryModelStatus = 'failed';
      this.state.geminiHealth.fallbackModelStatus = 'failed';
      this.state.geminiHealth.activeModel = null;
      this.state.geminiHealth.lastError = safeErr;
      this.state.latestError = safeErr;
      this.state.recoveryStatus =
        'Gemini connection failed across primary and fallback models. AI Brain set to error state.';
      this.log('error', `Gemini connection failed: ${safeErr}`);
      this.persist();
      return { ...this.state.geminiHealth };
    }
  }

  public async evaluateGameEvidence(params: {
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

    if (!this.state.geminiHealth.configured) {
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
      > = [];

      let attachedScreenshots = 0;
      for (const screenshot of report.screenshots.slice(0, 3)) {
        const buf = this.readScreenshot(screenshot.id);
        if (buf && buf.length > 0) {
          parts.push({
            inlineData: {
              mimeType: 'image/png',
              data: buf.toString('base64'),
            },
          });
          attachedScreenshots++;
        }
      }
      parts.push({
        text: `${prompt}\n\nAttached PNG screenshots: ${attachedScreenshots}.`,
      });

      const primaryModel = this.models[0] ?? 'gemini-4-hydrogen';
      const { model: modelUsed, result } = await generateWithGeminiModelFallback(
        (model) =>
          this.invokeGemini({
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
          }),
        {
          ...this.retryOptions,
          models: this.models,
        }
      );

      const parsed = JSON.parse(result.text ?? '{}') as {
        isGenuineBug?: boolean;
        evidenceSufficient?: boolean;
        harmlessWarnings?: string[];
        diagnosis?: string;
        recommendedAction?: 'repair' | 'review' | 'ignore';
        explanation?: string;
      };

      const usedFallbackModel = modelUsed !== primaryModel;
      const now = new Date().toISOString();

      this.state.geminiHealth.lastCheckedAt = now;
      this.state.geminiHealth.lastError = null;
      this.state.geminiHealth.activeModel = modelUsed;
      if (usedFallbackModel) {
        this.state.geminiHealth.primaryModelStatus = 'failed';
        this.state.geminiHealth.fallbackModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'degraded_fallback';
        this.state.recoveryStatus = `Primary model ${primaryModel} failed; analysis completed using fallback ${modelUsed}.`;
      } else {
        this.state.geminiHealth.primaryModelStatus = 'available';
        this.state.geminiHealth.connectionStatus = 'connected';
        this.state.recoveryStatus = `Primary model ${modelUsed} operational.`;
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
        (parsed.diagnosis || (isGenuineBug ? 'Confirmed bug identified.' : 'No genuine actionable bug found.')) +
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
      const msg = sanitizeDiagnosticText(
        err instanceof Error ? err.message : String(err)
      );
      const now = new Date().toISOString();
      this.state.status = 'error';
      this.state.geminiHealth.lastCheckedAt = now;
      this.state.geminiHealth.connectionStatus = 'error';
      this.state.geminiHealth.primaryModelStatus = 'failed';
      this.state.geminiHealth.fallbackModelStatus = 'failed';
      this.state.geminiHealth.activeModel = null;
      this.state.geminiHealth.lastError = msg;
      this.state.latestError = msg;
      this.state.currentDiagnosis = `AI analysis failed safely: ${msg}`;
      this.state.recoveryStatus =
        'Gemini primary and fallback models failed. Stopped safely without unverified repairs.';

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
          'Gemini diagnostic analysis failed across primary and fallback models. Stopped safely.',
        error: msg,
      };
    }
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
    this.log('info', `AI Brain supervising private-draft repair for "${game.title}".`, game.id, game.title);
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
      this.log('success', `AI successfully repaired "${gameTitle}": ${cleanSummary}`, gameId, gameTitle);
    } else {
      this.state.failedRepairs++;
      this.state.latestError = cleanSummary;
      this.state.recoveryStatus = `Repair or retest failed for "${gameTitle}"; flagged for manual review without retrying.`;
      this.recordAwaitingInvestigation(gameId, gameTitle);
      this.log('error', `AI repair/retest failed for "${gameTitle}": ${cleanSummary}`, gameId, gameTitle);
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

import { GoogleGenAI, type Model } from '@google/genai';
import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';

export type GeminiTaskCapability = 'health_check' | 'text_json' | 'multimodal_vision';

export type GeminiDiscoveryStatus =
  | 'idle'
  | 'discovering'
  | 'ready'
  | 'failed'
  | 'unconfigured';

export type DiscoveredModelRuntimeStatus = 'ready' | 'active' | 'failed' | 'cooldown';

export interface DiscoveredGeminiModel {
  id: string;
  resourceName: string;
  displayName: string;
  description: string;
  supportedActions: string[];
  inputTokenLimit: number | null;
  outputTokenLimit: number | null;
  supportsTextGeneration: boolean;
  supportsStructuredJson: boolean;
  supportsVision: boolean;
  supportsThinkingLevel: boolean;
  rankScore: number;
  runtimeStatus: DiscoveredModelRuntimeStatus;
  cooldownUntil: number | null;
  lastError: string | null;
}

export interface DiscoveredGeminiModelSummary {
  id: string;
  displayName: string;
  supportsVision: boolean;
  supportsStructuredJson: boolean;
  runtimeStatus: DiscoveredModelRuntimeStatus;
  lastError: string | null;
}

export interface RawGeminiModelEntry {
  name?: string;
  displayName?: string;
  description?: string;
  supportedActions?: string[];
  supportedGenerationMethods?: string[];
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  thinking?: boolean;
}

export interface ModelDiscoveryResult {
  success: boolean;
  fromCache: boolean;
  discoveredAt: string;
  expiresAt: number;
  totalListedCount: number;
  compatibleModels: DiscoveredGeminiModel[];
  excludedCount: number;
  error: string | null;
}

export const DEFAULT_DISCOVERY_CACHE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MODEL_COOLDOWN_MS = 3 * 60 * 1000;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 12_000;

export function normalizeGeminiModelId(name: string): string {
  return name.trim().replace(/^models\//i, '');
}

function getModelActions(raw: RawGeminiModelEntry): string[] {
  const actions = Array.isArray(raw.supportedActions)
    ? raw.supportedActions
    : Array.isArray(raw.supportedGenerationMethods)
      ? raw.supportedGenerationMethods
      : [];
  return actions.map((a) => String(a).trim()).filter(Boolean);
}

const DEPRECATED_OR_INCOMPATIBLE_PATTERNS: RegExp[] = [
  /^gemini-1\./i,
  /^gemini-2\.0/i,
  /^gemini-pro(?:-vision)?$/i,
  /^gemini-ultra/i,
  /^text-bison/i,
  /^chat-bison/i,
  /^codechat-bison/i,
  /^aqa$/i,
  /embedding/i,
  /embed/i,
  /-tts\b/i,
  /-image\b/i,
  /^imagen-/i,
  /^veo-/i,
  /^lyria-/i,
  /^genie-/i,
  /nano-banana/i,
  /^gemini-omni/i,
  /^gemini-decision/i,
  /transcribe/i,
  /-live(?:-|$)/i,
  /native-audio/i,
  /robotics/i,
  /computer-use/i,
  /deep-research/i,
  /^gemma-/i,
  /^learnlm-/i,
];

const DEPRECATED_DESCRIPTION_PATTERN =
  /\b(deprecated|discontinued|retired|shut\s*down|legacy\s+model|no\s+longer\s+supported)\b/i;

const TEXT_ONLY_DESCRIPTION_PATTERN = /\b(text-only|text\s+input\s+only)\b/i;

export function isCompatibleGeminiContentModel(raw: RawGeminiModelEntry): boolean {
  const rawName = raw.name?.trim() ?? '';
  if (!rawName) return false;
  const id = normalizeGeminiModelId(rawName);
  if (!id) return false;

  // Exclude tuned endpoints / non-Gemini base identifiers unless clearly Gemini content models
  if (!/^gemini-/i.test(id)) {
    return false;
  }

  for (const pattern of DEPRECATED_OR_INCOMPATIBLE_PATTERNS) {
    if (pattern.test(id)) {
      return false;
    }
  }

  const description = raw.description?.trim() ?? '';
  if (description && DEPRECATED_DESCRIPTION_PATTERN.test(description)) {
    return false;
  }

  const actions = getModelActions(raw);
  const supportsGenerateContent = actions.some(
    (action) => action.toLowerCase() === 'generatecontent'
  );
  if (!supportsGenerateContent) {
    return false;
  }

  return true;
}

export function computeModelPreferenceScore(id: string): number {
  const lower = id.toLowerCase();
  let score = 0;

  // Primary capability tier: broadly available fast Flash / Hydrogen first,
  // then Flash-Lite, then Pro / paid-tier specialized reasoning models.
  if (/hydrogen/.test(lower)) {
    score += 320;
  } else if (/\bflash\b/.test(lower) && !/flash-lite/.test(lower) && !/lite/.test(lower)) {
    score += 300;
  } else if (/flash-lite/.test(lower) || /\blite\b/.test(lower)) {
    score += 220;
  } else if (/argon|neon|carbon/.test(lower)) {
    score += 120;
    if (/neon/.test(lower)) score -= 1;
    if (/carbon/.test(lower)) score -= 2;
  } else if (/\bpro\b/.test(lower)) {
    score += 110;
  } else {
    score += 80;
  }

  // Within each tier, prefer newer Gemini generation versions
  const genMatch = lower.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (genMatch) {
    const major = Number(genMatch[1]) || 0;
    const minor = Number(genMatch[2]) || 0;
    score += major * 10 + minor;
  }

  // Prefer canonical aliases over floating -latest / exp / customtools / numbered snapshots
  if (/-latest$/.test(lower)) score -= 15;
  if (/customtools/.test(lower)) score -= 20;
  if (/-\d{3}$/.test(lower)) score -= 6;
  if (/-exp(?:-|$)/.test(lower)) score -= 12;
  if (/-preview/.test(lower)) score -= 4;

  return score;
}

export function buildCompatibleModelRecord(raw: RawGeminiModelEntry): DiscoveredGeminiModel {
  const rawName = raw.name?.trim() ?? '';
  const id = normalizeGeminiModelId(rawName);
  const description = (raw.description ?? '').trim();
  const actions = getModelActions(raw);

  // Vision / multimodal support applies to Gemini 2.5/3/4 generateContent families unless marked text-only
  const supportsVision = !TEXT_ONLY_DESCRIPTION_PATTERN.test(description);
  const supportsStructuredJson = /^gemini-/i.test(id);
  const supportsThinkingLevel = /^gemini-4/i.test(id);

  return {
    id,
    resourceName: rawName.startsWith('models/') ? rawName : `models/${id}`,
    displayName: (raw.displayName ?? id).trim(),
    description,
    supportedActions: actions,
    inputTokenLimit: typeof raw.inputTokenLimit === 'number' ? raw.inputTokenLimit : null,
    outputTokenLimit: typeof raw.outputTokenLimit === 'number' ? raw.outputTokenLimit : null,
    supportsTextGeneration: true,
    supportsStructuredJson,
    supportsVision,
    supportsThinkingLevel,
    rankScore: computeModelPreferenceScore(id),
    runtimeStatus: 'ready',
    cooldownUntil: null,
    lastError: null,
  };
}

export function filterAndRankGeminiModels(rawEntries: RawGeminiModelEntry[]): {
  compatible: DiscoveredGeminiModel[];
  excludedCount: number;
} {
  const deduped = new Map<string, DiscoveredGeminiModel>();
  let excludedCount = 0;

  for (const entry of rawEntries) {
    if (!isCompatibleGeminiContentModel(entry)) {
      excludedCount += 1;
      continue;
    }
    const record = buildCompatibleModelRecord(entry);
    if (!deduped.has(record.id)) {
      deduped.set(record.id, record);
    }
  }

  const compatible = Array.from(deduped.values()).sort((a, b) => {
    if (b.rankScore !== a.rankScore) {
      return b.rankScore - a.rankScore;
    }
    return a.id.localeCompare(b.id);
  });

  return { compatible, excludedCount };
}

export function modelSupportsCapability(
  model: DiscoveredGeminiModel,
  capability: GeminiTaskCapability
): boolean {
  if (!model.supportsTextGeneration) return false;
  if (capability === 'text_json') {
    return model.supportsStructuredJson;
  }
  if (capability === 'multimodal_vision') {
    return model.supportsVision && model.supportsStructuredJson;
  }
  return true;
}

export function toDiscoveredModelSummary(
  model: DiscoveredGeminiModel
): DiscoveredGeminiModelSummary {
  return {
    id: model.id,
    displayName: model.displayName,
    supportsVision: model.supportsVision,
    supportsStructuredJson: model.supportsStructuredJson,
    runtimeStatus: model.runtimeStatus,
    lastError: model.lastError,
  };
}

export async function listGeminiModelsFromSdk(params: {
  apiKey: string;
  timeoutMs?: number;
}): Promise<RawGeminiModelEntry[]> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const ai = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const runList = async (): Promise<RawGeminiModelEntry[]> => {
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    const entries: RawGeminiModelEntry[] = [];
    for await (const item of pager as AsyncIterable<Model>) {
      entries.push({
        name: item.name,
        displayName: item.displayName,
        description: item.description,
        supportedActions: item.supportedActions,
        inputTokenLimit: item.inputTokenLimit,
        outputTokenLimit: item.outputTokenLimit,
        thinking: item.thinking,
      });
    }
    return entries;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runList(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Gemini model discovery timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface GeminiModelRegistryOptions {
  getApiKey: () => string | undefined;
  listModels?: (apiKey: string) => Promise<RawGeminiModelEntry[]>;
  cacheTtlMs?: number;
  cooldownMs?: number;
  minRefreshIntervalMs?: number;
  now?: () => number;
}

export class GeminiModelRegistry {
  private readonly getApiKey: () => string | undefined;
  private readonly listModelsFn: (apiKey: string) => Promise<RawGeminiModelEntry[]>;
  private readonly cacheTtlMs: number;
  private readonly cooldownMs: number;
  private readonly minRefreshIntervalMs: number;
  private readonly now: () => number;

  private models: DiscoveredGeminiModel[] = [];
  private totalListedCount = 0;
  private excludedCount = 0;
  private lastDiscoveredAt: string | null = null;
  private lastDiscoveryEpoch = 0;
  private expiresAt = 0;
  private lastDiscoveryError: string | null = null;
  private discoveryStatus: GeminiDiscoveryStatus = 'idle';
  private activeModelId: string | null = null;
  private inFlightDiscovery: Promise<ModelDiscoveryResult> | null = null;

  constructor(options: GeminiModelRegistryOptions) {
    this.getApiKey = options.getApiKey;
    this.listModelsFn =
      options.listModels ??
      ((apiKey: string) => listGeminiModelsFromSdk({ apiKey }));
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DISCOVERY_CACHE_TTL_MS;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_MODEL_COOLDOWN_MS;
    this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
  }

  public getStatusSnapshot(): {
    discoveryStatus: GeminiDiscoveryStatus;
    compatibleModelsCount: number;
    totalListedCount: number;
    excludedCount: number;
    lastDiscoveredAt: string | null;
    lastDiscoveryError: string | null;
    primaryModel: string | null;
    fallbackModel: string | null;
    fallbackModels: string[];
    activeModel: string | null;
    models: DiscoveredGeminiModel[];
  } {
    this.clearExpiredCooldowns();
    const available = this.models.filter((m) => m.runtimeStatus !== 'failed');
    const primary = this.models[0]?.id ?? null;
    const fallbacks = this.models.slice(1).map((m) => m.id);
    return {
      discoveryStatus: this.discoveryStatus,
      compatibleModelsCount: this.models.length,
      totalListedCount: this.totalListedCount,
      excludedCount: this.excludedCount,
      lastDiscoveredAt: this.lastDiscoveredAt,
      lastDiscoveryError: this.lastDiscoveryError,
      primaryModel: primary,
      fallbackModel: fallbacks[0] ?? null,
      fallbackModels: fallbacks,
      activeModel: this.activeModelId ?? available[0]?.id ?? primary,
      models: this.models.map((m) => ({ ...m })),
    };
  }

  public isCacheFresh(): boolean {
    return (
      this.discoveryStatus === 'ready' &&
      this.models.length > 0 &&
      this.now() < this.expiresAt
    );
  }

  private clearExpiredCooldowns(): void {
    const current = this.now();
    for (const model of this.models) {
      if (model.cooldownUntil !== null && current >= model.cooldownUntil) {
        model.cooldownUntil = null;
        if (model.runtimeStatus === 'cooldown' || model.runtimeStatus === 'failed') {
          model.runtimeStatus = 'ready';
          model.lastError = null;
        }
      }
    }
  }

  public async discoverModels(options?: {
    forceRefresh?: boolean;
    bypassMinInterval?: boolean;
    resetCooldowns?: boolean;
  }): Promise<ModelDiscoveryResult> {
    const apiKey = this.getApiKey()?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      this.models = [];
      this.totalListedCount = 0;
      this.excludedCount = 0;
      this.activeModelId = null;
      this.discoveryStatus = 'unconfigured';
      this.lastDiscoveryError = 'GEMINI_API_KEY is missing or unconfigured.';
      return {
        success: false,
        fromCache: false,
        discoveredAt: new Date(this.now()).toISOString(),
        expiresAt: 0,
        totalListedCount: 0,
        compatibleModels: [],
        excludedCount: 0,
        error: this.lastDiscoveryError,
      };
    }

    const current = this.now();
    const force = Boolean(options?.forceRefresh);
    const bypassMinInterval = Boolean(options?.bypassMinInterval);
    const resetCooldowns = Boolean(options?.resetCooldowns);

    if (!force && this.isCacheFresh()) {
      this.clearExpiredCooldowns();
      return {
        success: true,
        fromCache: true,
        discoveredAt: this.lastDiscoveredAt ?? new Date(current).toISOString(),
        expiresAt: this.expiresAt,
        totalListedCount: this.totalListedCount,
        compatibleModels: this.models.map((m) => ({ ...m })),
        excludedCount: this.excludedCount,
        error: null,
      };
    }

    // Protect against repeated discovery storms while allowing 404 recovery and explicit verification resets
    if (
      force &&
      !bypassMinInterval &&
      !resetCooldowns &&
      this.discoveryStatus === 'ready' &&
      this.models.length > 0 &&
      current - this.lastDiscoveryEpoch < this.minRefreshIntervalMs
    ) {
      this.clearExpiredCooldowns();
      return {
        success: true,
        fromCache: true,
        discoveredAt: this.lastDiscoveredAt ?? new Date(current).toISOString(),
        expiresAt: this.expiresAt,
        totalListedCount: this.totalListedCount,
        compatibleModels: this.models.map((m) => ({ ...m })),
        excludedCount: this.excludedCount,
        error: null,
      };
    }

    if (this.inFlightDiscovery) {
      return this.inFlightDiscovery;
    }

    this.discoveryStatus = 'discovering';
    const task = this.executeDiscovery(apiKey, resetCooldowns).finally(() => {
      this.inFlightDiscovery = null;
    });
    this.inFlightDiscovery = task;
    return task;
  }

  private async executeDiscovery(
    apiKey: string,
    resetCooldowns = false
  ): Promise<ModelDiscoveryResult> {
    const startedEpoch = this.now();
    const timestamp = new Date(startedEpoch).toISOString();

    try {
      const rawEntries = await this.listModelsFn(apiKey);
      const { compatible, excludedCount } = filterAndRankGeminiModels(rawEntries);

      // Preserve cooldown hints during passive TTL refreshes unless explicit reset requested
      if (!resetCooldowns) {
        const prevById = new Map(this.models.map((m) => [m.id, m]));
        for (const model of compatible) {
          const prev = prevById.get(model.id);
          if (prev && prev.cooldownUntil && startedEpoch < prev.cooldownUntil) {
            model.cooldownUntil = prev.cooldownUntil;
            model.runtimeStatus = 'cooldown';
            model.lastError = prev.lastError;
          }
        }
      }

      this.models = compatible;
      this.totalListedCount = rawEntries.length;
      this.excludedCount = excludedCount;
      this.lastDiscoveredAt = timestamp;
      this.lastDiscoveryEpoch = startedEpoch;
      this.expiresAt = startedEpoch + this.cacheTtlMs;

      if (compatible.length === 0) {
        this.discoveryStatus = 'failed';
        this.activeModelId = null;
        this.lastDiscoveryError =
          'Gemini model discovery found 0 compatible content-generation models for this API project.';
        return {
          success: false,
          fromCache: false,
          discoveredAt: timestamp,
          expiresAt: this.expiresAt,
          totalListedCount: rawEntries.length,
          compatibleModels: [],
          excludedCount,
          error: this.lastDiscoveryError,
        };
      }

      this.discoveryStatus = 'ready';
      this.lastDiscoveryError = null;
      if (!this.activeModelId || !compatible.some((m) => m.id === this.activeModelId)) {
        this.activeModelId = compatible[0].id;
      }

      return {
        success: true,
        fromCache: false,
        discoveredAt: timestamp,
        expiresAt: this.expiresAt,
        totalListedCount: rawEntries.length,
        compatibleModels: compatible.map((m) => ({ ...m })),
        excludedCount,
        error: null,
      };
    } catch (err) {
      const safeErr = sanitizeDiagnosticText(
        err instanceof Error ? err.message : String(err)
      );
      this.lastDiscoveryError = safeErr;
      this.lastDiscoveredAt = timestamp;
      this.lastDiscoveryEpoch = startedEpoch;
      // If we previously had valid cached models and hit a transient discovery issue, retain them cleanly only if not auth error;
      // otherwise mark failed with zero assumptions.
      const isAuthErr = /\b(401|403)\b|API_KEY_INVALID|PERMISSION_DENIED/i.test(safeErr);
      if (isAuthErr || this.models.length === 0) {
        this.models = [];
        this.activeModelId = null;
        this.discoveryStatus = 'failed';
      } else {
        this.discoveryStatus = 'failed';
      }

      return {
        success: false,
        fromCache: false,
        discoveredAt: timestamp,
        expiresAt: this.expiresAt,
        totalListedCount: this.totalListedCount,
        compatibleModels: this.models.map((m) => ({ ...m })),
        excludedCount: this.excludedCount,
        error: safeErr,
      };
    }
  }

  public getOrderedCandidatesForTask(
    capability: GeminiTaskCapability,
    options?: { maxCandidates?: number }
  ): DiscoveredGeminiModel[] {
    this.clearExpiredCooldowns();
    const capable = this.models.filter((m) => modelSupportsCapability(m, capability));

    // Ready/active models come before cooled-down models, preserving rank order within each bucket
    const readyOrActive = capable.filter(
      (m) => m.runtimeStatus === 'ready' || m.runtimeStatus === 'active'
    );
    const cooledDown = capable.filter(
      (m) => m.runtimeStatus === 'cooldown' || m.runtimeStatus === 'failed'
    );

    const ordered = [...readyOrActive, ...cooledDown];
    const limit = options?.maxCandidates;
    return typeof limit === 'number' && limit > 0 ? ordered.slice(0, limit) : ordered;
  }

  public markModelSucceeded(modelId: string): void {
    const normalized = normalizeGeminiModelId(modelId);
    this.activeModelId = normalized;
    for (const m of this.models) {
      if (m.id === normalized) {
        m.runtimeStatus = 'active';
        m.cooldownUntil = null;
        m.lastError = null;
      } else if (m.runtimeStatus === 'active') {
        m.runtimeStatus = 'ready';
      }
    }
  }

  public markModelFailed(
    modelId: string,
    errorMessage: string,
    options?: { permanent?: boolean }
  ): void {
    const normalized = normalizeGeminiModelId(modelId);
    const safeMsg = sanitizeDiagnosticText(errorMessage);
    const current = this.now();
    for (const m of this.models) {
      if (m.id === normalized) {
        m.lastError = safeMsg;
        if (options?.permanent) {
          m.runtimeStatus = 'failed';
          m.cooldownUntil = current + Math.max(this.cacheTtlMs, this.cooldownMs);
        } else {
          m.runtimeStatus = 'cooldown';
          m.cooldownUntil = current + this.cooldownMs;
        }
      }
    }
    if (this.activeModelId === normalized) {
      const nextReady = this.models.find(
        (m) => m.id !== normalized && m.runtimeStatus !== 'failed'
      );
      this.activeModelId = nextReady?.id ?? null;
    }
  }

  public reset(): void {
    this.models = [];
    this.totalListedCount = 0;
    this.excludedCount = 0;
    this.lastDiscoveredAt = null;
    this.lastDiscoveryEpoch = 0;
    this.expiresAt = 0;
    this.lastDiscoveryError = null;
    this.discoveryStatus = 'idle';
    this.activeModelId = null;
  }
}

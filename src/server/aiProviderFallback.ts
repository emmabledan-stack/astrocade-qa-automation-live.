import { generateWithCloudflareFallback, CloudflareProviderError, hasConfiguredCloudflareAccountTokenPair } from './cloudflareFallback.ts';
import { generateWithGroqFallback, GroqProviderError, type GroqFallbackRequest, type GroqFallbackResult } from './groqFallback.ts';
import { generateWithThetaFallback, ThetaProviderError, type ThetaFallbackRequest, type ThetaFallbackResult } from './thetaFallback.ts';


export class OrcaRouterProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly retryableRateLimit: boolean;
  readonly authError: boolean;
  constructor(status: number, message: string) {
    super(message.replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer [redacted]').slice(0, 500));
    this.name = 'OrcaRouterProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || status === 429 || /quota|rate.?limit|credits exhausted|payment required|insufficient balance|no resource package/i.test(message);
    const accountWideLimit = /insufficient (?:credits|balance)|credits exhausted|no resource package|account.?wide.*(?:quota|limit)|organization.?wide.*(?:quota|limit)|payment required|billing|spend.?cap|free[\s-]?models? daily (?:quota|limit).*(?:exhausted|exceeded|reached)|daily (?:quota|limit).*(?:exhausted|exceeded|reached)|rate limit exceeded/i.test(message);
    // A generic provider 429 can be model/endpoint-specific. Rotate to another
    // free model unless the response clearly identifies an account-wide limit.
    this.retryableRateLimit = status === 429 && !accountWideLimit;
    this.authError = status === 401 || status === 403;
  }
}

function collectOrcaRouterText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectOrcaRouterText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (Array.isArray(record.parts)) return record.parts.map(collectOrcaRouterText).filter(Boolean).join('\n');
  return '';
}

function toOrcaRouterMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: systemInstruction }];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      const content = collectOrcaRouterText(item);
      if (content) messages.push({ role: 'user', content });
      continue;
    }
    const record = item as Record<string, unknown>;
    const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
    const content = collectOrcaRouterText(record.parts ?? record.content ?? record);
    if (content) messages.push({ role, content });
  }
  if (messages.length === 1) messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  if (JSON.stringify(contents ?? '').includes('"inlineData"')) {
    messages[messages.length - 1].content += '\n[Image attachments were not forwarded to this text-only fallback. Do not claim to have inspected screenshots.]';
  }
  return messages;
}

async function generateWithOrcaRouterForKey<T = string>(
  request: GroqFallbackRequest,
  apiKeyOverride?: string,
): Promise<GroqFallbackResult<T>> {
  const apiKey = (apiKeyOverride ?? request.apiKey ?? process.env.ORCAROUTER_API_KEY)?.trim();
  if (!apiKey) throw new OrcaRouterProviderError(401, 'ORCAROUTER_API_KEY is not configured.');
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 30_000;
  const primaryModel = request.model?.trim() || process.env.ORCAROUTER_MODEL?.trim() || 'orcarouter/free';
  const fallbackModel = process.env.ORCAROUTER_FALLBACK_MODEL?.trim() || 'orcarouter/free';
  // Discover this account key's current catalogue, but use free routes only.
  // Never attempt a paid model. Account-wide quota/payment errors stop rotation.
  const discoveredModels: Array<{ id: string; architecture?: { modality?: string }; pricing?: { prompt?: string | number; completion?: string | number } }> = [];
  try {
    const catalog = await fetchImpl('https://api.orcarouter.ai/v1/models', {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 12_000)),
    });
    const body = await catalog.json().catch(() => ({})) as { data?: unknown[] };
    if (catalog.ok && Array.isArray(body.data)) {
      for (const item of body.data) {
        if (!item || typeof item !== 'object') continue;
        const model = item as { id?: unknown; architecture?: { modality?: unknown }; pricing?: { prompt?: unknown; completion?: unknown } };
        const id = typeof model.id === 'string' ? model.id.trim() : '';
        const modality = String(model.architecture?.modality ?? '');
        const promptPrice = model.pricing?.prompt as string | number | undefined;
        const completionPrice = model.pricing?.completion as string | number | undefined;
        const isFree = id === 'orcarouter/free' || /-free$/.test(id) ||
          (promptPrice !== undefined && promptPrice !== null && completionPrice !== undefined && completionPrice !== null &&
            Number.isFinite(Number(promptPrice)) && Number.isFinite(Number(completionPrice)) &&
            Number(promptPrice) === 0 && Number(completionPrice) === 0);
        if (id && isFree && modality.includes('->text') &&
            !/(audio|image|video)/i.test(modality) &&
            !/(embedding|moderation|whisper|tts|speech|audio|image|video)/i.test(id)) {
          discoveredModels.push({
            id,
            architecture: { modality },
            pricing: { prompt: promptPrice, completion: completionPrice },
          });
        }
      }
    }
  } catch (error) {
    console.info('[orcarouter-model-catalog]', JSON.stringify({ outcome: 'unavailable', errorType: error instanceof Error ? error.name : 'UnknownError' }));
  }
  discoveredModels.sort((a, b) =>
    Number(a.pricing?.prompt ?? 0) - Number(b.pricing?.prompt ?? 0) || a.id.localeCompare(b.id)
  );
  const freeCatalogIds = new Set(discoveredModels.map(item => item.id));
  // Fail closed: only the dynamic text router or catalogue-confirmed free
  // text-generation models are eligible. A -free suffix alone is not enough:
  // multimodal/audio routes (or incomplete catalogue entries) can otherwise
  // leak into a text-only repair request.
  const isAllowedFreeModel = (id: string) =>
    id === 'orcarouter/free' || freeCatalogIds.has(id);
  const models = [...new Set([primaryModel, fallbackModel, 'orcarouter/free', ...discoveredModels.map(item => item.id)])]
    .filter(isAllowedFreeModel)
    .slice(0, 8);
  console.info('[orcarouter-model-catalog]', JSON.stringify({ outcome: 'ready', textModels: discoveredModels.length, candidates: models.length }));
  let lastError: unknown;

  for (let index = 0; index < models.length; index++) {
    const model = models[index];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      console.info('[orcarouter-model-attempt]', JSON.stringify({ model, outcome: 'started', attempt: index + 1 }));
      const response = await fetchImpl('https://api.orcarouter.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Title': 'Astrocade QA Automation',
        },
        body: JSON.stringify({
          model,
          messages: toOrcaRouterMessages(request.contents, request.systemInstruction),
          temperature: 0.1,
          max_tokens: request.maxTokens ?? 8192,
          ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      });
      const raw = await response.text();
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(raw) as Record<string, unknown>; }
      catch {
        throw new OrcaRouterProviderError(502, 'OrcaRouter returned a non-JSON response.');
      }
      if (!response.ok) {
        const err = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : {};
        throw new OrcaRouterProviderError(
          response.status,
          typeof err.message === 'string' ? err.message : `OrcaRouter request failed (HTTP ${response.status}).`
        );
      }
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
      const message = first.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : {};
      const text = collectOrcaRouterText(message.content).trim();
      if (!text) {
        throw new OrcaRouterProviderError(
          502,
          `OrcaRouter model ${model} returned no usable text (finish_reason=${String(first.finish_reason ?? 'unknown')}).`
        );
      }
      try {
        request.validateResult?.(text);
      } catch {
        throw new OrcaRouterProviderError(502, `OrcaRouter model ${model} returned text that failed the required response validation.`);
      }
      const actualModel = typeof payload.model === 'string' ? payload.model : model;
      console.info('[orcarouter-model-attempt]', JSON.stringify({ model: actualModel, outcome: 'succeeded', attempt: index + 1 }));
      return { model: actualModel, result: text as T };
    } catch (error) {
      const normalized = controller.signal.aborted
        ? new OrcaRouterProviderError(504, `OrcaRouter timed out after ${timeoutMs}ms.`)
        : error instanceof OrcaRouterProviderError
          ? error
          : new OrcaRouterProviderError(503, error instanceof Error ? error.message : String(error));
      lastError = normalized;
      const retryable = normalized.status === 404 || normalized.status >= 500 ||
        (normalized.status === 429 && normalized.retryableRateLimit) ||
        (normalized.status === 400 && /model|response.?format|json.?mode|unsupported parameter|not supported/i.test(normalized.message));
      console.info('[orcarouter-model-attempt]', JSON.stringify({
        model,
        outcome: 'failed',
        status: normalized.status,
        retryable,
        attempt: index + 1,
      }));
      if (!retryable || index === models.length - 1) throw normalized;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError instanceof Error ? lastError : new OrcaRouterProviderError(502, 'All OrcaRouter model attempts failed.');
}

/** Rotate accounts only for credential or account-wide quota/billing failures. */
export async function generateWithOrcaRouterFallback<T = string>(request: GroqFallbackRequest): Promise<GroqFallbackResult<T>> {
  const keys = request.apiKey ? [request.apiKey.trim()].filter(Boolean) : [...new Set([process.env.ORCAROUTER_API_KEY, process.env.ORCAROUTER_API_KEY1, process.env.ORCAROUTER_API_KEY2, process.env.ORCAROUTER_API_KEY3].map(key => key?.trim()).filter((key): key is string => Boolean(key)))];
  if (!keys.length) throw new OrcaRouterProviderError(401, 'No OrcaRouter API keys are configured.');
  let lastError: unknown;
  for (let index = 0; index < keys.length; index++) {
    try {
      const result = await generateWithOrcaRouterForKey<T>({ ...request, apiKey: keys[index] }, keys[index]);
      if (index > 0) console.info('[orcarouter-key-rotation]', JSON.stringify({ outcome: 'succeeded', keySlot: index + 1, configuredKeySlots: keys.length }));
      return result;
    } catch (error) {
      lastError = error;
      const providerError = error instanceof OrcaRouterProviderError ? error : null;
      const rotate = providerError?.authError === true || (providerError?.quotaLimited === true && providerError.retryableRateLimit !== true);
      console.info('[orcarouter-key-rotation]', JSON.stringify({ outcome: 'failed', keySlot: index + 1, configuredKeySlots: keys.length, status: providerError?.status, rotation: rotate && index < keys.length - 1 ? 'next_key' : 'stop' }));
      if (!rotate || index === keys.length - 1) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new OrcaRouterProviderError(502, 'All configured OrcaRouter keys failed.');
}

export class NvidiaProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;
  constructor(status: number, message: string) {
    super(message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500));
    this.name = 'NvidiaProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || status === 429 || /quota|rate.?limit|credits exhausted|payment required|insufficient balance/i.test(message);
    this.authError = status === 401 || status === 403;
  }
}
export async function generateWithNvidiaFallback<T = string>(request: GroqFallbackRequest): Promise<GroqFallbackResult<T>> {
  const apiKey = (request.apiKey ?? process.env.NVIDIA_API_KEY)?.trim();
  const model = request.model?.trim() || process.env.NVIDIA_MODEL?.trim();
  if (!apiKey) throw new NvidiaProviderError(401, 'NVIDIA_API_KEY is not configured.');
  if (!model) throw new NvidiaProviderError(400, 'NVIDIA_MODEL is not configured.');
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ model, messages: toOrcaRouterMessages(request.contents, request.systemInstruction), temperature: 0.1, max_tokens: Math.min(request.maxTokens ?? 4096, 8192), ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}) }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { throw new NvidiaProviderError(502, 'NVIDIA NIM returned a non-JSON response.'); }
    if (!response.ok) {
      const err = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : {};
      throw new NvidiaProviderError(response.status, typeof err.message === 'string' ? err.message : `NVIDIA NIM request failed (HTTP ${response.status}).`);
    }
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
    const message = first.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : {};
    const content = typeof message.content === 'string' ? message.content.trim() : collectOrcaRouterText(message.content).trim();
    if (!content) throw new NvidiaProviderError(502, 'NVIDIA NIM returned an empty response.');
    request.validateResult?.(content);
    return { model: typeof payload.model === 'string' ? payload.model : model, result: content as T };
  } catch (error) {
    if (error instanceof NvidiaProviderError) throw error;
    throw new NvidiaProviderError(error instanceof Error && error.name === 'AbortError' ? 408 : 502, error instanceof Error ? error.message : 'NVIDIA NIM request failed.');
  } finally { clearTimeout(timer); }
}

export interface SecondaryProviderCircuitState {
  cloudflareUnavailable?: boolean;
  cloudflareStatus?: number;
  cloudflareReason?: string;
  groqUnavailable?: boolean;
  groqStatus?: number;
  groqReason?: string;
  thetaUnavailable?: boolean;
  thetaStatus?: number;
  thetaReason?: string;
  orcarouterUnavailable?: boolean;
  orcarouterStatus?: number;
  orcarouterReason?: string;
  nvidiaUnavailable?: boolean;
  nvidiaStatus?: number;
  nvidiaReason?: string;
}

export interface AiProviderFallbackResult<T = string> {
  provider: 'cloudflare' | 'groq' | 'theta' | 'orcarouter' | 'nvidia';
  model: string;
  result: T;
}

export interface AiFallbackAdapters {
  cloudflare?: (request: GroqFallbackRequest) => Promise<GroqFallbackResult>;
  groq: <T = string>(request: GroqFallbackRequest) => Promise<GroqFallbackResult<T>>;
  theta: (request: ThetaFallbackRequest) => Promise<ThetaFallbackResult>;
  orcarouter?: (request: GroqFallbackRequest) => Promise<GroqFallbackResult>;
  nvidia?: (request: GroqFallbackRequest) => Promise<GroqFallbackResult>;
}

/**
 * Secondary-provider chain. A provider-specific credential, quota, billing,
 * transport, or service failure must not prevent trying the next configured
 * provider. If every configured provider fails, preserve all errors.
 */
export function isProviderPreflightHealthy(provider: 'ORCAROUTER' | 'CLOUDFLARE' | 'GROQ' | 'THETA' | 'NVIDIA'): boolean {
  return process.env['ASTROCADE_PROVIDER_PREFLIGHT_' + provider] !== 'false';
}

function recordProviderAttempt(
  provider: 'orcarouter' | 'cloudflare' | 'groq' | 'theta' | 'nvidia',
  outcome: 'skipped' | 'started' | 'succeeded' | 'failed',
  details: { model?: string; status?: number; errorType?: string; keySlotsConfigured?: number; keySlot?: number; keyRotation?: 'next_key' | 'stop' } = {},
): void {
  // Structured, secret-free evidence is written to the GitHub Actions server log.
  console.info('[ai-provider-attempt]', JSON.stringify({ provider, outcome, ...details }));
}

/**
 * Secondary-provider chain used after the primary Cloudflare attempt and the
 * Gemini attempt. Cloudflare is normally skipped here because repairService
 * has already attempted it; NVIDIA NIM, Groq, enabled Theta, then OrcaRouter follow.
 */
export async function generateWithAiFallback<T = string>(
  request: GroqFallbackRequest,
  adapters: AiFallbackAdapters = {
    groq: generateWithGroqFallback,
    theta: generateWithThetaFallback,
    orcarouter: generateWithOrcaRouterFallback,
    nvidia: generateWithNvidiaFallback,
  },
  options: { skipOrcaRouter?: boolean; skipCloudflare?: boolean; circuitState?: SecondaryProviderCircuitState } = {},
): Promise<AiProviderFallbackResult<T>> {
  const failures: Array<{ provider: 'cloudflare' | 'groq' | 'theta' | 'orcarouter' | 'nvidia'; error: unknown }> = [];
  const nvidiaConfigured = process.env.NVIDIA_ENABLE_FALLBACK === 'true' && isProviderPreflightHealthy('NVIDIA') && Boolean(process.env.NVIDIA_API_KEY?.trim()) && Boolean(process.env.NVIDIA_MODEL?.trim());
  const orcaRouterConfigured = process.env.ORCAROUTER_ENABLED !== 'false' && isProviderPreflightHealthy('ORCAROUTER') && Boolean([process.env.ORCAROUTER_API_KEY, process.env.ORCAROUTER_API_KEY1, process.env.ORCAROUTER_API_KEY2, process.env.ORCAROUTER_API_KEY3].some(key => key?.trim()));

  const cloudflareConfigured = !options.skipCloudflare &&
    isProviderPreflightHealthy('CLOUDFLARE') &&
    hasConfiguredCloudflareAccountTokenPair() &&
    Boolean(process.env.CLOUDFLARE_MODEL?.trim());

  if (options.circuitState?.cloudflareUnavailable === true) {
    recordProviderAttempt('cloudflare', 'skipped', {
      model: process.env.CLOUDFLARE_MODEL,
      status: options.circuitState.cloudflareStatus,
      errorType: 'batch_provider_circuit_open',
    });
  } else if (cloudflareConfigured) {
    const model = process.env.CLOUDFLARE_MODEL!.trim();
    recordProviderAttempt('cloudflare', 'started', { model });
    try {
      const result = await (adapters.cloudflare ?? generateWithCloudflareFallback)(request);
      request.validateResult?.(result.result);
      recordProviderAttempt('cloudflare', 'succeeded', { model: result.model });
      return { provider: 'cloudflare', model: result.model, result: result.result as T };
    } catch (error) {
      const providerError = error instanceof CloudflareProviderError ? error : null;
      if (providerError && (providerError.quotaLimited || providerError.authError || providerError.status === 404) && options.circuitState) {
        options.circuitState.cloudflareUnavailable = true;
        options.circuitState.cloudflareStatus = providerError.status;
        options.circuitState.cloudflareReason = providerError.message;
      }
      recordProviderAttempt('cloudflare', 'failed', {
        model,
        ...(providerError ? { status: providerError.status } : {}),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'cloudflare', error });
    }
  } else {
    recordProviderAttempt('cloudflare', 'skipped', {
      model: process.env.CLOUDFLARE_MODEL,
      errorType: options.skipCloudflare
        ? 'already_attempted_before_gemini'
        : !isProviderPreflightHealthy('CLOUDFLARE')
          ? 'provider_preflight_failed'
          : 'missing_credentials_or_model',
    });
  }
  if (options.circuitState?.nvidiaUnavailable || !nvidiaConfigured) {
    recordProviderAttempt('nvidia', 'skipped', { errorType: options.circuitState?.nvidiaUnavailable ? 'batch_provider_circuit_open' : !isProviderPreflightHealthy('NVIDIA') ? 'provider_preflight_failed' : process.env.NVIDIA_ENABLE_FALLBACK !== 'true' ? 'disabled_by_config' : !process.env.NVIDIA_API_KEY?.trim() ? 'missing_api_key' : 'missing_model' });
  } else {
    recordProviderAttempt('nvidia', 'started', { model: process.env.NVIDIA_MODEL });
    try {
      const result = await (adapters.nvidia ?? generateWithNvidiaFallback)({ ...request, maxTokens: Math.max(request.maxTokens ?? 0, 512) });
      request.validateResult?.(result.result);
      recordProviderAttempt('nvidia', 'succeeded', { model: result.model });
      return { provider: 'nvidia', model: result.model, result: result.result as T };
    } catch (error) {
      const providerError = error instanceof NvidiaProviderError ? error : null;
      if (providerError && (providerError.quotaLimited || providerError.authError) && options.circuitState) {
        options.circuitState.nvidiaUnavailable = true;
        options.circuitState.nvidiaStatus = providerError.status;
        options.circuitState.nvidiaReason = providerError.message;
      }
      recordProviderAttempt('nvidia', 'failed', { status: providerError?.status, errorType: error instanceof Error ? error.name : 'UnknownError' });
      failures.push({ provider: 'nvidia', error });
    }
  }

  const groqWithinTokenBudget = request.maxTokens === undefined || request.maxTokens >= 512;
  const groqKeys = [...new Set([
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEY1,
    process.env.GROQ_API_KEY2,
    process.env.GROQ_API_KEY3,
  ].map((key) => key?.trim()).filter((key): key is string => Boolean(key)))];
  if (options.circuitState?.groqUnavailable === true) {
    recordProviderAttempt('groq', 'skipped', {
      status: options.circuitState.groqStatus,
      errorType: 'batch_provider_circuit_open',
    });
  } else if (isProviderPreflightHealthy('GROQ') && groqKeys.length > 0 && groqWithinTokenBudget) {
    recordProviderAttempt('groq', 'started', { keySlotsConfigured: groqKeys.length });
    try {
      let result: GroqFallbackResult<T> | undefined;
      let lastKeyError: unknown;
      for (let index = 0; index < groqKeys.length; index++) {
        try {
          result = await adapters.groq<T>({ ...request, apiKey: groqKeys[index] });
          break;
        } catch (keyError) {
          lastKeyError = keyError;
          const providerError = keyError instanceof GroqProviderError ? keyError : null;
          const canRotateKey = providerError?.retryableForKeyRotation === true;
          recordProviderAttempt('groq', 'failed', {
            status: providerError?.status,
            errorType: keyError instanceof Error ? keyError.name : 'UnknownError',
            keySlot: index + 1,
            keyRotation: canRotateKey && index < groqKeys.length - 1 ? 'next_key' : 'stop',
          });
          if (!canRotateKey || index === groqKeys.length - 1) throw keyError;
        }
      }
      if (!result) throw lastKeyError instanceof Error ? lastKeyError : new GroqProviderError(502, 'All configured Groq keys failed.');
      request.validateResult?.(result.result);
      recordProviderAttempt('groq', 'succeeded', { model: result.model });
      return { provider: 'groq', ...result };
    } catch (error) {
      const providerError = error instanceof GroqProviderError ? error : null;
      const status = providerError?.status;
      if (providerError && (providerError.quotaLimited || providerError.authError) && options.circuitState) {
        options.circuitState.groqUnavailable = true;
        options.circuitState.groqStatus = providerError.status;
        options.circuitState.groqReason = providerError.message;
      }
      failures.push({ provider: 'groq', error });
    }
  } else {
    recordProviderAttempt('groq', 'skipped', {
      errorType: !isProviderPreflightHealthy('GROQ') ? 'provider_preflight_failed' : groqKeys.length === 0 ? 'missing_api_keys' : 'prompt_exceeds_groq_tpm_budget',
    });
  }

  const thetaConfigured =
    isProviderPreflightHealthy('THETA') && process.env.THETA_ENABLE_FALLBACK === 'true' &&
    Boolean(process.env.THETA_API_KEY?.trim()) &&
    Boolean(process.env.THETA_MODEL?.trim());

  if (options.circuitState?.thetaUnavailable === true) {
    recordProviderAttempt('theta', 'skipped', {
      status: options.circuitState.thetaStatus,
      model: process.env.THETA_MODEL,
      errorType: 'batch_provider_circuit_open',
    });
  } else if (thetaConfigured) {
    recordProviderAttempt('theta', 'started', { model: process.env.THETA_MODEL });
    try {
      const result = await adapters.theta({
        systemInstruction: request.systemInstruction,
        contents: request.contents,
        timeoutMs: Math.max(request.timeoutMs ?? 0, 60_000),
        model: process.env.THETA_MODEL,
        maxTokens: Math.max(request.maxTokens ?? 0, 512),
      });
      request.validateResult?.(result.result);
      recordProviderAttempt('theta', 'succeeded', { model: result.model });
      return { provider: 'theta', model: result.model, result: result.result as T };
    } catch (error) {
      const providerError = error instanceof ThetaProviderError ? error : null;
      const status = providerError?.status;
      if (providerError && (providerError.quotaLimited || providerError.authError || providerError.status === 404) && options.circuitState) {
        options.circuitState.thetaUnavailable = true;
        options.circuitState.thetaStatus = providerError.status;
        options.circuitState.thetaReason = providerError.message;
      }
      recordProviderAttempt('theta', 'failed', {
        model: process.env.THETA_MODEL,
        ...(status === undefined ? {} : { status }),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'theta', error });
    }
  } else {
    recordProviderAttempt('theta', 'skipped', { errorType: !isProviderPreflightHealthy('THETA') ? 'provider_preflight_failed' : 'not_enabled_or_not_configured' });
  }

  if (options.skipOrcaRouter || options.circuitState?.orcarouterUnavailable || !orcaRouterConfigured) {
    recordProviderAttempt('orcarouter', 'skipped', {
      ...(options.circuitState?.orcarouterStatus === undefined ? {} : { status: options.circuitState.orcarouterStatus }),
      errorType: options.skipOrcaRouter
        ? 'explicitly_skipped_for_this_repair'
        : options.circuitState?.orcarouterUnavailable
          ? 'batch_provider_circuit_open'
          : !isProviderPreflightHealthy('ORCAROUTER')
            ? 'provider_preflight_failed'
            : 'missing_api_key',
    });
  }

  if (orcaRouterConfigured && !options.skipOrcaRouter && !options.circuitState?.orcarouterUnavailable) {
    const model = request.model?.trim() || process.env.ORCAROUTER_MODEL?.trim() || 'orcarouter/free';
    recordProviderAttempt('orcarouter', 'started', { model });
    try {
      const result = await (adapters.orcarouter ?? generateWithOrcaRouterFallback)({ ...request, maxTokens: Math.max(request.maxTokens ?? 0, 512) });
      request.validateResult?.(result.result);
      recordProviderAttempt('orcarouter', 'succeeded', { model: result.model });
      return { provider: 'orcarouter', model: result.model, result: result.result as T };
    } catch (error) {
      const providerError = error instanceof OrcaRouterProviderError ? error : null;
      const status = providerError?.status;
      if (providerError && (providerError.quotaLimited || providerError.authError || providerError.status === 404) && options.circuitState) {
        options.circuitState.orcarouterUnavailable = true;
        options.circuitState.orcarouterStatus = providerError.status;
        options.circuitState.orcarouterReason = providerError.message;
      }
      recordProviderAttempt('orcarouter', 'failed', {
        model,
        ...(status === undefined ? {} : { status }),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'orcarouter', error });
    }
  }

  if (failures.length === 0 && (options.circuitState?.cloudflareUnavailable || options.circuitState?.groqUnavailable || options.circuitState?.thetaUnavailable || options.circuitState?.orcarouterUnavailable || options.circuitState?.nvidiaUnavailable)) {
    const deferred = [
      options.circuitState.cloudflareUnavailable ? `cloudflare HTTP ${options.circuitState.cloudflareStatus ?? 'unknown'}: ${options.circuitState.cloudflareReason ?? 'batch circuit open'}` : '',
      options.circuitState.groqUnavailable ? `groq HTTP ${options.circuitState.groqStatus ?? 'unknown'}: ${options.circuitState.groqReason ?? 'batch circuit open'}` : '',
      options.circuitState.thetaUnavailable ? `theta HTTP ${options.circuitState.thetaStatus ?? 'unknown'}: ${options.circuitState.thetaReason ?? 'batch circuit open'}` : '',
      options.circuitState.orcarouterUnavailable ? `orcarouter HTTP ${options.circuitState.orcarouterStatus ?? 'unknown'}: ${options.circuitState.orcarouterReason ?? 'batch circuit open'}` : '',
      options.circuitState.nvidiaUnavailable ? `nvidia HTTP ${options.circuitState.nvidiaStatus ?? 'unknown'}: ${options.circuitState.nvidiaReason ?? 'batch circuit open'}` : '',
    ].filter(Boolean).join(' | ');
    throw new Error(`All configured secondary providers are deferred for this Direct Inventory batch. ${deferred}`);
  }
  if (failures.length === 1) throw failures[0].error;
  if (failures.length > 1) {
    const summary = failures.map(({ provider, error }) =>
      `${provider}: ${error instanceof Error ? error.message : String(error)}`
    ).join(' | ');
    throw new AggregateError(
      failures.map((failure) => failure.error),
      `All configured secondary AI providers failed. ${summary}`
    );
  }

  throw new Error('No secondary AI provider is configured. Set Cloudflare account/token/model, NVIDIA_API_KEY plus NVIDIA_MODEL (with NVIDIA_ENABLE_FALLBACK=true), GROQ_API_KEY, or enable Theta (with model).');
}

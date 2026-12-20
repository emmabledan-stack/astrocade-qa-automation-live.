import { generateWithGroqFallback, GroqProviderError, type GroqFallbackRequest, type GroqFallbackResult } from './groqFallback.ts';
import { generateWithThetaFallback, ThetaProviderError, type ThetaFallbackRequest, type ThetaFallbackResult } from './thetaFallback.ts';


export class OpenRouterProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;
  constructor(status: number, message: string) {
    super(message.replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer [redacted]').slice(0, 500));
    this.name = 'OpenRouterProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || status === 429 || /quota|rate.?limit|credits exhausted|payment required/i.test(message);
    this.authError = status === 401 || status === 403;
  }
}

function collectOpenRouterText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectOpenRouterText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (Array.isArray(record.parts)) return record.parts.map(collectOpenRouterText).filter(Boolean).join('\n');
  return '';
}

function toOpenRouterMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: systemInstruction }];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      const content = collectOpenRouterText(item);
      if (content) messages.push({ role: 'user', content });
      continue;
    }
    const record = item as Record<string, unknown>;
    const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
    const content = collectOpenRouterText(record.parts ?? record.content ?? record);
    if (content) messages.push({ role, content });
  }
  if (messages.length === 1) messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  if (JSON.stringify(contents ?? '').includes('"inlineData"')) {
    messages[messages.length - 1].content += '\n[Image attachments were not forwarded to this text-only fallback. Do not claim to have inspected screenshots.]';
  }
  return messages;
}

export async function generateWithOpenRouterFallback<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const apiKey = (request.apiKey ?? process.env.OPENROUTER_API_KEY)?.trim();
  if (!apiKey) throw new OpenRouterProviderError(401, 'OPENROUTER_API_KEY is not configured.');
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 30_000;
  const model = request.model?.trim() || process.env.OPENROUTER_MODEL?.trim() || 'openrouter/free';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Title': 'Astrocade QA Automation',
      },
      body: JSON.stringify({
        model,
        messages: toOpenRouterMessages(request.contents, request.systemInstruction),
        temperature: 0.1,
        max_tokens: request.maxTokens ?? 8192,
        ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new OpenRouterProviderError(response.status || 502, 'OpenRouter returned a non-JSON response.'); }
    if (!response.ok) {
      const err = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : {};
      throw new OpenRouterProviderError(response.status, typeof err.message === 'string' ? err.message : `OpenRouter request failed (HTTP ${response.status}).`);
    }
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
    const message = first.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : {};
    const content = message.content;
    const text = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
            .filter((part) => part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string')
            .map((part) => String((part as Record<string, unknown>).text))
            .join('')
            .trim()
        : '';
    if (!text) throw new OpenRouterProviderError(502, 'OpenRouter returned an empty chat-completions response.');
    return { model: typeof payload.model === 'string' ? payload.model : model, result: text as T };
  } catch (error) {
    if (error instanceof OpenRouterProviderError) throw error;
    if (controller.signal.aborted) throw new OpenRouterProviderError(504, `OpenRouter timed out after ${timeoutMs}ms.`);
    throw new OpenRouterProviderError(503, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

export interface AiProviderFallbackResult<T = string> {
  provider: 'groq' | 'theta' | 'openrouter';
  model: string;
  result: T;
}

export interface AiFallbackAdapters {
  groq: <T = string>(request: GroqFallbackRequest) => Promise<GroqFallbackResult<T>>;
  theta: (request: ThetaFallbackRequest) => Promise<ThetaFallbackResult>;
  openrouter?: (request: GroqFallbackRequest) => Promise<GroqFallbackResult>;
}

/**
 * Secondary-provider chain. A provider-specific credential, quota, billing,
 * transport, or service failure must not prevent trying the next configured
 * provider. If every configured provider fails, preserve all errors.
 */
function recordProviderAttempt(
  provider: 'openrouter' | 'groq' | 'theta',
  outcome: 'skipped' | 'started' | 'succeeded' | 'failed',
  details: { model?: string; status?: number; errorType?: string } = {},
): void {
  // Structured, secret-free evidence is written to the GitHub Actions server log.
  console.info('[ai-provider-attempt]', JSON.stringify({ provider, outcome, ...details }));
}

/**
 * Secondary-provider chain. OpenRouter is deliberately the first fallback
 * after Gemini so configured OpenRouter capacity is actually exercised before
 * other secondary providers. Groq and explicitly enabled Theta remain
 * available as subsequent fallbacks.
 */
export async function generateWithAiFallback<T = string>(
  request: GroqFallbackRequest,
  adapters: AiFallbackAdapters = {
    groq: generateWithGroqFallback,
    theta: generateWithThetaFallback,
    openrouter: generateWithOpenRouterFallback,
  }
): Promise<AiProviderFallbackResult<T>> {
  const failures: Array<{ provider: 'groq' | 'theta' | 'openrouter'; error: unknown }> = [];
  const openRouterConfigured = Boolean(process.env.OPENROUTER_API_KEY?.trim());

  if (openRouterConfigured) {
    const model = request.model?.trim() || process.env.OPENROUTER_MODEL?.trim() || 'openrouter/free';
    recordProviderAttempt('openrouter', 'started', { model });
    try {
      const result = await (adapters.openrouter ?? generateWithOpenRouterFallback)(request);
      request.validateResult?.(result.result);
      recordProviderAttempt('openrouter', 'succeeded', { model: result.model });
      return { provider: 'openrouter', model: result.model, result: result.result as T };
    } catch (error) {
      const status = error instanceof OpenRouterProviderError ? error.status : undefined;
      recordProviderAttempt('openrouter', 'failed', {
        model,
        ...(status === undefined ? {} : { status }),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'openrouter', error });
    }
  } else {
    recordProviderAttempt('openrouter', 'skipped', { errorType: 'missing_api_key' });
  }

  if (process.env.GROQ_API_KEY?.trim()) {
    recordProviderAttempt('groq', 'started');
    try {
      const result = await adapters.groq<T>(request);
      request.validateResult?.(result.result);
      recordProviderAttempt('groq', 'succeeded', { model: result.model });
      return { provider: 'groq', ...result };
    } catch (error) {
      const status = error instanceof GroqProviderError ? error.status : undefined;
      recordProviderAttempt('groq', 'failed', {
        ...(status === undefined ? {} : { status }),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'groq', error });
    }
  } else {
    recordProviderAttempt('groq', 'skipped', { errorType: 'missing_api_key' });
  }

  const thetaConfigured =
    process.env.THETA_ENABLE_FALLBACK === 'true' &&
    Boolean(process.env.THETA_API_KEY?.trim()) &&
    Boolean(process.env.THETA_MODEL?.trim());

  if (thetaConfigured) {
    recordProviderAttempt('theta', 'started', { model: process.env.THETA_MODEL });
    try {
      const result = await adapters.theta({
        systemInstruction: request.systemInstruction,
        contents: request.contents,
        timeoutMs: request.timeoutMs,
        model: process.env.THETA_MODEL,
      });
      request.validateResult?.(result.result);
      recordProviderAttempt('theta', 'succeeded', { model: result.model });
      return { provider: 'theta', model: result.model, result: result.result as T };
    } catch (error) {
      const status = error instanceof ThetaProviderError ? error.status : undefined;
      recordProviderAttempt('theta', 'failed', {
        model: process.env.THETA_MODEL,
        ...(status === undefined ? {} : { status }),
        errorType: error instanceof Error ? error.name : 'UnknownError',
      });
      failures.push({ provider: 'theta', error });
    }
  } else {
    recordProviderAttempt('theta', 'skipped', { errorType: 'not_enabled_or_not_configured' });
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

  throw new Error('No secondary AI provider is configured. Set OPENROUTER_API_KEY, GROQ_API_KEY, or enable Theta (with model).');
}

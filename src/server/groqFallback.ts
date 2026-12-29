import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';

export interface GroqFallbackRequest {
  systemInstruction: string;
  contents: unknown;
  jsonMode?: boolean;
  timeoutMs?: number;
  maxTokens?: number;
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  /** Validate provider output before marking the provider successful; thrown errors trigger the next backup. */
  validateResult?: (result: unknown) => void;
}

export interface GroqFallbackResult<T = string> {
  model: string;
  result: T;
}

export class GroqProviderError extends Error {
  public readonly status: number;
  public readonly quotaLimited: boolean;
  public readonly authError: boolean;

  public get modelSpecificRateLimit(): boolean {
    const message = this.message.toLowerCase().replace(/\s+/g, ' ').trim();
    const accountWideQuota = /free-models-per-day|insufficient credits|credits exhausted|payment required|spend.?cap|organization-wide.*(?:quota|limit)|account-wide.*(?:quota|limit)|organization daily quota|account daily quota/i.test(message);
    const explicitlyPerModel = /per[\s-]?model|model[\s-]?specific/i.test(message);
    const namedModelLimit = message.includes('rate limit reached for model');
    return this.status === 429 && !accountWideQuota && (explicitlyPerModel || namedModelLimit);
  }

  /** Retry another configured API key when a model-level compatibility failure may be account-specific. */
  public get retryableForKeyRotation(): boolean {
    const retryableModelCompatibilityError = this.status === 400 &&
      /(model|terms acceptance|requires terms|max_tokens|context_window|context.?length|reduce (?:the )?length|maximum context|input too long|too many tokens|prompt.{0,30}too long|failed_generation|response.?format)/i.test(this.message);
    return this.quotaLimited || this.authError || this.status >= 500 || this.status === 408 ||
      this.status === 404 || this.modelSpecificRateLimit || retryableModelCompatibilityError;
  }

  public constructor(status: number, message: string) {
    super(sanitizeDiagnosticText(message));
    this.name = 'GroqProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || (status === 429 && !this.modelSpecificRateLimit) || (!this.modelSpecificRateLimit && /insufficient credits|credits exhausted|payment required|billing|spend.?cap|tokens per minute|\bTPM\b/i.test(message));
    this.authError = status === 401 || status === 403;
  }
}

function collectText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((item) => collectText(item)).filter(Boolean).join('\n');
  }
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (Array.isArray(record.parts)) {
    return record.parts
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        const p = part as Record<string, unknown>;
        return typeof p.text === 'string' ? p.text : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function toChatMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: systemInstruction },
  ];
  if (Array.isArray(contents)) {
    for (const item of contents) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const rawRole = String(record.role ?? 'user');
      const role = rawRole === 'model' || rawRole === 'assistant' ? 'assistant' : 'user';
      const content = collectText(record.parts ?? record.content);
      if (content) messages.push({ role, content });
    }
  } else {
    const text = collectText(contents);
    if (text) messages.push({ role: 'user', content: text });
  }
  if (messages.length === 1) {
    messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  }
  if (JSON.stringify(contents).includes('"inlineData"')) {
    messages[messages.length - 1].content +=
      '\n[Image attachments were not forwarded to this text-only fallback. Base the diagnosis only on the textual QA evidence; do not claim to have inspected screenshots.]';
  }
  return messages;
}

async function readJsonResponse(response: Response): Promise<Record<string, unknown>> {
  const raw = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GroqProviderError(response.status || 502, 'Groq returned a non-JSON response.');
  }
  if (!response.ok) {
    const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    const error = record.error && typeof record.error === 'object'
      ? record.error as Record<string, unknown>
      : {};
    const message = typeof error.message === 'string' ? error.message : `Groq request failed (HTTP ${response.status}).`;
    throw new GroqProviderError(response.status, message);
  }
  return parsed as Record<string, unknown>;
}

async function generateWithGroqUsingKey<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const apiKey = (request.apiKey ?? process.env.GROQ_API_KEY)?.trim();
  if (!apiKey) {
    throw new GroqProviderError(401, 'GROQ_API_KEY is not configured; Groq fallback is unavailable.');
  }

  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const baseUrl = 'https://api.groq.com/openai/v1';
  const timeoutMs = request.timeoutMs ?? 25_000;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const configuredModel = request.model?.trim() || process.env.GROQ_MODEL?.trim() || '';
    let available: string[] = [];
    try {
      const modelsResponse = await fetchImpl(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      const modelsPayload = await readJsonResponse(modelsResponse);
      const listed = Array.isArray(modelsPayload.data) ? modelsPayload.data : [];
      available = listed
        .filter((entry): entry is Record<string, unknown> =>
          Boolean(entry && typeof entry === 'object') &&
          (entry as Record<string, unknown>).active !== false &&
          typeof (entry as Record<string, unknown>).id === 'string'
        )
        .map((entry) => String(entry.id))
        .filter((id) => !/(whisper|embedding|tts|speech|transcription|audio|orpheus|guard|safeguard)/i.test(id));
    } catch (error) {
      // A pinned model remains usable even if Groq's model-list endpoint is temporarily unavailable.
      if (!configuredModel) throw error;
    }

    const preference = [
      'llama-3.3-70b-versatile',
      'openai/gpt-oss-120b',
      'qwen/qwen3-32b',
      'llama-3.1-8b-instant',
    ];
    const candidates = [...new Set([
      configuredModel,
      ...preference.filter((candidate) => available.includes(candidate)),
      ...available,
      ...preference,
    ].filter(Boolean))].slice(0, 4);
    if (candidates.length === 0) {
      throw new GroqProviderError(503, 'Groq did not report an available chat-completions model.');
    }

    const messages = toChatMessages(request.contents, request.systemInstruction);
    let lastError: unknown;
    for (let index = 0; index < candidates.length; index++) {
      const model = candidates[index];
      try {
        const body: Record<string, unknown> = {
          model,
          messages,
          temperature: 0.1,
          max_tokens: Math.min(request.maxTokens ?? 4096, 4096),
        };
        if (request.jsonMode) body.response_format = { type: 'json_object' };

        const response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        const payload = await readJsonResponse(response);
        const choices = Array.isArray(payload.choices) ? payload.choices : [];
        const first = choices[0] && typeof choices[0] === 'object'
          ? choices[0] as Record<string, unknown>
          : {};
        const message = first.message && typeof first.message === 'object'
          ? first.message as Record<string, unknown>
          : {};
        const responseText = typeof message.content === 'string' ? message.content.trim() : '';
        if (!responseText) {
          throw new GroqProviderError(502, 'Groq returned an empty chat-completions response.');
        }
        try {
          request.validateResult?.(responseText);
        } catch {
          throw new GroqProviderError(502, 'Groq model returned output that failed the required repair-response validation.');
        }
        return { model, result: responseText as T };
      } catch (error) {
        const normalized = error instanceof GroqProviderError
          ? error
          : controller.signal.aborted
            ? new GroqProviderError(504, `Groq request timed out after ${timeoutMs}ms.`)
            : new GroqProviderError(503, error instanceof Error ? error.message : String(error));
        lastError = normalized;
        const retryable = normalized.status === 404 || normalized.status >= 500 ||
          (normalized.status === 429 && normalized.modelSpecificRateLimit) ||
          (normalized.status === 400 && /model|terms acceptance|requires terms|max_tokens|context_window|context.?length|reduce (?:the )?length|maximum context|input too long|too many tokens|prompt.{0,30}too long|failed_generation|response.?format/i.test(normalized.message));
        console.info('[groq-model-attempt]', JSON.stringify({
          model,
          outcome: 'failed',
          status: normalized.status,
          retryable,
          attempt: index + 1,
        }));
        // Quota and credential errors are provider-wide: let the outer provider
        // cascade move to OpenRouter/Theta rather than wasting calls on other models.
        if (!retryable || index === candidates.length - 1) throw normalized;
      }
    }
    throw lastError instanceof Error ? lastError : new GroqProviderError(502, 'All Groq model attempts failed.');
  } catch (error) {
    if (error instanceof GroqProviderError) throw error;
    if (controller.signal.aborted) {
      throw new GroqProviderError(504, `Groq request timed out after ${timeoutMs}ms.`);
    }
    throw new GroqProviderError(503, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}


/**
 * Rotate only across explicitly configured Groq keys belonging to the
 * operator. Each key is tried at most once; values are never logged.
 * Model-specific limits are handled inside the per-key model cascade.
 */
export async function generateWithGroqFallback<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const configuredKeys = request.apiKey
    ? [request.apiKey.trim()]
    : [process.env.GROQ_API_KEY, process.env.GROQ_API_KEY1, process.env.GROQ_API_KEY2, process.env.GROQ_API_KEY3]
        .map((key) => key?.trim() ?? '')
        .filter(Boolean);
  const keys = [...new Set(configuredKeys)].filter(Boolean);
  if (keys.length === 0) {
    throw new GroqProviderError(401, 'No configured Groq API key is available.');
  }

  let lastError: unknown;
  for (let index = 0; index < keys.length; index++) {
    try {
      const result = await generateWithGroqUsingKey<T>({ ...request, apiKey: keys[index] });
      console.info('[groq-key-rotation]', JSON.stringify({
        outcome: 'succeeded',
        keySlot: index + 1,
        configuredKeySlots: keys.length,
      }));
      return result;
    } catch (error) {
      const normalized = error instanceof GroqProviderError
        ? error
        : new GroqProviderError(503, error instanceof Error ? error.message : String(error));
      lastError = normalized;
      const canRotate = normalized.authError || normalized.quotaLimited ||
        normalized.status >= 500 || normalized.status === 408;
      console.info('[groq-key-rotation]', JSON.stringify({
        outcome: 'failed',
        keySlot: index + 1,
        configuredKeySlots: keys.length,
        status: normalized.status,
        rotating: canRotate && index < keys.length - 1,
      }));
      if (!canRotate || index === keys.length - 1) throw normalized;
    }
  }
  throw lastError instanceof Error ? lastError : new GroqProviderError(503, 'All configured Groq keys failed.');
}

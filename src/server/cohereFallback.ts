import type { GroqFallbackRequest, GroqFallbackResult } from './groqFallback.ts';

export class CohereProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;
  constructor(status: number, message: string) {
    super(message.replace(/Bearer\\s+[^\\s]+/gi, 'Bearer [redacted]').slice(0, 500));
    this.name = 'CohereProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || status === 429 || /rate.?limit|quota|trial.*limit|monthly.*limit/i.test(message);
    this.authError = status === 401 || status === 403;
  }
}

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textFromContent).filter(Boolean).join('\\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  return '';
}

function toMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: systemInstruction }];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
      const content = textFromContent(record.parts ?? record.content ?? record);
      if (content) messages.push({ role, content });
    } else {
      const content = textFromContent(item);
      if (content) messages.push({ role: 'user', content });
    }
  }
  if (messages.length === 1) messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  return messages;
}

export async function generateWithCohereFallback<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const apiKey = (request.apiKey ?? process.env.COHERE_API_KEY)?.trim();
  if (!apiKey) throw new CohereProviderError(401, 'COHERE_API_KEY is not configured.');
  const model = request.model?.trim() || process.env.COHERE_MODEL?.trim() || 'command-a-03-2025';
  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl('https://api.cohere.com/v2/chat', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model,
        messages: toMessages(request.contents, request.systemInstruction),
        temperature: 0.1,
        max_tokens: Math.min(request.maxTokens ?? 4096, 8192),
        ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new CohereProviderError(502, 'Cohere returned a non-JSON response.'); }
    if (!response.ok) {
      const error = payload.message && typeof payload.message === 'string'
        ? payload.message
        : payload.error && typeof payload.error === 'object'
          ? String((payload.error as Record<string, unknown>).message ?? '')
          : `Cohere request failed (HTTP ${response.status}).`;
      throw new CohereProviderError(response.status, error);
    }
    const message = payload.message && typeof payload.message === 'object'
      ? payload.message as Record<string, unknown>
      : {};
    const content = textFromContent(message.content).trim();
    if (!content) throw new CohereProviderError(502, 'Cohere returned an empty chat response.');
    try { request.validateResult?.(content); }
    catch { throw new CohereProviderError(502, 'Cohere response failed the required repair-schema validation.'); }
    return { model: typeof payload.model === 'string' ? payload.model : model, result: content as T };
  } catch (error) {
    if (error instanceof CohereProviderError) throw error;
    throw new CohereProviderError(
      error instanceof Error && error.name === 'AbortError' ? 408 : 502,
      error instanceof Error ? error.message : 'Cohere request failed.'
    );
  } finally {
    clearTimeout(timer);
  }
}

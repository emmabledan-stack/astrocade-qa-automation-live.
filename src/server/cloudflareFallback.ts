import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
import type { GroqFallbackRequest, GroqFallbackResult } from './groqFallback.ts';

export class CloudflareProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;

  constructor(status: number, message: string) {
    super(sanitizeDiagnosticText(message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]').slice(0, 500)));
    this.name = 'CloudflareProviderError';
    this.status = status;
    this.quotaLimited =
      status === 402 ||
      status === 429 ||
      /quota|rate.?limit|neurons|daily allocation|credits exhausted|payment required/i.test(message);
    this.authError = status === 401 || status === 403;
  }
}

function collectText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (Array.isArray(record.parts)) return record.parts.map(collectText).filter(Boolean).join('\n');
  return '';
}

function toCloudflareMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [{ role: 'system', content: systemInstruction }];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const content = collectText(record.parts ?? record.content ?? item);
    if (!content) continue;
    const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
    messages.push({ role, content });
  }
  if (messages.length === 1) messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  return messages;
}

function normalizeJsonText(value: string): string {
  let trimmed = value.trim();
  if (trimmed.startsWith('```json')) trimmed = trimmed.slice(7).trim();
  else if (trimmed.startsWith('```')) trimmed = trimmed.slice(3).trim();
  if (trimmed.endsWith('```')) trimmed = trimmed.slice(0, -3).trim();
  try { JSON.parse(trimmed); return trimmed; } catch {}
  const start = trimmed.indexOf('{'), end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) { const candidate = trimmed.slice(start, end + 1); try { JSON.parse(candidate); return candidate; } catch {} }
  return '';
}

function extractResponse(payload: Record<string, unknown>): string {
  const result = payload.result && typeof payload.result === 'object'
    ? payload.result as Record<string, unknown>
    : {};
  const response = result.response;
  if (typeof response === 'string') return response.trim();
  const choices = Array.isArray(result.choices)
    ? result.choices
    : response && typeof response === 'object' && Array.isArray((response as Record<string, unknown>).choices)
      ? (response as Record<string, unknown>).choices as unknown[]
      : [];
  const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
  const message = first.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : {};
  if (typeof message.content === 'string' && message.content.trim()) return message.content.trim();
  const contentText = collectText(message.content).trim();
  if (contentText) return contentText;
  if (typeof message.output_text === 'string' && message.output_text.trim()) return message.output_text.trim();
  if (typeof first.text === 'string' && first.text.trim()) return first.text.trim();
  if (typeof result.output_text === 'string' && result.output_text.trim()) return result.output_text.trim();
  if (response && typeof response === 'object') {
    const responseRecord = response as Record<string, unknown>;
    if (typeof responseRecord.content === 'string' && responseRecord.content.trim()) return responseRecord.content.trim();
    if (typeof responseRecord.text === 'string' && responseRecord.text.trim()) return responseRecord.text.trim();
  }
  return '';
}

function describeResponseShape(payload: Record<string, unknown>): string {
  const result = payload.result && typeof payload.result === 'object'
    ? payload.result as Record<string, unknown>
    : {};
  const response = result.response && typeof result.response === 'object'
    ? result.response as Record<string, unknown>
    : {};
  const choices = Array.isArray(result.choices)
    ? result.choices
    : Array.isArray(response.choices)
      ? response.choices
      : [];
  const first = choices[0] && typeof choices[0] === 'object'
    ? choices[0] as Record<string, unknown>
    : {};
  const message = first.message && typeof first.message === 'object'
    ? first.message as Record<string, unknown>
    : {};
  const content = message.content;
  const contentLength = typeof content === 'string'
    ? content.length
    : Array.isArray(content)
      ? content.length
      : 0;
  return JSON.stringify({
    payloadKeys: Object.keys(payload),
    resultKeys: Object.keys(result),
    responseType: typeof result.response,
    choiceCount: choices.length,
    choiceKeys: Object.keys(first),
    finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : 'unknown',
    messageKeys: Object.keys(message),
    contentType: Array.isArray(content) ? 'array' : typeof content,
    contentLength,
    reasoningContentLength: typeof message.reasoning_content === 'string' ? message.reasoning_content.length : 0,
    refusalPresent: typeof message.refusal === 'string' && message.refusal.length > 0,
  }).slice(0, 700);
}

export async function generateWithCloudflareFallback<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const model = process.env.CLOUDFLARE_MODEL?.trim() || '@cf/zai-org/glm-4.7-flash';
  if (!accountId || !apiToken) throw new CloudflareProviderError(401, 'Cloudflare account ID or API token is missing.');
  const modelParts = model.split('/');
  if (modelParts.length !== 3 || modelParts[0] !== '@cf' || !/^[A-Za-z0-9._-]+$/.test(modelParts[1]) || !/^[A-Za-z0-9._-]+$/.test(modelParts[2])) {
    throw new CloudflareProviderError(400, 'Cloudflare model ID must use the @cf/vendor/model format.');
  }

  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 120_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    console.info('[cloudflare-model-attempt]', JSON.stringify({ model, outcome: 'started' }));
    const response = await fetchImpl(
      'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(accountId) + '/ai/run/' + model,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'cf-aig-gateway-id': process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim() || 'default',
        },
        body: JSON.stringify({
          messages: toCloudflareMessages(request.contents, request.systemInstruction),
          max_completion_tokens: request.maxTokens ?? 6000,
          reasoning_effort: null,
          chat_template_kwargs: { enable_thinking: false },
          temperature: 0,
          ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      }
    );

    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || payload.success === false) {
      const errors = Array.isArray(payload.errors) ? payload.errors as Array<Record<string, unknown>> : [];
      const message = typeof errors[0]?.message === 'string'
        ? String(errors[0].message)
        : 'Cloudflare Workers AI failed (HTTP ' + response.status + ').';
      throw new CloudflareProviderError(response.status || 502, message);
    }

    const rawResult = extractResponse(payload);
    const result = request.jsonMode ? normalizeJsonText(rawResult) : rawResult;
    if (!result) throw new CloudflareProviderError(502, 'Cloudflare returned no usable response text; response_shape=' + describeResponseShape(payload));
    try {
      request.validateResult?.(result);
    } catch {
      throw new CloudflareProviderError(502, 'Cloudflare response failed repair-schema validation.');
    }

    console.info('[cloudflare-model-attempt]', JSON.stringify({ model, outcome: 'succeeded' }));
    return { model, result: result as T };
  } catch (error) {
    if (controller.signal.aborted) throw new CloudflareProviderError(504, 'Cloudflare timed out after ' + timeoutMs + 'ms.');
    if (error instanceof CloudflareProviderError) throw error;
    throw new CloudflareProviderError(503, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

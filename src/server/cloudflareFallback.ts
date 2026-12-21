import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
import type { GroqFallbackRequest, GroqFallbackResult } from './groqFallback.ts';

export class CloudflareProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;

  constructor(status: number, message: string) {
    const redacted = message
      .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
      .replace(/(api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
    super(sanitizeDiagnosticText(redacted).slice(0, 500));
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

function toCloudflareMessages(
  contents: unknown,
  systemInstruction: string
): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: systemInstruction },
  ];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    const record = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const content = collectText(record.parts ?? record.content ?? item);
    if (!content) continue;
    const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
    messages.push({ role, content });
  }
  if (messages.length === 1) {
    messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  }
  return messages;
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
  const first = choices[0] && typeof choices[0] === 'object'
    ? choices[0] as Record<string, unknown>
    : {};
  const message = first.message && typeof first.message === 'object'
    ? first.message as Record<string, unknown>
    : {};
  if (typeof message.content === 'string') return message.content.trim();
  if (message.content !== undefined) {
    const contentText = collectText(message.content).trim();
    if (contentText) return contentText;
  }
  if (typeof message.text === 'string') return message.text.trim();
  if (response && typeof response === 'object' && typeof (response as Record<string, unknown>).text === 'string') {
    return String((response as Record<string, unknown>).text).trim();
  }
  return '';
}

export async function generateWithCloudflareFallback<T = string>(
  request: GroqFallbackRequest
): Promise<GroqFallbackResult<T>> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  const model = process.env.CLOUDFLARE_MODEL?.trim() || '@cf/zai-org/glm-4.7-flash';
  const gatewayId = process.env.CLOUDFLARE_AI_GATEWAY_ID?.trim() || 'default';

  if (!accountId || !apiToken) {
    throw new CloudflareProviderError(401, 'Cloudflare account ID or API token is missing.');
  }
  if (!/^@cf\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(model)) {
    throw new CloudflareProviderError(400, 'Cloudflare model ID is invalid.');
  }

  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 120_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    console.info('[cloudflare-model-attempt]', JSON.stringify({ model, outcome: 'started' }));
    const response = await fetchImpl(
      'https://api.cloudflare.com/client/v4/accounts/' +
        encodeURIComponent(accountId) + '/ai/run/' + model,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + apiToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'cf-aig-gateway-id': gatewayId,
        },
        body: JSON.stringify({
          messages: toCloudflareMessages(request.contents, request.systemInstruction),
          max_tokens: request.maxTokens ?? 6000,
          temperature: 0,
          options: { rejectIfBusy: true },
          ...(request.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      }
    );

    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || payload.success === false) {
      const errors = Array.isArray(payload.errors)
        ? payload.errors as Array<Record<string, unknown>>
        : [];
      const message = typeof errors[0]?.message === 'string'
        ? String(errors[0].message)
        : 'Cloudflare Workers AI failed (HTTP ' + response.status + ').';
      throw new CloudflareProviderError(response.status || 502, message);
    }

    const result = extractResponse(payload);
    if (!result) {
      throw new CloudflareProviderError(502, 'Cloudflare returned no usable response text.');
    }
    try {
      request.validateResult?.(result);
    } catch {
      throw new CloudflareProviderError(502, 'Cloudflare response failed repair-schema validation.');
    }

    console.info('[cloudflare-model-attempt]', JSON.stringify({ model, outcome: 'succeeded' }));
    return { model, result: result as T };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new CloudflareProviderError(504, 'Cloudflare timed out after ' + timeoutMs + 'ms.');
    }
    if (error instanceof CloudflareProviderError) throw error;
    throw new CloudflareProviderError(503, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

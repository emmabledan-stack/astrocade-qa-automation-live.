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
    // Only explicit account-level HTTP statuses may rotate credentials.
    // A 422 schema failure must never rotate even if its text mentions quota.
    this.quotaLimited = status === 402 || status === 429;
    this.authError = status === 401 || status === 403;
  }
}

export function hasConfiguredCloudflareAccountTokenPair(
  env: Record<string, string | undefined> = process.env
): boolean {
  const pairs: Array<[string, string]> = [
    ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
    ['CLOUDFLARE_ACCOUNT_ID1', 'CLOUDFLARE_API_TOKEN1'],
    ['CLOUDFLARE_ACCOUNT_ID2', 'CLOUDFLARE_API_TOKEN2'],
  ];
  return pairs.some(([accountName, tokenName]) =>
    Boolean(env[accountName]?.trim()) && Boolean(env[tokenName]?.trim())
  );
}

function collectText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (typeof record.content === 'string') return record.content;
  if (typeof record.value === 'string') return record.value;
  if (Array.isArray(record.parts)) return record.parts.map(collectText).filter(Boolean).join('\n');
  if (Array.isArray(record.content)) return record.content.map(collectText).filter(Boolean).join('\n');
  if (record.text && typeof record.text === 'object') return collectText(record.text);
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

/** Cloudflare's documented JSON Mode allowlist. GLM-4.7/5.3 are text models, so request JSON in the prompt and validate it locally. */
const CLOUDFLARE_JSON_MODE_MODELS = new Set([
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3-8b-instruct',
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
]);

export function supportsCloudflareJsonMode(model: string): boolean {
  return CLOUDFLARE_JSON_MODE_MODELS.has(model);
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
  const responseRecord = response && typeof response === 'object'
    ? response as Record<string, unknown>
    : {};
  const choices = Array.isArray(result.choices)
    ? result.choices
    : Array.isArray(responseRecord.choices)
      ? responseRecord.choices
      : Array.isArray(payload.choices)
        ? payload.choices
        : [];
  const first = choices[0] && typeof choices[0] === 'object' ? choices[0] as Record<string, unknown> : {};
  const message = first.message && typeof first.message === 'object' ? first.message as Record<string, unknown> : {};
  const candidates: unknown[] = [
    typeof response === 'string' ? response : undefined,
    message.content,
    collectText(message.content),
    message.output_text,
    first.text,
    result.output_text,
    result.content,
    result.text,
    responseRecord.content,
    responseRecord.text,
    Object.keys(responseRecord).length > 0 ? JSON.stringify(responseRecord) : undefined,
    payload.output_text,
    payload.content,
    payload.text,
    typeof payload.response === 'string' ? payload.response : undefined,
  ];
  const found = candidates.find((value) => typeof value === 'string' && value.trim().length > 0);
  return typeof found === 'string' ? found.trim() : '';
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
  const configuredAccounts = [
    { slot: 'CLOUDFLARE_API_TOKEN', accountId: process.env.CLOUDFLARE_ACCOUNT_ID, value: process.env.CLOUDFLARE_API_TOKEN },
    { slot: 'CLOUDFLARE_API_TOKEN1', accountId: process.env.CLOUDFLARE_ACCOUNT_ID1, value: process.env.CLOUDFLARE_API_TOKEN1 },
    { slot: 'CLOUDFLARE_API_TOKEN2', accountId: process.env.CLOUDFLARE_ACCOUNT_ID2, value: process.env.CLOUDFLARE_API_TOKEN2 },
  ].map((item) => ({
    slot: item.slot,
    accountId: item.accountId?.trim() ?? '',
    value: item.value?.trim() ?? '',
  }));
  for (const item of configuredAccounts) {
    if (item.value && !item.accountId) {
      console.warn('[cloudflare-token-slot-skipped]', JSON.stringify({
        keySlot: item.slot,
        reason: 'matching_account_id_missing',
      }));
    }
  }
  const seenPairs = new Set<string>();
  const tokens = configuredAccounts.filter((item) => {
    if (!item.accountId || !item.value) return false;
    const pair = item.accountId + '\\0' + item.value;
    if (seenPairs.has(pair)) return false;
    seenPairs.add(pair);
    return true;
  });
  const model = process.env.CLOUDFLARE_MODEL?.trim() || '@cf/zai-org/glm-4.7-flash';
  if (tokens.length === 0) {
    throw new CloudflareProviderError(401, 'Cloudflare requires a matching account ID and API token pair.');
  }
  const modelParts = model.split('/');
  if (modelParts.length !== 3 || modelParts[0] !== '@cf' || !/^[A-Za-z0-9._-]+$/.test(modelParts[1]) || !/^[A-Za-z0-9._-]+$/.test(modelParts[2])) {
    throw new CloudflareProviderError(400, 'Cloudflare model ID must use the @cf/vendor/model format.');
  }

  const fetchImpl = request.fetchImpl ?? globalThis.fetch;
  const timeoutMs = request.timeoutMs ?? 120_000;
  const requestBody = JSON.stringify({
    messages: toCloudflareMessages(request.contents, request.systemInstruction),
    max_completion_tokens: request.maxTokens ?? 6000,
    reasoning_effort: null,
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0,
    ...(request.jsonMode && supportsCloudflareJsonMode(model)
      ? { response_format: { type: 'json_object' } }
      : {}),
  });

  for (let index = 0; index < tokens.length; index++) {
    const { slot, accountId, value: apiToken } = tokens[index];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      console.info('[cloudflare-model-attempt]', JSON.stringify({
        model, outcome: 'started', keySlot: slot, configuredAccountTokenPairs: tokens.length,
      }));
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
          body: requestBody,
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
      if (!result) {
        throw new CloudflareProviderError(502, 'Cloudflare returned no usable response text; response_shape=' + describeResponseShape(payload));
      }
      try {
        request.validateResult?.(result);
      } catch {
        throw new CloudflareProviderError(422, 'Cloudflare response failed repair-schema validation.');
      }

      console.info('[cloudflare-model-attempt]', JSON.stringify({
        model, outcome: 'succeeded', keySlot: slot,
      }));
      return { model, result: result as T };
    } catch (error) {
      const providerError = controller.signal.aborted
        ? new CloudflareProviderError(504, 'Cloudflare timed out after ' + timeoutMs + 'ms.')
        : error instanceof CloudflareProviderError
          ? error
          : new CloudflareProviderError(503, error instanceof Error ? error.message : String(error));
      const canRotate = providerError.quotaLimited || providerError.authError;
      console.info('[cloudflare-token-attempt]', JSON.stringify({
        keySlot: slot,
        outcome: 'failed',
        status: providerError.status,
        keyRotation: canRotate && index < tokens.length - 1 ? 'next_key' : 'stop',
      }));
      if (!canRotate || index === tokens.length - 1) throw providerError;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new CloudflareProviderError(502, 'All configured Cloudflare API tokens failed.');
}

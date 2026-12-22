import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface ThetaFallbackRequest {
  systemInstruction: string;
  contents: unknown;
  timeoutMs?: number;
  apiKey?: string;
  model?: string;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
}

export interface ThetaFallbackResult {
  model: string;
  result: string;
}

export class ThetaProviderError extends Error {
  readonly status: number;
  readonly quotaLimited: boolean;
  readonly authError: boolean;

  constructor(status: number, message: string) {
    super(message.replace(/(?:Bearer\s+)[^\s]+/gi, 'Bearer [redacted]').slice(0, 500));
    this.name = 'ThetaProviderError';
    this.status = status;
    this.quotaLimited = status === 402 || status === 429 || /insufficient credits|credits exhausted|payment required|billing|spend.?cap/i.test(message);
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

function toMessages(contents: unknown, systemInstruction: string): Array<{ role: string; content: string }> {
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: systemInstruction },
  ];
  const items = Array.isArray(contents) ? contents : [contents];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      const text = collectText(item);
      if (text) messages.push({ role: 'user', content: text });
      continue;
    }
    const record = item as Record<string, unknown>;
    const role = record.role === 'model' || record.role === 'assistant' ? 'assistant' : 'user';
    const content = collectText(record.parts ?? record.content ?? record);
    if (content) messages.push({ role, content });
  }
  if (messages.length === 1) messages.push({ role: 'user', content: 'Respond to the system instruction.' });
  if (JSON.stringify(contents ?? '').includes('"inlineData"')) {
    messages[messages.length - 1].content +=
      '\n[Image attachments were not forwarded to this text-only fallback. Do not claim to have inspected screenshots.]';
  }
  return messages;
}

function resultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(resultText).filter(Boolean).join('\\n');
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (typeof record.content === 'string') return record.content;
  if (Array.isArray(record.choices)) {
    const choice = record.choices[0] as Record<string, unknown> | undefined;
    const message = choice?.message as Record<string, unknown> | undefined;
    if (typeof message?.content === 'string') return message.content;
  }
  for (const key of ['structuredContent', 'result', 'data', 'output', 'response', 'content', 'parts']) {
    const nested = resultText(record[key]);
    if (nested) return nested;
  }
  return '';
}
function normalizeJsonText(value: string): string {
  let trimmed = value.trim();
  if (trimmed.startsWith('```json')) trimmed = trimmed.slice(7).trim();
  else if (trimmed.startsWith('```')) trimmed = trimmed.slice(3).trim();
  if (trimmed.endsWith('```')) trimmed = trimmed.slice(0, -3).trim();
  try { JSON.parse(trimmed); return trimmed; } catch {}
  const start = trimmed.indexOf('{'), end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = trimmed.slice(start, end + 1);
    try { JSON.parse(candidate); return candidate; } catch {}
  }
  return '';
}

export function classifyThetaErrorStatus(message: string): number {
  if (/404|service not found|unknown service|model not found/i.test(message)) return 404;
  if (/402|payment required|billing|insufficient credits|credits? exhausted|spend.?cap/i.test(message)) return 402;
  if (/429|rate.?limit|quota/i.test(message)) return 429;
  if (/401|unauthori[sz]ed|invalid api key/i.test(message)) return 401;
  if (/403|forbidden|permission/i.test(message)) return 403;
  return 502;
}

export interface ThetaInferArguments extends Record<string, unknown> {
  service: string;
  input: {
    messages: Array<{ role: string; content: string }>;
    max_tokens: number;
    temperature: number;
    reasoning_effort?: 'low' | 'medium' | 'high';
  };
  wait: number;
}

/** Build the documented Theta infer payload. Reasoning effort is opt-in because
 * it is not part of the documented MCP input contract for every service. */
export function buildThetaInferArguments(request: ThetaFallbackRequest, service: string): ThetaInferArguments {
  const input: ThetaInferArguments['input'] = {
    messages: toMessages(request.contents, request.systemInstruction),
    max_tokens: request.maxTokens ?? 4096,
    temperature: 0,
  };
  if (request.reasoningEffort) input.reasoning_effort = request.reasoningEffort;
  return { service, input, wait: 60 };
}

export async function generateWithThetaFallback(
  request: ThetaFallbackRequest
): Promise<ThetaFallbackResult> {
  const apiKey = (request.apiKey ?? process.env.THETA_API_KEY)?.trim();
  const model = (request.model ?? process.env.THETA_MODEL)?.trim();
  if (!apiKey) throw new ThetaProviderError(401, 'THETA_API_KEY is not configured; Theta fallback is unavailable.');
  if (!model) throw new ThetaProviderError(400, 'THETA_MODEL is not configured; set an explicit on-demand LLM service alias before enabling Theta.');
  if (process.env.THETA_ENABLE_FALLBACK !== 'true') throw new ThetaProviderError(403, 'Theta fallback is disabled. Explicitly enable it only after reviewing per-use pricing.');

  const client = new Client({ name: 'astrocade-qa-automation', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(process.env.THETA_MCP_URL?.trim() || 'https://controller.thetaedgecloud.com/mcp'),
    { requestInit: { headers: { Authorization: `Bearer ${apiKey}` } } }
  );
  const timeoutMs = request.timeoutMs ?? 60_000;
  const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ThetaProviderError(504, `Theta ${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  try {
    await withTimeout(client.connect(transport), 'connection');

    const tools = await withTimeout(client.listTools(), 'tool discovery');
    const inferTool = tools.tools.find((tool) => tool.name === 'infer');
    if (!inferTool) throw new ThetaProviderError(502, 'Theta MCP server did not expose the documented infer tool.');

    const inference = await withTimeout(
      client.callTool({
        name: 'infer',
        arguments: buildThetaInferArguments(request, model),
      }),
      'inference'
    );
    const rawText = resultText(inference).trim();
    const text = normalizeJsonText(rawText) || rawText;
    if ((inference as { isError?: boolean }).isError) {
      throw new ThetaProviderError(classifyThetaErrorStatus(text), text || 'Theta inference failed.');
    }
    if (!text) throw new ThetaProviderError(502, 'Theta returned an empty inference response.');
    return { model, result: text };
  } catch (error) {
    if (error instanceof ThetaProviderError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ThetaProviderError(classifyThetaErrorStatus(message), message);
  } finally {
    try { await client.close(); } catch { /* best-effort MCP session cleanup */ }
  }
}

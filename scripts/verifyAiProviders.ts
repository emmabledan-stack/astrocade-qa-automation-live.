import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required AI provider configuration: ${name}`);
  return value;
}

async function verifyJsonEndpoint(
  provider: string,
  url: string,
  headers: Record<string, string> = {}
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`${provider} connectivity check failed before an HTTP response.`);
  }
  if (!response.ok) {
    // Never print response bodies: provider errors can contain account or request metadata.
    throw new Error(`${provider} credential/connectivity check returned HTTP ${response.status}.`);
  }
  try {
    await response.json();
  } catch {
    throw new Error(`${provider} returned a non-JSON response to its models check.`);
  }
  console.log(`${provider}: credentials accepted; models endpoint reachable.`);
}

async function verifyThetaTools(): Promise<void> {
  const apiKey = required('THETA_API_KEY');
  required('THETA_MODEL');
  const url = process.env.THETA_MCP_URL?.trim() || 'https://controller.thetaedgecloud.com/mcp';
  const client = new Client({ name: 'astrocade-qa-provider-preflight', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    if (!tools.tools.some((tool) => tool.name === 'infer')) {
      throw new Error('Theta MCP connected but did not expose the required infer tool.');
    }
    console.log('Theta: credentials accepted; MCP infer tool discovered (no inference request sent).');
  } catch (error) {
    if (error instanceof Error && /required infer tool/.test(error.message)) throw error;
    throw new Error('Theta credential/MCP connectivity check failed; no inference request was sent.');
  } finally {
    try { await client.close(); } catch { /* best-effort session cleanup */ }
  }
}

async function main(): Promise<void> {
  const geminiKey = required('GEMINI_API_KEY');
  const groqKey = required('GROQ_API_KEY');
  const openRouterKey = required('OPENROUTER_API_KEY');
  required('OPENROUTER_MODEL');
  // Theta stays explicitly opt-in because its inference service may incur per-use charges.
  const thetaKey = required('THETA_API_KEY');
  const thetaModel = required('THETA_MODEL');
  void thetaKey;
  void thetaModel;

  await verifyJsonEndpoint(
    'Gemini',
    `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key=${encodeURIComponent(geminiKey)}`
  );
  await verifyJsonEndpoint('Groq', 'https://api.groq.com/openai/v1/models', {
    Authorization: `Bearer ${groqKey}`,
  });
  await verifyJsonEndpoint('OpenRouter', 'https://openrouter.ai/api/v1/models', {
    Authorization: `Bearer ${openRouterKey}`,
  });

  if (process.env.THETA_ENABLE_FALLBACK === 'true') {
    await verifyThetaTools();
  } else {
    console.log('Theta: API key and model configured; inference fallback remains disabled (opt-in, no paid call made).');
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'AI provider preflight failed.');
  process.exitCode = 1;
});

import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const ENDPOINT = 'https://agentchrome.dev/mcp';

function browserRecordsFromResult(result) {
  if (result?.isError) throw new Error('browser_list_tool_failed');

  const candidates = [];
  if (result?.structuredContent !== undefined) candidates.push(result.structuredContent);

  const text = (result?.content ?? [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n')
    .trim();

  if (text) {
    try {
      candidates.push(JSON.parse(text));
    } catch {
      throw new Error('browser_list_response_not_json');
    }
  }

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['browsers', 'items', 'result', 'data']) {
        if (Array.isArray(candidate[key])) return candidate[key];
        if (candidate[key] && typeof candidate[key] === 'object') {
          for (const nestedKey of ['browsers', 'items']) {
            if (Array.isArray(candidate[key][nestedKey])) return candidate[key][nestedKey];
          }
        }
      }
    }
  }

  throw new Error('browser_list_response_shape_unrecognized');
}

function summarizeBrowserResult(result) {
  const browsers = browserRecordsFromResult(result);
  return {
    total: browsers.length,
    online: browsers.filter((browser) => browser && browser.online === true).length,
  };
}

async function main() {
  if (process.argv.includes('--self-test')) {
    const summary = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: JSON.stringify([{ id: 'profile-a', online: true }, { id: 'profile-b', online: false }]),
      }],
    });
    assert.deepEqual(summary, { total: 2, online: 1 });
    console.log('Agent Chrome response parser self-test passed; no network or credentials used.');
    return;
  }

  const key = process.env.AGENT_CHROME_MCP_KEY;
  if (!key) throw new Error('missing_agent_chrome_secret');

  const client = new Client({ name: 'github-agent-chrome-connectivity-check', version: '1.0.0' });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);

    const { tools } = await client.listTools();
    const browserTool = tools.find((tool) => tool.name === 'list_browsers');
    if (!browserTool) throw new Error('list_browsers_tool_not_advertised');

    const result = await client.callTool({ name: browserTool.name, arguments: {} });
    const summary = summarizeBrowserResult(result);

    console.log(`Agent Chrome MCP authentication passed. Paired profiles: ${summary.total}; online: ${summary.online}.`);
    if (summary.online < 1) throw new Error('no_online_browser_profile');
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch(() => {
  // Never print request details, response bodies, headers, or credentials.
  console.error('Agent Chrome connectivity check failed. Check the secret and paired browser status without exposing the key.');
  process.exitCode = 1;
});

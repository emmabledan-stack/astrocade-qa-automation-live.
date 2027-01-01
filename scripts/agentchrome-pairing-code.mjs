import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function normalizeEndpoint(value) {
  let endpoint = (value || '').trim();
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  if (!endpoint) return '';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const endpoint = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);
const key = process.env.AGENT_CHROME_MCP_KEY;
if (!endpoint || !key) throw new Error('AGENT_CHROME_MCP_URL and AGENT_CHROME_MCP_KEY are required.');
if (endpoint === 'https://agentchrome.dev/mcp') throw new Error('The self-hosted Agent Chrome endpoint has not been configured.');

const client = new Client({ name: 'astrocade-agent-chrome-pairing', version: '1.0.0' });
let connected = false;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: 'Bearer ' + key } },
  }));
  connected = true;
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  if (!names.has('computer')) throw new Error('The self-hosted Agent Chrome computer tool is unavailable.');
  if (!names.has('pairing_code')) throw new Error('The Agent Chrome pairing_code tool is unavailable.');
  const result = await client.callTool({ name: 'pairing_code', arguments: {} });
  const output = (result.content || [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!output || result.isError === true) throw new Error('Agent Chrome did not return a valid pairing code.');
  process.stdout.write(output + '\n');
} finally {
  if (connected) await client.close();
}
), '');
  if (!endpoint) return '';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const endpoint = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);
const key = process.env.AGENT_CHROME_MCP_KEY;
if (!endpoint || !key) throw new Error('AGENT_CHROME_MCP_URL and AGENT_CHROME_MCP_KEY are required.');
if (endpoint === 'https://agentchrome.dev/mcp') throw new Error('The self-hosted Agent Chrome endpoint has not been configured.');

const client = new Client({ name: 'astrocade-agent-chrome-pairing', version: '1.0.0' });
let connected = false;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: 'Bearer ' + key } },
  }));
  connected = true;
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  if (!names.has('computer')) throw new Error('The self-hosted Agent Chrome computer tool is unavailable.');
  if (!names.has('pairing_code')) throw new Error('The Agent Chrome pairing_code tool is unavailable.');
  const result = await client.callTool({ name: 'pairing_code', arguments: {} });
  const output = (result.content || [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!output || result.isError === true) throw new Error('Agent Chrome did not return a valid pairing code.');
  process.stdout.write(output + '\n');
} finally {
  if (connected) await client.close();
}
), '');
  if (!endpoint) return '';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const endpoint = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);
const key = process.env.AGENT_CHROME_MCP_KEY;
if (!endpoint || !key) throw new Error('AGENT_CHROME_MCP_URL and AGENT_CHROME_MCP_KEY are required.');
if (endpoint === 'https://agentchrome.dev/mcp') throw new Error('The self-hosted Agent Chrome endpoint has not been configured.');

const client = new Client({ name: 'astrocade-agent-chrome-pairing', version: '1.0.0' });
let connected = false;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: 'Bearer ' + key } },
  }));
  connected = true;
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  if (!names.has('computer')) throw new Error('The self-hosted Agent Chrome computer tool is unavailable.');
  if (!names.has('pairing_code')) throw new Error('The Agent Chrome pairing_code tool is unavailable.');
  const result = await client.callTool({ name: 'pairing_code', arguments: {} });
  const output = (result.content || [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!output || result.isError === true) throw new Error('Agent Chrome did not return a valid pairing code.');
  process.stdout.write(output + '\n');
} finally {
  if (connected) await client.close();
}
), '');
  if (!endpoint) return '';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const endpoint = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);
const key = process.env.AGENT_CHROME_MCP_KEY;
if (!endpoint || !key) throw new Error('AGENT_CHROME_MCP_URL and AGENT_CHROME_MCP_KEY are required.');
if (endpoint === 'https://agentchrome.dev/mcp') throw new Error('The self-hosted Agent Chrome endpoint has not been configured.');

const client = new Client({ name: 'astrocade-agent-chrome-pairing', version: '1.0.0' });
let connected = false;
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: 'Bearer ' + key } },
  }));
  connected = true;
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  if (!names.has('computer')) throw new Error('The self-hosted Agent Chrome computer tool is unavailable.');
  if (!names.has('pairing_code')) throw new Error('The Agent Chrome pairing_code tool is unavailable.');
  const result = await client.callTool({ name: 'pairing_code', arguments: {} });
  const output = (result.content || [])
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!output || result.isError === true) throw new Error('Agent Chrome did not return a valid pairing code.');
  process.stdout.write(output + '\n');
} finally {
  if (connected) await client.close();
}

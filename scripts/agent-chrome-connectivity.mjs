import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function normalizeEndpoint(value) {
  let endpoint = (value || 'https://agentchrome.dev/mcp').trim();
  while (endpoint.endsWith('/')) endpoint = endpoint.slice(0, -1);
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);

function safeAgentChromeKeyType(value) {
  if (typeof value !== 'string' || !value) return 'missing';
  if (value.startsWith('acm_sk_')) return 'account_key';
  if (value.startsWith('acm_dt_')) return 'device_token';
  return 'unknown_prefix';
}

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
      // Agent Chrome returns a human-readable empty-state message when this
      // account has no paired profiles. Treat it as an empty list so the
      // final diagnostic reports no_online_profile rather than a parser bug.
      if (/no chrome profiles are paired yet/i.test(text)) return [];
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

function interactiveToolMode(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has('computer')) return 'agent_computer';
  if (['click', 'press_key', 'wait'].every((name) => names.has(name))) return 'chat_directory';
  return 'incomplete';
}

function safeFailureCategory(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const message = typeof error?.message === 'string' ? error.message : '';

  if (message === 'missing_agent_chrome_secret') return 'missing_secret';
  if (message === 'no_online_browser_profile') return 'no_online_profile';
  if (status === 401 || /\b401\b|unauthorized|invalid token|invalid api key/i.test(message)) return 'authentication_rejected';
  if (status === 403 || /\b403\b|forbidden|permission denied/i.test(message)) return 'access_forbidden';
  if (status >= 500 && status <= 599) return 'remote_service_error';
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED/.test(code)) return 'network_error';
  if (message === 'list_browsers_tool_not_advertised' || message === 'interactive_gameplay_tools_missing') return 'required_tool_missing';
  if (message.startsWith('browser_list_')) return 'browser_list_response_invalid';
  if (message === 'browser_list_tool_failed') return 'browser_list_tool_error';
  return 'mcp_connection_or_protocol_error';
}

async function main() {
  if (process.argv.includes('--self-test')) {
    const textResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: JSON.stringify([{ id: 'profile-a', online: true }, { id: 'profile-b', online: false }]),
      }],
    });
    assert.deepEqual(textResult, { total: 2, online: 1 });

    const structuredResult = summarizeBrowserResult({
      structuredContent: { browsers: [{ online: true }, { online: true }] },
    });
    assert.deepEqual(structuredResult, { total: 2, online: 2 });

    const emptyAccountResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: 'No Chrome profiles are paired yet. Install the extension, then run agentchrome pair.',
      }],
    });
    assert.deepEqual(emptyAccountResult, { total: 0, online: 0 });

    assert.equal(safeAgentChromeKeyType('acm_sk_example'), 'account_key');
    assert.equal(safeAgentChromeKeyType('acm_dt_example'), 'device_token');
    assert.equal(safeAgentChromeKeyType('legacy-token'), 'unknown_prefix');
    assert.equal(safeAgentChromeKeyType(''), 'missing');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev/mcp/'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(interactiveToolMode([{ name: 'computer' }]), 'agent_computer');
    assert.equal(interactiveToolMode([{ name: 'click' }, { name: 'press_key' }, { name: 'wait' }]), 'chat_directory');
    assert.equal(interactiveToolMode([{ name: 'navigate' }, { name: 'read_page' }]), 'incomplete');

    assert.equal(safeFailureCategory(new Error('missing_agent_chrome_secret')), 'missing_secret');
    assert.equal(safeFailureCategory(new Error('no_online_browser_profile')), 'no_online_profile');
    assert.equal(safeFailureCategory(Object.assign(new Error('request failed'), { status: 401 })), 'authentication_rejected');
    assert.equal(safeFailureCategory(new Error('interactive_gameplay_tools_missing')), 'required_tool_missing');

    console.log('Agent Chrome response parser and safe diagnostic self-tests passed; no network or credentials used.');
    return;
  }

  let stage = 'checking_secret';
  const key = process.env.AGENT_CHROME_MCP_KEY;
  if (!key) throw new Error('missing_agent_chrome_secret');
  // Distinguish an account key from a paired-browser device token without ever
  // printing or hashing the secret itself. Only an account key is suitable for
  // authenticating this GitHub Actions MCP client.
  console.log(`Agent Chrome credential kind: ${safeAgentChromeKeyType(key)} (credential value withheld).`);

  const client = new Client({ name: 'github-agent-chrome-connectivity-check', version: '1.0.0' });
  try {
    stage = 'connecting_to_mcp';
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);

    stage = 'discovering_tools';
    const { tools } = await client.listTools();
    // Report the remote browser-control contract without exposing credentials or
    // calling tools that mutate browser state. This inventory is used to wire the
    // actual gameplay adapter against verified names and schemas.
    const browserTools = tools.filter((tool) =>
      /browser|tab|navigate|page|screenshot|click|type|key|wait|computer/i.test(tool.name)
    );
    console.log(`Agent Chrome advertised browser-control tools: ${browserTools.length}`);
    for (const tool of browserTools) {
      console.log(`Agent Chrome tool schema: ${JSON.stringify({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description.slice(0, 180) : '',
        inputSchema: tool.inputSchema ?? null,
      })}`);
    }
    const browserTool = tools.find((tool) => tool.name === 'list_browsers');
    if (!browserTool) throw new Error('list_browsers_tool_not_advertised');

    // Check the paired profile before enforcing the interactive tool contract.
    // This distinguishes a mismatched account key / unpaired browser from a
    // server-side tool-set restriction, without opening or changing any tabs.
    stage = 'calling_list_browsers';
    const result = await client.callTool({ name: browserTool.name, arguments: {} });

    stage = 'parsing_browser_list';
    const summary = summarizeBrowserResult(result);
    const profiles = browserRecordsFromResult(result).map((browser) => ({
      id: typeof browser?.id === 'string' ? browser.id : undefined,
      name: typeof browser?.name === 'string' ? browser.name : undefined,
      online: browser?.online === true,
      extensionVersion: typeof browser?.extensionVersion === 'string' ? browser.extensionVersion : undefined,
    }));
    console.log(`Agent Chrome MCP authentication passed. Paired profiles: ${summary.total}; online: ${summary.online}; profiles: ${JSON.stringify(profiles)}.`);

    const requiredBaseTools = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    const missingBaseTools = requiredBaseTools.filter((name) => !tools.some((tool) => tool.name === name));
    const controlMode = interactiveToolMode(tools);
    console.log(`Agent Chrome interactive gameplay contract: ${missingBaseTools.length === 0 && controlMode !== 'incomplete' ? 'available' : 'incomplete'} (mode=${controlMode}).`);
    if (missingBaseTools.length > 0 || controlMode === 'incomplete') {
      console.error(`Missing base tools: ${missingBaseTools.join(', ') || 'none'}; interactive control mode: ${controlMode} (expected computer or click+press_key+wait).`);
      throw new Error('interactive_gameplay_tools_missing');
    }

    if (summary.online < 1) {
      stage = 'checking_browser_presence';
      throw new Error('no_online_browser_profile');
    }
  } catch (error) {
    console.error(`Agent Chrome connectivity check failed at ${stage} (${safeFailureCategory(error)}). No credentials or response content were logged.`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Agent Chrome connectivity check failed (${safeFailureCategory(error)}). No credentials or response content were logged.`);
  process.exitCode = 1;
});
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);

function safeAgentChromeKeyType(value) {
  if (typeof value !== 'string' || !value) return 'missing';
  if (value.startsWith('acm_sk_')) return 'account_key';
  if (value.startsWith('acm_dt_')) return 'device_token';
  return 'unknown_prefix';
}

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
      // Agent Chrome returns a human-readable empty-state message when this
      // account has no paired profiles. Treat it as an empty list so the
      // final diagnostic reports no_online_profile rather than a parser bug.
      if (/no chrome profiles are paired yet/i.test(text)) return [];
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

function interactiveToolMode(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has('computer')) return 'agent_computer';
  if (['click', 'press_key', 'wait'].every((name) => names.has(name))) return 'chat_directory';
  return 'incomplete';
}

function safeFailureCategory(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const message = typeof error?.message === 'string' ? error.message : '';

  if (message === 'missing_agent_chrome_secret') return 'missing_secret';
  if (message === 'no_online_browser_profile') return 'no_online_profile';
  if (status === 401 || /\b401\b|unauthorized|invalid token|invalid api key/i.test(message)) return 'authentication_rejected';
  if (status === 403 || /\b403\b|forbidden|permission denied/i.test(message)) return 'access_forbidden';
  if (status >= 500 && status <= 599) return 'remote_service_error';
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED/.test(code)) return 'network_error';
  if (message === 'list_browsers_tool_not_advertised' || message === 'interactive_gameplay_tools_missing') return 'required_tool_missing';
  if (message.startsWith('browser_list_')) return 'browser_list_response_invalid';
  if (message === 'browser_list_tool_failed') return 'browser_list_tool_error';
  return 'mcp_connection_or_protocol_error';
}

async function main() {
  if (process.argv.includes('--self-test')) {
    const textResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: JSON.stringify([{ id: 'profile-a', online: true }, { id: 'profile-b', online: false }]),
      }],
    });
    assert.deepEqual(textResult, { total: 2, online: 1 });

    const structuredResult = summarizeBrowserResult({
      structuredContent: { browsers: [{ online: true }, { online: true }] },
    });
    assert.deepEqual(structuredResult, { total: 2, online: 2 });

    const emptyAccountResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: 'No Chrome profiles are paired yet. Install the extension, then run agentchrome pair.',
      }],
    });
    assert.deepEqual(emptyAccountResult, { total: 0, online: 0 });

    assert.equal(safeAgentChromeKeyType('acm_sk_example'), 'account_key');
    assert.equal(safeAgentChromeKeyType('acm_dt_example'), 'device_token');
    assert.equal(safeAgentChromeKeyType('legacy-token'), 'unknown_prefix');
    assert.equal(safeAgentChromeKeyType(''), 'missing');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev/mcp/'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(interactiveToolMode([{ name: 'computer' }]), 'agent_computer');
    assert.equal(interactiveToolMode([{ name: 'click' }, { name: 'press_key' }, { name: 'wait' }]), 'chat_directory');
    assert.equal(interactiveToolMode([{ name: 'navigate' }, { name: 'read_page' }]), 'incomplete');

    assert.equal(safeFailureCategory(new Error('missing_agent_chrome_secret')), 'missing_secret');
    assert.equal(safeFailureCategory(new Error('no_online_browser_profile')), 'no_online_profile');
    assert.equal(safeFailureCategory(Object.assign(new Error('request failed'), { status: 401 })), 'authentication_rejected');
    assert.equal(safeFailureCategory(new Error('interactive_gameplay_tools_missing')), 'required_tool_missing');

    console.log('Agent Chrome response parser and safe diagnostic self-tests passed; no network or credentials used.');
    return;
  }

  let stage = 'checking_secret';
  const key = process.env.AGENT_CHROME_MCP_KEY;
  if (!key) throw new Error('missing_agent_chrome_secret');
  // Distinguish an account key from a paired-browser device token without ever
  // printing or hashing the secret itself. Only an account key is suitable for
  // authenticating this GitHub Actions MCP client.
  console.log(`Agent Chrome credential kind: ${safeAgentChromeKeyType(key)} (credential value withheld).`);

  const client = new Client({ name: 'github-agent-chrome-connectivity-check', version: '1.0.0' });
  try {
    stage = 'connecting_to_mcp';
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);

    stage = 'discovering_tools';
    const { tools } = await client.listTools();
    // Report the remote browser-control contract without exposing credentials or
    // calling tools that mutate browser state. This inventory is used to wire the
    // actual gameplay adapter against verified names and schemas.
    const browserTools = tools.filter((tool) =>
      /browser|tab|navigate|page|screenshot|click|type|key|wait|computer/i.test(tool.name)
    );
    console.log(`Agent Chrome advertised browser-control tools: ${browserTools.length}`);
    for (const tool of browserTools) {
      console.log(`Agent Chrome tool schema: ${JSON.stringify({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description.slice(0, 180) : '',
        inputSchema: tool.inputSchema ?? null,
      })}`);
    }
    const browserTool = tools.find((tool) => tool.name === 'list_browsers');
    if (!browserTool) throw new Error('list_browsers_tool_not_advertised');

    // Check the paired profile before enforcing the interactive tool contract.
    // This distinguishes a mismatched account key / unpaired browser from a
    // server-side tool-set restriction, without opening or changing any tabs.
    stage = 'calling_list_browsers';
    const result = await client.callTool({ name: browserTool.name, arguments: {} });

    stage = 'parsing_browser_list';
    const summary = summarizeBrowserResult(result);
    const profiles = browserRecordsFromResult(result).map((browser) => ({
      id: typeof browser?.id === 'string' ? browser.id : undefined,
      name: typeof browser?.name === 'string' ? browser.name : undefined,
      online: browser?.online === true,
      extensionVersion: typeof browser?.extensionVersion === 'string' ? browser.extensionVersion : undefined,
    }));
    console.log(`Agent Chrome MCP authentication passed. Paired profiles: ${summary.total}; online: ${summary.online}; profiles: ${JSON.stringify(profiles)}.`);

    const requiredBaseTools = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    const missingBaseTools = requiredBaseTools.filter((name) => !tools.some((tool) => tool.name === name));
    const controlMode = interactiveToolMode(tools);
    console.log(`Agent Chrome interactive gameplay contract: ${missingBaseTools.length === 0 && controlMode !== 'incomplete' ? 'available' : 'incomplete'} (mode=${controlMode}).`);
    if (missingBaseTools.length > 0 || controlMode === 'incomplete') {
      console.error(`Missing base tools: ${missingBaseTools.join(', ') || 'none'}; interactive control mode: ${controlMode} (expected computer or click+press_key+wait).`);
      throw new Error('interactive_gameplay_tools_missing');
    }

    if (summary.online < 1) {
      stage = 'checking_browser_presence';
      throw new Error('no_online_browser_profile');
    }
  } catch (error) {
    console.error(`Agent Chrome connectivity check failed at ${stage} (${safeFailureCategory(error)}). No credentials or response content were logged.`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Agent Chrome connectivity check failed (${safeFailureCategory(error)}). No credentials or response content were logged.`);
  process.exitCode = 1;
});
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);

function safeAgentChromeKeyType(value) {
  if (typeof value !== 'string' || !value) return 'missing';
  if (value.startsWith('acm_sk_')) return 'account_key';
  if (value.startsWith('acm_dt_')) return 'device_token';
  return 'unknown_prefix';
}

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
      // Agent Chrome returns a human-readable empty-state message when this
      // account has no paired profiles. Treat it as an empty list so the
      // final diagnostic reports no_online_profile rather than a parser bug.
      if (/no chrome profiles are paired yet/i.test(text)) return [];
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

function interactiveToolMode(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has('computer')) return 'agent_computer';
  if (['click', 'press_key', 'wait'].every((name) => names.has(name))) return 'chat_directory';
  return 'incomplete';
}

function safeFailureCategory(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const message = typeof error?.message === 'string' ? error.message : '';

  if (message === 'missing_agent_chrome_secret') return 'missing_secret';
  if (message === 'no_online_browser_profile') return 'no_online_profile';
  if (status === 401 || /\b401\b|unauthorized|invalid token|invalid api key/i.test(message)) return 'authentication_rejected';
  if (status === 403 || /\b403\b|forbidden|permission denied/i.test(message)) return 'access_forbidden';
  if (status >= 500 && status <= 599) return 'remote_service_error';
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED/.test(code)) return 'network_error';
  if (message === 'list_browsers_tool_not_advertised' || message === 'interactive_gameplay_tools_missing') return 'required_tool_missing';
  if (message.startsWith('browser_list_')) return 'browser_list_response_invalid';
  if (message === 'browser_list_tool_failed') return 'browser_list_tool_error';
  return 'mcp_connection_or_protocol_error';
}

async function main() {
  if (process.argv.includes('--self-test')) {
    const textResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: JSON.stringify([{ id: 'profile-a', online: true }, { id: 'profile-b', online: false }]),
      }],
    });
    assert.deepEqual(textResult, { total: 2, online: 1 });

    const structuredResult = summarizeBrowserResult({
      structuredContent: { browsers: [{ online: true }, { online: true }] },
    });
    assert.deepEqual(structuredResult, { total: 2, online: 2 });

    const emptyAccountResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: 'No Chrome profiles are paired yet. Install the extension, then run agentchrome pair.',
      }],
    });
    assert.deepEqual(emptyAccountResult, { total: 0, online: 0 });

    assert.equal(safeAgentChromeKeyType('acm_sk_example'), 'account_key');
    assert.equal(safeAgentChromeKeyType('acm_dt_example'), 'device_token');
    assert.equal(safeAgentChromeKeyType('legacy-token'), 'unknown_prefix');
    assert.equal(safeAgentChromeKeyType(''), 'missing');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev/mcp/'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(interactiveToolMode([{ name: 'computer' }]), 'agent_computer');
    assert.equal(interactiveToolMode([{ name: 'click' }, { name: 'press_key' }, { name: 'wait' }]), 'chat_directory');
    assert.equal(interactiveToolMode([{ name: 'navigate' }, { name: 'read_page' }]), 'incomplete');

    assert.equal(safeFailureCategory(new Error('missing_agent_chrome_secret')), 'missing_secret');
    assert.equal(safeFailureCategory(new Error('no_online_browser_profile')), 'no_online_profile');
    assert.equal(safeFailureCategory(Object.assign(new Error('request failed'), { status: 401 })), 'authentication_rejected');
    assert.equal(safeFailureCategory(new Error('interactive_gameplay_tools_missing')), 'required_tool_missing');

    console.log('Agent Chrome response parser and safe diagnostic self-tests passed; no network or credentials used.');
    return;
  }

  let stage = 'checking_secret';
  const key = process.env.AGENT_CHROME_MCP_KEY;
  if (!key) throw new Error('missing_agent_chrome_secret');
  // Distinguish an account key from a paired-browser device token without ever
  // printing or hashing the secret itself. Only an account key is suitable for
  // authenticating this GitHub Actions MCP client.
  console.log(`Agent Chrome credential kind: ${safeAgentChromeKeyType(key)} (credential value withheld).`);

  const client = new Client({ name: 'github-agent-chrome-connectivity-check', version: '1.0.0' });
  try {
    stage = 'connecting_to_mcp';
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);

    stage = 'discovering_tools';
    const { tools } = await client.listTools();
    // Report the remote browser-control contract without exposing credentials or
    // calling tools that mutate browser state. This inventory is used to wire the
    // actual gameplay adapter against verified names and schemas.
    const browserTools = tools.filter((tool) =>
      /browser|tab|navigate|page|screenshot|click|type|key|wait|computer/i.test(tool.name)
    );
    console.log(`Agent Chrome advertised browser-control tools: ${browserTools.length}`);
    for (const tool of browserTools) {
      console.log(`Agent Chrome tool schema: ${JSON.stringify({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description.slice(0, 180) : '',
        inputSchema: tool.inputSchema ?? null,
      })}`);
    }
    const browserTool = tools.find((tool) => tool.name === 'list_browsers');
    if (!browserTool) throw new Error('list_browsers_tool_not_advertised');

    // Check the paired profile before enforcing the interactive tool contract.
    // This distinguishes a mismatched account key / unpaired browser from a
    // server-side tool-set restriction, without opening or changing any tabs.
    stage = 'calling_list_browsers';
    const result = await client.callTool({ name: browserTool.name, arguments: {} });

    stage = 'parsing_browser_list';
    const summary = summarizeBrowserResult(result);
    const profiles = browserRecordsFromResult(result).map((browser) => ({
      id: typeof browser?.id === 'string' ? browser.id : undefined,
      name: typeof browser?.name === 'string' ? browser.name : undefined,
      online: browser?.online === true,
      extensionVersion: typeof browser?.extensionVersion === 'string' ? browser.extensionVersion : undefined,
    }));
    console.log(`Agent Chrome MCP authentication passed. Paired profiles: ${summary.total}; online: ${summary.online}; profiles: ${JSON.stringify(profiles)}.`);

    const requiredBaseTools = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    const missingBaseTools = requiredBaseTools.filter((name) => !tools.some((tool) => tool.name === name));
    const controlMode = interactiveToolMode(tools);
    console.log(`Agent Chrome interactive gameplay contract: ${missingBaseTools.length === 0 && controlMode !== 'incomplete' ? 'available' : 'incomplete'} (mode=${controlMode}).`);
    if (missingBaseTools.length > 0 || controlMode === 'incomplete') {
      console.error(`Missing base tools: ${missingBaseTools.join(', ') || 'none'}; interactive control mode: ${controlMode} (expected computer or click+press_key+wait).`);
      throw new Error('interactive_gameplay_tools_missing');
    }

    if (summary.online < 1) {
      stage = 'checking_browser_presence';
      throw new Error('no_online_browser_profile');
    }
  } catch (error) {
    console.error(`Agent Chrome connectivity check failed at ${stage} (${safeFailureCategory(error)}). No credentials or response content were logged.`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Agent Chrome connectivity check failed (${safeFailureCategory(error)}). No credentials or response content were logged.`);
  process.exitCode = 1;
});
), '');
  if (!endpoint) return 'https://agentchrome.dev/mcp';
  return endpoint.endsWith('/mcp') ? endpoint : endpoint + '/mcp';
}

const ENDPOINT = normalizeEndpoint(process.env.AGENT_CHROME_MCP_URL);

function safeAgentChromeKeyType(value) {
  if (typeof value !== 'string' || !value) return 'missing';
  if (value.startsWith('acm_sk_')) return 'account_key';
  if (value.startsWith('acm_dt_')) return 'device_token';
  return 'unknown_prefix';
}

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
      // Agent Chrome returns a human-readable empty-state message when this
      // account has no paired profiles. Treat it as an empty list so the
      // final diagnostic reports no_online_profile rather than a parser bug.
      if (/no chrome profiles are paired yet/i.test(text)) return [];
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

function interactiveToolMode(tools) {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has('computer')) return 'agent_computer';
  if (['click', 'press_key', 'wait'].every((name) => names.has(name))) return 'chat_directory';
  return 'incomplete';
}

function safeFailureCategory(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  const message = typeof error?.message === 'string' ? error.message : '';

  if (message === 'missing_agent_chrome_secret') return 'missing_secret';
  if (message === 'no_online_browser_profile') return 'no_online_profile';
  if (status === 401 || /\b401\b|unauthorized|invalid token|invalid api key/i.test(message)) return 'authentication_rejected';
  if (status === 403 || /\b403\b|forbidden|permission denied/i.test(message)) return 'access_forbidden';
  if (status >= 500 && status <= 599) return 'remote_service_error';
  if (/ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED/.test(code)) return 'network_error';
  if (message === 'list_browsers_tool_not_advertised' || message === 'interactive_gameplay_tools_missing') return 'required_tool_missing';
  if (message.startsWith('browser_list_')) return 'browser_list_response_invalid';
  if (message === 'browser_list_tool_failed') return 'browser_list_tool_error';
  return 'mcp_connection_or_protocol_error';
}

async function main() {
  if (process.argv.includes('--self-test')) {
    const textResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: JSON.stringify([{ id: 'profile-a', online: true }, { id: 'profile-b', online: false }]),
      }],
    });
    assert.deepEqual(textResult, { total: 2, online: 1 });

    const structuredResult = summarizeBrowserResult({
      structuredContent: { browsers: [{ online: true }, { online: true }] },
    });
    assert.deepEqual(structuredResult, { total: 2, online: 2 });

    const emptyAccountResult = summarizeBrowserResult({
      content: [{
        type: 'text',
        text: 'No Chrome profiles are paired yet. Install the extension, then run agentchrome pair.',
      }],
    });
    assert.deepEqual(emptyAccountResult, { total: 0, online: 0 });

    assert.equal(safeAgentChromeKeyType('acm_sk_example'), 'account_key');
    assert.equal(safeAgentChromeKeyType('acm_dt_example'), 'device_token');
    assert.equal(safeAgentChromeKeyType('legacy-token'), 'unknown_prefix');
    assert.equal(safeAgentChromeKeyType(''), 'missing');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(normalizeEndpoint('https://retroforge-agentchrome.emmabledan.workers.dev/mcp/'), 'https://retroforge-agentchrome.emmabledan.workers.dev/mcp');
    assert.equal(interactiveToolMode([{ name: 'computer' }]), 'agent_computer');
    assert.equal(interactiveToolMode([{ name: 'click' }, { name: 'press_key' }, { name: 'wait' }]), 'chat_directory');
    assert.equal(interactiveToolMode([{ name: 'navigate' }, { name: 'read_page' }]), 'incomplete');

    assert.equal(safeFailureCategory(new Error('missing_agent_chrome_secret')), 'missing_secret');
    assert.equal(safeFailureCategory(new Error('no_online_browser_profile')), 'no_online_profile');
    assert.equal(safeFailureCategory(Object.assign(new Error('request failed'), { status: 401 })), 'authentication_rejected');
    assert.equal(safeFailureCategory(new Error('interactive_gameplay_tools_missing')), 'required_tool_missing');

    console.log('Agent Chrome response parser and safe diagnostic self-tests passed; no network or credentials used.');
    return;
  }

  let stage = 'checking_secret';
  const key = process.env.AGENT_CHROME_MCP_KEY;
  if (!key) throw new Error('missing_agent_chrome_secret');
  // Distinguish an account key from a paired-browser device token without ever
  // printing or hashing the secret itself. Only an account key is suitable for
  // authenticating this GitHub Actions MCP client.
  console.log(`Agent Chrome credential kind: ${safeAgentChromeKeyType(key)} (credential value withheld).`);

  const client = new Client({ name: 'github-agent-chrome-connectivity-check', version: '1.0.0' });
  try {
    stage = 'connecting_to_mcp';
    const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    });
    await client.connect(transport);

    stage = 'discovering_tools';
    const { tools } = await client.listTools();
    // Report the remote browser-control contract without exposing credentials or
    // calling tools that mutate browser state. This inventory is used to wire the
    // actual gameplay adapter against verified names and schemas.
    const browserTools = tools.filter((tool) =>
      /browser|tab|navigate|page|screenshot|click|type|key|wait|computer/i.test(tool.name)
    );
    console.log(`Agent Chrome advertised browser-control tools: ${browserTools.length}`);
    for (const tool of browserTools) {
      console.log(`Agent Chrome tool schema: ${JSON.stringify({
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description.slice(0, 180) : '',
        inputSchema: tool.inputSchema ?? null,
      })}`);
    }
    const browserTool = tools.find((tool) => tool.name === 'list_browsers');
    if (!browserTool) throw new Error('list_browsers_tool_not_advertised');

    // Check the paired profile before enforcing the interactive tool contract.
    // This distinguishes a mismatched account key / unpaired browser from a
    // server-side tool-set restriction, without opening or changing any tabs.
    stage = 'calling_list_browsers';
    const result = await client.callTool({ name: browserTool.name, arguments: {} });

    stage = 'parsing_browser_list';
    const summary = summarizeBrowserResult(result);
    const profiles = browserRecordsFromResult(result).map((browser) => ({
      id: typeof browser?.id === 'string' ? browser.id : undefined,
      name: typeof browser?.name === 'string' ? browser.name : undefined,
      online: browser?.online === true,
      extensionVersion: typeof browser?.extensionVersion === 'string' ? browser.extensionVersion : undefined,
    }));
    console.log(`Agent Chrome MCP authentication passed. Paired profiles: ${summary.total}; online: ${summary.online}; profiles: ${JSON.stringify(profiles)}.`);

    const requiredBaseTools = [
      'list_browsers', 'select_browser', 'tabs_create', 'tabs_context',
      'wait_for', 'get_page_text', 'screenshot', 'tabs_close', 'read_page',
    ];
    const missingBaseTools = requiredBaseTools.filter((name) => !tools.some((tool) => tool.name === name));
    const controlMode = interactiveToolMode(tools);
    console.log(`Agent Chrome interactive gameplay contract: ${missingBaseTools.length === 0 && controlMode !== 'incomplete' ? 'available' : 'incomplete'} (mode=${controlMode}).`);
    if (missingBaseTools.length > 0 || controlMode === 'incomplete') {
      console.error(`Missing base tools: ${missingBaseTools.join(', ') || 'none'}; interactive control mode: ${controlMode} (expected computer or click+press_key+wait).`);
      throw new Error('interactive_gameplay_tools_missing');
    }

    if (summary.online < 1) {
      stage = 'checking_browser_presence';
      throw new Error('no_online_browser_profile');
    }
  } catch (error) {
    console.error(`Agent Chrome connectivity check failed at ${stage} (${safeFailureCategory(error)}). No credentials or response content were logged.`);
    process.exitCode = 1;
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`Agent Chrome connectivity check failed (${safeFailureCategory(error)}). No credentials or response content were logged.`);
  process.exitCode = 1;
});

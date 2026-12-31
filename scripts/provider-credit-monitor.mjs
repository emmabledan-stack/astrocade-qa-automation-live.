import fs from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const timeoutMs = 10000;
const summaryPath = process.env.GITHUB_STEP_SUMMARY;
const rows = [];
const fetchJson = async (url, key) => {
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
};
const add = (provider, status, detail) => {
  rows.push({ provider, status, detail });
  console.log('PROVIDER_CREDIT provider=' + provider + ' status=' + status + ' detail=' + detail);
};
const uniqueKeys = (names) => {
  const seen = new Set();
  return names.map((name) => ({ name, value: String(process.env[name] || '').trim() }))
    .filter(({ value }) => value && !seen.has(value) && seen.add(value));
};

export function normalizeFirecrawlUsage(payload) {
  const data = payload?.data;
  if (payload?.success !== true || !data || !Number.isFinite(data.remainingCredits)) return null;
  return {
    remainingCredits: data.remainingCredits,
    planCredits: Number.isFinite(data.planCredits) ? data.planCredits : null,
    billingPeriodStart: typeof data.billingPeriodStart === 'string' ? data.billingPeriodStart : null,
    billingPeriodEnd: typeof data.billingPeriodEnd === 'string' ? data.billingPeriodEnd : null,
  };
}

export function normalizeOpenRouterKey(payload) {
  const data = payload?.data;
  if (!data || typeof data !== 'object') return null;
  return {
    usage: Number.isFinite(data.usage) ? data.usage : null,
    limit: Number.isFinite(data.limit) ? data.limit : null,
    limitRemaining: Number.isFinite(data.limit_remaining) ? data.limit_remaining : null,
    limitReset: typeof data.limit_reset === 'string' ? data.limit_reset : null,
    freeModelDailyRequests: data.free_model_daily_requests && typeof data.free_model_daily_requests === 'object'
      ? {
          used: Number.isFinite(data.free_model_daily_requests.used) ? data.free_model_daily_requests.used : null,
          limit: Number.isFinite(data.free_model_daily_requests.limit) ? data.free_model_daily_requests.limit : null,
          remaining: Number.isFinite(data.free_model_daily_requests.remaining) ? data.free_model_daily_requests.remaining : null,
        }
      : null,
  };
}

export function normalizeOpenRouterCredits(payload) {
  const data = payload?.data;
  if (!data || !Number.isFinite(data.total_credits) || !Number.isFinite(data.total_usage)) return null;
  return { totalCredits: data.total_credits, totalUsage: data.total_usage, remainingCredits: data.total_credits - data.total_usage };
}

async function checkFirecrawl() {
  const keys = uniqueKeys(['FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2']);
  if (!keys.length) return add('Firecrawl', 'NOT_CONFIGURED', 'No Firecrawl API key is configured in this workflow.');
  for (const { name, value } of keys) {
    try {
      const { response, payload } = await fetchJson('https://api.firecrawl.dev/v2/team/credit-usage', value);
      const usage = normalizeFirecrawlUsage(payload);
      if (response.ok && usage) {
        const plan = usage.planCredits === null ? 'plan allocation unavailable' : 'plan credits=' + usage.planCredits;
        const period = usage.billingPeriodStart && usage.billingPeriodEnd
          ? '; billing period=' + usage.billingPeriodStart + ' to ' + usage.billingPeriodEnd
          : '';
        add('Firecrawl', 'BALANCE_VERIFIED', name + ': remaining credits=' + usage.remainingCredits + '; ' + plan + period);
      } else {
        add('Firecrawl', 'UNVERIFIED', name + ': HTTP ' + response.status + '; response did not provide a valid team credit balance.');
      }
    } catch (error) {
      add('Firecrawl', 'UNVERIFIED', name + ': ' + (error?.name === 'TimeoutError' ? 'request timed out' : 'request failed'));
    }
  }
}

async function checkOpenRouter() {
  const keys = uniqueKeys(['OPENROUTER_API_KEY', 'OPENROUTER_API_KEY1', 'OPENROUTER_API_KEY2']);
  if (!keys.length) {
    add('OpenRouter', 'NOT_CONFIGURED', 'No OpenRouter API key is configured in this workflow.');
    return;
  }
  for (const { name, value } of keys) {
    try {
      const { response, payload } = await fetchJson('https://openrouter.ai/api/v1/key', value);
      const keyInfo = normalizeOpenRouterKey(payload);
      if (!response.ok || !keyInfo) {
        add('OpenRouter', 'UNVERIFIED', name + ': key usage endpoint returned HTTP ' + response.status + '.');
        continue;
      }
      const parts = ['key usage=' + (keyInfo.usage ?? 'unavailable') + ' USD'];
      if (keyInfo.limitRemaining !== null) parts.push('key limit remaining=' + keyInfo.limitRemaining + ' USD');
      else parts.push('per-key limit remaining=unlimited or not reported');
      if (keyInfo.freeModelDailyRequests?.remaining !== null && keyInfo.freeModelDailyRequests) {
        parts.push('free-model daily requests remaining=' + keyInfo.freeModelDailyRequests.remaining + '/' + keyInfo.freeModelDailyRequests.limit);
      }
      add('OpenRouter', 'KEY_USAGE_VERIFIED', name + ': ' + parts.join('; ') + '. This is key-scoped usage, not the account-wide credit balance.');
    } catch (error) {
      add('OpenRouter', 'UNVERIFIED', name + ': ' + (error?.name === 'TimeoutError' ? 'request timed out' : 'request failed'));
    }
  }

  const managementKey = String(process.env.OPENROUTER_MANAGEMENT_API_KEY || '').trim();
  if (managementKey) {
    try {
      const { response, payload } = await fetchJson('https://openrouter.ai/api/v1/credits', managementKey);
      const credits = normalizeOpenRouterCredits(payload);
      if (response.ok && credits) {
        add('OpenRouter account', 'BALANCE_VERIFIED', 'total credits=' + credits.totalCredits + ' USD; total usage=' + credits.totalUsage + ' USD; remaining=' + credits.remainingCredits + ' USD.');
      } else {
        add('OpenRouter account', 'UNVERIFIED', 'Account credit endpoint returned HTTP ' + response.status + '; management-key permissions may be required.');
      }
    } catch (error) {
      add('OpenRouter account', 'UNVERIFIED', error?.name === 'TimeoutError' ? 'request timed out' : 'request failed');
    }
  } else {
    add('OpenRouter account', 'NOT_EXPOSED', 'No separate management API key supplied; the standard key endpoint reports key limits, not account-wide credits.');
  }
}


export function normalizeCloudflareBillableUsage(payload) {
  if (payload?.success !== true || !Array.isArray(payload.result)) return null;
  const rows = payload.result;
  if (rows.some((row) => !row || !Number.isFinite(row.BilledCost) || typeof row.BillingCurrency !== 'string')) return null;
  const totals = new Map();
  for (const row of rows) {
    totals.set(row.BillingCurrency, (totals.get(row.BillingCurrency) || 0) + row.BilledCost);
  }
  return {
    recordCount: rows.length,
    totals: [...totals.entries()].map(([currency, billedCost]) => ({ currency, billedCost })),
    periodStart: rows.find((row) => typeof row.BillingPeriodStart === 'string')?.BillingPeriodStart || null,
    services: [...new Set(rows.map((row) => row.ServiceName).filter((name) => typeof name === 'string'))].slice(0, 6),
  };
}

export function getCloudflareBillingPairs(env = process.env) {
  const token = String(env.CLOUDFLARE_BILLING_API_TOKEN || '').trim();
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  if (!token) return [];
  return [{
    tokenName: 'CLOUDFLARE_BILLING_API_TOKEN',
    accountName: 'CLOUDFLARE_ACCOUNT_ID',
    token,
    accountId,
  }];
}

async function checkCloudflareBillableUsage() {
  const pairs = getCloudflareBillingPairs();
  if (!pairs.length) return;
  for (const { tokenName, accountName, token, accountId } of pairs) {
    if (!token || !accountId) {
      add('Cloudflare billing', 'INCOMPLETE_CONFIGURATION', tokenName + ' and ' + accountName + ' must both be configured for the billing-only account slot.');
      continue;
    }
    if (!/^[0-9a-f]{32}$/i.test(accountId)) {
      add('Cloudflare billing', 'UNVERIFIED', accountName + ': account ID format is invalid.');
      continue;
    }
    try {
      const response = await fetch('https://api.cloudflare.com/client/v4/accounts/' + accountId + '/billable-usage', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = await response.json().catch(() => ({}));
      const usage = normalizeCloudflareBillableUsage(payload);
      if (!response.ok || !usage) {
        add('Cloudflare billing', 'UNVERIFIED', accountName + ': HTTP ' + response.status + '; the dedicated billing token needs Billing Read permission and a valid account ID.');
        continue;
      }
      const totals = usage.totals.length
        ? usage.totals.map((item) => item.currency + ' ' + item.billedCost.toFixed(2)).join(', ')
        : 'no billable rows returned';
      const services = usage.services.length ? '; services=' + usage.services.join(', ') : '';
      add('Cloudflare billing', 'USAGE_VERIFIED', accountName + ': current billing-period billed usage=' + totals + '; records=' + usage.recordCount + (usage.periodStart ? '; period starts=' + usage.periodStart : '') + services + '. This is usage/cost, not remaining account credit; provider data may update daily.');
    } catch (error) {
      add('Cloudflare billing', 'UNVERIFIED', accountName + ': ' + (error?.name === 'TimeoutError' ? 'request timed out' : 'request failed'));
    }
  }
}

export function findThetaBillingTool(tools) {
  if (!Array.isArray(tools)) return null;
  const candidates = tools.filter((tool) => {
    const name = String(tool?.name || '');
    const description = String(tool?.description || '');
    const combined = name + ' ' + description;
    // Require an explicitly read-oriented tool name. A description mentioning
    // billing/read access is not enough to make an ambiguous tool safe to call.
    return /^(get|list|read|view|show|fetch|query|retrieve)[_-]/i.test(name)
      && /(balance|billing|credit|usage)/i.test(combined)
      && !/(create|delete|start|stop|restart|write|update|purchase|top.?up|add.?credit|recharge|provision|modify|set.?limit)/i.test(combined);
  });
  const balance = candidates.find((tool) => /(balance|credit)/i.test(tool.name + ' ' + tool.description));
  return balance || candidates.find((tool) => /(usage|billing)/i.test(tool.name + ' ' + tool.description)) || null;
}

export function buildThetaBillingArguments(tool, projectId) {
  const schema = tool?.inputSchema;
  if (!schema || typeof schema !== 'object') return null;
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const args = {};
  for (const key of required) {
    if (/(^|_)(project_?id|projectId)$/i.test(key) || /projectId/i.test(key)) args[key] = projectId;
    else return null;
  }
  for (const key of Object.keys(properties)) {
    if (/(^|_)(project_?id|projectId)$/i.test(key) || /projectId/i.test(key)) args[key] = projectId;
  }
  return args;
}

export function extractThetaBillingNumbers(value) {
  const found = [];
  const visit = (node, path = '', depth = 0) => {
    if (depth > 6 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try { visit(JSON.parse(trimmed), path, depth + 1); } catch {}
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 30)) visit(item, path, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    for (const [key, item] of Object.entries(node)) {
      const next = path ? path + '.' + key : key;
      if (/(balance|credit|available)/i.test(key) && typeof item === 'number' && Number.isFinite(item)) {
        found.push({ field: next, value: item });
      } else if (/(balance|credit|available)/i.test(key) && typeof item === 'string' && /^-?\d+(?:\.\d+)?$/.test(item.trim())) {
        found.push({ field: next, value: Number(item) });
      } else {
        visit(item, next, depth + 1);
      }
    }
  };
  visit(value);
  return found.slice(0, 12);
}

export function classifyThetaBillingError(result) {
  const content = Array.isArray(result?.content)
    ? result.content.map((item) => typeof item?.text === 'string' ? item.text : '').join(' ')
    : '';
  const message = String(result?.error?.message || result?.message || content).toLowerCase();
  const status = message.match(/\b(400|401|403|404|429|500|502|503)\b/)?.[1];
  if (status === '401' || /unauthorized|invalid api key|invalid project key/.test(message)) return 'authentication rejected' + (status ? ' (HTTP ' + status + ')' : '') + '; verify the project API key is active.';
  if (status === '403' || /forbidden|permission|billing:read|not authorized/.test(message)) return 'permission denied' + (status ? ' (HTTP ' + status + ')' : '') + '; verify billing:read access for the project key.';
  if (status === '404' || /project.{0,30}not found|unknown project/.test(message)) return 'project or billing endpoint not found' + (status ? ' (HTTP ' + status + ')' : '') + '; verify the project ID and hosted MCP URL.';
  if (status === '400' || /invalid.{0,30}project/.test(message)) return 'project billing request rejected' + (status ? ' (HTTP ' + status + ')' : '') + '; verify the project ID and tool input schema.';
  if (status) return 'billing service returned HTTP ' + status + '.';
  return 'read-only billing request failed without a classified HTTP status; verify project key, project ID, and billing:read access.';
}

export function buildThetaBillingHeaders(projectKey, onDemandKey = '') {
  const project = String(projectKey || '').trim();
  const onDemand = String(onDemandKey || '').trim();
  return {
    ...(project ? { 'x-api-key': project } : {}),
    ...(onDemand ? { Authorization: 'Bearer ' + onDemand } : {}),
  };
}

async function checkThetaProjectBilling() {
  const projectKey = String(process.env.THETA_PROJECT_API_KEY || '').trim();
  const projectId = String(process.env.THETA_PROJECT_ID || '').trim();
  if (!projectKey || !projectId) {
    add('Theta billing', 'NOT_CONFIGURED', 'Add THETA_PROJECT_API_KEY and THETA_PROJECT_ID as GitHub Actions secrets. The existing on-demand inference key is not a substitute for the project billing key.');
    return;
  }
  let client;
  const bounded = (promise, ms) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('theta_billing_timeout')), ms);
    Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
  try {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    client = new Client({ name: 'astrocade-provider-credit-monitor', version: '1.0.0' });
    const headers = buildThetaBillingHeaders(projectKey, process.env.THETA_API_KEY);
    const transport = new StreamableHTTPClientTransport(new URL(process.env.THETA_MCP_URL?.trim() || 'https://controller.thetaedgecloud.com/mcp'), { requestInit: { headers } });
    await bounded(client.connect(transport), 10000);
    const listing = await bounded(client.listTools(), 10000);
    const tool = findThetaBillingTool(listing?.tools);
    if (!tool) {
      add('Theta billing', 'BILLING_TOOL_NOT_FOUND', 'The project key connected, but the hosted MCP server did not advertise a read-only balance/usage tool.');
      return;
    }
    const args = buildThetaBillingArguments(tool, projectId);
    if (!args) {
      add('Theta billing', 'SCHEMA_NEEDS_REVIEW', 'A billing tool was advertised, but its required inputs were not limited to the configured project ID. No tool was called.');
      return;
    }
    const result = await bounded(client.callTool({ name: tool.name, arguments: args }), 15000);
    if (result?.isError) {
      add('Theta billing', 'UNVERIFIED', classifyThetaBillingError(result));
      return;
    }
    const numbers = extractThetaBillingNumbers(result?.structuredContent ?? result?.content ?? result);
    if (numbers.length) {
      add('Theta billing', 'BALANCE_VERIFIED', tool.name + ': ' + numbers.map((item) => item.field + '=' + item.value).join('; ') + '. Values are project-scoped.');
    } else {
      add('Theta billing', 'USAGE_TOOL_RESPONDED', tool.name + ' returned data, but no numeric balance/credit fields were present. No balance was inferred.');
    }
  } catch (error) {
    add('Theta billing', 'UNVERIFIED', error?.message === 'theta_billing_timeout' ? 'billing MCP request timed out' : 'billing MCP connection or authorization failed; confirm project key and billing:read permission.');
  } finally {
    try { await client?.close(); } catch {}
  }
}

function reportDashboardOnlyProviders() {
  const configured = (names) => names.some((name) => String(process.env[name] || '').trim());
  if (configured(['GEMINI_API_KEY'])) add('Gemini', 'DASHBOARD_ONLY', 'No general remaining-credit endpoint is exposed by the configured API key; monitor quota/429 responses and Google AI Studio usage.');
  if (configured(['GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3'])) add('Groq', 'RATE_LIMIT_HEADERS_ONLY', 'No account credit-balance endpoint is exposed here; live inference responses can report remaining request/token rate limits.');
  if (configured(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2'])) add('Cloudflare Workers AI', 'INFERENCE_TOKEN_ONLY', 'Workers AI inference credentials are intentionally isolated from billing checks; configure CLOUDFLARE_BILLING_API_TOKEN separately for Billing Read access.');
  if (configured(['THETA_API_KEY']) && !configured(['THETA_PROJECT_API_KEY'])) add('Theta', 'PROJECT_KEY_REQUIRED', 'On-demand inference key is not a billing credential; add THETA_PROJECT_API_KEY and THETA_PROJECT_ID with billing:read access.');
  if (configured(['ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3'])) add('OrcaRouter', 'USAGE_FROM_RESPONSES_ONLY', 'No verified account-balance endpoint is configured; inference response usage and payment/quota errors remain visible during provider preflight.');
  if (configured(['OPENAI_API_KEY'])) add('OpenAI', 'PERMISSION_DEPENDENT', 'No account credit balance is inferred from a standard API key; organization usage APIs require the appropriate organization/project scope and permissions.');
}

export async function runProviderCreditMonitor() {
  rows.length = 0;
  await checkFirecrawl();
  await checkOpenRouter();
  await checkCloudflareBillableUsage();
  await checkThetaProjectBilling();
  reportDashboardOnlyProviders();
  const lines = [
    '### Provider credit and quota monitor',
    '',
    '| Provider | Check | Result |',
    '|---|---|---|',
    ...rows.map((row) => '| ' + row.provider + ' | ' + row.status + ' | ' + row.detail.replace(/\|/g, '/') + ' |'),
    '',
    'Balances are reported only where the provider API returned a validated balance. “Dashboard only”, “not exposed”, and “permission dependent” are not treated as zero credits or healthy balances.',
  ];
  if (summaryPath) fs.appendFileSync(summaryPath, lines.join('\n') + '\n');
  const verified = rows.filter((row) => row.status === 'BALANCE_VERIFIED' || row.status === 'KEY_USAGE_VERIFIED').length;
  console.log('PROVIDER_CREDIT_MONITOR_SUMMARY verified=' + verified + ' providers_reported=' + rows.length);
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runProviderCreditMonitor().catch((error) => {
    console.error('PROVIDER_CREDIT_MONITOR_ERROR=' + (error?.name || 'unknown'));
    if (summaryPath) fs.appendFileSync(summaryPath, '\\nProvider credit monitor encountered an unexpected error; see sanitized workflow logs.\\n');
  });
}

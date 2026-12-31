import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeFirecrawlUsage,
  normalizeOpenRouterKey,
  normalizeOpenRouterCredits,
  normalizeCloudflareBillableUsage,
  getCloudflareBillingPairs,
  findThetaBillingTool,
  buildThetaBillingArguments,
  extractThetaBillingNumbers,
  buildThetaBillingHeaders,
  classifyThetaBillingError,
} from './provider-credit-monitor.mjs';

test('Firecrawl credit monitor accepts only a successful numeric remaining balance', () => {
  assert.deepEqual(normalizeFirecrawlUsage({
    success: true,
    data: { remainingCredits: 1250, planCredits: 1000, billingPeriodStart: '2026-12-01T00:00:00Z', billingPeriodEnd: '2027-01-01T00:00:00Z' },
  }), {
    remainingCredits: 1250,
    planCredits: 1000,
    billingPeriodStart: '2026-12-01T00:00:00Z',
    billingPeriodEnd: '2027-01-01T00:00:00Z',
  });
  assert.equal(normalizeFirecrawlUsage({ success: false, data: { remainingCredits: 0 } }), null);
  assert.equal(normalizeFirecrawlUsage({ success: true, data: { remainingCredits: '0' } }), null);
});

test('OpenRouter key monitor distinguishes key limits from account credits', () => {
  assert.deepEqual(normalizeOpenRouterKey({
    data: { usage: 3.25, limit: 10, limit_remaining: 6.75, limit_reset: 'monthly', free_model_daily_requests: { used: 5, limit: 50, remaining: 45 } },
  }), {
    usage: 3.25,
    limit: 10,
    limitRemaining: 6.75,
    limitReset: 'monthly',
    freeModelDailyRequests: { used: 5, limit: 50, remaining: 45 },
  });
  assert.equal(normalizeOpenRouterKey({ data: {} })?.limitRemaining, null);
  assert.equal(normalizeOpenRouterKey({ error: 'no key metadata' }), null);
});

test('OpenRouter account credits are computed only from a complete numeric response', () => {
  assert.deepEqual(normalizeOpenRouterCredits({ data: { total_credits: 50, total_usage: 12.5 } }), {
    totalCredits: 50,
    totalUsage: 12.5,
    remainingCredits: 37.5,
  });
  assert.equal(normalizeOpenRouterCredits({ data: { total_credits: 50, total_usage: null } }), null);
});


test('Cloudflare billable usage sums validated costs by currency without treating them as a credit balance', () => {
  assert.deepEqual(normalizeCloudflareBillableUsage({
    success: true,
    result: [
      { BilledCost: 1.25, BillingCurrency: 'USD', BillingPeriodStart: '2026-12-01T00:00:00Z', ServiceName: 'Workers AI' },
      { BilledCost: 0.75, BillingCurrency: 'USD', ServiceName: 'R2' },
      { BilledCost: 2, BillingCurrency: 'GBP', ServiceName: 'Workers' },
    ],
  }), {
    recordCount: 3,
    totals: [{ currency: 'USD', billedCost: 2 }, { currency: 'GBP', billedCost: 2 }],
    periodStart: '2026-12-01T00:00:00Z',
    services: ['Workers AI', 'R2', 'Workers'],
  });
  assert.deepEqual(normalizeCloudflareBillableUsage({ success: true, result: [] }), {
    recordCount: 0, totals: [], periodStart: null, services: [],
  });
  assert.equal(normalizeCloudflareBillableUsage({ success: false, result: [] }), null);
  assert.equal(normalizeCloudflareBillableUsage({ success: true, result: [{ BilledCost: '0', BillingCurrency: 'USD' }] }), null);
});


test('Cloudflare billing uses a dedicated billing token and never falls back to inference tokens', () => {
  assert.deepEqual(getCloudflareBillingPairs({
    CLOUDFLARE_BILLING_API_TOKEN: 'billing-read-token',
    CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
    CLOUDFLARE_API_TOKEN: 'workers-ai-inference-token',
    CLOUDFLARE_API_TOKEN1: 'other-inference-token',
    CLOUDFLARE_API_TOKEN2: 'third-inference-token',
  }), [{
    tokenName: 'CLOUDFLARE_BILLING_API_TOKEN',
    accountName: 'CLOUDFLARE_ACCOUNT_ID',
    token: 'billing-read-token',
    accountId: 'a'.repeat(32),
  }]);
  assert.deepEqual(getCloudflareBillingPairs({
    CLOUDFLARE_API_TOKEN: 'workers-ai-inference-token',
    CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  }), []);
  assert.deepEqual(getCloudflareBillingPairs({}), []);
});


test('Theta billing authentication uses only the dedicated project key', () => {
  assert.deepEqual(buildThetaBillingHeaders(' dedicated-project-key '), {
    'x-api-key': 'dedicated-project-key',
  });
  // Even if an on-demand inference key is available, billing auth must never forward it.
  assert.deepEqual(buildThetaBillingHeaders(' dedicated-project-key ', 'on-demand-inference-key'), {
    'x-api-key': 'dedicated-project-key',
  });
  assert.deepEqual(buildThetaBillingHeaders(''), {});
  assert.equal(Object.hasOwn(buildThetaBillingHeaders('dedicated-project-key'), 'Authorization'), false);
});

test('Theta billing monitor selects only read-only billing tools and supplies the scoped project ID', () => {
  const tools = [
    { name: 'delete_project', description: 'Delete a project permanently', inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] } },
    { name: 'get_project_balance', description: 'Read the remaining project balance', inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] } },
  ];
  const selected = findThetaBillingTool(tools);
  assert.equal(selected.name, 'get_project_balance');
  assert.deepEqual(buildThetaBillingArguments(selected, 'prj_example'), { project_id: 'prj_example' });
  assert.equal(findThetaBillingTool([
    { name: 'project_account', description: 'View billing and top up credits', inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] } },
    { name: 'get_project_billing', description: 'Read billing details and purchase more credits', inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] } },
  ]), null);
});

test('Theta billing monitor refuses tools with unknown required inputs', () => {
  const tool = {
    name: 'get_project_usage',
    description: 'Read project usage',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, from: { type: 'string' } }, required: ['project_id', 'from'] },
  };
  assert.equal(buildThetaBillingArguments(tool, 'prj_example'), null);
  assert.equal(findThetaBillingTool([{ name: 'start_gpu_node', description: 'Start and provision a GPU node' }]), null);
});

test('Theta billing errors are classified without exposing raw response details', () => {
  assert.match(classifyThetaBillingError({ isError: true, content: [{ text: 'HTTP 403 forbidden: billing:read required' }] }), /permission denied.*HTTP 403.*billing:read/);
  assert.match(classifyThetaBillingError({ isError: true, content: [{ text: 'HTTP 401 invalid API key' }] }), /authentication rejected.*HTTP 401/);
  assert.match(classifyThetaBillingError({ isError: true, content: [{ text: 'HTTP 404 project not found' }] }), /project or billing endpoint not found.*HTTP 404/);
  assert.match(classifyThetaBillingError({ isError: true, content: [{ text: 'secret-token-should-not-appear' }] }), /without a classified HTTP status/);
  assert.doesNotMatch(classifyThetaBillingError({ isError: true, content: [{ text: 'secret-token-should-not-appear' }] }), /secret-token/);
});

test('Theta billing monitor extracts only explicit numeric balance or credit fields', () => {
  assert.deepEqual(extractThetaBillingNumbers({
    balance: 12.5,
    project: { available_credits: '8.25', usage: 4, metadata: { credit_remaining: 6 } },
  }), [
    { field: 'balance', value: 12.5 },
    { field: 'project.available_credits', value: 8.25 },
    { field: 'project.metadata.credit_remaining', value: 6 },
  ]);
  assert.deepEqual(extractThetaBillingNumbers({ usage: 9, cost: 1.2 }), []);
  assert.deepEqual(extractThetaBillingNumbers({ remaining_balance: '0.00', available_credit: '17.25' }), [
    { field: 'remaining_balance', value: 0 },
    { field: 'available_credit', value: 17.25 },
  ]);
  assert.deepEqual(extractThetaBillingNumbers([{ text: '{\"remaining_balance\": 4.5}' }]), [{ field: 'text.remaining_balance', value: 4.5 }]);
});

test('provider credit monitor CLI entrypoint runs safely with no configured credentials', () => {
  const credentialNames = [
    'FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2',
    'OPENROUTER_API_KEY', 'OPENROUTER_API_KEY1', 'OPENROUTER_API_KEY2', 'OPENROUTER_MANAGEMENT_API_KEY',
    'GEMINI_API_KEY', 'GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3',
    'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2', 'CLOUDFLARE_BILLING_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID1', 'CLOUDFLARE_ACCOUNT_ID2',
    'THETA_API_KEY', 'THETA_PROJECT_API_KEY', 'THETA_PROJECT_ID', 'THETA_MCP_URL', 'ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3',
    'OPENAI_API_KEY',
  ];
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  for (const name of credentialNames) env[name] = '';
  const scriptPath = fileURLToPath(new URL('./provider-credit-monitor.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', env, timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PROVIDER_CREDIT_MONITOR_SUMMARY verified=0 providers_reported=3/);
});

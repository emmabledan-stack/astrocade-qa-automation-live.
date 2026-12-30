import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeFirecrawlUsage,
  normalizeOpenRouterKey,
  normalizeOpenRouterCredits,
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

test('provider credit monitor CLI entrypoint runs safely with no configured credentials', () => {
  const credentialNames = [
    'FIRECRAWL_API_KEY', 'FIRECRAWL_API_KEY1', 'FIRECRAWL_API_KEY2',
    'OPENROUTER_API_KEY', 'OPENROUTER_API_KEY1', 'OPENROUTER_API_KEY2', 'OPENROUTER_MANAGEMENT_API_KEY',
    'GEMINI_API_KEY', 'GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3',
    'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2',
    'THETA_API_KEY', 'ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3',
    'OPENAI_API_KEY',
  ];
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  for (const name of credentialNames) env[name] = '';
  const scriptPath = fileURLToPath(new URL('./provider-credit-monitor.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', env, timeout: 10000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /PROVIDER_CREDIT_MONITOR_SUMMARY verified=0 providers_reported=2/);
});

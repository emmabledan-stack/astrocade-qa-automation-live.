import test from 'node:test';
import assert from 'node:assert/strict';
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

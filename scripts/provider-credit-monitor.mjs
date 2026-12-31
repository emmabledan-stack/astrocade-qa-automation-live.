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

async function checkCloudflareBillableUsage() {
  const pairs = [
    ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
    ['CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_ACCOUNT_ID1'],
    ['CLOUDFLARE_API_TOKEN2', 'CLOUDFLARE_ACCOUNT_ID2'],
  ];
  const seen = new Set();
  let configured = false;
  for (const [tokenName, accountName] of pairs) {
    const token = String(process.env[tokenName] || '').trim();
    const accountId = String(process.env[accountName] || '').trim();
    if (!token && !accountId) continue;
    configured = true;
    if (!token || !accountId) {
      add('Cloudflare billing', 'INCOMPLETE_CONFIGURATION', tokenName + ' and ' + accountName + ' must both be configured for this account slot.');
      continue;
    }
    if (!/^[0-9a-f]{32}$/i.test(accountId)) {
      add('Cloudflare billing', 'UNVERIFIED', accountName + ': account ID format is invalid.');
      continue;
    }
    const pairKey = token + ':' + accountId;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    try {
      const response = await fetch('https://api.cloudflare.com/client/v4/accounts/' + accountId + '/billable-usage', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const payload = await response.json().catch(() => ({}));
      const usage = normalizeCloudflareBillableUsage(payload);
      if (!response.ok || !usage) {
        add('Cloudflare billing', 'UNVERIFIED', accountName + ': HTTP ' + response.status + '; Billing Read permission and a valid account ID are required.');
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
  if (!configured && uniqueKeys(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2']).length) {
    add('Cloudflare billing', 'NOT_CONFIGURED', 'Cloudflare API token exists but no account ID was supplied.');
  }
}

function reportDashboardOnlyProviders() {
  const configured = (names) => names.some((name) => String(process.env[name] || '').trim());
  if (configured(['GEMINI_API_KEY'])) add('Gemini', 'DASHBOARD_ONLY', 'No general remaining-credit endpoint is exposed by the configured API key; monitor quota/429 responses and Google AI Studio usage.');
  if (configured(['GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3'])) add('Groq', 'RATE_LIMIT_HEADERS_ONLY', 'No account credit-balance endpoint is exposed here; live inference responses can report remaining request/token rate limits.');
  if (configured(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN1', 'CLOUDFLARE_API_TOKEN2']) && !configured(['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID1', 'CLOUDFLARE_ACCOUNT_ID2'])) add('Cloudflare Workers AI', 'PERMISSION_DEPENDENT', 'No account ID is configured for billable-usage lookup; add the matching CLOUDFLARE_ACCOUNT_ID secret and grant Billing Read to the token.');
  if (configured(['THETA_API_KEY'])) add('Theta', 'NOT_EXPOSED', 'No verified account credit-balance endpoint is configured; service availability and quota errors remain visible during provider preflight.');
  if (configured(['ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3'])) add('OrcaRouter', 'USAGE_FROM_RESPONSES_ONLY', 'No verified account-balance endpoint is configured; inference response usage and payment/quota errors remain visible during provider preflight.');
  if (configured(['OPENAI_API_KEY'])) add('OpenAI', 'PERMISSION_DEPENDENT', 'No account credit balance is inferred from a standard API key; organization usage APIs require the appropriate organization/project scope and permissions.');
}

export async function runProviderCreditMonitor() {
  rows.length = 0;
  await checkFirecrawl();
  await checkOpenRouter();
  await checkCloudflareBillableUsage();
  reportDashboardOnlyProviders();
  const lines = [
    '### Provider credit and quota monitor',
    '',
    '| Provider | Check | Result |',
    '|---|---|---|',
    ...rows.map((row) => '| ' + row.provider + ' | ' + row.status + ' | ' + row.detail.replace(/\\|/g, '/') + ' |'),
    '',
    'Balances are reported only where the provider API returned a validated balance. “Dashboard only”, “not exposed”, and “permission dependent” are not treated as zero credits or healthy balances.',
  ];
  if (summaryPath) fs.appendFileSync(summaryPath, lines.join('\\n') + '\\n');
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

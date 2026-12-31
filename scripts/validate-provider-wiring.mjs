import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');
const requireText = (condition, message) => {
  if (!condition) throw new Error(message);
};

const direct = read('.github/workflows/direct-inventory-qa.yml');
const daily = read('.github/workflows/daily-astrocade-qa.yml');
const providerOnly = read('.github/workflows/provider-preflight-only.yml');
const router = read('.github/workflows/github-safe-command-router.yml');
const server = read('server.ts');
const inventory = read('src/server/directInventoryQa.ts');
const batchRunner = read('scripts/run-direct-inventory-batches.mjs');
const repairService = read('src/server/repairService.ts');
requireText(repairService.includes('AI-provider repair is disabled') && repairService.indexOf('AI-provider repair is disabled') < repairService.indexOf('const geminiPreflightPassed'), 'Repair service must stop before any AI-provider call when deterministic repair does not match.');
const cloudflareRuntime = read('src/server/cloudflareFallback.ts');
const providerPreflight = read('scripts/provider-preflight.mjs');

requireText(direct.startsWith('name: Astrocade One-Run QA & Repair') && direct.includes('Full-Catalogue QA & Repair'), 'Direct Inventory workflow identity must describe the full-catalogue runner.');
requireText(direct.includes('MAX_GAMES=30') && direct.includes('safe batch cap') && direct.includes('run-direct-inventory-batches.mjs'), 'Direct Inventory must keep each sequential batch capped at 30 and invoke the full-catalogue runner.');
requireText(batchRunner.includes('batchIndex') && batchRunner.includes('batchSize') && batchRunner.includes('for (let batchIndex = 0; batchIndex < batchCount; batchIndex++)'), 'Direct Inventory batch runner must iterate all catalogue pages.');
requireText(batchRunner.includes("import http from 'node:http'") && batchRunner.includes('postJsonWithoutHeaderTimeout') && batchRunner.includes('request.setTimeout(timeoutMs') && !batchRunner.includes('await fetch('), 'Direct Inventory batch runner must avoid Undici\'s five-minute headers timeout for long-running game batches.');
requireText(direct.includes('owner_approved:') && direct.includes('default: false'), 'Owner approval must default to false.');
requireText(direct.includes('enable_game_qa:') && direct.includes('default: true'), 'Scheduled QA must remain enabled by default.');
requireText(direct.includes("inputs.enable_game_qa == true && ((github.actor == 'emmabledan-stack' && vars.ASTROCADE_GAME_ACCESS_APPROVED == 'true') || (inputs.owner_approved == true && github.actor == 'github-actions[bot]'))"), 'Direct Inventory owner/bot authorization gate changed.');
requireText(direct.includes("inputs.enable_game_qa != true || ((github.actor != 'emmabledan-stack' || vars.ASTROCADE_GAME_ACCESS_APPROVED != 'true') && (inputs.owner_approved != true || github.actor != 'github-actions[bot]'))"), 'Direct Inventory hold gate changed.');

const providerBlock = direct.slice(direct.indexOf('      - name: Validate required secrets without displaying values'), direct.indexOf('      - name: Check out app'));
for (const key of ['ORCAROUTER_ENABLED', 'ORCAROUTER_MODEL', 'ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3', 'GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3']) {
  requireText(providerBlock.includes(key + ':'), 'Direct Inventory does not bind ' + key + '.');
}
const cloudflarePairs = [
  ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'],
  ['CLOUDFLARE_ACCOUNT_ID1', 'CLOUDFLARE_API_TOKEN1'],
  ['CLOUDFLARE_ACCOUNT_ID2', 'CLOUDFLARE_API_TOKEN2'],
];
const cloudflarePreflightUtils = read('scripts/cloudflare-preflight-utils.mjs');
for (const [accountKey, tokenKey] of cloudflarePairs) {
  for (const key of [accountKey, tokenKey]) {
    requireText(providerBlock.includes(key + ':'), 'Direct Inventory does not bind ' + key + '.');
    requireText(direct.includes('AI_REPAIR_PROVIDER_REQUIRED=false') && !direct.includes('Configure at least one repair provider'), 'Direct Inventory must not require an AI provider to run QA.');
    requireText(daily.includes(key + ':'), 'Daily QA does not bind ' + key + '.');
    requireText(providerOnly.includes(key + ':'), 'Provider-only preflight does not bind ' + key + '.');
    requireText(cloudflareRuntime.includes(key), 'Cloudflare runtime does not pair ' + key + '.');
    requireText(cloudflarePreflightUtils.includes(key), 'Cloudflare preflight utility does not recognize ' + key + '.');
  }
}
requireText(providerPreflight.includes('buildCloudflareCredentialPairs') && providerPreflight.includes('shouldRotateCloudflareToken'), 'Provider preflight must use account-pair and status-aware rotation helpers.');
requireText(providerPreflight.includes("ORCAROUTER_ENABLED === 'false'"), 'OrcaRouter preflight must respect the explicit enable/disable setting.');
requireText(read('src/server/aiProviderFallback.ts').includes("ORCAROUTER_ENABLED !== 'false'"), 'OrcaRouter runtime must respect the explicit enable/disable setting.');
requireText(cloudflarePreflightUtils.includes('function shouldRotateCloudflareToken'), 'Cloudflare preflight must expose status-aware rotation.');

for (const key of ['GROQ_API_KEY', 'GROQ_API_KEY1', 'GROQ_API_KEY2', 'GROQ_API_KEY3', 'ORCAROUTER_API_KEY', 'ORCAROUTER_API_KEY1', 'ORCAROUTER_API_KEY2', 'ORCAROUTER_API_KEY3']) {
  requireText(daily.includes(key + ':'), 'Daily QA does not bind ' + key + '.');
  requireText(providerOnly.includes(key + ':'), 'Provider-only preflight does not bind ' + key + '.');
}
requireText(providerOnly.includes("vars.THETA_ENABLE_FALLBACK || secrets.THETA_ENABLE_FALLBACK"), 'Provider-only preflight must honor the Theta fallback secret.');
  for (const workflow of [daily, direct, providerOnly]) {
    requireText(workflow.includes('secrets.ORCAROUTER_API_KEY || vars.ORCAROUTER_API_KEY'), 'OrcaRouter API key must check Secrets first and Variables as fallback.');
    requireText(workflow.includes('secrets.ORCAROUTER_ENABLED || vars.ORCAROUTER_ENABLED'), 'OrcaRouter enabled flag must check Secrets first and Variables as fallback.');
    requireText(workflow.includes('secrets.ORCAROUTER_MODEL || vars.ORCAROUTER_MODEL'), 'OrcaRouter model must check Secrets first and Variables as fallback.');
  }
requireText(daily.includes("vars.THETA_ENABLE_FALLBACK || secrets.THETA_ENABLE_FALLBACK"), 'Daily QA must honor the Theta fallback secret.');
const thetaDisabledExpression = "THETA_ENABLE_FALLBACK: ${{ vars.THETA_ENABLE_FALLBACK || secrets.THETA_ENABLE_FALLBACK || 'false' }}";
requireText(direct.split(thetaDisabledExpression).length - 1 === 3, 'All Direct Inventory stages must keep Theta disabled unless explicitly enabled.');
requireText(daily.split(thetaDisabledExpression).length - 1 === 3, 'All daily QA stages must keep Theta disabled unless explicitly enabled.');
requireText(providerOnly.includes(thetaDisabledExpression), 'Provider-only preflight must keep Theta disabled unless explicitly enabled.');
const thetaExpression = String.fromCharCode(36, 123, 123) + " vars.THETA_ENABLE_FALLBACK || secrets.THETA_ENABLE_FALLBACK || 'false' " + String.fromCharCode(125, 125);
const thetaDisabledByDefault = "THETA_ENABLE_FALLBACK: " + thetaExpression;
requireText(direct.split(thetaDisabledByDefault).length - 1 === 3, 'All three Direct Inventory stages must keep unfunded Theta disabled by default.');
requireText(daily.split(thetaDisabledByDefault).length - 1 === 3, 'All three daily QA stages must keep unfunded Theta disabled by default.');
requireText(providerOnly.split(thetaDisabledByDefault).length - 1 === 1, 'Provider-only preflight must keep unfunded Theta disabled by default.');

const earlyFirestoreReadOnlyIndex = direct.indexOf("FIRESTORE_PREFLIGHT_READ_ONLY: 'true'");
const providerPreflightIndex = direct.indexOf('name: Live repair-provider health and JSON-format preflight before game testing');
const workerLeaseGateIndex = direct.indexOf('name: Verify durable worker lease and queue before Direct Inventory');
const fullFirestorePersistenceIndex = direct.indexOf('name: Verify durable Firestore persistence after worker lease is clear');
const firecrawlResearchIndex = direct.indexOf('name: Research repair guidance with Firecrawl before game testing');
requireText(earlyFirestoreReadOnlyIndex >= 0 && earlyFirestoreReadOnlyIndex < providerPreflightIndex, 'Firestore OAuth credentials must be checked read-only before provider calls.');
requireText(workerLeaseGateIndex >= 0 && fullFirestorePersistenceIndex > workerLeaseGateIndex && fullFirestorePersistenceIndex < firecrawlResearchIndex, 'Full Firestore persistence probe must run only after the durable worker lease is clear and before game testing.');
requireText(direct.slice(fullFirestorePersistenceIndex, firecrawlResearchIndex).includes("FIRESTORE_PREFLIGHT_READ_ONLY: 'false'"), 'Post-lease Firestore persistence probe must run in full read/write verification mode.');
requireText(direct.includes('priority_game_ids:') && direct.includes('PRIORITY_GAME_IDS:'), 'Direct Inventory must accept bounded priority game IDs.');
requireText(batchRunner.includes('priorityGameIds: batchIndex === 0 ? priorityGameIds : []'), 'Direct Inventory batch runner must pass priority IDs only to the first catalogue batch.');
requireText(server.includes('mergeDirectInventoryPriorityGameIds(req.body?.priorityGameIds'), 'Server must merge requested IDs through the private-draft eligibility filter.');
requireText(inventory.includes('DIRECT_INVENTORY_REPAIR_TARGET = 5'), 'Direct Inventory repair target must remain five.');
requireText(inventory.includes('export function calculateDirectInventoryRepairTarget'), 'Repair target calculation helper is missing.');
requireText(batchRunner.includes('const repairTargetCount = autoRepair ? 5 : 0;') && batchRunner.includes('Math.max(0, repairTargetCount - metrics.repairedCount)'), 'Full-catalogue repair target must remain a hard five verified repairs across batches; fewer actionable defects must not lower the target.');
requireText(inventory.includes('repairTargetShortfall: Math.max(0, repairTargetRequested - verified)'), 'Repair target shortfall must be measured against independently verified repairs.');

const routerHelp = router.includes('up to 30 private unpublished drafts') || router.includes('up to 30 eligible private unpublished drafts');
requireText(routerHelp, 'Safe command router must describe the 30-game cap.');
const aiProviderFallback = read('src/server/aiProviderFallback.ts');
for (const workflow of [direct, daily, providerOnly]) {
  requireText(!/OPENAI_API_KEY|OPENAI_ENABLE_FALLBACK|OPENAI_MODEL|openai_healthy/i.test(workflow), 'A QA workflow must not reference the removed OpenAI provider.');
}
requireText(!/OpenAIProviderError|generateWithOpenAIFallback|OPENAI_API_KEY|OPENAI_ENABLE_FALLBACK|openAIConfigured|openaiUnavailable/i.test(aiProviderFallback), 'OpenAI provider implementation remains in the fallback chain.');
requireText(!/OPENAI_API_KEY|OPENAI_ENABLE_FALLBACK|openAIConfigured|openai:/i.test(repairService), 'OpenAI provider references remain in repair-service selection or persistence.');
requireText(repairService.includes("['cloudflare', 'gemini', 'cohere', 'groq', 'theta', 'orcarouter']"), 'Repair provider order must retain Cohere and omit OpenAI.');
requireText(!/OPENAI_API_KEY|OpenAI/i.test(read('scripts/provider-credit-monitor.mjs')), 'Provider credit monitor still includes OpenAI.');
requireText(!/OPENAI_API_KEY|OPENAI_ENABLE_FALLBACK|OPENAI_MODEL/i.test(providerPreflight) && !providerPreflight.includes('api.openai.com') && !providerPreflight.includes('async function openai('), 'OpenAI provider preflight remains configured.');

const cohereFallback = read('src/server/cohereFallback.ts');
const providerFallback = read('src/server/aiProviderFallback.ts');
const providerPreflightScript = read('scripts/provider-preflight.mjs');
for (const workflow of [direct, daily, providerOnly]) {
  requireText(workflow.includes('secrets.COHERE_API_KEY'), 'Workflow does not bind the Cohere API key secret.');
  requireText(workflow.includes('COHERE_ENABLE_FALLBACK') && workflow.includes("'false'"), 'Cohere must remain disabled unless explicitly enabled.');
  requireText(workflow.includes('command-a-03-2025'), 'Workflow must define the Cohere model fallback.');
}
requireText(cohereFallback.includes('https://api.cohere.com/v2/chat'), 'Cohere adapter must use the official v2 Chat API.');
requireText(providerFallback.includes('generateWithCohereFallback') && providerFallback.includes('COHERE_ENABLE_FALLBACK'), 'Cohere is not wired into the optional AI fallback chain.');
requireText(providerPreflightScript.includes('async function cohere()') && providerPreflightScript.includes("'cohere'"), 'Cohere live preflight and health output are missing.');
requireText(repairService.includes('cohereConfigured') && repairService.includes("modelUsed.startsWith('cohere:')"), 'Repair service does not recognize Cohere as a configured repair provider.');

console.log('Provider wiring, numbered account slots, owner-only safety, and private-draft priority checks passed.');

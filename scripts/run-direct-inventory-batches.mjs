/**
 * Run the complete eligible private-draft catalogue through sequential, bounded
 * Direct Inventory batches. Each batch keeps the backend's strict 30-game cap,
 * durable per-game reports, shared worker lease and repair/retest safeguards.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const baseUrl = (process.env.DIRECT_INVENTORY_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const autoRepair = process.env.AUTO_REPAIR === 'true';
const batchSize = Math.max(1, Math.min(30, Number.parseInt(process.env.DIRECT_INVENTORY_BATCH_SIZE || '30', 10) || 30));
const maxGames = Math.max(1, Math.min(30, Number.parseInt(process.env.MAX_GAMES || String(batchSize), 10) || batchSize));
const priorityGameIds = (process.env.PRIORITY_GAME_IDS || '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 30);
const outputPath = process.env.DIRECT_INVENTORY_OUTPUT || '/tmp/direct-inventory-result.json';
const partialPath = process.env.DIRECT_INVENTORY_PARTIAL_OUTPUT || '/tmp/direct-inventory-partial-reports.json';

const numericFields = [
  'retrievedCount', 'inspectedCount', 'testedCount', 'confirmedBugCount',
  'repairAttemptedCount', 'patchAppliedCount', 'savedVerifiedCount',
  'retestedCount', 'successfulRetestCount', 'passedCount', 'failedCount',
  'repairedCount', 'actionableRepairGameCount', 'needsReviewCount',
  'deferredCount', 'priorityDraftCount',
];
const batches = [];
let batchCount = 1;
let inventoryCount = 0;
let eligibleDraftCount = 0;
let lastPayload = null;

function postJsonWithoutHeaderTimeout(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === 'https:' ? https : http;
    const request = transport.request(target, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(JSON.stringify(body)),
      },
    }, (response) => {
      const chunks = [];
      response.setEncoding('utf8');
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode || 0,
        raw: chunks.join(''),
      }));
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('Direct Inventory batch request exceeded its long socket timeout.')));
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

async function runBatch(batchIndex) {
  const body = {
    autoRepair,
    maxGames,
    allowSmallerBatch: true,
    priorityGameIds: batchIndex === 0 ? priorityGameIds : [],
    batchIndex,
    batchSize,
  };
  // Emit a truthful heartbeat while a long batch is still awaiting its response.
  // This is observability only: it does not extend the timeout, retry, or claim progress.
  const startedAt = Date.now();
  const heartbeat = setInterval(() => {
    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1_000);
    console.log(`Batch ${batchIndex + 1}/${batchCount} is still running; waiting for the server response (${elapsedSeconds}s elapsed).`);
  }, 60_000);
  heartbeat.unref?.();
  try {
    // Node's built-in fetch/Undici applies a default 300-second headers timeout.
  // A 30-game gameplay batch can legitimately exceed five minutes, so use
  // node:http with an explicit long socket timeout and no headers deadline.
    const response = await postJsonWithoutHeaderTimeout(
      baseUrl + '/api/qa/direct-inventory/run',
      body,
      21_000_000,
    );
    let payload;
    try { payload = JSON.parse(response.raw); } catch { throw new Error(`Batch ${batchIndex + 1} returned non-JSON HTTP ${response.status}.`); }
    if (response.status < 200 || response.status >= 300) {
      const error = new Error(`Batch ${batchIndex + 1}/${batchCount} rejected (HTTP ${response.status}): ${String(payload.error || 'unknown error').slice(0, 500)}`);
      error.payload = payload;
      throw error;
    }
    if (!payload.result || payload.result.batchIndex !== batchIndex) {
      throw new Error(`Batch ${batchIndex + 1} returned an unexpected result or index.`);
    }
    return payload;
  } finally {
    clearInterval(heartbeat);
  }
}

function writePartial() {
  const reports = batches.flatMap((item) => Array.isArray(item.result?.reports) ? item.result.reports : []);
  fs.writeFileSync(partialPath, JSON.stringify({
    savedAt: new Date().toISOString(),
    completedBatchCount: batches.length,
    expectedBatchCount: batchCount,
    inventoryCount,
    eligibleDraftCount,
    reports,
  }, null, 2));
}

try {
  console.log(`Starting full-catalogue QA: batch size ${batchSize}; auto-repair=${autoRepair}.`);
  for (let batchIndex = 0; batchIndex < batchCount; batchIndex++) {
    console.log(batchCount > 1
      ? `Starting catalogue batch ${batchIndex + 1}/${batchCount}.`
      : `Starting catalogue batch ${batchIndex + 1}; total batch count will be confirmed after the inventory response.`);
    const payload = await runBatch(batchIndex);
    batches.push(payload);
    lastPayload = payload;
    const result = payload.result;
    inventoryCount = result.inventoryCount ?? inventoryCount;
    eligibleDraftCount = result.eligibleDraftCount ?? eligibleDraftCount;
    batchCount = Math.max(1, result.batchCount ?? batchCount);
    console.log(JSON.stringify({
      batch: batchIndex + 1,
      batchCount,
      inventoryCount,
      eligibleDraftCount,
      selected: result.batchEligibleDraftCount ?? 0,
      tested: result.testedCount ?? 0,
      repaired: result.repairedCount ?? 0,
      remainingEligibleDraftCount: result.remainingEligibleDraftCount ?? null,
      durableReportsSaved: payload.durableReportsSaved === true,
      status: result.status,
    }));
    writePartial();
    if (payload.durableReportsSaved !== true) {
      throw new Error(`Batch ${batchIndex + 1} did not confirm durable Firestore report persistence.`);
    }
    if (payload.state?.oauthStatus !== 'authenticated' || payload.state?.mcpStatus !== 'connected') {
      throw new Error(`Astrocade OAuth/MCP session was not healthy after batch ${batchIndex + 1}; stopping safely.`);
    }
    if (result.publishingBlocked !== true || payload.separatePublishingActive !== false) {
      throw new Error('Publishing safety invariant failed; stopping before the next batch.');
    }
  }

  const allResults = batches.map((item) => item.result);
  const reports = allResults.flatMap((item) => Array.isArray(item.reports) ? item.reports : []);
  const uniqueReports = [...new Map(reports.map((report) => [report.gameId, report])).values()];
  const errors = [...new Set(allResults.flatMap((item) => Array.isArray(item.errors) ? item.errors : [])
    .filter((message) => !/^Verified repair target not met:/.test(String(message))))];
  const skippedGames = allResults.flatMap((item) => Array.isArray(item.skippedGames) ? item.skippedGames : [])
    .filter((item) => !/Scheduled for a later sequential full-catalogue batch|Not selected in this bounded rotating candidate window/.test(String(item.reason || '')));
  const metrics = Object.fromEntries(numericFields.map((field) => [
    field,
    uniqueReports.reduce((total, report) => {
      if (field === 'retrievedCount' || field === 'inspectedCount') return total + 1;
      if (field === 'testedCount') return total + Number(report.realGameplayExecuted === true);
      if (field === 'confirmedBugCount') return total + (report.bugsDiscovered?.length || 0);
      if (field === 'needsReviewCount') return total + Number(report.finalStatus === 'NEEDS_REVIEW');
      if (field === 'failedCount') return total + Number(report.finalStatus === 'FAIL');
      if (field === 'passedCount') return total + Number(report.finalStatus === 'PASS');
      if (field === 'repairedCount') return total + Number(report.finalStatus === 'REPAIRED_RETEST_PASSED' && report.realGameplayExecuted === true && report.retestReport?.ran === true && report.retestReport?.passed === true && report.repairRecord?.savedToAstrocade === true);
      if (field === 'actionableRepairGameCount') return total + Number((report.bugsDiscovered?.length || 0) > 0 || (report.featuresTested || []).some((step) => step.status === 'failed'));
      const attempts = Array.isArray(report.repairAttempts) ? report.repairAttempts : [];
      if (field === 'repairAttemptedCount') return total + (attempts.length ? attempts.filter((attempt) => attempt.attempted === true).length : Number(report.repairRecord?.attempted === true));
      if (field === 'patchAppliedCount') return total + (attempts.length ? attempts.filter((attempt) => attempt.attempted === true && attempt.applied === true).length : Number(report.repairRecord?.attempted === true && report.repairRecord?.applied === true));
      if (field === 'savedVerifiedCount') return total + (attempts.length ? attempts.filter((attempt) => attempt.attempted === true && attempt.savedToAstrocade === true).length : Number(report.repairRecord?.attempted === true && report.repairRecord?.savedToAstrocade === true));
      if (field === 'retestedCount') return total + (attempts.length ? attempts.filter((attempt) => attempt.retestRan === true).length : Number(report.retestReport?.ran === true));
      if (field === 'successfulRetestCount') return total + Number(report.finalStatus === 'REPAIRED_RETEST_PASSED' && report.repairRecord?.savedToAstrocade === true && report.retestReport?.ran === true && report.retestReport?.passed === true);
      return total;
    }, 0),
  ]));
  const repairTargetRequested = autoRepair ? 5 : 0;
  // Hard completion gate: never lower the requested five-game requirement to match the number of defects found.
  // The catalogue scan must continue through every eligible private draft; healthy games are never modified to manufacture a count.
  const repairTargetCount = autoRepair ? 5 : 0;
  const repairTargetShortfall = autoRepair ? Math.max(0, repairTargetCount - metrics.repairedCount) : 0;
  const repairTargetMet = !autoRepair || repairTargetShortfall === 0;
  const hasUnresolved = uniqueReports.some((report) => report.finalStatus === 'FAIL' || report.finalStatus === 'NEEDS_REVIEW');
  if (hasUnresolved && !errors.some((message) => /Unresolved QA outcomes remain/.test(message))) {
    errors.push('Unresolved QA outcomes remain after the complete catalogue scan; see per-game reports.');
  }
  const deferredCount = uniqueReports.filter((report) => {
    const text = [report.repairRecord?.rootCause, report.repairRecord?.summary, report.repairRecord?.reasonIfSkipped].filter(Boolean).join(' ');
    return /project_quota_exhausted|quota_rate_limit|RESOURCE_EXHAUSTED|quota.{0,30}(exhausted|exceeded)|rate.?limit/i.test(text);
  }).length;
  const allDurable = batches.every((item) => item.durableReportsSaved === true);
  const result = {
    runId: 'full-catalogue-' + Date.now().toString(36),
    status: errors.length || deferredCount || hasUnresolved ? (uniqueReports.length ? 'partial' : 'failed') : 'completed',
    autoRepair,
    inventoryCount,
    eligibleDraftCount,
    batchIndex: batchCount - 1,
    batchSize,
    batchCount,
    batchEligibleDraftCount: allResults.reduce((total, item) => total + (item.batchEligibleDraftCount || 0), 0),
    batchSkippedCount: skippedGames.length,
    remainingEligibleDraftCount: Math.max(0, eligibleDraftCount - allResults.reduce((total, item) => total + (item.batchEligibleDraftCount || 0), 0)),
    batchComplete: allResults.reduce((total, item) => total + (item.batchEligibleDraftCount || 0), 0) >= eligibleDraftCount,
    priorityGameIds: [...new Set(allResults.flatMap((item) => item.priorityGameIds || []))],
    priorityDraftCount: allResults.reduce((total, item) => total + (item.priorityDraftCount || 0), 0),
    ...metrics,
    repairTargetRequested,
    repairTargetCount,
    repairTargetShortfall,
    repairTargetMet,
    skippedCount: skippedGames.length,
    skippedGames,
    deferredCount,
    reports: uniqueReports,
    errors,
    queueIndependent: true,
    publishingBlocked: true,
  };
  const aggregate = {
    result,
    durableReportsSaved: allDurable,
    durableReportsError: batches.map((item) => item.durableReportsError).filter(Boolean).join('; ') || null,
    separatePublishingActive: false,
    state: lastPayload?.state || null,
  };
  fs.writeFileSync(outputPath, JSON.stringify(aggregate, null, 2));
  writePartial();
  console.log(`Full-catalogue pass finished: ${uniqueReports.length}/${eligibleDraftCount} eligible drafts processed across ${batchCount} batches; inventory contained ${inventoryCount} games.`);
  if (!result.batchComplete) throw new Error('The full eligible catalogue was not covered by the completed batches.');
  if (result.status !== 'completed') console.warn('Catalogue coverage completed with unresolved QA/provider outcomes; the workflow summary will fail closed and list them.');
} catch (error) {
  writePartial();
  const detail = String(error?.message || error);
  console.error(detail);
  if (!fs.existsSync(outputPath)) {
    fs.writeFileSync(outputPath, JSON.stringify({
      result: {
        status: batches.length ? 'partial' : 'failed',
        inventoryCount,
        eligibleDraftCount,
        batchCount,
        batchEligibleDraftCount: batches.reduce((n, item) => n + (item.result?.batchEligibleDraftCount || 0), 0),
        reports: batches.flatMap((item) => item.result?.reports || []),
        errors: [detail],
        queueIndependent: true,
        publishingBlocked: true,
      },
      durableReportsSaved: batches.length > 0 && batches.every((item) => item.durableReportsSaved === true),
      separatePublishingActive: false,
      state: lastPayload?.state || null,
    }, null, 2));
  }
  process.exitCode = 1;
}

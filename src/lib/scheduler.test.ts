import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeDbHealthRequest,
  evaluateSchedulerTriggerRequest,
  extractSchedulerSecretFromHeaders,
  getLondonDateSlotKey,
  getLondonScheduleInfo,
  getLondonZonedParts,
  getNextLondonRunUtc,
  verifySchedulerSecret,
} from './scheduler';
import {
  parsePaginatedGamesInventoryResponse,
  PERMANENT_PUBLISHING_BANNER,
  PERMANENTLY_BLOCKED_TOOLS,
  verifyStrictPrivateUnpublishedDraft,
} from './mcpSafety';

test('Europe/London 05:00 schedule computes GMT (UTC+0) in winter and BST (UTC+1) in summer automatically', () => {
  const winterMorning = new Date('2026-01-15T03:00:00.000Z');
  const dstSpringMorning = new Date('2026-03-29T03:00:00.000Z');
  const summerAfternoon = new Date('2026-07-10T05:05:00.000Z');
  const autumnMidnight = new Date('2026-10-25T03:00:00.000Z');
  const springNextRun = getNextLondonRunUtc(dstSpringMorning);
  assert.equal(springNextRun.toISOString(), '2026-03-29T04:00:00.000Z');
  // Winter GMT date: 2026-01-15 03:00:00 UTC -> 03:00 GMT, next run is 2026-01-15T05:00:00.000Z
  const winterMorning = new Date('2026-01-15T03:00:00.000Z');
  const winterParts = getLondonZonedParts(winterMorning);
  assert.equal(winterParts.isDstBst, false);
  assert.equal(winterParts.offsetMinutes, 0);
  const nextWinterRun = getNextLondonRunUtc(winterMorning);
  assert.equal(nextWinterRun.toISOString(), '2026-01-15T05:00:00.000Z');

  // Spring forward transition day: 2026-03-29 (clocks jump 01:00 UTC -> 02:00 BST)
  // At 03:00 UTC it is 04:00 BST; 05:00 London BST later that day is 04:00:00 UTC!
  const dstSpringMorning = new Date('2026-03-29T03:00:00.000Z');
  const springNextRun = getNextLondonRunUtc(dstSpringMorning);
  assert.equal(springNextRun.toISOString(), '2026-03-29T04:00:00.000Z');

  // Summer BST date: 2026-07-10 05:05:00 UTC -> 06:05 BST (past today's 05:00 BST -> rolls to tomorrow 04:00 UTC)
  const summerAfternoon = new Date('2026-07-10T05:05:00.000Z');
  const summerParts = getLondonZonedParts(summerAfternoon);
  assert.equal(summerParts.isDstBst, true);
  assert.equal(summerParts.offsetMinutes, 60);
  const nextSummerRun = getNextLondonRunUtc(summerAfternoon);
  assert.equal(nextSummerRun.toISOString(), '2026-07-11T04:00:00.000Z');

  // Autumn fall-back day: 2026-10-25 (clocks go back from BST to GMT at 01:00 UTC)
  // At 03:00 UTC it is 03:00 GMT, 05:00 London GMT later that day is 05:00:00 UTC!
  const autumnMidnight = new Date('2026-10-25T03:00:00.000Z');
  const nextAutumnRun = getNextLondonRunUtc(autumnMidnight);
  assert.equal(nextAutumnRun.toISOString(), '2026-10-25T05:00:00.000Z');

  const info = getLondonScheduleInfo({
    now: summerAfternoon,
    lastScheduledSlotKey: null,
    schedulerSecretConfigured: true,
    externalSchedulerConfigured: false,
  });
  assert.equal(info.timezone, 'Europe/London');
  assert.equal(info.targetTime, '05:00');
  assert.equal(info.isDstBst, true);
});

test('scheduler secret authentication validates headers safely and prevents unauthenticated or duplicate triggers', () => {
  const secret = 'super-strong-scheduler-secret-2026';
  assert.equal(verifySchedulerSecret(secret, secret), true);
  assert.equal(verifySchedulerSecret('wrong-secret', secret), false);
  assert.equal(verifySchedulerSecret('', secret), false);
  assert.equal(verifySchedulerSecret(secret, undefined), false);

  assert.equal(
    extractSchedulerSecretFromHeaders({ 'x-scheduler-token': ` ${secret} ` }),
    secret
  );
  assert.equal(
    extractSchedulerSecretFromHeaders({ authorization: `Bearer ${secret}` }),
    secret
  );

  const now = new Date('2026-06-10T03:00:00.000Z');
  const slotKey = getLondonDateSlotKey(now);
  assert.equal(slotKey, '2026-06-10@05:00-Europe/London');

  // Unconfigured secret -> 503
  assert.equal(
    evaluateSchedulerTriggerRequest({
      providedSecret: secret,
      expectedSecret: undefined,
      now,
      lastScheduledSlotKey: null,
      lockActive: false,
      workerStatus: 'idle',
    }).httpStatus,
    503
  );

  // Wrong token -> 401
  assert.equal(
    evaluateSchedulerTriggerRequest({
      providedSecret: 'bad-token',
      expectedSecret: secret,
      now,
      lastScheduledSlotKey: null,
      lockActive: false,
      workerStatus: 'idle',
    }).httpStatus,
    401
  );

  // Overlapping worker lock -> 409
  assert.equal(
    evaluateSchedulerTriggerRequest({
      providedSecret: secret,
      expectedSecret: secret,
      now,
      lastScheduledSlotKey: null,
      lockActive: true,
      workerStatus: 'running',
    }).httpStatus,
    409
  );

  // Duplicate same-day slot -> 409
  assert.equal(
    evaluateSchedulerTriggerRequest({
      providedSecret: secret,
      expectedSecret: secret,
      now,
      lastScheduledSlotKey: slotKey,
      lockActive: false,
      workerStatus: 'idle',
    }).httpStatus,
    409
  );

  // Valid fresh daily slot -> 202
  const valid = evaluateSchedulerTriggerRequest({
    providedSecret: secret,
    expectedSecret: secret,
    now,
    lastScheduledSlotKey: '2026-06-09@05:00-Europe/London',
    lockActive: false,
    workerStatus: 'idle',
  });
  assert.equal(valid.accepted, true);
  assert.equal(valid.httpStatus, 202);
});

test('strict private-draft verification rejects published games (even with unpublished_edits) and missing visibility', () => {
  const publishedWithPendingEdits = {
    id: 'pub-edit-1',
    title: 'Published Game With Draft',
    publishedStatus: 'Published',
    draftStatus: 'Has Draft',
    playCount: 50,
    isPrivateDraft: true, // even if mis-flagged, rawMetadata / publishedStatus must reject!
    rawMetadata: { published: true, unpublished_edits: true },
  };
  assert.equal(verifyStrictPrivateUnpublishedDraft(publishedWithPendingEdits).eligible, false);

  const missingVisibility = {
    id: 'ambig-1',
    title: 'Ambiguous Game',
    publishedStatus: 'Unknown',
    draftStatus: 'Unknown',
    playCount: 0,
  };
  assert.equal(verifyStrictPrivateUnpublishedDraft(missingVisibility).eligible, false);

  const validDraft = {
    id: 'priv-1',
    title: 'True Private Draft',
    publishedStatus: 'Unpublished',
    draftStatus: 'Has Draft',
    playCount: 0,
    isPrivateDraft: true,
    rawMetadata: { published: false, visibility: 'private', has_draft: true },
  };
  assert.equal(verifyStrictPrivateUnpublishedDraft(validDraft).eligible, true);
});

test('parsePaginatedGamesInventoryResponse extracts games and next pagination_token cursor cleanly', () => {
  const page1 = parsePaginatedGamesInventoryResponse({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          games: [{ id: 'g1', title: 'First', published: false, has_draft: true }],
          pagination_token: 'cursor-page-2',
        }),
      },
    ],
  });
  assert.equal(page1.games.length, 1);
  assert.equal(page1.games[0].id, 'g1');
  assert.equal(page1.nextPaginationToken, 'cursor-page-2');

  const page2 = parsePaginatedGamesInventoryResponse({
    structuredContent: {
      games: [{ id: 'g2', title: 'Second', published: true, has_draft: false }],
      pagination_token: null,
    },
  });
  assert.equal(page2.games.length, 1);
  assert.equal(page2.nextPaginationToken, null);
});

test('permanent publishing block list and banner constants remain intact', () => {
  for (const blockedTool of [
    'publish_game',
    'create_game',
    'remix_game',
    'restore_version',
    'set_thumbnail',
    'delete_game',
    'update_game',
    'upload_asset',
  ]) {
    assert.ok(PERMANENTLY_BLOCKED_TOOLS.has(blockedTool), `${blockedTool} must be permanently blocked`);
  }
  assert.equal(
    PERMANENT_PUBLISHING_BANNER,
    'PUBLISHING PERMANENTLY BLOCKED — PRIVATE-DRAFT QA AND VERIFIED save_draft REPAIRS ONLY.'
  );
});

test('authorizeDbHealthRequest restricts access to authenticated scheduler requests or unproxied local dev loopback', () => {
  const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  // Direct local dev loopback without proxy headers -> allowed in development
  const localDev = authorizeDbHealthRequest({
    headers: { host: '127.0.0.1:3000' },
    expectedSecret: secret,
    remoteAddress: '127.0.0.1',
    nodeEnv: 'development',
  });
  assert.equal(localDev.authorized, true);
  assert.equal(localDev.method, 'local_dev_loopback');

  // Proxied request (e.g. via public nginx/Cloud Run) without secret -> rejected even in dev
  const proxiedPublicDev = authorizeDbHealthRequest({
    headers: { host: '127.0.0.1:3000', 'x-forwarded-for': '203.0.113.10' },
    expectedSecret: secret,
    remoteAddress: '127.0.0.1',
    nodeEnv: 'development',
  });
  assert.equal(proxiedPublicDev.authorized, false);

  // Local loopback without secret in production -> rejected
  const prodLoopback = authorizeDbHealthRequest({
    headers: { host: '127.0.0.1:3000' },
    expectedSecret: secret,
    remoteAddress: '127.0.0.1',
    nodeEnv: 'production',
  });
  assert.equal(prodLoopback.authorized, false);

  // Valid scheduler token -> allowed even over proxy / in production
  const authedProd = authorizeDbHealthRequest({
    headers: {
      host: 'ais-pre-example.run.app',
      'x-forwarded-for': '203.0.113.10',
      'x-scheduler-token': secret,
    },
    expectedSecret: secret,
    remoteAddress: '10.0.0.5',
    nodeEnv: 'production',
  });
  assert.equal(authedProd.authorized, true);
  assert.equal(authedProd.method, 'scheduler_secret');
});

test('schedulerDisabled blocks valid scheduled triggers with 409 and marks externalSchedulerConfigured false', () => {
  const secret = 'super-strong-scheduler-secret-2026';
  const now = new Date('2026-12-11T05:00:00.000Z');
  const blocked = evaluateSchedulerTriggerRequest({
    providedSecret: secret,
    expectedSecret: secret,
    now,
    lastScheduledSlotKey: '2026-12-10@05:00-Europe/London',
    lockActive: false,
    workerStatus: 'stopped',
    schedulerDisabled: true,
    schedulerDisabledReason: 'Scheduler paused by operator.',
  });
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.httpStatus, 409);
  assert.match(blocked.reason, /paused by operator/i);

  const scheduleInfo = getLondonScheduleInfo({
    now,
    lastScheduledSlotKey: '2026-12-10@05:00-Europe/London',
    schedulerSecretConfigured: true,
    externalSchedulerConfigured: true,
    schedulerDisabled: true,
  });
  assert.equal(scheduleInfo.externalSchedulerConfigured, false);
  assert.match(scheduleInfo.externalSchedulerNote, /paused\/disabled/i);
});



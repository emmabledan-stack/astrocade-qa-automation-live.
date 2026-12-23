import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NeonPostgresDurableStore,
  isConfiguredDatabaseUrl,
  type PostgresQueryExecutor,
  type PostgresQueryResult,
} from './neonStore.ts';
import {
  createEmptyPersistedAutomationState,
  encryptCredentialSnapshot,
  isConfiguredEncryptionSecret,
} from './storeShared.ts';
import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
import type { ReadyToPublishItem } from '../types/astrocade.ts';

interface MockDbTables {
  automationState: {
    version: number;
    worker_status: string;
    control_signal: string;
    oauth_reconnect_required: boolean;
    last_scheduled_slot_key: string | null;
    active_run: unknown;
    last_run_report: unknown;
    updated_at: string;
  } | null;
  runs: Map<string, Record<string, unknown>>;
  queueItems: Map<string, Record<string, unknown>>;
  auditRows: Array<Record<string, unknown>>;
  readyToPublish: Map<string, Record<string, unknown>>;
  repairAudits: Map<string, Record<string, unknown>>;
  directInventoryReports: Map<string, Record<string, unknown>>;
  locks: Map<string, { holder_id: string; acquired_at_ms: number; expires_at_ms: number }>;
  oauthCredentials: Map<string, { alg: string; iv: string; tag: string; ciphertext: string }>;
}

function createInMemoryMockPgExecutor(options?: {
  failFirstNQueries?: number;
  transientErrorCode?: string;
}): {
  executor: PostgresQueryExecutor;
  tables: MockDbTables;
  rawSqlParamsLog: string[];
} {
  let remainingTransientFailures = options?.failFirstNQueries ?? 0;
  const rawSqlParamsLog: string[] = [];

  const tables: MockDbTables = {
    automationState: null,
    runs: new Map(),
    queueItems: new Map(),
    auditRows: [],
    readyToPublish: new Map(),
    repairAudits: new Map(),
    directInventoryReports: new Map(),
    locks: new Map(),
    oauthCredentials: new Map(),
  };

  const executor: PostgresQueryExecutor = {
    query: async <Row = Record<string, unknown>>(
      sql: string,
      params: unknown[] = []
    ): Promise<PostgresQueryResult<Row>> => {
      rawSqlParamsLog.push(JSON.stringify(params));

      if (remainingTransientFailures > 0) {
        remainingTransientFailures--;
        const err = new Error('the database system is starting up') as Error & { code?: string };
        err.code = options?.transientErrorCode ?? '57P01';
        throw err;
      }

      const norm = sql.replace(/\s+/g, ' ').trim();

      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }

      if (norm.startsWith('CREATE TABLE') || norm.includes('CREATE INDEX')) {
        return { rows: [], rowCount: 0 };
      }

      if (norm.startsWith('INSERT INTO automation_state') && norm.includes('ON CONFLICT (id) DO NOTHING')) {
        if (!tables.automationState) {
          tables.automationState = {
            version: 1,
            worker_status: 'idle',
            control_signal: 'none',
            oauth_reconnect_required: false,
            last_scheduled_slot_key: null,
            active_run: null,
            last_run_report: null,
            updated_at: new Date().toISOString(),
          };
        }
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('SELECT * FROM automation_state WHERE id =')) {
        return {
          rows: tables.automationState ? ([tables.automationState] as unknown as Row[]) : [],
          rowCount: tables.automationState ? 1 : 0,
        };
      }

      if (norm.startsWith('INSERT INTO automation_state') && norm.includes('ON CONFLICT (id) DO UPDATE')) {
        tables.automationState = {
          version: Number(params[0]),
          worker_status: String(params[1]),
          control_signal: String(params[2]),
          oauth_reconnect_required: Boolean(params[3]),
          last_scheduled_slot_key: (params[4] as string | null) ?? null,
          active_run: params[5] ? JSON.parse(String(params[5])) : null,
          last_run_report: params[6] ? JSON.parse(String(params[6])) : null,
          updated_at: String(params[7]),
        };
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('UPDATE automation_state SET control_signal')) {
        if (tables.automationState) {
          tables.automationState.control_signal = String(params[0]);
          tables.automationState.updated_at = new Date().toISOString();
        }
        return { rows: [], rowCount: tables.automationState ? 1 : 0 };
      }

      if (norm.startsWith('SELECT control_signal FROM automation_state')) {
        return {
          rows: tables.automationState
            ? ([{ control_signal: tables.automationState.control_signal }] as unknown as Row[])
            : [],
          rowCount: tables.automationState ? 1 : 0,
        };
      }

      if (norm.startsWith('INSERT INTO automation_runs')) {
        tables.runs.set(String(params[0]), { run_id: params[0], status: params[6] });
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('INSERT INTO automation_queue_items')) {
        const key = `${String(params[0])}::${String(params[1])}`;
        tables.queueItems.set(key, {
          run_id: params[0],
          game_id: params[1],
          order_index: params[2],
          title: params[3],
          published_status: params[4],
          draft_status: params[5],
          visibility: params[6],
          status: params[7],
          attempts: params[8],
          repair_attempted: params[9],
          repair_saved: params[10],
          retest_passed: params[11],
          sync_token_verified: params[12],
          publish_readiness_status: params[13],
          qa_report_json: params[14] ? JSON.parse(String(params[14])) : null,
          last_error: params[15],
          started_at: params[16],
          completed_at: params[17],
        });
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('SELECT * FROM automation_queue_items WHERE run_id =')) {
        const runId = String(params[0]);
        const rows = Array.from(tables.queueItems.values())
          .filter((r) => r.run_id === runId)
          .sort((a, b) => Number(a.order_index) - Number(b.order_index));
        return { rows: rows as Row[], rowCount: rows.length };
      }

      if (norm.startsWith('INSERT INTO automation_audit_history')) {
        const id = String(params[0]);
        if (!tables.auditRows.some((r) => r.id === id)) {
          tables.auditRows.push({
            id,
            timestamp: params[1],
            run_id: params[2],
            game_id: params[3],
            game_title: params[4],
            action: params[5],
            status: params[6],
            detail: params[7],
            sync_token_game_id: params[8],
            repair_summary: params[9],
            retest_passed: params[10],
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('DELETE FROM automation_audit_history')) {
        if (tables.auditRows.length > 500) {
          tables.auditRows = tables.auditRows.slice(-500);
        }
        return { rows: [], rowCount: 0 };
      }

      if (norm.startsWith('SELECT * FROM automation_audit_history')) {
        const rows = tables.auditRows.slice(-200).reverse();
        return { rows: rows as Row[], rowCount: rows.length };
      }

      if (norm.startsWith('INSERT INTO ready_to_publish_queue')) {
        tables.readyToPublish.set(String(params[0]), {
          game_id: params[0],
          run_id: params[1],
          order_index: params[2],
          title: params[3],
          slug: params[4],
          verified_visibility: params[5],
          final_qa_status: params[6],
          passed_all_qa_checks: params[7],
          repaired: params[8],
          repair_summary: params[9],
          verified_at: params[10],
          publish_state: params[11],
          qa_report_json: params[12] ? JSON.parse(String(params[12])) : null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('UPDATE ready_to_publish_queue SET publish_state =')) {
        const existing = tables.readyToPublish.get(String(params[0]));
        if (existing) {
          existing.publish_state = 'held_needs_review';
        }
        return { rows: [], rowCount: existing ? 1 : 0 };
      }

      if (norm.startsWith('SELECT * FROM ready_to_publish_queue WHERE publish_state =')) {
        const rows = Array.from(tables.readyToPublish.values())
          .filter((r) => r.publish_state === 'ready_to_publish')
          .sort((a, b) => Number(a.order_index) - Number(b.order_index));
        return { rows: rows as Row[], rowCount: rows.length };
      }

      if (norm.startsWith('INSERT INTO worker_locks') && norm.includes("VALUES ('daily_worker', '', 0, 0)")) {
        if (!tables.locks.has('daily_worker')) {
          tables.locks.set('daily_worker', { holder_id: '', acquired_at_ms: 0, expires_at_ms: 0 });
        }
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('INSERT INTO worker_locks')) {
        const holderId = String(params[0]);
        const now = Number(params[1]);
        const expiresAt = Number(params[2]);
        const existing = tables.locks.get('daily_worker');
        if (!existing || existing.expires_at_ms <= now || existing.holder_id === holderId) {
          tables.locks.set('daily_worker', {
            holder_id: holderId,
            acquired_at_ms: now,
            expires_at_ms: expiresAt,
          });
          return { rows: [{ holder_id: holderId } as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (norm.startsWith('UPDATE worker_locks SET expires_at_ms =')) {
        const holderId = String(params[0]);
        const expiresAt = Number(params[1]);
        const now = Number(params[2]);
        const existing = tables.locks.get('daily_worker');
        if (existing && existing.holder_id === holderId && existing.expires_at_ms > now) {
          existing.expires_at_ms = expiresAt;
          return { rows: [{ holder_id: holderId } as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (norm.startsWith("UPDATE worker_locks SET holder_id = '', acquired_at_ms = 0, expires_at_ms = 0")) {
        const holderId = String(params[0]);
        const existing = tables.locks.get('daily_worker');
        if (existing && existing.holder_id === holderId) {
          tables.locks.set('daily_worker', { holder_id: '', acquired_at_ms: 0, expires_at_ms: 0 });
        }
        return { rows: [], rowCount: existing?.holder_id === holderId ? 1 : 0 };
      }

      if (norm.startsWith('SELECT holder_id, expires_at_ms FROM worker_locks')) {
        const existing = tables.locks.get('daily_worker');
        return {
          rows: existing ? ([existing] as unknown as Row[]) : [],
          rowCount: existing ? 1 : 0,
        };
      }

      if (norm.startsWith('INSERT INTO oauth_credentials')) {
        tables.oauthCredentials.set('astrocade_default', {
          alg: String(params[0]),
          iv: String(params[1]),
          tag: String(params[2]),
          ciphertext: String(params[3]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('SELECT alg, iv, tag, ciphertext FROM oauth_credentials')) {
        const row = tables.oauthCredentials.get('astrocade_default');
        return {
          rows: row ? ([row] as unknown as Row[]) : [],
          rowCount: row ? 1 : 0,
        };
      }

      if (norm.startsWith('DELETE FROM oauth_credentials')) {
        tables.oauthCredentials.delete('astrocade_default');
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('INSERT INTO direct_inventory_qa_reports')) {
        const reports = JSON.parse(String(params[0])) as Record<string, Record<string, unknown>>;
        for (const [gameId, report] of Object.entries(reports)) {
          tables.directInventoryReports.set(gameId, report);
        }
        return { rows: [], rowCount: Object.keys(reports).length };
      }

      if (norm.startsWith('SELECT game_id, report_json FROM direct_inventory_qa_reports')) {
        const rows = Array.from(tables.directInventoryReports.entries())
          .map(([game_id, report_json]) => ({ game_id, report_json }));
        return { rows: rows as unknown as Row[], rowCount: rows.length };
      }

      if (norm.startsWith('INSERT INTO repair_audit_records')) {
        tables.repairAudits.set(String(params[0]), JSON.parse(String(params[8])));
        return { rows: [], rowCount: 1 };
      }

      if (norm.startsWith('SELECT payload_json FROM repair_audit_records')) {
        const rows = Array.from(tables.repairAudits.values()).map((r) => ({ payload_json: r }));
        return { rows: rows as Row[], rowCount: rows.length };
      }

      throw new Error(`Unhandled mock SQL query: ${norm}`);
    },
  };

  return { executor, tables, rawSqlParamsLog };
}

test('NeonPostgresDurableStore enforces valid AUTOMATION_TOKEN_KEY and DATABASE_URL validation', () => {
  assert.equal(isConfiguredDatabaseUrl(undefined), false);
  assert.equal(isConfiguredDatabaseUrl('postgresql://USER:PASSWORD@HOST/astrocade_qa?sslmode=require'), false);
  assert.equal(isConfiguredDatabaseUrl('postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require'), true);

  assert.equal(isConfiguredEncryptionSecret(undefined), false);
  assert.equal(isConfiguredEncryptionSecret('short'), false);
  assert.equal(isConfiguredEncryptionSecret('CHANGE_ME_32_BYTE_ENCRYPTION_SECRET'), false);
  assert.equal(isConfiguredEncryptionSecret('0123456789abcdef0123456789abcdef'), true);

  const { executor } = createInMemoryMockPgExecutor();
  assert.throws(
    () =>
      new NeonPostgresDurableStore({
        encryptionSecret: 'CHANGE_ME_32_BYTE_ENCRYPTION_SECRET',
        queryExecutor: executor,
      }),
    /AUTOMATION_TOKEN_KEY/i
  );

  assert.throws(
    () =>
      new NeonPostgresDurableStore({
        encryptionSecret: 'short-key',
        queryExecutor: executor,
      }),
    /AUTOMATION_TOKEN_KEY/i
  );
});

test('NeonPostgresDurableStore encrypts OAuth credentials with AES-256-GCM and rejects wrong keys', async () => {
  const { executor, rawSqlParamsLog } = createInMemoryMockPgExecutor();
  const keyA = 'strong-automation-token-key-alpha-1234';
  const keyB = 'different-automation-token-key-beta-5678';

  const storeA = new NeonPostgresDurableStore({
    encryptionSecret: keyA,
    queryExecutor: executor,
    retryBaseDelayMs: 1,
  });

  await storeA.saveEncryptedOAuthCredentials({
    savedAt: '2026-08-10T10:00:00.000Z',
    redirectUri: 'https://example.com/auth/callback',
    clientInformation: { client_id: 'cid-1' },
    tokens: {
      access_token: 'astro-secret-access-999',
      token_type: 'bearer',
      refresh_token: 'astro-secret-refresh-888',
    },
  });

  const combinedLogs = rawSqlParamsLog.join('\n');
  assert.equal(combinedLogs.includes('astro-secret-access-999'), false);
  assert.equal(combinedLogs.includes('astro-secret-refresh-888'), false);

  const loaded = await storeA.loadEncryptedOAuthCredentials();
  assert.equal(loaded?.tokens?.access_token, 'astro-secret-access-999');
  assert.equal(loaded?.tokens?.refresh_token, 'astro-secret-refresh-888');
  assert.equal(loaded?.redirectUri, 'https://example.com/auth/callback');

  const storeB = new NeonPostgresDurableStore({
    encryptionSecret: keyB,
    queryExecutor: executor,
    retryBaseDelayMs: 1,
  });
  assert.equal(await storeB.loadEncryptedOAuthCredentials(), null);

  // strictKeyRequired encryptCredentialSnapshot rejects missing keys
  assert.throws(
    () =>
      encryptCredentialSnapshot(
        { savedAt: new Date().toISOString(), redirectUri: 'http://localhost/cb', tokens: { access_token: 'x', token_type: 'bearer' } },
        undefined,
        { strictKeyRequired: true }
      ),
    /AUTOMATION_TOKEN_KEY/i
  );
});

test('NeonPostgresDurableStore provides atomic worker locks, control signals, READY_TO_PUBLISH safety gates, and transient cold-start retries', async () => {
  const { executor, tables } = createInMemoryMockPgExecutor({
    failFirstNQueries: 2,
    transientErrorCode: '57P01',
  });
  const store = new NeonPostgresDurableStore({
    encryptionSecret: 'strong-automation-token-key-alpha-1234',
    queryExecutor: executor,
    maxRetries: 4,
    retryBaseDelayMs: 1,
  });

  assert.equal(store.getStorageStatus().backend, 'postgres_neon');
  assert.equal(store.getStorageStatus().isCloudRunDurable, true);

  // Cold-start errors on initial schema bootstrap recover cleanly via retry
  const initialState = await store.loadState();
  assert.equal(initialState.workerStatus, 'idle');
  assert.equal(initialState.controlSignal, 'none');

  // Lock exclusivity & renewal
  assert.equal(await store.acquireLock('worker-1', 60_000), true);
  assert.equal(await store.acquireLock('worker-2', 60_000), false);
  assert.equal(await store.getLockHolder(), 'worker-1');
  assert.equal(await store.renewLock('worker-1', 60_000), true);
  assert.equal(await store.renewLock('worker-2', 60_000), false);
  await store.releaseLock('worker-1');
  assert.equal(await store.getLockHolder(), null);
  assert.equal(await store.acquireLock('worker-2', 60_000), true);
  const expiredLock = tables.locks.get('daily_worker');
  assert.ok(expiredLock);
  expiredLock.expires_at_ms = Date.now() - 1;
  assert.equal(await store.renewLock('worker-2', 60_000), false);
  assert.equal(await store.acquireLock('worker-3', 60_000), true);
  await store.releaseLock('worker-3');
  assert.equal(await store.acquireLock('worker-2', 60_000), true);

  // Cross-process control signal roundtrip
  await store.setControlSignal('pause');
  assert.equal(await store.getControlSignal(), 'pause');
  await store.setControlSignal('stop');
  assert.equal(await store.getControlSignal(), 'stop');

  // State persistence including queue & repair_audit_records
  const empty = createEmptyPersistedAutomationState();
  empty.workerStatus = 'running';
  empty.controlSignal = 'pause';
  empty.activeRun = {
    runId: 'run-neon-1',
    triggerSource: 'scheduler',
    slotKey: '2026-08-10@05:00-Europe/London',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    totalGamesInInventory: 2,
    privateDraftsDiscovered: 1,
    gamesTested: 1,
    gamesPassed: 1,
    confirmedFailures: 0,
    repairsAttempted: 0,
    repairsSaved: 0,
    retestsSucceeded: 0,
    needsReviewCount: 0,
    readyToPublishCount: 1,
    oauthReconnectRequired: false,
    summary: 'Testing Neon',
  };
  empty.queue = [
    {
      gameId: 'draft-1',
      title: 'Neon Draft 1',
      orderIndex: 1,
      publishedStatus: 'Unpublished',
      draftStatus: 'Has Draft',
      visibility: 'private_draft',
      status: 'passed',
      attempts: 1,
      repairAttempted: false,
      repairSaved: false,
      retestPassed: null,
      syncTokenVerified: true,
      publishReadinessStatus: 'ready_to_publish',
    },
  ];
  await assert.rejects(
    () => store.saveState(empty, 'worker-1'),
    /no longer owns the live durable lock/i
  );
  await store.saveState(empty, 'worker-2');
  assert.equal((await store.loadState()).controlSignal, 'pause');

  // Safety gate refuses unsafe READY_TO_PUBLISH promotion
  await assert.rejects(
    () =>
      store.upsertReadyToPublishItem({
        gameId: 'pub-unsafe',
        runId: 'run-neon-1',
        orderIndex: 1,
        title: 'Published Game',
        verifiedVisibility: 'published' as 'private_draft',
        finalQaStatus: 'PASS',
        passedAllQaChecks: true,
        repaired: false,
        verifiedAt: new Date().toISOString(),
        publishState: 'ready_to_publish',
      }),
    /Safety violation/i
  );

  // Valid READY_TO_PUBLISH promotion and hold transition
  const validItem: ReadyToPublishItem = {
    gameId: 'draft-1',
    runId: 'run-neon-1',
    orderIndex: 1,
    title: 'Neon Draft 1',
    verifiedVisibility: 'private_draft',
    finalQaStatus: 'REPAIRED_RETEST_PASSED',
    passedAllQaChecks: true,
    repaired: true,
    repairSummary: 'Fixed startup handler',
    verifiedAt: new Date().toISOString(),
    publishState: 'ready_to_publish',
  };
  await store.upsertReadyToPublishItem(validItem);
  const readyList = await store.listReadyToPublishQueue();
  assert.equal(readyList.length, 1);
  assert.equal(readyList[0].finalQaStatus, 'REPAIRED_RETEST_PASSED');

  await store.holdFromReadyToPublish('draft-1', 'Moved to review');
  const heldList = await store.listReadyToPublishQueue();
  assert.equal(heldList.length, 0);

  // Manual repair audit persistence
  await store.saveRepairAuditRecord({
    reportId: 'rep-neon-1',
    gameId: 'draft-1',
    gameTitle: 'Neon Draft 1',
    visibility: 'private_draft',
    qaStatus: 'FAIL',
    status: 'retested_passed',
    eligibilityPassed: true,
    updatedAt: new Date().toISOString(),
  });
  const auditRecords = await store.loadRepairAuditRecords();
  assert.equal(auditRecords.length, 1);
  assert.equal(auditRecords[0].reportId, 'rep-neon-1');
});

test('NeonPostgresDurableStore persists and restores Direct Inventory QA reports across instances', async () => {
  const { executor, tables, rawSqlParamsLog } = createInMemoryMockPgExecutor();
  const store = new NeonPostgresDurableStore({
    encryptionSecret: 'strong-automation-token-key-alpha-1234',
    queryExecutor: executor,
    retryBaseDelayMs: 1,
  });
  const reports = {
    'draft-1': {
      gameId: 'draft-1',
      title: 'Private draft',
      finalStatus: 'REPAIRED_RETEST_PASSED',
      repairRecord: { savedToAstrocade: true },
      screenshots: [{ id: 'shot-1', url: '/api/qa/screenshots/shot-1.png' }],
    },
    'draft-2': {
      gameId: 'draft-2',
      title: 'Needs review',
      finalStatus: 'NEEDS_REVIEW',
    },
  };

  await store.saveDirectInventoryQaReports(reports);
  assert.deepEqual(Object.fromEntries(tables.directInventoryReports), reports);
  assert.deepEqual(await store.loadDirectInventoryQaReports(), reports);
  assert.equal(rawSqlParamsLog.join('\n').includes('strong-automation-token-key-alpha-1234'), false);
  await store.saveDirectInventoryQaReports({ 'draft-3': { gameId: 'draft-3', finalStatus: 'PASS' } });
  assert.deepEqual(await store.loadDirectInventoryQaReports(), { ...reports, 'draft-3': { gameId: 'draft-3', finalStatus: 'PASS' } });
  const additionalReports = Object.fromEntries(Array.from({ length: 51 }, (_, index) => [
    `draft-batch-${index}`,
    { gameId: `draft-batch-${index}`, finalStatus: 'NEEDS_REVIEW' },
  ]));
  await store.saveDirectInventoryQaReports(additionalReports);
  const restored = await store.loadDirectInventoryQaReports();
  assert.equal(Object.keys(restored).length, 54);
  assert.deepEqual(restored['draft-batch-50'], additionalReports['draft-batch-50']);
});

test('sanitizeDiagnosticText redacts Postgres connection URIs and sensitive env parameters cleanly', () => {
  const raw =
    'Failed connecting to postgresql://neon_user:superSecretPass99@ep-cool-rain-123.eu-west-2.aws.neon.tech/astrocade_qa?sslmode=require database_url=foo automation_token_key=bar';
  const safe = sanitizeDiagnosticText(raw);
  assert.equal(safe.includes('superSecretPass99'), false);
  assert.equal(safe.includes('neon_user'), false);
  assert.equal(safe.includes('postgresql://[REDACTED]'), true);
  assert.equal(safe.includes('database_url=[REDACTED]'), true);
  assert.equal(safe.includes('automation_token_key=[REDACTED]'), true);
});

test('NeonPostgresDurableStore.verifyReadOnlyConnectivity checks SELECT 1 and information_schema.tables without running ensureSchema()', async () => {
  const executedSql: string[] = [];
  let tableMode: 'all_present' | 'partial_missing' | 'db_error' = 'all_present';

  const readOnlyExecutor: PostgresQueryExecutor = {
    query: async <Row = Record<string, unknown>>(sql: string): Promise<PostgresQueryResult<Row>> => {
      executedSql.push(sql.replace(/\s+/g, ' ').trim());
      if (tableMode === 'db_error') {
        throw new Error(
          'connect ECONNREFUSED postgresql://user:secretPass@ep-cool.neon.tech/neondb?sslmode=require'
        );
      }
      if (/SELECT\s+1\s+AS\s+ok/i.test(sql)) {
        return { rows: [{ ok: 1 } as Row], rowCount: 1 };
      }
      if (/information_schema\.tables/i.test(sql)) {
        if (tableMode === 'all_present') {
          return {
            rows: [
              'automation_state',
              'automation_runs',
              'automation_queue_items',
              'automation_audit_history',
              'ready_to_publish_queue',
              'repair_audit_records',
              'direct_inventory_qa_reports',
              'worker_locks',
              'oauth_credentials',
            ].map((table_name) => ({ table_name }) as Row),
            rowCount: 9,
          };
        }
        return {
          rows: [{ table_name: 'automation_state' } as Row, { table_name: 'worker_locks' } as Row],
          rowCount: 2,
        };
      }
      throw new Error(`Unexpected write or DDL SQL during read-only check: ${sql}`);
    },
  };

  const store = new NeonPostgresDurableStore({
    encryptionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    queryExecutor: readOnlyExecutor,
    maxRetries: 1,
    retryBaseDelayMs: 1,
  });

  const presentResult = await store.verifyReadOnlyConnectivity();
  assert.equal(presentResult.connected, true);
  assert.equal(presentResult.select1Passed, true);
  assert.equal(presentResult.tablesStatus, 'PRESENT');
  assert.equal(presentResult.presentTables.length, 9);
  assert.deepEqual(presentResult.missingTables, []);
  assert.equal(
    executedSql.some((s) => /CREATE|INSERT|UPDATE|DELETE|ALTER/i.test(s)),
    false,
    'verifyReadOnlyConnectivity must never execute DDL or DML statements'
  );

  tableMode = 'partial_missing';
  const missingResult = await store.verifyReadOnlyConnectivity();
  assert.equal(missingResult.connected, true);
  assert.equal(missingResult.select1Passed, true);
  assert.equal(missingResult.tablesStatus, 'MISSING');
  assert.deepEqual(missingResult.presentTables, ['automation_state', 'worker_locks']);
  assert.equal(missingResult.missingTables.includes('oauth_credentials'), true);

  tableMode = 'db_error';
  const errorResult = await store.verifyReadOnlyConnectivity();
  assert.equal(errorResult.connected, false);
  assert.equal(errorResult.select1Passed, false);
  assert.equal(errorResult.tablesStatus, 'UNCHECKED');
  assert.ok(errorResult.error);
  assert.equal(errorResult.error.includes('secretPass'), false);
  assert.equal(errorResult.error.includes('postgresql://[REDACTED]'), true);
});



test('Neon OAuth migration reader decrypts existing credentials using SELECT only and never bootstraps schema', async () => {
  const key = 'strong-automation-token-key-alpha-1234';
  const snapshot = {
    savedAt: '2026-12-23T12:00:00.000Z',
    redirectUri: 'https://example.test/oauth/callback',
    tokens: { access_token: 'private-token-value', token_type: 'Bearer' },
  } as any;
  const envelope = encryptCredentialSnapshot(snapshot, key);
  const statements: string[] = [];
  const executor: PostgresQueryExecutor = {
    query: async <Row = Record<string, unknown>>(sql: string): Promise<PostgresQueryResult<Row>> => {
      statements.push(sql.replace(/\\s+/g, ' ').trim());
      if (/^SELECT alg, iv, tag, ciphertext FROM oauth_credentials/i.test(sql.trim())) {
        return { rows: [envelope as Row], rowCount: 1 };
      }
      throw new Error('Unexpected non-read-only Neon query: ' + sql);
    },
  };
  const store = new NeonPostgresDurableStore({
    encryptionSecret: key,
    queryExecutor: executor,
    maxRetries: 1,
  });
  const loaded = await store.loadEncryptedOAuthCredentialsReadOnly();
  assert.deepEqual(loaded, snapshot);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /^SELECT /i);
  assert.equal(statements.some((sql) => /CREATE|INSERT|UPDATE|DELETE|ALTER/i.test(sql)), false);
});\n\ntest('Neon legacy OAuth credential probe performs only a SELECT and does not initialize or mutate schema', async () => {
  const { executor } = createInMemoryMockPgExecutor();
  const encryptionSecret = 'read-only-migration-test-key-32chars';
  const snapshot = {
    savedAt: '2026-12-23T12:00:00.000Z',
    redirectUri: 'https://example.test/oauth/callback',
    tokens: { access_token: 'read-only-test-token', token_type: 'Bearer' },
  } as any;
  const envelope = encryptCredentialSnapshot(snapshot, encryptionSecret);
  const calls: string[] = [];
  const readOnlyExecutor: PostgresQueryExecutor = {
    query: async <Row = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<PostgresQueryResult<Row>> => {
      calls.push(sql.replace(/\\s+/g, ' ').trim());
      assert.match(sql.trim(), /^SELECT\\b/i, 'legacy migration probe must not issue schema or write statements');
      return executor.query<Row>(sql, params);
    },
  };
  const store = new NeonPostgresDurableStore({
    queryExecutor: readOnlyExecutor,
    encryptionSecret,
  });
  // Seed the mock source row without using any Neon store write method.
  const mockTables = (executor as any).__tables as { oauthCredentials?: Map<string, unknown> } | undefined;
  if (mockTables?.oauthCredentials) {
    mockTables.oauthCredentials.set('astrocade_default', envelope);
  }
  // The mock executor exposes only its query surface; intercept the expected
  // SELECT response directly to keep this test independent of schema creation.
  const originalQuery = readOnlyExecutor.query;
  readOnlyExecutor.query = async <Row = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<PostgresQueryResult<Row>> => {
    calls.push(sql.replace(/\\s+/g, ' ').trim());
    assert.match(sql.trim(), /^SELECT\\b/i);
    return {
      rows: [{ alg: envelope.alg, iv: envelope.iv, tag: envelope.tag, ciphertext: envelope.ciphertext }] as unknown as Row[],
      rowCount: 1,
    };
  };
  try {
    assert.deepEqual(await store.loadEncryptedOAuthCredentialsReadOnly(), snapshot);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /^SELECT alg, iv, tag, ciphertext FROM oauth_credentials/);
  } finally {
    readOnlyExecutor.query = originalQuery;
    await store.close();
  }
});


import pg, { type Pool, type PoolConfig } from 'pg';
import { sanitizeDiagnosticText } from '../lib/mcpSafety.ts';
import type {
  AiBrainChatConversation,
  AiBrainChatConversationDetail,
  AiBrainChatMessage,
  AutomationAuditEntry,
  AutomationQueueItem,
  AutomationRunReport,
  AutomationStorageStatus,
  AutomationWorkerStatus,
  ReadyToPublishItem,
} from '../types/astrocade.ts';
import {
  createEmptyPersistedAutomationState,
  decryptCredentialSnapshot,
  encryptCredentialSnapshot,
  isConfiguredEncryptionSecret,
  type DurableAutomationStore,
  type OAuthCredentialSnapshot,
  type PersistedAutomationState,
  type WorkerControlSignal,
} from './storeShared.ts';

export interface PostgresQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
  rowCount: number | null;
}

export interface PostgresQueryExecutor {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PostgresQueryResult<Row>>;
  transaction?<T>(fn: (executor: PostgresQueryExecutor) => Promise<T>): Promise<T>;
  end?: () => Promise<void>;
}

export const EXPECTED_NEON_TABLES = [
  'automation_state',
  'automation_runs',
  'automation_queue_items',
  'automation_audit_history',
  'ready_to_publish_queue',
  'repair_audit_records',
  'direct_inventory_qa_reports',
  'worker_locks',
  'oauth_credentials',
] as const;

export interface ReadOnlyConnectivityResult {
  connected: boolean;
  select1Passed: boolean;
  tablesStatus: 'PRESENT' | 'MISSING' | 'UNCHECKED';
  expectedTables: string[];
  presentTables: string[];
  missingTables: string[];
  error?: string;
}

const NEON_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS automation_state (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  worker_status TEXT NOT NULL DEFAULT 'idle',
  control_signal TEXT NOT NULL DEFAULT 'none' CHECK (control_signal IN ('none', 'pause', 'stop')),
  oauth_reconnect_required BOOLEAN NOT NULL DEFAULT FALSE,
  last_scheduled_slot_key TEXT,
  active_run JSONB,
  last_run_report JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS automation_runs (
  run_id TEXT PRIMARY KEY,
  trigger_source TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  total_games_in_inventory INTEGER NOT NULL DEFAULT 0,
  private_drafts_discovered INTEGER NOT NULL DEFAULT 0,
  games_tested INTEGER NOT NULL DEFAULT 0,
  games_passed INTEGER NOT NULL DEFAULT 0,
  confirmed_failures INTEGER NOT NULL DEFAULT 0,
  repairs_attempted INTEGER NOT NULL DEFAULT 0,
  repairs_saved INTEGER NOT NULL DEFAULT 0,
  retests_succeeded INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  ready_to_publish_count INTEGER NOT NULL DEFAULT 0,
  oauth_reconnect_required BOOLEAN NOT NULL DEFAULT FALSE,
  summary TEXT NOT NULL,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS automation_queue_items (
  run_id TEXT NOT NULL,
  game_id TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  published_status TEXT NOT NULL,
  draft_status TEXT NOT NULL,
  visibility TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  repair_attempted BOOLEAN NOT NULL DEFAULT FALSE,
  repair_saved BOOLEAN NOT NULL DEFAULT FALSE,
  retest_passed BOOLEAN,
  sync_token_verified BOOLEAN NOT NULL DEFAULT FALSE,
  publish_readiness_status TEXT,
  qa_report_json JSONB,
  last_error TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (run_id, game_id)
);

CREATE INDEX IF NOT EXISTS idx_automation_queue_run_order
  ON automation_queue_items (run_id, order_index ASC);

CREATE TABLE IF NOT EXISTS automation_audit_history (
  id TEXT PRIMARY KEY,
  seq BIGSERIAL,
  timestamp TIMESTAMPTZ NOT NULL,
  run_id TEXT NOT NULL,
  game_id TEXT,
  game_title TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  sync_token_game_id TEXT,
  repair_summary TEXT,
  retest_passed BOOLEAN
);

CREATE INDEX IF NOT EXISTS idx_automation_audit_timestamp
  ON automation_audit_history (timestamp DESC, seq DESC);

CREATE TABLE IF NOT EXISTS ready_to_publish_queue (
  game_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  order_index INTEGER NOT NULL,
  title TEXT NOT NULL,
  slug TEXT,
  verified_visibility TEXT NOT NULL CHECK (verified_visibility = 'private_draft'),
  final_qa_status TEXT NOT NULL CHECK (final_qa_status IN ('PASS', 'REPAIRED_RETEST_PASSED')),
  passed_all_qa_checks BOOLEAN NOT NULL CHECK (passed_all_qa_checks = TRUE),
  repaired BOOLEAN NOT NULL DEFAULT FALSE,
  repair_summary TEXT,
  verified_at TIMESTAMPTZ NOT NULL,
  publish_state TEXT NOT NULL CHECK (
    publish_state IN ('ready_to_publish', 'claimed_for_publish', 'published', 'held_needs_review')
  ),
  qa_report_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ready_to_publish_state_order
  ON ready_to_publish_queue (publish_state, order_index ASC);

CREATE TABLE IF NOT EXISTS repair_audit_records (
  report_id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  game_title TEXT NOT NULL,
  visibility TEXT NOT NULL,
  qa_status TEXT NOT NULL,
  status TEXT NOT NULL,
  eligibility_passed BOOLEAN NOT NULL,
  rejection_reason TEXT,
  payload_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS direct_inventory_qa_reports (
  game_id TEXT PRIMARY KEY,
  report_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS worker_locks (
  lock_name TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  acquired_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_credentials (
  id TEXT PRIMARY KEY,
  alg TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_brain_chat_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_brain_chat_messages (
  id TEXT PRIMARY KEY,
  seq BIGSERIAL,
  conversation_id TEXT NOT NULL REFERENCES ai_brain_chat_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  model_used TEXT,
  used_fallback BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_brain_chat_messages_conv_seq
  ON ai_brain_chat_messages (conversation_id, seq ASC);
`;

export function isConfiguredDatabaseUrl(rawUrl?: string): boolean {
  const trimmed = rawUrl?.trim();
  return Boolean(
    trimmed &&
      /^postgres(?:ql)?:\/\//i.test(trimmed) &&
      !trimmed.includes('USER:PASSWORD@HOST') &&
      !trimmed.includes('CHANGE_ME')
  );
}

function isTransientPostgresError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (['57P01', '57P03', '08001', '08003', '08006', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  return /connection terminated|timeout|econnreset|etimedout|the database system is starting up/i.test(
    msg
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class NeonPostgresDurableStore implements DurableAutomationStore {
  private readonly executor: PostgresQueryExecutor;
  private readonly encryptionSecret: string | undefined;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private schemaReadyPromise: Promise<void> | null = null;
  private readonly pool?: Pool;

  constructor(options?: {
    connectionString?: string;
    encryptionSecret?: string;
    queryExecutor?: PostgresQueryExecutor;
    maxRetries?: number;
    retryBaseDelayMs?: number;
  }) {
    this.encryptionSecret = options?.encryptionSecret ?? process.env.AUTOMATION_TOKEN_KEY;
    this.maxRetries = Math.max(1, options?.maxRetries ?? 3);
    this.retryBaseDelayMs = options?.retryBaseDelayMs ?? 350;

    if (!isConfiguredEncryptionSecret(this.encryptionSecret)) {
      throw new Error(
        'AUTOMATION_TOKEN_KEY (minimum 16 characters) is required whenever Neon Postgres (DATABASE_URL) is enabled.'
      );
    }

    if (options?.queryExecutor) {
      this.executor = options.queryExecutor;
      return;
    }

    const connStr = (options?.connectionString ?? process.env.DATABASE_URL ?? '').trim();
    if (!isConfiguredDatabaseUrl(connStr)) {
      throw new Error('DATABASE_URL is missing or invalid for Neon Postgres.');
    }

    const disableSsl = /sslmode=disable/i.test(connStr);
    const poolConfig: PoolConfig = {
      connectionString: connStr,
      ssl: disableSsl ? false : { rejectUnauthorized: true },
      max: 5,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 12_000,
      // Bound pool queries as well as connection acquisition so persistence cannot
      // hold the automation worker in a permanent "running" state.
      query_timeout: 20_000,
      statement_timeout: 20_000,
    };

    const PoolCtor = pg.Pool;
    this.pool = new PoolCtor(poolConfig);
    this.pool.on('error', (err) => {
      console.error('[NeonStore] Idle pool error:', sanitizeDiagnosticText(err.message));
    });
    this.executor = {
      query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const result = await this.pool!.query(sql, params);
        return {
          rows: result.rows as Row[],
          rowCount: result.rowCount,
        };
      },
      transaction: async <T>(fn: (executor: PostgresQueryExecutor) => Promise<T>) => {
        const client = await this.pool!.connect();
        try {
          await client.query('BEGIN');
          const txExecutor: PostgresQueryExecutor = {
            query: async <Row = Record<string, unknown>>(sql: string, params?: unknown[]) => {
              const result = await client.query(sql, params);
              return { rows: result.rows as Row[], rowCount: result.rowCount };
            },
          };
          const result = await fn(txExecutor);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      },
      end: () => this.pool!.end(),
    };
  }

  public getStorageStatus(): AutomationStorageStatus {
    return {
      backend: 'postgres_neon',
      isCloudRunDurable: true,
      label: 'Neon Postgres Free (Cloud Durable)',
      detail:
        'Shared durable Postgres persistence across AI Studio dashboard and GitHub Actions worker ($0 Free tier, TLS encrypted).',
    };
  }

  private async runWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (!isTransientPostgresError(err) || attempt >= this.maxRetries) {
          throw new Error(
            sanitizeDiagnosticText(err instanceof Error ? err.message : String(err))
          );
        }
        await sleep(this.retryBaseDelayMs * Math.pow(2, attempt - 1));
      }
    }
    throw lastErr;
  }

  public async verifyReadOnlyConnectivity(): Promise<ReadOnlyConnectivityResult> {
    const expectedTables = [...EXPECTED_NEON_TABLES];
    try {
      const selectRes = await this.runWithRetry(() =>
        this.executor.query<{ ok: number | string }>('SELECT 1 AS ok')
      );
      const okVal = selectRes.rows[0]?.ok;
      const select1Passed = Number(okVal) === 1;

      const tablesRes = await this.runWithRetry(() =>
        this.executor.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name ASC`
        )
      );

      const publicTables = new Set(
        tablesRes.rows
          .map((row) => (typeof row.table_name === 'string' ? row.table_name : ''))
          .filter(Boolean)
      );
      const presentTables = expectedTables.filter((t) => publicTables.has(t));
      const missingTables = expectedTables.filter((t) => !publicTables.has(t));
      const tablesStatus = missingTables.length === 0 ? 'PRESENT' : 'MISSING';

      return {
        connected: select1Passed,
        select1Passed,
        tablesStatus,
        expectedTables,
        presentTables,
        missingTables,
      };
    } catch (err) {
      return {
        connected: false,
        select1Passed: false,
        tablesStatus: 'UNCHECKED',
        expectedTables,
        presentTables: [],
        missingTables: expectedTables,
        error: sanitizeDiagnosticText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  public async ensureSchema(): Promise<void> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = this.runWithRetry(async () => {
        await this.executor.query(NEON_SCHEMA_SQL);
        await this.executor.query(
          `INSERT INTO automation_state (id, version, worker_status, control_signal, oauth_reconnect_required)
           VALUES ('default', 1, 'idle', 'none', FALSE)
           ON CONFLICT (id) DO NOTHING`
        );
        await this.executor.query(
          `INSERT INTO worker_locks (lock_name, holder_id, acquired_at_ms, expires_at_ms)
           VALUES ('daily_worker', '', 0, 0)
           ON CONFLICT (lock_name) DO NOTHING`
        );
      }).catch((err) => {
        this.schemaReadyPromise = null;
        throw err;
      });
    }
    await this.schemaReadyPromise;
  }

  public async loadState(): Promise<PersistedAutomationState> {
    await this.ensureSchema();
    const stateRes = await this.runWithRetry(() =>
      this.executor.query<{
        version: number;
        worker_status: string;
        control_signal: string;
        oauth_reconnect_required: boolean;
        last_scheduled_slot_key: string | null;
        active_run: AutomationRunReport | null;
        last_run_report: AutomationRunReport | null;
        updated_at: string | Date;
      }>(`SELECT * FROM automation_state WHERE id = 'default' LIMIT 1`)
    );

    const row = stateRes.rows[0];
    if (!row) {
      return createEmptyPersistedAutomationState();
    }

    const activeRun = row.active_run ?? null;
    const targetRunId = activeRun?.runId ?? row.last_run_report?.runId ?? null;

    let queue: AutomationQueueItem[] = [];
    if (targetRunId) {
      const qRes = await this.runWithRetry(() =>
        this.executor.query<{
          game_id: string;
          title: string;
          order_index: number;
          published_status: string;
          draft_status: string;
          visibility: string;
          status: AutomationQueueItem['status'];
          attempts: number;
          repair_attempted: boolean;
          repair_saved: boolean;
          retest_passed: boolean | null;
          sync_token_verified: boolean;
          publish_readiness_status: AutomationQueueItem['publishReadinessStatus'] | null;
          qa_report_json: AutomationQueueItem['qaReportSummary'] | null;
          last_error: string | null;
          started_at: string | Date | null;
          completed_at: string | Date | null;
        }>(
          `SELECT * FROM automation_queue_items WHERE run_id = $1 ORDER BY order_index ASC, game_id DESC`,
          [targetRunId]
        )
      );

      queue = qRes.rows.map((r) => ({
        gameId: r.game_id,
        title: r.title,
        orderIndex: r.order_index,
        publishedStatus: r.published_status,
        draftStatus: r.draft_status,
        visibility: r.visibility,
        status: r.status,
        attempts: r.attempts,
        repairAttempted: r.repair_attempted,
        repairSaved: r.repair_saved,
        retestPassed: r.retest_passed,
        syncTokenVerified: r.sync_token_verified,
        publishReadinessStatus: r.publish_readiness_status ?? undefined,
        qaReportSummary: r.qa_report_json ?? undefined,
        lastError: r.last_error ?? undefined,
        startedAt: r.started_at ? new Date(r.started_at).toISOString() : undefined,
        completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : undefined,
      }));
    }

    const auditRes = await this.runWithRetry(() =>
      this.executor.query<{
        id: string;
        timestamp: string | Date;
        run_id: string;
        game_id: string | null;
        game_title: string | null;
        action: string;
        status: string;
        detail: string;
        sync_token_game_id: string | null;
        repair_summary: string | null;
        retest_passed: boolean | null;
      }>(
        `SELECT * FROM automation_audit_history ORDER BY timestamp DESC, seq DESC LIMIT 200`
      )
    );

    const auditHistory: AutomationAuditEntry[] = auditRes.rows
      .slice()
      .reverse()
      .map((a) => ({
        id: a.id,
        timestamp: new Date(a.timestamp).toISOString(),
        runId: a.run_id,
        gameId: a.game_id ?? undefined,
        gameTitle: a.game_title ?? undefined,
        action: a.action,
        status: a.status,
        detail: a.detail,
        syncTokenGameId: a.sync_token_game_id ?? undefined,
        repairSummary: a.repair_summary ?? undefined,
        retestPassed: a.retest_passed ?? undefined,
      }));

    const readyToPublishQueue = await this.listReadyToPublishQueue();

    return {
      version: row.version ?? 1,
      workerStatus: (row.worker_status as AutomationWorkerStatus) ?? 'idle',
      controlSignal: (row.control_signal as WorkerControlSignal) ?? 'none',
      oauthReconnectRequired: Boolean(row.oauth_reconnect_required),
      lastScheduledSlotKey: row.last_scheduled_slot_key ?? null,
      activeRun,
      lastRunReport: row.last_run_report ?? null,
      queue,
      readyToPublishQueue,
      auditHistory,
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private async withTransaction<T>(fn: (executor: PostgresQueryExecutor) => Promise<T>): Promise<T> {
    if (this.executor.transaction) return this.executor.transaction(fn);
    await this.executor.query('BEGIN');
    try {
      const result = await fn(this.executor);
      await this.executor.query('COMMIT');
      return result;
    } catch (error) {
      await this.executor.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  public async saveState(state: PersistedAutomationState, expectedLockHolderId?: string | null): Promise<void> {
    await this.ensureSchema();
    const updatedAt = new Date().toISOString();
    const runRecord = state.activeRun ?? state.lastRunReport;

    await this.runWithRetry(async () => this.withTransaction(async (tx) => {
      const lockResult = await tx.query<{ holder_id: string; expires_at_ms: string | number }>(
        `SELECT holder_id, expires_at_ms FROM worker_locks WHERE lock_name = 'daily_worker' FOR UPDATE`
      );
      const lock = lockResult.rows[0];
      const lockIsLive = Boolean(lock && lock.holder_id && Number(lock.expires_at_ms) > Date.now());
      if (expectedLockHolderId) {
        if (!lockIsLive || lock?.holder_id !== expectedLockHolderId) {
          throw new Error('State save rejected: worker no longer owns the live durable lock.');
        }
      } else if (lockIsLive) {
        throw new Error('State save rejected: another worker owns the live durable lock.');
      }
      await tx.query(
        `INSERT INTO automation_state (
          id, version, worker_status, control_signal, oauth_reconnect_required,
          last_scheduled_slot_key, active_run, last_run_report, updated_at
        ) VALUES ('default', $1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
        ON CONFLICT (id) DO UPDATE SET
          version = EXCLUDED.version,
          worker_status = EXCLUDED.worker_status,
          control_signal = EXCLUDED.control_signal,
          oauth_reconnect_required = EXCLUDED.oauth_reconnect_required,
          last_scheduled_slot_key = EXCLUDED.last_scheduled_slot_key,
          active_run = EXCLUDED.active_run,
          last_run_report = EXCLUDED.last_run_report,
          updated_at = EXCLUDED.updated_at`,
        [
          state.version ?? 1,
          state.workerStatus,
          state.controlSignal ?? 'none',
          Boolean(state.oauthReconnectRequired),
          state.lastScheduledSlotKey,
          state.activeRun ? JSON.stringify(state.activeRun) : null,
          state.lastRunReport ? JSON.stringify(state.lastRunReport) : null,
          updatedAt,
        ]
      );

      if (runRecord) {
        await tx.query(
          `INSERT INTO automation_runs (
            run_id, trigger_source, slot_key, started_at, updated_at, completed_at,
            status, total_games_in_inventory, private_drafts_discovered, games_tested,
            games_passed, confirmed_failures, repairs_attempted, repairs_saved,
            retests_succeeded, needs_review_count, ready_to_publish_count,
            oauth_reconnect_required, summary, error_message
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
            $11, $12, $13, $14, $15, $16, $17, $18, $19, $20
          )
          ON CONFLICT (run_id) DO UPDATE SET
            updated_at = EXCLUDED.updated_at,
            completed_at = EXCLUDED.completed_at,
            status = EXCLUDED.status,
            total_games_in_inventory = EXCLUDED.total_games_in_inventory,
            private_drafts_discovered = EXCLUDED.private_drafts_discovered,
            games_tested = EXCLUDED.games_tested,
            games_passed = EXCLUDED.games_passed,
            confirmed_failures = EXCLUDED.confirmed_failures,
            repairs_attempted = EXCLUDED.repairs_attempted,
            repairs_saved = EXCLUDED.repairs_saved,
            retests_succeeded = EXCLUDED.retests_succeeded,
            needs_review_count = EXCLUDED.needs_review_count,
            ready_to_publish_count = EXCLUDED.ready_to_publish_count,
            oauth_reconnect_required = EXCLUDED.oauth_reconnect_required,
            summary = EXCLUDED.summary,
            error_message = EXCLUDED.error_message`,
          [
            runRecord.runId,
            runRecord.triggerSource,
            runRecord.slotKey,
            runRecord.startedAt,
            runRecord.updatedAt,
            runRecord.completedAt ?? null,
            runRecord.status,
            runRecord.totalGamesInInventory,
            runRecord.privateDraftsDiscovered,
            runRecord.gamesTested,
            runRecord.gamesPassed,
            runRecord.confirmedFailures,
            runRecord.repairsAttempted,
            runRecord.repairsSaved,
            runRecord.retestsSucceeded,
            runRecord.needsReviewCount,
            runRecord.readyToPublishCount ?? 0,
            runRecord.oauthReconnectRequired,
            sanitizeDiagnosticText(runRecord.summary),
            runRecord.errorMessage ? sanitizeDiagnosticText(runRecord.errorMessage) : null,
          ]
        );

        for (const item of state.queue) {
          await tx.query(
            `INSERT INTO automation_queue_items (
              run_id, game_id, order_index, title, published_status, draft_status,
              visibility, status, attempts, repair_attempted, repair_saved,
              retest_passed, sync_token_verified, publish_readiness_status,
              qa_report_json, last_error, started_at, completed_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6,
              $7, $8, $9, $10, $11,
              $12, $13, $14,
              $15::jsonb, $16, $17, $18
            )
            ON CONFLICT (run_id, game_id) DO UPDATE SET
              order_index = EXCLUDED.order_index,
              title = EXCLUDED.title,
              published_status = EXCLUDED.published_status,
              draft_status = EXCLUDED.draft_status,
              visibility = EXCLUDED.visibility,
              status = EXCLUDED.status,
              attempts = EXCLUDED.attempts,
              repair_attempted = EXCLUDED.repair_attempted,
              repair_saved = EXCLUDED.repair_saved,
              retest_passed = EXCLUDED.retest_passed,
              sync_token_verified = EXCLUDED.sync_token_verified,
              publish_readiness_status = EXCLUDED.publish_readiness_status,
              qa_report_json = COALESCE(EXCLUDED.qa_report_json, automation_queue_items.qa_report_json),
              last_error = EXCLUDED.last_error,
              started_at = EXCLUDED.started_at,
              completed_at = EXCLUDED.completed_at`,
            [
              runRecord.runId,
              item.gameId,
              item.orderIndex,
              item.title,
              item.publishedStatus,
              item.draftStatus,
              item.visibility,
              item.status,
              item.attempts,
              item.repairAttempted,
              item.repairSaved,
              item.retestPassed,
              item.syncTokenVerified,
              item.publishReadinessStatus ?? null,
              item.qaReportSummary ? JSON.stringify(item.qaReportSummary) : null,
              item.lastError ? sanitizeDiagnosticText(item.lastError) : null,
              item.startedAt ?? null,
              item.completedAt ?? null,
            ]
          );
        }
      }

      const recentAudit = state.auditHistory.slice(-100);
      for (const entry of recentAudit) {
        await tx.query(
          `INSERT INTO automation_audit_history (
            id, timestamp, run_id, game_id, game_title, action,
            status, detail, sync_token_game_id, repair_summary, retest_passed
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (id) DO NOTHING`,
          [
            entry.id,
            entry.timestamp,
            entry.runId,
            entry.gameId ?? null,
            entry.gameTitle ?? null,
            entry.action,
            entry.status,
            sanitizeDiagnosticText(entry.detail),
            entry.syncTokenGameId ?? null,
            entry.repairSummary ? sanitizeDiagnosticText(entry.repairSummary) : null,
            entry.retestPassed ?? null,
          ]
        );
      }

      // Prune old audit history beyond latest 500 rows cleanly to keep storage minimal
      await tx.query(
        `DELETE FROM automation_audit_history
         WHERE id NOT IN (
           SELECT id FROM automation_audit_history ORDER BY timestamp DESC, seq DESC LIMIT 500
         )`
      );
    }));
  }
  public async setControlSignal(signal: WorkerControlSignal): Promise<void> {
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(
        `UPDATE automation_state
         SET control_signal = $1, updated_at = NOW()
         WHERE id = 'default'`,
        [signal]
      )
    );
  }

  public async getControlSignal(): Promise<WorkerControlSignal> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{ control_signal: string }>(
        `SELECT control_signal FROM automation_state WHERE id = 'default' LIMIT 1`
      )
    );
    const sig = res.rows[0]?.control_signal;
    if (sig === 'pause' || sig === 'stop') return sig;
    return 'none';
  }

  public async upsertReadyToPublishItem(item: ReadyToPublishItem): Promise<void> {
    if (item.verifiedVisibility !== 'private_draft' || item.passedAllQaChecks !== true) {
      throw new Error(
        `Safety violation: refusing to mark "${item.gameId}" READY_TO_PUBLISH without verified private_draft visibility and full QA pass.`
      );
    }
    if (item.finalQaStatus !== 'PASS' && item.finalQaStatus !== 'REPAIRED_RETEST_PASSED') {
      throw new Error(
        `Safety violation: invalid finalQaStatus "${item.finalQaStatus}" for READY_TO_PUBLISH queue.`
      );
    }
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(
        `INSERT INTO ready_to_publish_queue (
          game_id, run_id, order_index, title, slug, verified_visibility,
          final_qa_status, passed_all_qa_checks, repaired, repair_summary,
          verified_at, publish_state, qa_report_json, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13::jsonb, NOW()
        )
        ON CONFLICT (game_id) DO UPDATE SET
          run_id = EXCLUDED.run_id,
          order_index = EXCLUDED.order_index,
          title = EXCLUDED.title,
          slug = EXCLUDED.slug,
          verified_visibility = EXCLUDED.verified_visibility,
          final_qa_status = EXCLUDED.final_qa_status,
          passed_all_qa_checks = EXCLUDED.passed_all_qa_checks,
          repaired = EXCLUDED.repaired,
          repair_summary = EXCLUDED.repair_summary,
          verified_at = EXCLUDED.verified_at,
          publish_state = EXCLUDED.publish_state,
          qa_report_json = COALESCE(EXCLUDED.qa_report_json, ready_to_publish_queue.qa_report_json),
          updated_at = NOW()`,
        [
          item.gameId,
          item.runId,
          item.orderIndex,
          item.title,
          item.slug ?? null,
          item.verifiedVisibility,
          item.finalQaStatus,
          true,
          Boolean(item.repaired),
          item.repairSummary ? sanitizeDiagnosticText(item.repairSummary) : null,
          item.verifiedAt,
          item.publishState,
          item.qaReportSummary ? JSON.stringify(item.qaReportSummary) : null,
        ]
      )
    );
  }

  public async holdFromReadyToPublish(gameId: string, _reason: string): Promise<void> {
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(
        `UPDATE ready_to_publish_queue
         SET publish_state = 'held_needs_review', updated_at = NOW()
         WHERE game_id = $1`,
        [gameId]
      )
    );
  }

  public async listReadyToPublishQueue(): Promise<ReadyToPublishItem[]> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{
        game_id: string;
        run_id: string;
        order_index: number;
        title: string;
        slug: string | null;
        verified_visibility: 'private_draft';
        final_qa_status: 'PASS' | 'REPAIRED_RETEST_PASSED';
        passed_all_qa_checks: true;
        repaired: boolean;
        repair_summary: string | null;
        verified_at: string | Date;
        publish_state: ReadyToPublishItem['publishState'];
        qa_report_json: ReadyToPublishItem['qaReportSummary'] | null;
      }>(
        `SELECT * FROM ready_to_publish_queue
         WHERE publish_state = 'ready_to_publish'
         ORDER BY order_index ASC, verified_at DESC`
      )
    );

    return res.rows.map((r) => ({
      gameId: r.game_id,
      runId: r.run_id,
      orderIndex: r.order_index,
      title: r.title,
      slug: r.slug ?? undefined,
      verifiedVisibility: r.verified_visibility,
      finalQaStatus: r.final_qa_status,
      passedAllQaChecks: true,
      repaired: Boolean(r.repaired),
      repairSummary: r.repair_summary ?? undefined,
      verifiedAt: new Date(r.verified_at).toISOString(),
      publishState: r.publish_state,
      qaReportSummary: r.qa_report_json ?? undefined,
    }));
  }

  public async acquireLock(holderId: string, ttlMs: number): Promise<boolean> {
    await this.ensureSchema();
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const res = await this.runWithRetry(() =>
      this.executor.query<{ holder_id: string }>(
        `INSERT INTO worker_locks (lock_name, holder_id, acquired_at_ms, expires_at_ms)
         VALUES ('daily_worker', $1, $2, $3)
         ON CONFLICT (lock_name) DO UPDATE SET
           holder_id = EXCLUDED.holder_id,
           acquired_at_ms = EXCLUDED.acquired_at_ms,
           expires_at_ms = EXCLUDED.expires_at_ms
         WHERE worker_locks.expires_at_ms <= $2 OR worker_locks.holder_id = $1
         RETURNING holder_id`,
        [holderId, now, expiresAt]
      )
    );
    return (res.rowCount ?? res.rows.length) > 0 && res.rows[0]?.holder_id === holderId;
  }

  public async renewLock(holderId: string, ttlMs: number): Promise<boolean> {
    await this.ensureSchema();
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const res = await this.runWithRetry(() =>
      this.executor.query<{ holder_id: string }>(
        `UPDATE worker_locks
         SET expires_at_ms = $2
         WHERE lock_name = 'daily_worker' AND holder_id = $1 AND expires_at_ms > $3
         RETURNING holder_id`,
        [holderId, expiresAt, now]
      )
    );
    return (res.rowCount ?? res.rows.length) > 0;
  }

  public async releaseLock(holderId: string): Promise<void> {
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(
        `UPDATE worker_locks
         SET holder_id = '', acquired_at_ms = 0, expires_at_ms = 0
         WHERE lock_name = 'daily_worker' AND holder_id = $1`,
        [holderId]
      )
    ).catch(() => undefined);
  }

  public async getLockHolder(): Promise<string | null> {
    await this.ensureSchema();
    const now = Date.now();
    const res = await this.runWithRetry(() =>
      this.executor.query<{ holder_id: string; expires_at_ms: string | number }>(
        `SELECT holder_id, expires_at_ms FROM worker_locks WHERE lock_name = 'daily_worker' LIMIT 1`
      )
    );
    const row = res.rows[0];
    if (!row || !row.holder_id || Number(row.expires_at_ms) <= now) {
      return null;
    }
    return row.holder_id;
  }

  public async saveEncryptedOAuthCredentials(snapshot: OAuthCredentialSnapshot): Promise<void> {
    await this.ensureSchema();
    const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret, {
      strictKeyRequired: true,
    });
    await this.runWithRetry(() =>
      this.executor.query(
        `INSERT INTO oauth_credentials (id, alg, iv, tag, ciphertext, updated_at)
         VALUES ('astrocade_default', $1, $2, $3, $4, NOW())
         ON CONFLICT (id) DO UPDATE SET
           alg = EXCLUDED.alg,
           iv = EXCLUDED.iv,
           tag = EXCLUDED.tag,
           ciphertext = EXCLUDED.ciphertext,
           updated_at = NOW()`,
        [envelope.alg, envelope.iv, envelope.tag, envelope.ciphertext]
      )
    );
  }

  /**
   * Read-only migration source. Unlike the normal startup path, this deliberately
   * does not call ensureSchema() or issue any DDL before reading the existing row.
   */
  public async loadEncryptedOAuthCredentialsReadOnly(): Promise<OAuthCredentialSnapshot | null> {
    const res = await this.runWithRetry(() =>
      this.executor.query<{
        alg: string;
        iv: string;
        tag: string;
        ciphertext: string;
      }>(
        `SELECT alg, iv, tag, ciphertext FROM oauth_credentials WHERE id = 'astrocade_default' LIMIT 1`
      )
    );
    const row = res.rows[0];
    if (!row) return null;
    return decryptCredentialSnapshot(row, this.encryptionSecret, {
      strictKeyRequired: true,
    });
  }

  public async loadEncryptedOAuthCredentials(): Promise<OAuthCredentialSnapshot | null> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{
        alg: string;
        iv: string;
        tag: string;
        ciphertext: string;
      }>(
        `SELECT alg, iv, tag, ciphertext FROM oauth_credentials WHERE id = 'astrocade_default' LIMIT 1`
      )
    );
    const row = res.rows[0];
    if (!row) return null;
    return decryptCredentialSnapshot(row, this.encryptionSecret, {
      strictKeyRequired: true,
    });
  }

  /**
   * Strictly read-only source access for one-time migration. Unlike the normal
   * store methods, this deliberately does not call ensureSchema(), because
   * ensureSchema() executes DDL and INSERT statements. It issues only SELECT.
   */
  public async loadEncryptedOAuthCredentialsReadOnly(): Promise<OAuthCredentialSnapshot | null> {
    const res = await this.runWithRetry(() =>
      this.executor.query<{
        alg: string;
        iv: string;
        tag: string;
        ciphertext: string;
      }>(
        `SELECT alg, iv, tag, ciphertext FROM oauth_credentials WHERE id = 'astrocade_default' LIMIT 1`
      )
    );
    const row = res.rows[0];
    if (!row) return null;
    return decryptCredentialSnapshot(row, this.encryptionSecret, {
      strictKeyRequired: true,
    });
  }

  public async clearEncryptedOAuthCredentials(): Promise<void> {
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(`DELETE FROM oauth_credentials WHERE id = 'astrocade_default'`)
    ).catch(() => undefined);
  }

  public async saveRepairAuditRecord(record: {
    reportId: string;
    gameId: string;
    gameTitle: string;
    visibility: string;
    qaStatus: string;
    status: string;
    eligibilityPassed: boolean;
    rejectionReason?: string;
    updatedAt: string;
  }): Promise<void> {
    await this.ensureSchema();
    await this.runWithRetry(() =>
      this.executor.query(
        `INSERT INTO repair_audit_records (
          report_id, game_id, game_title, visibility, qa_status, status,
          eligibility_passed, rejection_reason, payload_json, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
        ON CONFLICT (report_id) DO UPDATE SET
          status = EXCLUDED.status,
          eligibility_passed = EXCLUDED.eligibility_passed,
          rejection_reason = EXCLUDED.rejection_reason,
          payload_json = EXCLUDED.payload_json,
          updated_at = EXCLUDED.updated_at`,
        [
          record.reportId,
          record.gameId,
          record.gameTitle,
          record.visibility,
          record.qaStatus,
          record.status,
          record.eligibilityPassed,
          record.rejectionReason ?? null,
          JSON.stringify(record),
          record.updatedAt,
        ]
      )
    );
  }

  public async loadRepairAuditRecords(): Promise<Array<Record<string, unknown>>> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{ payload_json: Record<string, unknown> }>(
        `SELECT payload_json FROM repair_audit_records ORDER BY updated_at DESC LIMIT 200`
      )
    );
    return res.rows.map((r) => r.payload_json);
  }

  public async saveDirectInventoryQaReports(reports: Record<string, unknown>): Promise<void> {
    await this.ensureSchema();
    const entries = Object.entries(reports);
    const batchSize = 50;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const batch = Object.fromEntries(entries.slice(offset, offset + batchSize));
      const serialized = JSON.stringify(batch);
      if (Buffer.byteLength(serialized, 'utf8') > 10 * 1024 * 1024) {
        throw new Error('A Direct Inventory report batch exceeds the 10 MB Neon persistence limit.');
      }
      await this.runWithRetry(() =>
        this.executor.query(
          `INSERT INTO direct_inventory_qa_reports (game_id, report_json, updated_at)
           SELECT game_id, report_json, NOW()
           FROM jsonb_each($1::jsonb) AS report(game_id, report_json)
           ON CONFLICT (game_id) DO UPDATE SET
             report_json = EXCLUDED.report_json,
             updated_at = NOW()`,
          [serialized]
        )
      );
    }
  }

  public async loadDirectInventoryQaReports(): Promise<Record<string, unknown>> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{ game_id: string; report_json: Record<string, unknown> }>(
        `SELECT game_id, report_json FROM direct_inventory_qa_reports ORDER BY updated_at DESC`
      )
    );
    return Object.fromEntries(res.rows
      .filter((row) => typeof row.game_id === 'string' && row.report_json && typeof row.report_json === 'object')
      .map((row) => [row.game_id, row.report_json]));
  }

  public async listChatConversations(limit = 50): Promise<AiBrainChatConversation[]> {
    await this.ensureSchema();
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const res = await this.runWithRetry(() =>
      this.executor.query<{
        id: string;
        title: string;
        created_at: string | Date;
        updated_at: string | Date;
        message_count: string | number;
        last_message_preview: string | null;
      }>(
        `SELECT
           c.id,
           c.title,
           c.created_at,
           c.updated_at,
           COUNT(m.id)::int AS message_count,
           (
             SELECT m2.content
             FROM ai_brain_chat_messages m2
             WHERE m2.conversation_id = c.id
             ORDER BY m2.seq DESC
             LIMIT 1
           ) AS last_message_preview
         FROM ai_brain_chat_conversations c
         LEFT JOIN ai_brain_chat_messages m ON m.conversation_id = c.id
         GROUP BY c.id, c.title, c.created_at, c.updated_at
         ORDER BY c.updated_at DESC
         LIMIT $1`,
        [boundedLimit]
      )
    );

    return res.rows.map((row) => ({
      id: row.id,
      title: row.title,
      messageCount: Number(row.message_count) || 0,
      lastMessagePreview: row.last_message_preview ? row.last_message_preview.slice(0, 140) : null,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
  }

  public async createChatConversation(params: {
    id: string;
    title: string;
  }): Promise<AiBrainChatConversation> {
    await this.ensureSchema();
    const safeTitle = sanitizeDiagnosticText(params.title).slice(0, 120) || 'New QA Chat';
    const now = new Date().toISOString();
    await this.runWithRetry(() =>
      this.executor.query(
        `INSERT INTO ai_brain_chat_conversations (id, title, created_at, updated_at)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (id) DO NOTHING`,
        [params.id, safeTitle, now]
      )
    );
    const detail = await this.getChatConversation(params.id);
    return (
      detail ?? {
        id: params.id,
        title: safeTitle,
        messageCount: 0,
        lastMessagePreview: null,
        createdAt: now,
        updatedAt: now,
      }
    );
  }

  public async getChatConversation(
    conversationId: string
  ): Promise<AiBrainChatConversationDetail | null> {
    await this.ensureSchema();
    const convRes = await this.runWithRetry(() =>
      this.executor.query<{
        id: string;
        title: string;
        created_at: string | Date;
        updated_at: string | Date;
      }>(
        `SELECT id, title, created_at, updated_at
         FROM ai_brain_chat_conversations
         WHERE id = $1
         LIMIT 1`,
        [conversationId]
      )
    );
    const conv = convRes.rows[0];
    if (!conv) return null;

    const msgRes = await this.runWithRetry(() =>
      this.executor.query<{
        id: string;
        conversation_id: string;
        role: 'user' | 'assistant';
        content: string;
        model_used: string | null;
        used_fallback: boolean;
        created_at: string | Date;
      }>(
        `SELECT id, conversation_id, role, content, model_used, used_fallback, created_at
         FROM ai_brain_chat_messages
         WHERE conversation_id = $1
         ORDER BY seq ASC
         LIMIT 200`,
        [conversationId]
      )
    );

    const messages: AiBrainChatMessage[] = msgRes.rows.map((m) => ({
      id: m.id,
      conversationId: m.conversation_id,
      role: m.role,
      content: m.content,
      modelUsed: m.model_used ?? null,
      usedFallback: Boolean(m.used_fallback),
      createdAt: new Date(m.created_at).toISOString(),
    }));

    const lastMsg = messages[messages.length - 1];
    return {
      id: conv.id,
      title: conv.title,
      messageCount: messages.length,
      lastMessagePreview: lastMsg ? lastMsg.content.slice(0, 140) : null,
      createdAt: new Date(conv.created_at).toISOString(),
      updatedAt: new Date(conv.updated_at).toISOString(),
      messages,
    };
  }

  public async appendChatMessages(params: {
    conversationId: string;
    title?: string;
    messages: AiBrainChatMessage[];
  }): Promise<AiBrainChatConversationDetail> {
    await this.ensureSchema();
    const now = new Date().toISOString();
    const safeTitle = params.title
      ? sanitizeDiagnosticText(params.title).slice(0, 120)
      : 'New QA Chat';

    await this.runWithRetry(async () => {
      await this.executor.query(
        `INSERT INTO ai_brain_chat_conversations (id, title, created_at, updated_at)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (id) DO UPDATE SET
           title = CASE
             WHEN ai_brain_chat_conversations.title = 'New QA Chat' AND EXCLUDED.title <> 'New QA Chat'
               THEN EXCLUDED.title
             ELSE ai_brain_chat_conversations.title
           END,
           updated_at = EXCLUDED.updated_at`,
        [params.conversationId, safeTitle, now]
      );

      for (const msg of params.messages) {
        await this.executor.query(
          `INSERT INTO ai_brain_chat_messages (
             id, conversation_id, role, content, model_used, used_fallback, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [
            msg.id,
            params.conversationId,
            msg.role,
            sanitizeDiagnosticText(msg.content),
            msg.modelUsed ?? null,
            Boolean(msg.usedFallback),
            msg.createdAt,
          ]
        );
      }
    });

    const detail = await this.getChatConversation(params.conversationId);
    if (!detail) {
      throw new Error('Failed to load AI Brain chat conversation after saving.');
    }
    return detail;
  }

  public async clearChatConversation(
    conversationId: string
  ): Promise<AiBrainChatConversationDetail | null> {
    await this.ensureSchema();
    const existing = await this.getChatConversation(conversationId);
    if (!existing) return null;

    const now = new Date().toISOString();
    await this.runWithRetry(async () => {
      await this.executor.query(
        `DELETE FROM ai_brain_chat_messages WHERE conversation_id = $1`,
        [conversationId]
      );
      await this.executor.query(
        `UPDATE ai_brain_chat_conversations
         SET title = 'New QA Chat', updated_at = $2
         WHERE id = $1`,
        [conversationId, now]
      );
    });

    return {
      ...existing,
      title: 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      updatedAt: now,
      messages: [],
    };
  }

  public async deleteChatConversation(conversationId: string): Promise<boolean> {
    await this.ensureSchema();
    const res = await this.runWithRetry(() =>
      this.executor.query<{ id: string }>(
        `DELETE FROM ai_brain_chat_conversations WHERE id = $1 RETURNING id`,
        [conversationId]
      )
    );
    return (res.rowCount ?? res.rows.length) > 0;
  }

  public async close(): Promise<void> {
    if (this.executor.end) {
      await this.executor.end();
    }
  }
}

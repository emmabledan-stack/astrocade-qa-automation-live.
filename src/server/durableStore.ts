import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AiBrainChatConversation,
  AiBrainChatConversationDetail,
  AiBrainChatMessage,
  AutomationStorageStatus,
  ReadyToPublishItem,
} from '../types/astrocade.ts';
import { isConfiguredDatabaseUrl, NeonPostgresDurableStore } from './neonStore.ts';
import {
  createEmptyPersistedAutomationState,
  decryptCredentialSnapshot,
  deriveEncryptionKey,
  encryptCredentialSnapshot,
  isConfiguredEncryptionSecret,
  type DurableAutomationStore,
  type DurableLockRecord,
  type EncryptedCredentialEnvelope,
  type OAuthCredentialSnapshot,
  type PersistedAutomationState,
  type WorkerControlSignal,
} from './storeShared.ts';

function sameOAuthCredentialSnapshot(
  left: OAuthCredentialSnapshot | null,
  right: OAuthCredentialSnapshot | null,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export {
  createEmptyPersistedAutomationState,
  decryptCredentialSnapshot,
  deriveEncryptionKey,
  encryptCredentialSnapshot,
  isConfiguredEncryptionSecret,
  type DurableAutomationStore,
  type DurableLockRecord,
  type EncryptedCredentialEnvelope,
  type OAuthCredentialSnapshot,
  type PersistedAutomationState,
  type WorkerControlSignal,
};

export class LocalAtomicDurableStore implements DurableAutomationStore {
  private readonly dir: string;
  private readonly statePath: string;
  private readonly lockPath: string;
  private readonly oauthPath: string;
  private readonly signalPath: string;
  private readonly readyQueuePath: string;
  private readonly chatHistoryPath: string;
  private readonly encryptionSecret?: string;
  private readonly isTestDir: boolean;

  constructor(options?: { dir?: string; encryptionSecret?: string; isTestDir?: boolean }) {
    this.dir = options?.dir ?? path.resolve(process.cwd(), '.qa-data', 'automation');
    this.statePath = path.join(this.dir, 'state.json');
    this.lockPath = path.join(this.dir, 'worker-lock.json');
    this.oauthPath = path.join(this.dir, 'oauth-credentials.enc.json');
    this.signalPath = path.join(this.dir, 'control-signal.json');
    this.readyQueuePath = path.join(this.dir, 'ready-to-publish.json');
    this.chatHistoryPath = path.join(this.dir, 'chat-history.json');
    this.encryptionSecret = options?.encryptionSecret;
    this.isTestDir = Boolean(options?.isTestDir);
  }

  public getStorageStatus(): AutomationStorageStatus {
    const onCloudRun = Boolean(process.env.K_SERVICE);
    return {
      backend: 'local_ephemeral_dev_only',
      isCloudRunDurable: false,
      label: onCloudRun
        ? 'Local Ephemeral Disk (Firestore Not Ready)'
        : 'Local Atomic File Store (Dev Only)',
      detail: this.isTestDir
        ? 'Isolated local atomic storage for verification.'
        : 'Atomic local persistence in .qa-data/automation/. Not durable across Cloud Run instance restarts or scaling; shared automation state requires the configured Firestore durable store.',
    };
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // OAuth snapshots and automation state must not be readable by other local users.
    if (process.platform !== 'win32') fs.chmodSync(this.dir, 0o700);
  }

  private writeAtomic(filePath: string, payload: unknown): void {
    this.ensureDir();
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  }

  private readReadyQueueFile(): ReadyToPublishItem[] {
    try {
      if (!fs.existsSync(this.readyQueuePath)) return [];
      const raw = fs.readFileSync(this.readyQueuePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ReadyToPublishItem[]) : [];
    } catch {
      return [];
    }
  }

  public async loadState(): Promise<PersistedAutomationState> {
    try {
      this.ensureDir();
      const controlSignal = await this.getControlSignal();
      const readyToPublishQueue = this.readReadyQueueFile();
      if (!fs.existsSync(this.statePath)) {
        const empty = createEmptyPersistedAutomationState();
        empty.controlSignal = controlSignal;
        empty.readyToPublishQueue = readyToPublishQueue;
        return empty;
      }
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedAutomationState>;
      const fallback = createEmptyPersistedAutomationState();
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 1,
        workerStatus: parsed.workerStatus ?? fallback.workerStatus,
        controlSignal,
        oauthReconnectRequired: Boolean(parsed.oauthReconnectRequired),
        lastScheduledSlotKey: parsed.lastScheduledSlotKey ?? null,
        activeRun: parsed.activeRun ?? null,
        lastRunReport: parsed.lastRunReport ?? null,
        queue: Array.isArray(parsed.queue) ? parsed.queue : [],
        readyToPublishQueue,
        auditHistory: Array.isArray(parsed.auditHistory) ? parsed.auditHistory : [],
        updatedAt: parsed.updatedAt ?? fallback.updatedAt,
      };
    } catch {
      return createEmptyPersistedAutomationState();
    }
  }

  public async saveState(
    state: PersistedAutomationState,
    expectedLockHolderId?: string | null
  ): Promise<void> {
    const lock = this.readLock();
    const lockIsLive = Boolean(lock && lock.expiresAtMs > Date.now());
    if (expectedLockHolderId) {
      if (!lockIsLive || lock?.holderId !== expectedLockHolderId) {
        throw new Error('State save rejected: caller no longer owns the live durable lock.');
      }
    } else if (lockIsLive) {
      throw new Error('State save rejected: another worker owns the live durable lock.');
    }
    const next: PersistedAutomationState = {
      ...state,
      // Keep audit history bounded to latest 500 entries cleanly
      auditHistory: state.auditHistory.slice(-500),
      updatedAt: new Date().toISOString(),
    };
    this.writeAtomic(this.statePath, next);
  }

  public async setControlSignal(signal: WorkerControlSignal): Promise<void> {
    this.writeAtomic(this.signalPath, { signal, updatedAt: new Date().toISOString() });
  }

  public async getControlSignal(): Promise<WorkerControlSignal> {
    try {
      if (!fs.existsSync(this.signalPath)) return 'none';
      const raw = fs.readFileSync(this.signalPath, 'utf8');
      const parsed = JSON.parse(raw) as { signal?: string };
      if (parsed.signal === 'pause' || parsed.signal === 'stop') return parsed.signal;
      return 'none';
    } catch {
      return 'none';
    }
  }

  public async upsertReadyToPublishItem(item: ReadyToPublishItem): Promise<void> {
    if (item.verifiedVisibility !== 'private_draft' || item.passedAllQaChecks !== true) {
      throw new Error(
        `Safety violation: refusing to mark "${item.gameId}" READY_TO_PUBLISH without verified private_draft visibility and full QA pass.`
      );
    }
    const current = this.readReadyQueueFile().filter((r) => r.gameId !== item.gameId);
    current.push(item);
    current.sort((a, b) => a.orderIndex - b.orderIndex);
    this.writeAtomic(this.readyQueuePath, current);
  }

  public async holdFromReadyToPublish(gameId: string, _reason: string): Promise<void> {
    const current = this.readReadyQueueFile().map((r) =>
      r.gameId === gameId ? { ...r, publishState: 'held_needs_review' as const } : r
    );
    this.writeAtomic(this.readyQueuePath, current);
  }

  public async listReadyToPublishQueue(): Promise<ReadyToPublishItem[]> {
    return this.readReadyQueueFile().filter(
      (r) => r.publishState === 'ready_to_publish'
    );
  }

  private readLock(): DurableLockRecord | null {
    try {
      if (!fs.existsSync(this.lockPath)) return null;
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DurableLockRecord>;
      if (
        typeof parsed.holderId === 'string' &&
        typeof parsed.expiresAtMs === 'number'
      ) {
        return {
          holderId: parsed.holderId,
          acquiredAtMs: parsed.acquiredAtMs ?? Date.now(),
          expiresAtMs: parsed.expiresAtMs,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  public async acquireLock(holderId: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    const existing = this.readLock();
    if (existing && existing.expiresAtMs > now && existing.holderId !== holderId) {
      return false;
    }
    this.writeAtomic(this.lockPath, {
      holderId,
      acquiredAtMs: now,
      expiresAtMs: now + ttlMs,
    } satisfies DurableLockRecord);
    return true;
  }

  public async renewLock(holderId: string, ttlMs: number): Promise<boolean> {
    const existing = this.readLock();
    if (!existing || existing.holderId !== holderId) {
      return false;
    }
    const now = Date.now();
    this.writeAtomic(this.lockPath, {
      holderId,
      acquiredAtMs: existing.acquiredAtMs,
      expiresAtMs: now + ttlMs,
    } satisfies DurableLockRecord);
    return true;
  }

  public async releaseLock(holderId: string): Promise<void> {
    const existing = this.readLock();
    if (!existing || existing.holderId === holderId) {
      try {
        if (fs.existsSync(this.lockPath)) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  public async getLockHolder(): Promise<string | null> {
    const existing = this.readLock();
    if (!existing || existing.expiresAtMs <= Date.now()) {
      return null;
    }
    return existing.holderId;
  }

  private readOAuthCredentialSnapshotForCompare(): OAuthCredentialSnapshot | null {
    if (!fs.existsSync(this.oauthPath)) return null;
    try {
      const raw = fs.readFileSync(this.oauthPath, 'utf8');
      const envelope = JSON.parse(raw) as EncryptedCredentialEnvelope;
      const snapshot = decryptCredentialSnapshot(envelope, this.encryptionSecret);
      if (!snapshot) throw new Error('Encrypted payload could not be decrypted.');
      return snapshot;
    } catch {
      throw new Error('Existing local encrypted OAuth snapshot is unreadable; refusing conditional credential mutation.');
    }
  }

  public async saveEncryptedOAuthCredentials(snapshot: OAuthCredentialSnapshot): Promise<void> {
    const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret);
    this.writeAtomic(this.oauthPath, envelope);
  }

  public async saveEncryptedOAuthCredentialsIfUnchanged(
    snapshot: OAuthCredentialSnapshot,
    expectedSnapshot: OAuthCredentialSnapshot | null,
  ): Promise<void> {
    // This read/compare/write is synchronous within the single preview process;
    // no event-loop yield can occur between validation and atomic rename.
    const currentSnapshot = this.readOAuthCredentialSnapshotForCompare();
    if (!sameOAuthCredentialSnapshot(currentSnapshot, expectedSnapshot)) {
      throw new Error('Local encrypted OAuth snapshot changed before conditional save; refusing stale credential overwrite.');
    }
    const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret);
    this.writeAtomic(this.oauthPath, envelope);
  }

  public async clearEncryptedOAuthCredentialsIfUnchanged(
    expectedSnapshot: OAuthCredentialSnapshot,
  ): Promise<void> {
    const currentSnapshot = this.readOAuthCredentialSnapshotForCompare();
    if (!sameOAuthCredentialSnapshot(currentSnapshot, expectedSnapshot)) {
      throw new Error('Local encrypted OAuth snapshot changed before conditional clear; refusing stale credential deletion.');
    }
    if (fs.existsSync(this.oauthPath)) fs.unlinkSync(this.oauthPath);
  }

  public async loadEncryptedOAuthCredentials(): Promise<OAuthCredentialSnapshot | null> {
    try {
      if (!fs.existsSync(this.oauthPath)) return null;
      const raw = fs.readFileSync(this.oauthPath, 'utf8');
      const envelope = JSON.parse(raw) as {
        alg: string;
        iv: string;
        tag: string;
        ciphertext: string;
      };
      return decryptCredentialSnapshot(envelope, this.encryptionSecret);
    } catch {
      return null;
    }
  }

  public async clearEncryptedOAuthCredentials(): Promise<void> {
    const current = await this.loadEncryptedOAuthCredentials();
    if (current) await this.clearEncryptedOAuthCredentialsIfUnchanged(current);
  }

  private readChatMap(): Record<string, AiBrainChatConversationDetail> {
    try {
      if (!fs.existsSync(this.chatHistoryPath)) return {};
      const raw = fs.readFileSync(this.chatHistoryPath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object'
        ? (parsed as Record<string, AiBrainChatConversationDetail>)
        : {};
    } catch {
      return {};
    }
  }

  public async listChatConversations(limit = 50): Promise<AiBrainChatConversation[]> {
    const map = this.readChatMap();
    return Object.values(map)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, Math.max(1, Math.min(100, limit)))
      .map(({ messages: _messages, ...summary }) => summary);
  }

  public async createChatConversation(params: {
    id: string;
    title: string;
  }): Promise<AiBrainChatConversation> {
    const map = this.readChatMap();
    if (!map[params.id]) {
      const now = new Date().toISOString();
      map[params.id] = {
        id: params.id,
        title: params.title.slice(0, 120) || 'New QA Chat',
        messageCount: 0,
        lastMessagePreview: null,
        createdAt: now,
        updatedAt: now,
        messages: [],
      };
      this.writeAtomic(this.chatHistoryPath, map);
    }
    const { messages: _messages, ...summary } = map[params.id];
    return summary;
  }

  public async getChatConversation(
    conversationId: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const map = this.readChatMap();
    const conv = map[conversationId];
    if (!conv) return null;
    return {
      ...conv,
      messages: [...conv.messages],
    };
  }

  public async appendChatMessages(params: {
    conversationId: string;
    title?: string;
    messages: AiBrainChatMessage[];
  }): Promise<AiBrainChatConversationDetail> {
    const map = this.readChatMap();
    const now = new Date().toISOString();
    const existing = map[params.conversationId] ?? {
      id: params.conversationId,
      title: params.title?.slice(0, 120) || 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    const nextTitle =
      existing.title === 'New QA Chat' && params.title && params.title !== 'New QA Chat'
        ? params.title.slice(0, 120)
        : existing.title;
    const existingIds = new Set(existing.messages.map((m) => m.id));
    const mergedMessages = [
      ...existing.messages,
      ...params.messages.filter((m) => !existingIds.has(m.id)),
    ].slice(-200);
    const last = mergedMessages[mergedMessages.length - 1];
    const updated: AiBrainChatConversationDetail = {
      ...existing,
      title: nextTitle,
      messageCount: mergedMessages.length,
      lastMessagePreview: last ? last.content.slice(0, 140) : null,
      updatedAt: now,
      messages: mergedMessages,
    };
    map[params.conversationId] = updated;
    this.writeAtomic(this.chatHistoryPath, map);
    return {
      ...updated,
      messages: [...updated.messages],
    };
  }

  public async clearChatConversation(
    conversationId: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const map = this.readChatMap();
    const existing = map[conversationId];
    if (!existing) return null;
    const now = new Date().toISOString();
    const cleared: AiBrainChatConversationDetail = {
      ...existing,
      title: 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      updatedAt: now,
      messages: [],
    };
    map[conversationId] = cleared;
    this.writeAtomic(this.chatHistoryPath, map);
    return { ...cleared, messages: [] };
  }

  public async deleteChatConversation(conversationId: string): Promise<boolean> {
    const map = this.readChatMap();
    if (!map[conversationId]) return false;
    delete map[conversationId];
    this.writeAtomic(this.chatHistoryPath, map);
    return true;
  }
}

/**
 * Google Cloud Firestore v1 REST Durable Store.
 * Activates only when FIREBASE_PROJECT_ID is configured AND GCE/Cloud Run Metadata
 * Server access tokens are available. Keeps state, locks, and encrypted OAuth credentials
 * persistent across Cloud Run scale-to-zero and container restarts.
 */
export class FirestoreDurableStore implements DurableAutomationStore {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly encryptionSecret?: string;
  private readonly oauthMirrorOwnerUid: string;
  private readonly reportCache = new Map<string, string>();
  private cachedToken: { token: string; expiresAtMs: number } | null = null;

  constructor(options: {
    projectId: string;
    databaseId?: string;
    encryptionSecret?: string;
    oauthMirrorOwnerUid?: string;
  }) {
    this.projectId = options.projectId;
    this.databaseId = options.databaseId || '(default)';
    this.encryptionSecret = options.encryptionSecret;
    this.oauthMirrorOwnerUid = (options.oauthMirrorOwnerUid ?? process.env.FIRESTORE_OAUTH_OWNER_UID ?? '').trim();
  }

  public getStorageStatus(): AutomationStorageStatus {
    return {
      backend: 'firestore',
      isCloudRunDurable: true,
      label: `Cloud Firestore (${this.projectId}/${this.databaseId})`,
      detail: 'Durable cloud persistence enabled across Cloud Run restarts and scaling.',
    };
  }

  private getDocUrl(docPath: string): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      this.projectId
    )}/databases/${encodeURIComponent(this.databaseId)}/documents/${docPath}`;
  }

  private async getAccessToken(): Promise<string> {
    const suppliedToken = process.env.FIRESTORE_ACCESS_TOKEN?.trim() ||
      process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();
    if (suppliedToken && !this.cachedToken) {
      this.cachedToken = { token: suppliedToken, expiresAtMs: Date.now() + 45 * 60 * 1000 };
    }
    if (this.cachedToken && this.cachedToken.expiresAtMs - 60_000 > Date.now()) {
      return this.cachedToken.token;
    }

    // GitHub Actions: exchange a per-run GitHub OIDC assertion through Google STS,
    // then impersonate the narrowly scoped Firestore service account. No JSON key
    // or long-lived Google credential is stored in GitHub.
    const provider = process.env.FIRESTORE_WIF_PROVIDER?.trim() ||
      process.env.GCP_WORKLOAD_IDENTITY_PROVIDER?.trim();
    const serviceAccount = process.env.FIRESTORE_SERVICE_ACCOUNT?.trim() ||
      process.env.GCP_SERVICE_ACCOUNT?.trim();
    const oidcUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL?.trim();
    const oidcRequestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN?.trim();
    if (provider && serviceAccount && oidcUrl && oidcRequestToken) {
      const assertionUrl = new URL(oidcUrl);
      // GitHub's OIDC aud claim is the provider resource name. Google STS
      // receives the canonical //iam.googleapis.com/ resource audience below.
      const stsAudience = `//iam.googleapis.com/${provider}`;
      // The GitHub JWT's aud claim must exactly match the canonical Google
      // provider audience that STS validates; the bare provider resource is
      // not interchangeable with this audience string.
      assertionUrl.searchParams.set('audience', stsAudience);
      const assertionResponse = await fetch(assertionUrl, {
        headers: { Authorization: `Bearer ${oidcRequestToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!assertionResponse.ok) {
        throw new Error(`GitHub OIDC assertion request failed (${assertionResponse.status}).`);
      }
      const assertionBody = await assertionResponse.json() as { value?: string };
      if (!assertionBody.value) throw new Error('GitHub OIDC response did not contain an assertion.');

      const stsResponse = await fetch('https://sts.googleapis.com/v1/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          audience: stsAudience,
          scope: 'https://www.googleapis.com/auth/cloud-platform',
          requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
          subject_token: assertionBody.value,
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (!stsResponse.ok) throw new Error(`Google STS token exchange failed (${stsResponse.status}).`);
      const sts = await stsResponse.json() as { access_token?: string };
      if (!sts.access_token) throw new Error('Google STS did not return a federated access token.');

      const impersonationResponse = await fetch(
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sts.access_token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            scope: [
              'https://www.googleapis.com/auth/datastore',
              'https://www.googleapis.com/auth/cloud-platform',
            ],
            lifetime: '3600s',
          }),
          signal: AbortSignal.timeout(12000),
        }
      );
      if (!impersonationResponse.ok) {
        throw new Error(`Google service-account token impersonation failed (${impersonationResponse.status}).`);
      }
      const impersonated = await impersonationResponse.json() as { accessToken?: string; expireTime?: string };
      if (!impersonated.accessToken) throw new Error('Google IAM Credentials did not return an access token.');
      this.cachedToken = {
        token: impersonated.accessToken,
        expiresAtMs: impersonated.expireTime ? Date.parse(impersonated.expireTime) : Date.now() + 3_300_000,
      };
      return this.cachedToken.token;
    }

    // Cloud Run uses its attached service account via the metadata server.
    const resp = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!resp.ok) {
      throw new Error(`Unable to obtain GCP metadata OAuth token (${resp.status}); GitHub OIDC/WIF is not configured.`);
    }
    const data = (await resp.json()) as { access_token: string; expires_in: number };
    this.cachedToken = {
      token: data.access_token,
      expiresAtMs: Date.now() + (data.expires_in ?? 300) * 1000,
    };
    return this.cachedToken.token;
  }

  private async readJsonDoc<T>(
    docPath: string,
    transaction?: string
  ): Promise<{ data: T; updateTime?: string } | null> {
    const token = await this.getAccessToken();
    const url = new URL(this.getDocUrl(docPath));
    if (transaction) url.searchParams.set('transaction', transaction);
    const resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new Error(`Firestore read failed (${resp.status}) for ${docPath}`);
    }
    const doc = (await resp.json()) as {
      fields?: { jsonPayload?: { stringValue?: string } };
      updateTime?: string;
    };
    const rawJson = doc.fields?.jsonPayload?.stringValue;
    if (!rawJson) return null;
    return {
      data: JSON.parse(rawJson) as T,
      updateTime: doc.updateTime,
    };
  }

  private async writeJsonDoc(
    docPath: string,
    payload: unknown,
    expectedUpdateTime?: string,
    mustNotExist = false
  ): Promise<void> {
    const token = await this.getAccessToken();
    const url = new URL(this.getDocUrl(docPath));
    if (expectedUpdateTime) {
      url.searchParams.set('currentDocument.updateTime', expectedUpdateTime);
    }
    if (mustNotExist) {
      url.searchParams.set('currentDocument.exists', 'false');
    }
    const resp = await fetch(url.toString(), {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          jsonPayload: { stringValue: JSON.stringify(payload) },
          updatedAt: { timestampValue: new Date().toISOString() },
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      throw new Error(`Firestore write failed (${resp.status}) for ${docPath}`);
    }
  }

  private getDocumentsEndpoint(): string {
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
      this.projectId
    )}/databases/${encodeURIComponent(this.databaseId)}/documents`;
  }

  private async beginTransaction(): Promise<string> {
    const token = await this.getAccessToken();
    const resp = await fetch(`${this.getDocumentsEndpoint()}:beginTransaction`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ options: { readWrite: {} } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`Firestore transaction begin failed (${resp.status}).`);
    const body = (await resp.json()) as { transaction?: string };
    if (!body.transaction) throw new Error('Firestore did not return a transaction ID.');
    return body.transaction;
  }

  private async commitStateTransaction(
    transaction: string,
    state: PersistedAutomationState
  ): Promise<void> {
    const token = await this.getAccessToken();
    const name = `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_qa_automation/state`;
    const resp = await fetch(`${this.getDocumentsEndpoint()}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        transaction,
        writes: [{
          update: {
            name,
            fields: {
              jsonPayload: { stringValue: JSON.stringify({
                ...state,
                auditHistory: state.auditHistory.slice(-500),
                updatedAt: new Date().toISOString(),
              }) },
              updatedAt: { timestampValue: new Date().toISOString() },
            },
          },
        }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`Firestore transactional state save failed (${resp.status}).`);
  }

  private async commitLockTransaction(
    transaction: string,
    lock: DurableLockRecord | null
  ): Promise<void> {
    const token = await this.getAccessToken();
    const name = `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_qa_automation/lock`;
    const write = lock
      ? {
          update: {
            name,
            fields: {
              jsonPayload: { stringValue: JSON.stringify(lock) },
              updatedAt: { timestampValue: new Date().toISOString() },
            },
          },
        }
      : { delete: name };
    const resp = await fetch(`${this.getDocumentsEndpoint()}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transaction, writes: [write] }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      throw new Error(`Firestore transactional lock update failed (${resp.status}).`);
    }
  }

  private async rollbackTransaction(transaction: string): Promise<void> {
    const token = await this.getAccessToken();
    await fetch(`${this.getDocumentsEndpoint()}:rollback`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transaction }),
      signal: AbortSignal.timeout(8000),
    }).catch(() => undefined);
  }

  public async loadState(): Promise<PersistedAutomationState> {
    const doc = await this.readJsonDoc<PersistedAutomationState>('astrocade_qa_automation/state');
    return doc?.data ?? createEmptyPersistedAutomationState();
  }

  public async saveState(
    state: PersistedAutomationState,
    expectedLockHolderId?: string | null
  ): Promise<void> {
    const transaction = await this.beginTransaction();
    try {
      // Read the lease inside the same transaction that commits state. This prevents
      // an expired/stale worker from overwriting state after another worker takes the lock.
      const lock = await this.readJsonDoc<DurableLockRecord>(
        'astrocade_qa_automation/lock',
        transaction
      );
      const lockIsLive = Boolean(lock && lock.data.expiresAtMs > Date.now());
      if (expectedLockHolderId) {
        if (!lockIsLive || lock?.data.holderId !== expectedLockHolderId) {
          throw new Error('State save rejected: caller no longer owns the live durable lock.');
        }
      } else if (lockIsLive) {
        throw new Error('State save rejected: another worker owns the live durable lock.');
      }
      await this.commitStateTransaction(transaction, state);
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  public async acquireLock(holderId: string, ttlMs: number): Promise<boolean> {
    const transaction = await this.beginTransaction();
    try {
      const now = Date.now();
      const existing = await this.readJsonDoc<DurableLockRecord>(
        'astrocade_qa_automation/lock',
        transaction
      );
      if (existing && existing.data.expiresAtMs > now && existing.data.holderId !== holderId) {
        await this.rollbackTransaction(transaction);
        return false;
      }
      await this.commitLockTransaction(transaction, {
        holderId,
        acquiredAtMs: existing?.data.holderId === holderId ? existing.data.acquiredAtMs : now,
        expiresAtMs: now + ttlMs,
      });
      return true;
    } catch {
      await this.rollbackTransaction(transaction);
      return false;
    }
  }

  public async renewLock(holderId: string, ttlMs: number): Promise<boolean> {
    const transaction = await this.beginTransaction();
    try {
      const existing = await this.readJsonDoc<DurableLockRecord>(
        'astrocade_qa_automation/lock',
        transaction
      );
      if (
        !existing ||
        existing.data.holderId !== holderId ||
        existing.data.expiresAtMs <= Date.now()
      ) {
        await this.rollbackTransaction(transaction);
        return false;
      }
      await this.commitLockTransaction(transaction, {
        holderId,
        acquiredAtMs: existing.data.acquiredAtMs,
        expiresAtMs: Date.now() + ttlMs,
      });
      return true;
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  public async releaseLock(holderId: string): Promise<void> {
    const transaction = await this.beginTransaction();
    try {
      const existing = await this.readJsonDoc<DurableLockRecord>(
        'astrocade_qa_automation/lock',
        transaction
      );
      if (!existing || existing.data.holderId !== holderId) {
        await this.rollbackTransaction(transaction);
        return;
      }
      await this.commitLockTransaction(transaction, null);
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  public async getLockHolder(): Promise<string | null> {
    const existing = await this.readJsonDoc<DurableLockRecord>('astrocade_qa_automation/lock');
    if (!existing || existing.data.expiresAtMs <= Date.now()) {
      return null;
    }
    return existing.data.holderId;
  }

  public async setControlSignal(signal: WorkerControlSignal): Promise<void> {
    await this.writeJsonDoc('astrocade_qa_automation/control_signal', { signal });
  }

  public async getControlSignal(): Promise<WorkerControlSignal> {
    const doc = await this.readJsonDoc<{ signal?: string }>('astrocade_qa_automation/control_signal');
    return doc?.data.signal === 'pause' || doc?.data.signal === 'stop'
      ? doc.data.signal
      : 'none';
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
    await this.writeJsonDoc(
      `ready_to_publish_queue/${this.documentId(item.gameId)}`,
      item
    );
  }

  public async holdFromReadyToPublish(gameId: string, _reason: string): Promise<void> {
    const doc = await this.readJsonDoc<ReadyToPublishItem>(
      `ready_to_publish_queue/${this.documentId(gameId)}`
    );
    if (!doc) return;
    await this.writeJsonDoc(
      `ready_to_publish_queue/${this.documentId(gameId)}`,
      { ...doc.data, publishState: 'held_needs_review' }
    );
  }

  public async markReadyToPublishPublished(gameId: string, detail?: string): Promise<void> {
    const doc = await this.readJsonDoc<ReadyToPublishItem>(
      `ready_to_publish_queue/${this.documentId(gameId)}`
    );
    if (!doc) return;
    await this.writeJsonDoc(
      `ready_to_publish_queue/${this.documentId(gameId)}`,
      { ...doc.data, publishState: 'published', repairSummary: detail || doc.data.repairSummary }
    );
  }

  public async listReadyToPublishQueue(): Promise<ReadyToPublishItem[]> {
    const docs = await this.listJsonDocs<ReadyToPublishItem>('ready_to_publish_queue');
    return docs
      .map((doc) => doc.data)
      .filter((item) => item.publishState === 'ready_to_publish')
      .sort((a, b) =>
        a.orderIndex - b.orderIndex || Date.parse(b.verifiedAt) - Date.parse(a.verifiedAt)
      );
  }

  private async readChatDoc(
    conversationId: string
  ): Promise<(AiBrainChatConversationDetail & { ownerSessionId?: string }) | null> {
    const doc = await this.readJsonDoc<AiBrainChatConversationDetail & { ownerSessionId?: string }>(
      `ai_brain_chat_conversations/${this.documentId(conversationId)}`
    );
    return doc?.data ?? null;
  }

  private async writeChatDoc(
    conversation: AiBrainChatConversationDetail & { ownerSessionId?: string }
  ): Promise<void> {
    const serialized = JSON.stringify(conversation);
    if (Buffer.byteLength(serialized, 'utf8') > 900_000) {
      throw new Error('AI Brain conversation exceeds the safe Firestore document size limit.');
    }
    await this.writeJsonDoc(
      `ai_brain_chat_conversations/${this.documentId(conversation.id)}`,
      conversation
    );
  }

  public async listChatConversations(
    limit = 50,
    ownerSessionId?: string
  ): Promise<AiBrainChatConversation[]> {
    const docs = await this.listJsonDocs<AiBrainChatConversationDetail & { ownerSessionId?: string }>(
      'ai_brain_chat_conversations'
    );
    return docs
      .map((doc) => doc.data)
      .filter((conversation) => !ownerSessionId || conversation.ownerSessionId === ownerSessionId)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, Math.max(1, Math.min(100, limit)))
      .map(({ messages: _messages, ownerSessionId: _ownerSessionId, ...summary }) => summary);
  }

  public async createChatConversation(params: {
    id: string;
    title: string;
    ownerSessionId?: string;
  }): Promise<AiBrainChatConversation> {
    const existing = await this.readChatDoc(params.id);
    if (existing) {
      if (params.ownerSessionId && existing.ownerSessionId !== params.ownerSessionId) {
        throw new Error('Chat conversation is not available to this session.');
      }
      const { messages: _messages, ownerSessionId: _ownerSessionId, ...summary } = existing;
      return summary;
    }
    const now = new Date().toISOString();
    const conversation: AiBrainChatConversationDetail & { ownerSessionId?: string } = {
      id: params.id,
      title: params.title.slice(0, 120) || 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
      ownerSessionId: params.ownerSessionId,
    };
    await this.writeChatDoc(conversation);
    const { messages: _messages, ownerSessionId: _ownerSessionId, ...summary } = conversation;
    return summary;
  }

  public async getChatConversation(
    conversationId: string,
    ownerSessionId?: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const conversation = await this.readChatDoc(conversationId);
    if (!conversation || (ownerSessionId && conversation.ownerSessionId !== ownerSessionId)) return null;
    const { ownerSessionId: _ownerSessionId, ...detail } = conversation;
    return { ...detail, messages: [...detail.messages] };
  }

  public async appendChatMessages(params: {
    conversationId: string;
    title?: string;
    messages: AiBrainChatMessage[];
    ownerSessionId?: string;
  }): Promise<AiBrainChatConversationDetail> {
    const existing = await this.readChatDoc(params.conversationId);
    if (existing && params.ownerSessionId && existing.ownerSessionId !== params.ownerSessionId) {
      throw new Error('Chat conversation is not available to this session.');
    }
    const now = new Date().toISOString();
    const current = existing ?? {
      id: params.conversationId,
      title: params.title?.slice(0, 120) || 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
      ownerSessionId: params.ownerSessionId,
    };
    const nextTitle = current.title === 'New QA Chat' && params.title && params.title !== 'New QA Chat'
      ? params.title.slice(0, 120)
      : current.title;
    const existingIds = new Set(current.messages.map((message) => message.id));
    const messages = [
      ...current.messages,
      ...params.messages.filter((message) => !existingIds.has(message.id)),
    ].slice(-200);
    const last = messages[messages.length - 1];
    const updated: AiBrainChatConversationDetail & { ownerSessionId?: string } = {
      ...current,
      title: nextTitle,
      messageCount: messages.length,
      lastMessagePreview: last ? last.content.slice(0, 140) : null,
      updatedAt: now,
      messages,
      ownerSessionId: current.ownerSessionId ?? params.ownerSessionId,
    };
    await this.writeChatDoc(updated);
    const { ownerSessionId: _ownerSessionId, ...detail } = updated;
    return { ...detail, messages: [...detail.messages] };
  }

  public async clearChatConversation(
    conversationId: string,
    ownerSessionId?: string
  ): Promise<AiBrainChatConversationDetail | null> {
    const existing = await this.readChatDoc(conversationId);
    if (!existing || (ownerSessionId && existing.ownerSessionId !== ownerSessionId)) return null;
    const cleared: AiBrainChatConversationDetail & { ownerSessionId?: string } = {
      ...existing,
      title: 'New QA Chat',
      messageCount: 0,
      lastMessagePreview: null,
      updatedAt: new Date().toISOString(),
      messages: [],
    };
    await this.writeChatDoc(cleared);
    const { ownerSessionId: _ownerSessionId, ...detail } = cleared;
    return { ...detail, messages: [] };
  }

  public async deleteChatConversation(
    conversationId: string,
    ownerSessionId?: string
  ): Promise<boolean> {
    const existing = await this.readChatDoc(conversationId);
    if (!existing || (ownerSessionId && existing.ownerSessionId !== ownerSessionId)) return false;
    await this.deleteJsonDoc(`ai_brain_chat_conversations/${this.documentId(conversationId)}`);
    return true;
  }

  public async saveEncryptedOAuthCredentials(snapshot: OAuthCredentialSnapshot): Promise<void> {
    const docPath = 'astrocade_qa_automation/oauth_credentials';
    const existing = await this.readJsonDoc<unknown>(docPath);
    const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret);

    if (existing) {
      if (!existing.updateTime) {
        throw new Error('Firestore OAuth credential document has no updateTime; refusing an unconditional overwrite.');
      }
      // Firestore enforces this update-time precondition atomically. If another
      // callback/worker saved after our read, the stale write fails with 409.
      await this.writeJsonDoc(docPath, envelope, existing.updateTime);
      return;
    }

    // The primary document may be created only if it is still absent.
    await this.writeJsonDoc(docPath, envelope, undefined, true);
  }

  public async saveEncryptedOAuthCredentialsIfMissing(snapshot: OAuthCredentialSnapshot): Promise<void> {
    const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret);
    // Firestore enforces the precondition atomically, closing the race between
    // checking for an existing credential and migrating the verified source.
    await this.writeJsonDoc('astrocade_qa_automation/oauth_credentials', envelope, undefined, true);
  }

  private async hasPrimaryOAuthCredentialDocument(transaction?: string): Promise<boolean> {
    const token = await this.getAccessToken();
    const url = new URL(this.getDocUrl('astrocade_qa_automation/oauth_credentials'));
    if (transaction) url.searchParams.set('transaction', transaction);
    const resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (resp.ok) return true;
    if (resp.status === 404) return false;
    throw new Error(`Firestore OAuth credential document check failed (${resp.status}).`);
  }

  private async listEncryptedOAuthCredentialMirrors(transaction?: string): Promise<Array<{
    id: string;
    ownerId: string;
    envelope: EncryptedCredentialEnvelope;
  }>> {
    const token = await this.getAccessToken();
    const results: Array<{ id: string; ownerId: string; envelope: EncryptedCredentialEnvelope }> = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`${this.getDocumentsEndpoint()}/astrocade_oauth_credentials`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      if (transaction) url.searchParams.set('transaction', transaction);
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12000),
      });
      if (resp.status === 404) return results;
      if (!resp.ok) {
        throw new Error(`Firestore encrypted OAuth mirror read failed (${resp.status}).`);
      }
      const body = await resp.json() as {
        documents?: Array<{
          name?: string;
          fields?: {
            ownerId?: { stringValue?: string };
            provider?: { stringValue?: string };
            alg?: { stringValue?: string };
            iv?: { stringValue?: string };
            tag?: { stringValue?: string };
            ciphertext?: { stringValue?: string };
          };
        }>;
        nextPageToken?: string;
      };
      for (const doc of body.documents ?? []) {
        const id = doc.name?.split('/').pop();
        const fields = doc.fields;
        const ownerId = fields?.ownerId?.stringValue;
        const alg = fields?.alg?.stringValue;
        const iv = fields?.iv?.stringValue;
        const tag = fields?.tag?.stringValue;
        const ciphertext = fields?.ciphertext?.stringValue;
        if (
          !id ||
          !ownerId ||
          ownerId !== id ||
          fields?.provider?.stringValue !== 'astrocade' ||
          alg !== 'aes-256-gcm' ||
          !iv ||
          !tag ||
          !ciphertext ||
          Buffer.from(iv, 'base64').length !== 12 ||
          Buffer.from(tag, 'base64').length !== 16 ||
          Buffer.from(ciphertext, 'base64').length === 0
        ) {
          throw new Error('Firestore contains an invalid owner-scoped encrypted OAuth mirror; refusing restore.');
        }
        results.push({ id, ownerId, envelope: { alg, iv, tag, ciphertext } });
      }
      pageToken = body.nextPageToken;
    } while (pageToken);
    return results;
  }

  public async hasEncryptedOAuthCredentialDocument(): Promise<boolean> {
    if (await this.hasPrimaryOAuthCredentialDocument()) return true;
    return (await this.listEncryptedOAuthCredentialMirrors()).length > 0;
  }

  private async readOAuthCredentialState(transaction?: string): Promise<{
    snapshot: OAuthCredentialSnapshot | null;
    primaryExists: boolean;
    mirrorIds: string[];
  }> {
    let primarySnapshot: OAuthCredentialSnapshot | null = null;
    const mirrors = await this.listEncryptedOAuthCredentialMirrors(transaction);
    if (mirrors.length > 1) {
      throw new Error('Multiple owner-scoped encrypted OAuth mirrors exist; refusing ambiguous credential restoration.');
    }
    let mirrorSnapshot: OAuthCredentialSnapshot | null = null;
    if (mirrors.length === 1) {
      const expectedOwnerUid = this.oauthMirrorOwnerUid;
      if (!expectedOwnerUid || !/^[A-Za-z0-9_-]{1,128}$/.test(expectedOwnerUid)) {
        throw new Error('FIRESTORE_OAUTH_OWNER_UID is required and must be a valid Firebase UID before restoring a browser OAuth mirror.');
      }
      if (mirrors[0].id !== expectedOwnerUid || mirrors[0].ownerId !== expectedOwnerUid) {
        throw new Error('Owner-scoped encrypted OAuth mirror does not match configured FIRESTORE_OAUTH_OWNER_UID; refusing credential restoration.');
      }
      mirrorSnapshot = decryptCredentialSnapshot(mirrors[0].envelope, this.encryptionSecret);
      if (!mirrorSnapshot) {
        throw new Error('Existing owner-scoped encrypted OAuth mirror is not decryptable with AUTOMATION_TOKEN_KEY.');
      }
    }

    // Validate the owner-scoped browser mirror before decrypting the primary
    // document so a missing/mismatched owner binding fails with the right gate.
    const primaryExists = await this.hasPrimaryOAuthCredentialDocument(transaction);
    if (primaryExists) {
      const doc = await this.readJsonDoc<EncryptedCredentialEnvelope>(
        'astrocade_qa_automation/oauth_credentials',
        transaction,
      );
      if (!doc?.data) {
        throw new Error('Existing Firestore OAuth credential document has no encrypted payload; refusing fallback.');
      }
      primarySnapshot = decryptCredentialSnapshot(doc.data, this.encryptionSecret);
      if (!primarySnapshot) {
        throw new Error('Existing Firestore OAuth credential document is not decryptable with AUTOMATION_TOKEN_KEY; refusing fallback.');
      }
    }

    if (primarySnapshot && mirrorSnapshot) {
      const primarySavedAt = Date.parse(primarySnapshot.savedAt);
      const mirrorSavedAt = Date.parse(mirrorSnapshot.savedAt);
      if (!Number.isFinite(primarySavedAt) || !Number.isFinite(mirrorSavedAt)) {
        throw new Error('Firestore OAuth credential snapshots contain an invalid savedAt timestamp; refusing to choose a credential source.');
      }
      const snapshot = mirrorSavedAt > primarySavedAt ? mirrorSnapshot : primarySnapshot;
      if (!Number.isFinite(Date.parse(snapshot.savedAt))) {
        throw new Error('Firestore OAuth credential snapshot contains an invalid savedAt timestamp; refusing credential restoration.');
      }
      return { snapshot, primaryExists, mirrorIds: mirrors.map((mirror) => mirror.id) };
    }

    const snapshot = primarySnapshot ?? mirrorSnapshot;
    if (snapshot && !Number.isFinite(Date.parse(snapshot.savedAt))) {
      throw new Error('Firestore OAuth credential snapshot contains an invalid savedAt timestamp; refusing credential restoration.');
    }
    return { snapshot, primaryExists, mirrorIds: mirrors.map((mirror) => mirror.id) };
  }

  public async loadEncryptedOAuthCredentials(): Promise<OAuthCredentialSnapshot | null> {
    return (await this.readOAuthCredentialState()).snapshot;
  }

  private async commitOAuthCredentialWrites(
    transaction: string,
    writes: Array<Record<string, unknown>>,
    operation: 'save' | 'clear',
  ): Promise<void> {
    const token = await this.getAccessToken();
    const resp = await fetch(`${this.getDocumentsEndpoint()}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ transaction, writes }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) {
      throw new Error(`Firestore transactional OAuth credential ${operation} failed (${resp.status}).`);
    }
  }

  public async saveEncryptedOAuthCredentialsIfUnchanged(
    snapshot: OAuthCredentialSnapshot,
    expectedSnapshot: OAuthCredentialSnapshot | null,
  ): Promise<void> {
    const transaction = await this.beginTransaction();
    try {
      const current = await this.readOAuthCredentialState(transaction);
      if (!sameOAuthCredentialSnapshot(current.snapshot, expectedSnapshot)) {
        throw new Error('Firestore OAuth credential snapshot changed before transactional save; refusing stale credential overwrite.');
      }
      const envelope = encryptCredentialSnapshot(snapshot, this.encryptionSecret);
      const name = `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_qa_automation/oauth_credentials`;
      await this.commitOAuthCredentialWrites(transaction, [{
        update: {
          name,
          fields: {
            jsonPayload: { stringValue: JSON.stringify(envelope) },
            updatedAt: { timestampValue: new Date().toISOString() },
          },
        },
      }], 'save');
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  public async clearEncryptedOAuthCredentialsIfUnchanged(
    expectedSnapshot: OAuthCredentialSnapshot,
  ): Promise<void> {
    const transaction = await this.beginTransaction();
    try {
      const current = await this.readOAuthCredentialState(transaction);
      if (!sameOAuthCredentialSnapshot(current.snapshot, expectedSnapshot)) {
        throw new Error('Firestore OAuth credential snapshot changed before transactional clear; refusing stale credential deletion.');
      }
      const writes: Array<Record<string, unknown>> = [];
      if (current.primaryExists) {
        writes.push({
          delete: `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_qa_automation/oauth_credentials`,
        });
      }
      for (const mirrorId of current.mirrorIds) {
        writes.push({
          delete: `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_oauth_credentials/${mirrorId}`,
        });
      }
      if (writes.length > 0) {
        await this.commitOAuthCredentialWrites(transaction, writes, 'clear');
      } else {
        await this.rollbackTransaction(transaction);
      }
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  public async clearEncryptedOAuthCredentials(): Promise<void> {
    // Explicit disconnect/reset is unconditional, but primary and browser mirror
    // deletion must still be atomic and owner-scoped. This path intentionally
    // does not decrypt a possibly corrupt envelope before deleting it.
    const transaction = await this.beginTransaction();
    try {
      const primaryExists = await this.hasPrimaryOAuthCredentialDocument(transaction);
      const mirrors = await this.listEncryptedOAuthCredentialMirrors(transaction);
      if (mirrors.length > 1) {
        throw new Error('Multiple owner-scoped encrypted OAuth mirrors exist; refusing ambiguous credential deletion.');
      }
      if (mirrors.length === 1) {
        const expectedOwnerUid = this.oauthMirrorOwnerUid;
        if (!expectedOwnerUid || !/^[A-Za-z0-9_-]{1,128}$/.test(expectedOwnerUid)) {
          throw new Error('FIRESTORE_OAUTH_OWNER_UID is required before clearing owner-scoped OAuth credentials.');
        }
        if (mirrors[0].id !== expectedOwnerUid || mirrors[0].ownerId !== expectedOwnerUid) {
          throw new Error('Owner-scoped OAuth mirror does not match configured FIRESTORE_OAUTH_OWNER_UID; refusing to clear credentials.');
        }
      }

      const writes: Array<Record<string, unknown>> = [];
      if (primaryExists) {
        writes.push({
          delete: `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_qa_automation/oauth_credentials`,
        });
      }
      for (const mirror of mirrors) {
        writes.push({
          delete: `projects/${this.projectId}/databases/${this.databaseId}/documents/astrocade_oauth_credentials/${mirror.id}`,
        });
      }
      if (writes.length > 0) {
        await this.commitOAuthCredentialWrites(transaction, writes, 'clear');
      } else {
        await this.rollbackTransaction(transaction);
      }
    } catch (error) {
      await this.rollbackTransaction(transaction);
      throw error;
    }
  }

  private async listJsonDocs<T>(collectionPath: string): Promise<Array<{ id: string; data: T }>> {
    const token = await this.getAccessToken();
    const results: Array<{ id: string; data: T }> = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`${this.getDocumentsEndpoint()}/${collectionPath}`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(12000),
      });
      if (resp.status === 404) return results;
      if (!resp.ok) throw new Error(`Firestore collection read failed (${resp.status}) for ${collectionPath}.`);
      const body = await resp.json() as {
        documents?: Array<{ name?: string; fields?: { jsonPayload?: { stringValue?: string } } }>;
        nextPageToken?: string;
      };
      for (const doc of body.documents ?? []) {
        const raw = doc.fields?.jsonPayload?.stringValue;
        const id = doc.name?.split('/').pop();
        if (!raw || !id) continue;
        results.push({ id, data: JSON.parse(raw) as T });
      }
      pageToken = body.nextPageToken;
    } while (pageToken);
    return results;
  }

  private documentId(value: string): string {
    return Buffer.from(value, 'utf8').toString('base64url');
  }

  private async deleteJsonDoc(docPath: string): Promise<void> {
    const token = await this.getAccessToken();
    const resp = await fetch(this.getDocUrl(docPath), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok && resp.status !== 404) {
      throw new Error(`Firestore document delete failed (${resp.status}) for ${docPath}.`);
    }
  }

  public async deleteDirectInventoryQaReport(gameId: string): Promise<void> {
    await this.deleteJsonDoc(`direct_inventory_qa_reports/${this.documentId(gameId)}`);
    this.reportCache.delete(gameId);
  }

  public async deleteRepairAuditRecord(reportId: string): Promise<void> {
    await this.deleteJsonDoc(`repair_audit_records/${this.documentId(reportId)}`);
  }

  public async saveDirectInventoryQaReports(reports: Record<string, unknown>): Promise<void> {
    // One Firestore document per game keeps each write below Firestore's 1 MiB limit.
    for (const [gameId, report] of Object.entries(reports)) {
      const serialized = JSON.stringify(report);
      if (this.reportCache.get(gameId) === serialized) continue;
      if (Buffer.byteLength(serialized, 'utf8') > 900_000) {
        throw new Error(`Direct Inventory report for ${gameId} exceeds the safe Firestore document size limit.`);
      }
      await this.writeJsonDoc(
        `direct_inventory_qa_reports/${this.documentId(gameId)}`,
        { gameId, report }
      );
      this.reportCache.set(gameId, serialized);
    }
  }

  public async loadDirectInventoryQaReports(): Promise<Record<string, unknown>> {
    const docs = await this.listJsonDocs<{ gameId?: string; report?: unknown }>('direct_inventory_qa_reports');
    const reports: Record<string, unknown> = {};
    this.reportCache.clear();
    for (const doc of docs) {
      if (typeof doc.data.gameId === 'string' && doc.data.report !== undefined) {
        reports[doc.data.gameId] = doc.data.report;
        this.reportCache.set(doc.data.gameId, JSON.stringify(doc.data.report));
      }
    }
    return reports;
  }

  public async saveRepairAuditRecord(record: unknown): Promise<void> {
    if (!record || typeof record !== 'object' || typeof (record as { reportId?: unknown }).reportId !== 'string') {
      throw new Error('Firestore repair audit record requires a reportId.');
    }
    const reportId = (record as { reportId: string }).reportId;
    await this.writeJsonDoc(`repair_audit_records/${this.documentId(reportId)}`, record);
  }

  public async loadRepairAuditRecords(): Promise<unknown[]> {
    const docs = await this.listJsonDocs<unknown>('repair_audit_records');
    const records = docs.map((doc) => doc.data);
    const updatedAt = (record: unknown): string =>
      record && typeof record === 'object' &&
      typeof (record as { updatedAt?: unknown }).updatedAt === 'string'
        ? (record as { updatedAt: string }).updatedAt
        : '';
    // Match the Neon adapter's bounded latest-200 audit history contract.
    return records
      .sort((a, b) => updatedAt(b).localeCompare(updatedAt(a)))
      .slice(0, 200);
  }

  public async verifyOAuthCredentialTransactionReadiness(): Promise<void> {
    // Exercise the exact transactional document-read and collection-query path
    // used by credential CAS. This is read-only: always roll back and never
    // inspect/decrypt or log credential contents.
    const transaction = await this.beginTransaction();
    try {
      await this.hasPrimaryOAuthCredentialDocument(transaction);
      await this.listEncryptedOAuthCredentialMirrors(transaction);
    } finally {
      await this.rollbackTransaction(transaction);
    }
  }

  public async verifyReadOnlyConnectivity(): Promise<{
    connected: boolean;
    projectId: string;
    databaseId: string;
    locationId?: string;
    databaseType?: string;
    databaseEdition?: string;
    firestoreDataAccessMode?: string;
    freeTier?: boolean;
    freeTierLimited?: boolean;
    error?: string;
  }> {
    let metadata: {
      locationId?: string;
      type?: string;
      databaseEdition?: string;
      firestoreDataAccessMode?: string;
      freeTier?: boolean;
      freeTierLimited?: boolean;
    } = {};
    try {
      const token = await this.getAccessToken();
      const databaseEndpoint = this.getDocumentsEndpoint().replace(/\/documents$/, '');
      const metadataResponse = await fetch(databaseEndpoint, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!metadataResponse.ok) {
        throw new Error(`Firestore database metadata request failed (${metadataResponse.status}).`);
      }
      metadata = await metadataResponse.json() as typeof metadata;

      const configurationErrors: string[] = [];
      if (metadata.locationId !== 'europe-west2') configurationErrors.push('locationId must be europe-west2');
      if (metadata.type !== 'FIRESTORE_NATIVE') configurationErrors.push('database type must be FIRESTORE_NATIVE');
      if (metadata.databaseEdition !== 'ENTERPRISE') configurationErrors.push('database edition must be ENTERPRISE');
      if (metadata.firestoreDataAccessMode !== 'DATA_ACCESS_MODE_ENABLED') configurationErrors.push('Firestore API data access must be enabled');
      if (metadata.freeTier !== true && metadata.freeTierLimited !== true) configurationErrors.push('database is neither standard free-tier eligible nor marked free-tier-limited for AI shared quota; refusing to risk billable usage without a billing account');
      if (configurationErrors.length) {
        throw new Error('Firestore database configuration is not safe for this migration: ' + configurationErrors.join('; ') + '.');
      }

      const resp = await fetch(this.getDocUrl('astrocade_qa_automation/state'), {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok || resp.status === 404) {
        if (resp.status === 404) {
          const body = await resp.json().catch(() => ({})) as { error?: { message?: string } };
          const message = body.error?.message ?? '';
          if (/database.{0,40}(not found|does not exist)|(?:not found|does not exist).{0,40}database/i.test(message)) {
            throw new Error('The configured Firestore database does not exist or is not accessible.');
          }
        }
        return {
          connected: true,
          projectId: this.projectId,
          databaseId: this.databaseId,
          locationId: metadata.locationId,
          databaseType: metadata.type,
          databaseEdition: metadata.databaseEdition,
          firestoreDataAccessMode: metadata.firestoreDataAccessMode,
          freeTier: metadata.freeTier,
          freeTierLimited: metadata.freeTierLimited,
        };
      }
      throw new Error(`Firestore read-only connectivity request failed (${resp.status}).`);
    } catch (error) {
      return {
        connected: false,
        projectId: this.projectId,
        databaseId: this.databaseId,
        locationId: metadata.locationId,
        databaseType: metadata.type,
        databaseEdition: metadata.databaseEdition,
        firestoreDataAccessMode: metadata.firestoreDataAccessMode,
        freeTier: metadata.freeTier,
        error: error instanceof Error ? error.message : 'Firestore read-only connectivity check failed.',
      };
    }
  }
}

export function createDefaultDurableStore(): DurableAutomationStore {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const encryptionSecret = process.env.AUTOMATION_TOKEN_KEY;
  const explicitFirestoreProject = process.env.FIRESTORE_PROJECT_ID?.trim();
  const projectId = explicitFirestoreProject || process.env.FIREBASE_PROJECT_ID?.trim();
  const databaseId = process.env.FIRESTORE_DATABASE_ID?.trim() ||
    (projectId === 'gen-lang-client-0360512290'
      ? 'ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197'
      : '(default)');
  const requestedBackend = process.env.DURABLE_STORE_BACKEND?.trim().toLowerCase();
  const githubWifConfigured = Boolean(
    process.env.GITHUB_ACTIONS === 'true' &&
    (process.env.FIRESTORE_WIF_PROVIDER || process.env.GCP_WORKLOAD_IDENTITY_PROVIDER) &&
    (process.env.FIRESTORE_SERVICE_ACCOUNT || process.env.GCP_SERVICE_ACCOUNT)
  );
  const cloudRunWithoutNeon = Boolean(process.env.K_SERVICE && !isConfiguredDatabaseUrl(databaseUrl));
  if ((requestedBackend === 'firestore' || githubWifConfigured || cloudRunWithoutNeon) && !projectId) {
    throw new Error('Firestore was explicitly requested or required, but FIRESTORE_PROJECT_ID/FIREBASE_PROJECT_ID is missing. Refusing to fall back to Neon or ephemeral local storage.');
  }
  const firestoreRequested = Boolean(
    projectId && (requestedBackend === 'firestore' || explicitFirestoreProject || githubWifConfigured ||
      cloudRunWithoutNeon)
  );

  // Explicit Firestore configuration wins over a stale/exhausted DATABASE_URL.
  // Never silently fall back to ephemeral local files when a shared Firestore
  // backend was requested: doing so could lose OAuth state or worker leases.
  if (firestoreRequested && projectId) {
    if (!isConfiguredEncryptionSecret(encryptionSecret)) {
      throw new Error('AUTOMATION_TOKEN_KEY (minimum 16 characters, non-placeholder) is required for Firestore OAuth credential encryption.');
    }
    return new FirestoreDurableStore({
      projectId,
      databaseId,
      encryptionSecret,
    });
  }

  if (isConfiguredDatabaseUrl(databaseUrl)) {
    console.warn(
      '[Startup] DATABASE_URL is ignored because Neon is retired as an active backend. Configure server-side Firestore explicitly; using local fallback.'
    );
  }

  return new LocalAtomicDurableStore({
    encryptionSecret,
  });
}

import crypto from 'node:crypto';
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  AiBrainChatConversation,
  AiBrainChatConversationDetail,
  AiBrainChatMessage,
  AutomationAuditEntry,
  AutomationQueueItem,
  AutomationQuotaPauseInfo,
  AutomationRunReport,
  AutomationStorageStatus,
  AutomationWorkerStatus,
  ReadyToPublishItem,
} from '../types/astrocade.ts';

export type WorkerControlSignal = 'none' | 'pause' | 'stop';

export interface AutomationRecoveryMetadata {
  lastCheckpointAt?: string | null;
  lastCheckpointGameId?: string | null;
  lastCheckpointGameTitle?: string | null;
  lastInterruptionReason?: string | null;
  lastInterruptionAt?: string | null;
  quotaPauseInfo?: AutomationQuotaPauseInfo | null;
}

export interface PersistedAutomationState {
  version: number;
  workerStatus: AutomationWorkerStatus;
  controlSignal?: WorkerControlSignal;
  oauthReconnectRequired: boolean;
  lastScheduledSlotKey: string | null;
  lastVerifiedExternalTriggerAt?: string | null;
  lastVerifiedExternalTriggerSlotKey?: string | null;
  lastVerifiedExternalTriggerSource?: string | null;
  lastCheckpointAt?: string | null;
  lastCheckpointGameId?: string | null;
  lastCheckpointGameTitle?: string | null;
  lastInterruptionReason?: string | null;
  lastInterruptionAt?: string | null;
  quotaPauseInfo?: AutomationQuotaPauseInfo | null;
  activeRun: AutomationRunReport | null;
  lastRunReport: AutomationRunReport | null;
  queue: AutomationQueueItem[];
  readyToPublishQueue?: ReadyToPublishItem[];
  auditHistory: AutomationAuditEntry[];
  updatedAt: string;
}

export interface OAuthCredentialSnapshot {
  savedAt: string;
  redirectUri: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  discoveryState?: OAuthDiscoveryState;
  // Pending authorization state and PKCE verifier are persisted only inside
  // the AES-256-GCM encrypted server-side credential envelope.
  pendingState?: string;
  codeVerifier?: string;
  pendingAuthUrl?: string;
}

export interface DurableLockRecord {
  holderId: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export interface EncryptedCredentialEnvelope {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface DurableAutomationStore {
  getStorageStatus(): AutomationStorageStatus;
  loadState(): Promise<PersistedAutomationState>;
  saveState(state: PersistedAutomationState, expectedLockHolderId?: string | null): Promise<void>;
  acquireLock(holderId: string, ttlMs: number): Promise<boolean>;
  renewLock(holderId: string, ttlMs: number): Promise<boolean>;
  releaseLock(holderId: string): Promise<void>;
  getLockHolder(): Promise<string | null>;
  saveEncryptedOAuthCredentials(snapshot: OAuthCredentialSnapshot): Promise<void>;
  saveEncryptedOAuthCredentialsIfUnchanged?(snapshot: OAuthCredentialSnapshot, expectedSnapshot: OAuthCredentialSnapshot | null): Promise<void>;
  clearEncryptedOAuthCredentialsIfUnchanged?(expectedSnapshot: OAuthCredentialSnapshot): Promise<void>;
  saveEncryptedOAuthCredentialsIfMissing?(snapshot: OAuthCredentialSnapshot): Promise<void>;
  hasEncryptedOAuthCredentialDocument?(): Promise<boolean>;
  loadEncryptedOAuthCredentials(): Promise<OAuthCredentialSnapshot | null>;
  clearEncryptedOAuthCredentials(): Promise<void>;
  setControlSignal?(signal: WorkerControlSignal): Promise<void>;
  getControlSignal?(): Promise<WorkerControlSignal>;
  upsertReadyToPublishItem?(item: ReadyToPublishItem): Promise<void>;
  holdFromReadyToPublish?(gameId: string, reason: string): Promise<void>;
  markReadyToPublishPublished?(gameId: string, detail?: string): Promise<void>;
  listReadyToPublishQueue?(): Promise<ReadyToPublishItem[]>;
  listChatConversations?(limit?: number, ownerSessionId?: string): Promise<AiBrainChatConversation[]>;
  createChatConversation?(params: {
    id: string;
    title: string;
    ownerSessionId?: string;
  }): Promise<AiBrainChatConversation>;
  getChatConversation?(conversationId: string, ownerSessionId?: string): Promise<AiBrainChatConversationDetail | null>;
  appendChatMessages?(params: {
    conversationId: string;
    title?: string;
    messages: AiBrainChatMessage[];
    ownerSessionId?: string;
  }): Promise<AiBrainChatConversationDetail>;
  clearChatConversation?(conversationId: string, ownerSessionId?: string): Promise<AiBrainChatConversationDetail | null>;
  deleteChatConversation?(conversationId: string, ownerSessionId?: string): Promise<boolean>;
  saveDirectInventoryQaReports?(reports: Record<string, unknown>): Promise<void>;
  loadDirectInventoryQaReports?(): Promise<Record<string, unknown>>;
  saveRepairAuditRecord?(record: unknown): Promise<void>;
  loadRepairAuditRecords?(): Promise<unknown[]>;
  verifyReadOnlyConnectivity?(): Promise<{
    connected: boolean;
    projectId?: string;
    databaseId?: string;
    oauthCredentialsPresent?: boolean;
    error?: string;
  }>;
  updateChatConfirmationStatus?(
    conversationId: string,
    confirmationId: string,
    status: 'confirmed' | 'cancelled' | 'expired'
  ): Promise<void>;
  close?(): Promise<void>;
}

export function createEmptyPersistedAutomationState(): PersistedAutomationState {
  return {
    version: 1,
    workerStatus: 'idle',
    controlSignal: 'none',
    oauthReconnectRequired: false,
    lastScheduledSlotKey: null,
    lastVerifiedExternalTriggerAt: null,
    lastVerifiedExternalTriggerSlotKey: null,
    lastVerifiedExternalTriggerSource: null,
    lastCheckpointAt: null,
    lastCheckpointGameId: null,
    lastCheckpointGameTitle: null,
    lastInterruptionReason: null,
    lastInterruptionAt: null,
    quotaPauseInfo: null,
    activeRun: null,
    lastRunReport: null,
    queue: [],
    readyToPublishQueue: [],
    auditHistory: [],
    updatedAt: new Date().toISOString(),
  };
}

export function isGoogleServiceAccountEmail(value?: string): boolean {
  return Boolean(value && /^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(value.trim()));
}

export function isConfiguredEncryptionSecret(rawSecret?: string): boolean {
  const trimmed = rawSecret?.trim();
  return Boolean(
    trimmed &&
      trimmed.length >= 16 &&
      trimmed !== 'CHANGE_ME_AUTOMATION_TOKEN_KEY' &&
      !trimmed.startsWith('CHANGE_ME_')
  );
}

export function hasRefreshableOAuthTokens(tokens?: Partial<OAuthTokens> | null): boolean {
  return Boolean(
    typeof tokens?.access_token === 'string' &&
    tokens.access_token.trim() &&
    typeof tokens.refresh_token === 'string' &&
    tokens.refresh_token.trim()
  );
}

export function deriveEncryptionKey(
  rawSecret?: string,
  options?: { strictKeyRequired?: boolean }
): Buffer {
  if (isConfiguredEncryptionSecret(rawSecret)) {
    return crypto.createHash('sha256').update(rawSecret!.trim()).digest();
  }

  if (options?.strictKeyRequired) {
    throw new Error(
      'AUTOMATION_TOKEN_KEY (minimum 16 characters, non-placeholder) is strictly required for shared Postgres OAuth credential encryption across Cloud Run and GitHub Actions.'
    );
  }

  const fallbackSource = `${process.env.K_SERVICE || 'local-dev'}:${process.cwd()}:astrocade-automation-fallback-key`;
  return crypto.createHash('sha256').update(fallbackSource).digest();
}

export function encryptCredentialSnapshot(
  snapshot: OAuthCredentialSnapshot,
  rawSecret: string | undefined = process.env.AUTOMATION_TOKEN_KEY,
  options?: { strictKeyRequired?: boolean }
): EncryptedCredentialEnvelope {
  const key = deriveEncryptionKey(rawSecret, options);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptCredentialSnapshot(
  envelope: { alg: string; iv: string; tag: string; ciphertext: string },
  rawSecret: string | undefined = process.env.AUTOMATION_TOKEN_KEY,
  options?: { strictKeyRequired?: boolean }
): OAuthCredentialSnapshot | null {
  if (!envelope || envelope.alg !== 'aes-256-gcm') return null;
  const key = deriveEncryptionKey(rawSecret, options);
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(decrypted) as OAuthCredentialSnapshot;
  } catch {
    return null;
  }
}

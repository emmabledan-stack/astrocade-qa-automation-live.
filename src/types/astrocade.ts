export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
export type OAuthStatus = 'unauthenticated' | 'authorizing' | 'authenticated' | 'error';
export type McpStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export type CheckStatus = 'passed' | 'failed' | 'pending' | 'skipped';

export interface CompatibilityProbeItem {
  id: string;
  label: string;
  endpoint?: string;
  supported: boolean;
  detail: string;
}

export interface CompatibilityReport {
  checkedAt: string;
  overallCompatible: boolean;
  mcpEndpoint: string;
  redirectUri: string;
  oauthIssuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported: string[];
  pkceMethodsSupported: string[];
  items: CompatibilityProbeItem[];
  blockerReason?: string;
}

export interface GameInventoryItem {
  id: string;
  title: string;
  publishedStatus: string;
  draftStatus: string;
  playCount: number | null;
  updatedAt?: string;
  playableUrl?: string;
  slug?: string;
  isPrivateDraft?: boolean;
  rawMetadata?: Record<string, unknown>;
}

export interface PulledGameFilePreview {
  name: string;
  sizeBytes: number;
  lineCount: number;
  preview: string;
}

export interface PulledGameDetails {
  id: string;
  title: string;
  retrievalStatus: 'idle' | 'loading' | 'retrieved' | 'error';
  retrievedAt?: string;
  playableUrl?: string;
  fileNames: string[];
  filesPreview: PulledGameFilePreview[];
  // Full source files kept server-side / for sandbox execution and draft repair
  filesMap?: Record<string, string>;
  syncToken?: string;
  draftPlayUrl?: string;
  summary?: string;
  errorMessage?: string;
}

export interface DiscoveredMcpTool {
  name: string;
  description?: string;
  allowed: boolean;
  guardReason: string;
  inputProperties?: string[];
}

export interface TestCheckResult {
  id: string;
  label: string;
  phase: 'phase1' | 'phase2' | 'phase3';
  status: CheckStatus;
  detail: string;
  updatedAt?: string;
}

export interface AcceptanceSummary {
  authenticated: boolean;
  inventoryRetrieved: boolean;
  gameDetailsRetrieved: boolean;
  passedCount: number;
  totalCount: number;
  allPassed: boolean;
}

export interface DiagnosticError {
  stage: string;
  message: string;
  technicalDetail?: string;
  nextRequirement?: string;
  timestamp: string;
}

// --- Phase 2: Automated Gameplay QA Engine Types ---

export type QaFinalStatus =
  | 'PASS'
  | 'FAIL'
  | 'REPAIRED_RETEST_PASSED'
  | 'NEEDS_REVIEW'
  | 'NOT_TESTED';

export type GameCategory =
  | 'timing_arcade'
  | 'action_platformer'
  | 'puzzle_turn'
  | 'shooter'
  | 'generic';

export interface BrowserRunnerStatus {
  connected: boolean;
  engine: string;
  browserVersion?: string;
  executablePath?: string;
  touchSupported: boolean;
  error?: string;
  checkedAt?: string;
}

export type QaStepStatus = 'passed' | 'failed' | 'inconclusive' | 'not_applicable';

export interface GameQaStepResult {
  id: string;
  name: string;
  passed: boolean;
  status?: QaStepStatus;
  detail: string;
  evidence?: string;
  durationMs: number;
}

export interface GameScreenshotRef {
  id: string;
  label: string;
  url: string;
  capturedAt: string;
}

export interface GameBugReport {
  id: string;
  severity: 'critical' | 'major' | 'minor';
  category:
    | 'load_failure'
    | 'asset_failure'
    | 'runtime_error'
    | 'frozen_gameplay'
    | 'broken_controls'
    | 'feature_failure';
  message: string;
  evidence?: string;
  sourceHint?: string;
}

export interface DiscoveredControlsSummary {
  startControls: string[];
  actionKeys: string[];
  pointerSupported: boolean;
  touchSupported: boolean;
  pauseControls: string[];
  restartControls: string[];
  scoreIndicators: string[];
}

export interface PatchedFileRecord {
  name: string;
  summary: string;
  originalBytes: number;
  patchedBytes: number;
}

export interface DraftRepairRecord {
  attempted: boolean;
  eligiblePrivateDraft: boolean;
  applied: boolean;
  savedToAstrocade: boolean;
  method: 'deterministic' | 'ai_assisted' | 'none';
  provider?: 'gemini' | 'cloudflare' | 'groq' | 'theta' | 'orcarouter' | 'firecrawl' | 'cohere';
  rootCause?: string;
  summary: string;
  patchedFiles: PatchedFileRecord[];
  reasonIfSkipped?: string;
  timestamp: string;
  retestRan?: boolean;
  retestPassed?: boolean;
}

export interface AgentChromeVisualInspection {
  status: 'gameplay_verified' | 'inspected' | 'unavailable' | 'not_configured';
  detail: string;
  screenshotCaptured: boolean;
  interactiveControlsAvailable: boolean;
  startControlClicked?: boolean;
  gameplayInputSent?: boolean;
  gameplayVisualChanged?: boolean;
  gameplayVerified?: boolean;
  gameplayInputsSent?: string[];
}

export interface GameQaReport {
  gameId: string;
  title: string;
  isPrivateDraft: boolean;
  publishedStatus: string;
  draftStatus: string;
  playableUrl?: string;
  gameCategory: GameCategory;
  executionMode: 'agent_chrome_live_gameplay' | 'genuine_browser_hosted' | 'genuine_browser_draft_preview' | 'genuine_browser_bundle' | 'failed_to_launch';
  agentChromeInspection?: AgentChromeVisualInspection;
  realGameplayExecuted: boolean;
  loadingResult: 'loaded' | 'failed' | 'timeout';
  controlsTested: string[];
  discoveredControls?: DiscoveredControlsSummary;
  featuresTested: GameQaStepResult[];
  screenshots: GameScreenshotRef[];
  consoleErrors: string[];
  pageErrors: string[];
  networkErrors: string[];
  bugsDiscovered: GameBugReport[];
  reviewReasons?: string[];
  repairRecord: DraftRepairRecord | null;
  repairAttempts?: DraftRepairRecord[];
  retestReport: {
    ran: boolean;
    passed: boolean;
    summary: string;
    testedAt: string;
    finalStatus?: QaFinalStatus;
    bugsDiscovered?: GameBugReport[];
    reviewReasons?: string[];
    failedSteps?: GameQaStepResult[];
  } | null;
  finalStatus: QaFinalStatus;
  testedAt: string;
  durationMs: number;
}

export type BatchItemStatus =
  | 'waiting'
  | 'running'
  | 'passed'
  | 'failed'
  | 'repaired'
  | 'needs_review';

export interface BatchQueueState {
  status: 'idle' | 'running' | 'paused' | 'stopped' | 'completed';
  batchSize: number;
  totalGames: number;
  completedCount: number;
  currentBatchIndex: number;
  totalBatches: number;
  currentGameId: string | null;
  currentGameTitle: string | null;
  autoRepairPrivateDrafts: boolean;
  startedAt?: string;
  updatedAt?: string;
  itemStatuses: Record<string, BatchItemStatus>;
}

export interface QaSummaryMetrics {
  totalDiscovered: number;
  tested: number;
  passed: number;
  failed: number;
  repaired: number;
  needsReview: number;
  awaiting: number;
}

export interface TesterStateResponse {
  connectionStatus: ConnectionStatus;
  oauthStatus: OAuthStatus;
  oauthExpired?: boolean;
  mcpStatus: McpStatus;
  readOnlyEnforced: boolean;
  publishingBlocked: boolean;
  mcpEndpoint: string;
  redirectUri: string;
  clientRegistered: boolean;
  clientIdPreview?: string;
  mcpSessionIdPreview?: string;
  discoveredTools: DiscoveredMcpTool[];
  games: GameInventoryItem[];
  inventoryLoaded?: boolean;
  selectedGame: PulledGameDetails | null;
  checks: TestCheckResult[];
  acceptance: AcceptanceSummary;
  lastError: DiagnosticError | null;
  browserRunner: BrowserRunnerStatus;
  qaReports: Record<string, GameQaReport>;
  batchState: BatchQueueState;
  qaSummary: QaSummaryMetrics;
}

// Opaque, forward-compatible metadata describing an automation quota pause.
// Keep provider-specific fields intact when persisting and restoring recovery state.
export type AutomationQuotaPauseInfo = Record<string, unknown>;

// --- Stage 4: Daily Scheduled Automation & Durable Worker Types ---

export type AutomationWorkerStatus = 'idle' | 'running' | 'paused' | 'failed' | 'stopped';

export type AutomationQueueItemStatus =
  | 'queued'
  | 'running'
  | 'passed'
  | 'fail'
  | 'repaired_retest_passed'
  | 'needs_review'
  | 'skipped'
  | 'failed_error';

export interface AutomationScheduleInfo {
  frequency: 'daily';
  targetTime: string;
  timezone: 'Europe/London';
  currentLondonTime: string;
  isDstBst: boolean;
  utcOffset: string;
  nextRunAtUtc: string;
  nextRunAtLondon: string;
  lastScheduledSlotKey: string | null;
  schedulerEndpoint: string;
  schedulerSecretConfigured: boolean;
  externalSchedulerConfigured: boolean;
  externalSchedulerNote: string;
}

export interface AutomationStorageStatus {
  backend: 'postgres_neon' | 'firestore' | 'local_ephemeral_dev_only';
  isCloudRunDurable: boolean;
  label: string;
  detail: string;
}

export type ReadyToPublishState =
  | 'ready_to_publish'
  | 'claimed_for_publish'
  | 'published'
  | 'held_needs_review';

export interface ReadyToPublishItem {
  gameId: string;
  runId: string;
  orderIndex: number;
  title: string;
  slug?: string;
  verifiedVisibility: 'private_draft';
  finalQaStatus: 'PASS' | 'REPAIRED_RETEST_PASSED';
  passedAllQaChecks: true;
  repaired: boolean;
  repairSummary?: string;
  verifiedAt: string;
  publishState: ReadyToPublishState;
  qaReportSummary?: GameQaReport;
}

export interface AutomationQueueItem {
  gameId: string;
  title: string;
  orderIndex: number;
  publishedStatus: string;
  draftStatus: string;
  visibility: string;
  status: AutomationQueueItemStatus;
  attempts: number;
  repairAttempted: boolean;
  repairAttempts?: number;
  originalBugSummary?: string;
  repairSaved: boolean;
  retestPassed: boolean | null;
  retestStatus?: 'PASS' | 'FAIL' | 'NEEDS_REVIEW';
  syncTokenVerified: boolean;
  publishReadinessStatus?: 'ready_to_publish' | 'needs_review' | 'skipped';
  qaReportSummary?: GameQaReport;
  lastError?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface AutomationAuditEntry {
  id: string;
  timestamp: string;
  runId: string;
  gameId?: string;
  gameTitle?: string;
  action: string;
  status: string;
  detail: string;
  syncTokenGameId?: string;
  repairSummary?: string;
  retestPassed?: boolean;
}

export interface AutomationBatchReport {
  batchNumber: number;
  slotKey: string;
  startedAt: string;
  endedAt: string;
  maxBatchSize: number;
  maxRunMinutes: number;
  processedInBatch: number;
  testedInBatch: number;
  passedInBatch: number;
  confirmedFailuresInBatch: number;
  repairsAttemptedInBatch: number;
  repairsSavedInBatch: number;
  retestsSucceededInBatch: number;
  needsReviewInBatch: number;
  skippedInBatch: number;
  remainingQueueCount: number;
  stopReason:
    | 'completed'
    | 'oauth_expired'
    | 'error'
    | 'manual_stop'
    | 'manual_pause'
    | 'batch_limit_reached'
    | 'time_budget_reached'
    | 'lease_lost'
    | 'repair_limit_reached';
}

export interface AutomationRunReport {
  runId: string;
  triggerSource: 'scheduler' | 'manual_resume';
  slotKey: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  status: AutomationWorkerStatus | 'completed';
  totalGamesInInventory: number;
  privateDraftsDiscovered: number;
  gamesTested: number;
  gamesPassed: number;
  confirmedFailures: number;
  repairsAttempted: number;
  repairsSaved: number;
  retestsSucceeded: number;
  needsReviewCount: number;
  gamesSkipped?: number;
  maxBatchSize?: number;
  maxRunMinutes?: number;
  batchCount?: number;
  lastBatch?: AutomationBatchReport | null;
  readyToPublishCount?: number;
  oauthReconnectRequired: boolean;
  summary: string;
  errorMessage?: string;
}

export interface AutomationDashboardState {
  schedule: AutomationScheduleInfo;
  workerStatus: AutomationWorkerStatus;
  oauthReconnectRequired: boolean;
  currentGame: {
    id: string;
    title: string;
    orderIndex: number;
  } | null;
  storageStatus: AutomationStorageStatus;
  maxBatchSize: number;
  maxRunMinutes: number;
  totalPrivateDraftsDiscovered: number;
  gamesTested: number;
  gamesPassed: number;
  confirmedFailures: number;
  repairsAttempted: number;
  repairsSaved: number;
  successfulRetests: number;
  needsReviewCount: number;
  gamesSkipped: number;
  lastBatch: AutomationBatchReport | null;
  readyToPublishCount: number;
  readyToPublishQueue: ReadyToPublishItem[];
  needsReviewItems: Array<{
    gameId: string;
    title: string;
    orderIndex: number;
    reason?: string;
    completedAt?: string;
    repairSaved?: boolean;
    retestPassed?: boolean | null;
    repairAttempted?: boolean;
  }>;
  remainingQueueCount: number;
  remainingQueue: Array<{
    gameId: string;
    title: string;
    orderIndex: number;
    status: AutomationQueueItemStatus;
  }>;
  activeRun: AutomationRunReport | null;
  lastRunReport: AutomationRunReport | null;
  auditHistory: AutomationAuditEntry[];
  lockHolderId: string | null;
  publishingBlocked: true;
  separatePublishingActive: false;
  permanentNotice: string;
}

// --- Embedded AI Brain Interactive Chat Types (Strictly Read-Only) ---

export type AiBrainChatRole = 'user' | 'assistant';

export interface AiBrainChatMessage {
  id: string;
  conversationId: string;
  role: AiBrainChatRole;
  content: string;
  modelUsed: string | null;
  usedFallback: boolean;
  createdAt: string;
}

export interface AiBrainChatConversation {
  id: string;
  title: string;
  messageCount: number;
  lastMessagePreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiBrainChatConversationDetail extends AiBrainChatConversation {
  messages: AiBrainChatMessage[];
}


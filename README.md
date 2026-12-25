# Astrocade Connection Tester

**Astrocade Automatic Gameplay QA and Private-Draft Repair System** — a full-stack React/Vite and Express/TypeScript diagnostic and automated QA application for verifying connectivity with the official Astrocade MCP server (`https://mcp.astrocade.com/mcp`), testing games in headless Chromium via Playwright, repairing confirmed runtime bugs in eligible unpublished private drafts, and persisting durable worker state, reports, locks, and encrypted Astrocade OAuth credentials in the existing Cloud Firestore database through GitHub Actions Workload Identity Federation (WIF).

> **PERMANENT SAFETY RESTRICTIONS — PUBLISHING DISABLED**
>
> - **Publishing is permanently blocked** throughout this application (`publishingBlocked: true`).
> - **Published games must never be modified** (including published originals that have pending `unpublished_edits` or ambiguous visibility metadata).
> - **Only verified private-draft repairs may be saved** via `save_draft` after real Chromium gameplay execution confirms a bug (`FAIL` with concrete error evidence) and a fresh `sync_token` is verified.
> - **Permanently blocked MCP tools:** `publish_game`, `create_game`, `remix_game`, `restore_version`, `set_thumbnail`, `delete_game`, `update_game`, and `upload_asset` are hard-blocked at the safety layer (`src/lib/mcpSafety.ts`).
> - **Publishing is handled separately.** No automatic publishing functionality is permitted or active in this repository.

---

## 1. Project Overview

Astrocade Connection Tester connects to Astrocade's Streamable HTTP Model Context Protocol (MCP) endpoint using OAuth 2.0 + PKCE and executes automated end-to-end gameplay verification against real game bundles in isolated headless Chromium sandboxes.

Core capabilities:
- **OAuth 2.0 + PKCE & Dynamic Client Registration:** Server-side credential handling with AES-256-GCM encrypted token persistence in the existing Cloud Firestore database.
- **Gated Session Restoration:** Startup restores the existing encrypted OAuth snapshot and reports connection status without automatically accessing Astrocade. MCP connection and game-inventory loading remain disabled unless the deployment explicitly opts in with `VITE_ENABLE_STARTUP_ASTROCADE_ACCESS=true` after infrastructure and OAuth preflight checks.
- **Real Browser Gameplay QA:** Executes games in Playwright headless Chromium (`/qa-sandbox/:sandboxId/*`), discovers controls from source files, tests interactions, and captures screenshots and runtime diagnostics (`console`, `pageerror`, network failures).
- **Gated Private-Draft Repair & Retest:** Applies minimal validated patches only to verified private drafts with confirmed runtime bugs, saves via `save_draft`, and immediately re-pulls and retests in Chromium.
- **Durable QA & Audit Persistence:** Stores worker runs, per-game queue state, audit history, repair audit records, distributed locks, and encrypted OAuth snapshots in the existing Cloud Firestore database.

---

## 2. Architecture

| Component | Role |
|---|---|
| `server.ts` | Express + Vite dev/production entrypoint (`port 3000`). Configures `resolveOrRestoreSession`, OAuth callback routes (`/auth/callback`, `/auth/callback/`), MCP endpoints (`/api/mcp/connect`, `/api/mcp/games`, `/api/mcp/games/:gameId/pull`), QA & repair bridge routes, isolated `/qa-sandbox/:sandboxId/*` asset server, and read-only `/api/health` and `/api/automation/db-health` diagnostics. |
| `src/App.tsx` | Primary React dashboard. Runs the sequenced mount bootstrap via `src/lib/connectionBootstrap.ts`, manages UI state without leaking tokens to the browser, and wires telemetry cards, QA batch controls, game inspector, QA reports, and repair audit views. |
| `src/server/astrocadeMcp.ts` | Server-side OAuth + MCP lifecycle manager (`@modelcontextprotocol/sdk`). Implements `restoreSessionOnStartup`, `resolveBrowserSession`, per-session in-flight MCP connection deduplication (`connectInFlightBySessionId`), confirmed OAuth expiration vs. transient error discrimination, `fetchMyGames`, `pullSelectedGame`, and strict `saveDraftForQa` safety checks. |
| `src/server/qaManager.ts` | Interactive QA and batch execution coordinator. Synchronizes inventory, executes single-game tests (`testSingleGame`) and manual draft repairs (`repairSingleGame`), manages pause/stop/resume batch loops, and persists QA reports/batch progress. |
| `src/server/repairBridge.ts` | Independent verification and audit bridge for structured QA reports (`validateAndReceiveQaReport`, `evaluateRepairEligibility`, `processReportIndependentVerificationAndRepair`). Re-verifies game files via `pull_game`, enforces `private_draft` + `FAIL` + `confirmed_errors` eligibility, applies repairs, saves via `save_draft`, and retests in Chromium. |
| `src/server/repairService.ts` | Targeted repair generator (`generateTargetedPrivateDraftRepair`). Uses `@google/genai` (when `GEMINI_API_KEY` is configured) with strict guards against non-private drafts, zero-bug reports, missing files, excessive truncation (`< 50%` original length), and invalid JavaScript syntax. |
| `src/lib/qaEngine.ts` | Pure QA analysis and state helpers: control discovery (`discoverControlsFromSource`), game categorization, outcome classification (`PASS`, `FAIL`, `NEEDS_REVIEW`, `REPAIRED_RETEST_PASSED`), legacy report reclassification, batch queue progression, and summary metrics. |
| `src/lib/mcpSafety.ts` | Security and safety enforcement layer. Enforces `ALLOWED_MCP_TOOLS` (`list_my_games`, `pull_game`), `PERMANENTLY_BLOCKED_TOOLS`, `assertQaToolAllowed`, `isPrivateDraftEligible`, `verifyStrictPrivateUnpublishedDraft`, paginated response parsers, and secret/URI redaction (`sanitizeDiagnosticText`). |
| `src/server/durableStore.ts` | Active durable-store selection and Firestore REST adapter. Uses GitHub OIDC → Google STS → service-account impersonation for short-lived WIF access, persists worker state/locks/reports/audits, and encrypts OAuth credentials server-side. |
| `src/server/neonStore.ts` | Legacy Neon/PostgreSQL adapter retained for compatibility and regression tests. It is not the active backend in the Firestore-configured GitHub Actions workflows. |
| `src/server/automationWorker.ts` | Unattended sequential QA worker (`AutomationWorker`, `concurrency = 1`). Filters strictly to unpublished private drafts, verifies fresh `sync_token` per draft, enforces `WORKER_MAX_MINUTES_PER_RUN` checkpoints, pauses safely on expired OAuth, and stages `PASS` / `REPAIRED_RETEST_PASSED` drafts in `ready_to_publish_queue` while keeping publishing permanently blocked. |

---

## 3. Database and Security

### Active Durable Storage: Existing Cloud Firestore Database
The GitHub Actions infrastructure and QA workflows use the already-provisioned Firestore Native database in project `gen-lang-client-0360512290`, database `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`, region `europe-west2`. The workflows select Firestore explicitly and authenticate through GitHub OIDC → Google Security Token Service → narrowly scoped service-account impersonation (WIF). No service-account JSON key is required, and the workflow does not create, delete, or recreate a database.

The Firestore durable store persists automation state, worker leases/locks, control signals, queue metadata, Direct Inventory reports, repair-audit records, AI Brain conversations, and the encrypted Astrocade OAuth credential envelope. The principal credential document is `astrocade_qa_automation/oauth_credentials`; related state and lock documents are stored under `astrocade_qa_automation`.

The legacy `src/server/neonStore.ts` adapter and `pg` dependency remain in the repository for compatibility and regression coverage. They are not the active storage path in the Firestore-configured GitHub Actions workflows. Do not add `DATABASE_URL` to those workflows or reactivate a Neon migration as part of the current integration.

The selected database reports `freeTier=false` and `freeTierLimited=true`. The latter identifies the documented Google AI Studio AI shared quota, which does not require Cloud Billing but has shared daily limits. The WIF preflight verifies this eligibility before writes; it does not switch databases or enable billing.

### Encrypted OAuth Credential Storage
As implemented in `src/server/storeShared.ts` and `src/server/durableStore.ts`:
- OAuth tokens, client registration metadata, redirect URI, and discovery metadata (`OAuthCredentialSnapshot`) are encrypted server-side before storage in `oauth_credentials` using **AES-256-GCM** (`crypto.createCipheriv('aes-256-gcm', key, iv)`).
- Each encrypted record generates a fresh 12-byte random IV and stores `{ alg: 'aes-256-gcm', iv, tag, ciphertext }`.
- The 256-bit encryption key is derived via SHA-256 from `AUTOMATION_TOKEN_KEY` (required minimum 16 non-placeholder characters; 64-character hex recommended).
- Decrypted tokens remain strictly server-side in `ServerSession` and are never serialized to browser responses or diagnostic logs.
- The server-owned `astrocade_qa_automation/oauth_credentials` document is authoritative when present. If absent, an authenticated user can explicitly upload an owner-scoped mirror at `astrocade_oauth_credentials/{uid}`; the browser receives ciphertext only.
- Firestore rules allow a verified owner to create/update only their own envelope. Browser get/list/delete are denied. GitHub Actions uses WIF to read and decrypt one mirror; multiple mirrors or malformed envelopes fail closed.

### Environment Variables (Placeholders Only)
Configure these in your deployment secrets manager or local `.env` (never commit real values):

| Variable | Purpose | Example Placeholder |
|---|---|---|
| `DURABLE_STORE_BACKEND` | Selects the active shared durable store; use `firestore` for the existing automation backend. | `firestore` |
| `FIRESTORE_PROJECT_ID` | Existing Google Cloud project used by the automation worker. | `gen-lang-client-0360512290` |
| `FIRESTORE_DATABASE_ID` | Existing Firestore Native database; do not create or switch databases. | `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197` |
| `FIRESTORE_WIF_PROVIDER` | Existing Google Workload Identity Provider resource name (or the documented `GCP_WORKLOAD_IDENTITY_PROVIDER` alias). | `projects/…/locations/global/workloadIdentityPools/…/providers/…` |
| `FIRESTORE_SERVICE_ACCOUNT` | Existing least-privilege service account (or the documented `GCP_SERVICE_ACCOUNT` alias). | `automation-worker@PROJECT_ID.iam.gserviceaccount.com` |
| `AUTOMATION_TOKEN_KEY` | Secret used to derive the AES-256-GCM key for encrypting/decrypting the Firestore `oauth_credentials` document. It must match the key used when the credentials were saved. | `CHANGE_ME_AUTOMATION_TOKEN_KEY` |
| `SCHEDULER_SECRET` | Shared secret (`x-scheduler-token` or `Authorization: Bearer ...`) required by scheduled worker triggers (`POST /api/automation/scheduler/trigger`) and remote health checks (`GET /api/automation/db-health`). | `CHANGE_ME_SCHEDULER_SECRET` |
| `VITE_FIREBASE_API_KEY` | Public Firebase Web SDK key for browser sign-in; it is not server-side Firestore authorization. | `CHANGE_ME_FIREBASE_WEB_API_KEY` |
| `FIRESTORE_OAUTH_OWNER_UID` | Firebase Auth UID whose encrypted OAuth mirror the GitHub WIF worker is allowed to restore. Required whenever a browser-authenticated mirror exists or is used; primary-only storage can work without it. | `CHANGE_ME_FIREBASE_AUTH_UID` |

Additional variables documented in `.env.example`:
- `GEMINI_API_KEY="MY_GEMINI_API_KEY"` — used by `src/server/repairService.ts` for targeted private-draft repairs.
- `APP_URL="MY_APP_URL"` — public base URL used to construct `${APP_URL}/auth/callback`.
- `WORKER_MAX_MINUTES_PER_RUN="55"` — soft per-run time budget before clean checkpoint pause.
- `EXTERNAL_SCHEDULER_CONFIGURED="false"` — set to `"true"` once an external schedule (`cron-job.org` -> GitHub Actions) is active.
- `FIREBASE_PROJECT_ID` is browser Firebase configuration only; it does not prove server-side Firestore IAM access. GitHub Actions uses WIF and the explicit `FIRESTORE_PROJECT_ID` / `FIRESTORE_DATABASE_ID` settings.

---

## 4. Astrocade Connection & Session Restoration

### OAuth Authentication & Automatic Startup Restoration
- Interactive sign-in uses OAuth 2.0 + PKCE (`scope: creator`) via `/api/oauth/start` and `/auth/callback` (and `/auth/callback/`).
- On server startup (`server.ts`), `restoreSessionOnStartup()` loads and decrypts the latest available credential snapshot into an in-memory `ServerSession`. In AI Studio preview, if server IAM is unavailable, the authenticated browser can explicitly hand off only an AES-256-GCM ciphertext envelope to the existing Firestore database; the GitHub worker restores it through WIF.
- On HTTP requests, a shared `resolveOrRestoreSession(req, res)` helper is used consistently across `/api/status`, `/api/compatibility`, `/api/qa/browser-health`, `/api/mcp/connect`, `/api/mcp/games`, and `/api/mcp/games/:gameId/pull`, ensuring stale or missing browser cookies resolve cleanly without masking an active authenticated session or triggering unnecessary re-logins.

### Sequenced Frontend Bootstrap & Deduplication
On mount or browser refresh, `src/App.tsx` runs `runSequencedAppBootstrap()` (`src/lib/connectionBootstrap.ts`) rather than firing racing requests:
1. **Session & Auth First:** Calls `GET /api/status` first to establish `sessionId` and current auth state.
2. **Diagnostics Second:** Runs `GET /api/compatibility` and `GET /api/qa/browser-health` using `mergeDiagnosticState()`, preventing slower probe responses from regressing newer connection or inventory state.
3. **Explicitly Gated MCP Connection:** MCP connection is disabled by default. It runs only when `VITE_ENABLE_STARTUP_ASTROCADE_ACCESS=true` is explicitly enabled after Firestore infrastructure and encrypted OAuth restoration have passed preflight.
4. **Explicitly Gated Inventory Access:** Game inventory is not loaded during infrastructure repair. It can be requested only after the explicit startup-access opt-in and successful OAuth/MCP checks. A legitimately empty 0-game account (`inventoryLoaded: true, games: []`) is treated as loaded and does not trigger retry loops.
5. **Server-Side Deduplication:** `connectAndDiscoverMcp()` in `src/server/astrocadeMcp.ts` deduplicates concurrent per-session handshakes via `connectInFlightBySessionId` and reuses an already active `mcpClient` instead of tearing down working connections on repeated calls.

### Reconnecting After Genuine OAuth Expiration
- `connectAndDiscoverMcp()`, `fetchMyGames()`, and `pullSelectedGame()` distinguish **confirmed OAuth expiration/revocation** (`UnauthorizedError`, `InvalidGrantError`, `InvalidClientError`, `UnauthorizedClientError`, HTTP `401`, `invalid_grant`, `invalid_token`) from **temporary network/outage or database failures** (`ETIMEDOUT`, `ECONNRESET`, `502`/`503`/`504`, `429`, Firestore errors).
- Temporary outages preserve persisted Firestore credentials and keep `oauthStatus: 'authenticated'`.
- Only confirmed expiration/revocation clears persisted OAuth tokens, sets `oauthExpired: true`, marks `checks.oauth_auth` as `'failed'`, and surfaces **Session Expired** + **Reconnect to Astrocade** buttons in `StatusCards`, `ErrorPanel`, and `GamesInventoryTable`.

---

## 5. Permanent Safety Restrictions

All automated and interactive QA paths enforce the following non-negotiable rules:
1. **No Publishing:** `publish_game` is permanently forbidden in `src/lib/mcpSafety.ts`, `src/server/astrocadeMcp.ts`, `src/server/automationWorker.ts`, and `server.ts` (`publishingBlocked: true`).
2. **No Modification of Published Games:** `isPrivateDraftEligible()` and `verifyStrictPrivateUnpublishedDraft()` reject any published game, including published originals carrying `unpublished_edits`, and any record with missing or ambiguous visibility metadata.
3. **Private-Draft Repairs Only on Confirmed Bugs:** `save_draft` requires `isPrivateDraftEligible === true`, `qa_status === 'FAIL'` with confirmed runtime/asset/control evidence (`confirmed_errors.length > 0`), and a verified fresh `sync_token` from `pull_game`.
4. **Separate Publishing Workflow:** `ready_to_publish_queue` records drafts that passed QA (`PASS` or `REPAIRED_RETEST_PASSED`) with `separatePublishingActive: false`. Publishing itself is completely outside this application.
5. **No Unverified AI Repairs:** Inconclusive (`NEEDS_REVIEW`) runs with zero confirmed errors cannot trigger automatic code edits.

---

## 6. QA and Repair Workflow

1. **Inventory Loading:** `fetchMyGames()` runs paginated read-only `list_my_games` calls (`page_size = 100`) and synchronizes the catalog into `qaManager`.
2. **Game Testing (`pull_game` + Playwright):** `pullGameForQa()` retrieves the game source files and fresh `sync_token`. `browserRunner.ts` serves local bundles via `/qa-sandbox/:sandboxId/*` (or tests hosted URLs) in headless Chromium, executes source-discovered controls (`src/lib/qaEngine.ts`), and collects console/page/network errors and screenshots.
3. **Verified Bug Detection:** Runs are classified deterministically:
   - `PASS`: Loaded and verified real gameplay without critical errors.
   - `FAIL`: Confirmed runtime crash, asset load failure, broken controls, or frozen gameplay.
   - `NEEDS_REVIEW`: Zero confirmed errors, but gameplay checks were inconclusive (never falsely auto-repaired).
4. **Private-Draft Repair (`save_draft`):** Only eligible private drafts with `FAIL` + confirmed bugs enter `repairService.ts` -> syntax & non-truncation validation -> MCP `save_draft` with `sync_token`.
5. **Retesting & Final Status:** Saved drafts are re-pulled (`pull_game`) and re-tested in Chromium. Passing retests become `REPAIRED_RETEST_PASSED`; failing or uncertain retests become `NEEDS_REVIEW`.
6. **Reporting & Queue Safety:** Structured reports flow through `repairBridge.ts` and persist to Firestore (`repair_audit_records`). Unattended batch runs (`automationWorker.ts`) process strictly one game at a time (`concurrency = 1`), acquire an atomic Firestore worker-lock lease, obey `pause`/`stop` control signals, and checkpoint cleanly when approaching `WORKER_MAX_MINUTES_PER_RUN`.

---

## 7. Direct Inventory Test & Repair (Queue-Independent)

The dashboard includes a separate **Direct Inventory Test & Repair** action. It refreshes the live Astrocade inventory using `list_my_games` with queue synchronization explicitly disabled, then tests eligible private unpublished drafts directly with `pull_game` and real Playwright/Chromium gameplay.

- It does not call `resumePausedQueue`, `startOrResumeBatch`, or mutate the legacy QA batch queue, queue checkpoints, or queue history.
- Direct-run reports are stored separately in `.qa-data/direct-inventory-reports.json`.
- Only strict private unpublished drafts are eligible. Published games and ambiguous visibility records are skipped.
- Repairs require actual gameplay execution, `FAIL`, and concrete bug evidence.
- After `save_draft`, the service re-pulls the game and compares every persisted file byte-for-byte with the proposed patch. A mismatch prevents retesting and is marked `NEEDS_REVIEW`.
- Only the re-pulled persisted files are used for the post-save Chromium retest.
- Publishing and all unrelated MCP mutation tools remain blocked.

API:
- `POST /api/qa/direct-inventory/run` with optional `{ "autoRepair": true, "maxGames": 25 }` (default and maximum: 25 private drafts per request; repair target: 10 independently saved, re-pulled, and Chromium-retested drafts).
- `GET /api/qa/direct-inventory/reports` returns the independent report store.

The feature does not start automatically and does not alter the existing scheduler or the separate game-creation/publishing schedule.

---

## 8. Scheduling

- `.github/workflows/daily-astrocade-qa.yml` defines the GitHub Actions workflow (`Daily Astrocade Private-Draft QA`) running `scripts/runDailyQaWorker.ts` with `concurrency` capped at 1 (`cancel-in-progress: false`).


---

## 8. Installation and Configuration

### Prerequisites
- Node.js 22+
- Chromium system dependencies for Playwright (`playwright-core`)
- The existing Firestore Native database and GitHub Actions WIF configuration
- `AUTOMATION_TOKEN_KEY` for server-side OAuth credential encryption
- `SCHEDULER_SECRET` for authenticated worker and health endpoints

### Setup Steps
1. **Install dependencies:**

```bash
npm ci
```

2. **Install Playwright Chromium browser binaries** (if not already present in the environment; optionally set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to point to an existing Chromium binary):

```bash
npx playwright-core install --with-deps chromium
```

3. **Create a local environment file** from `.env.example` and replace placeholder values in your secrets manager (never commit `.env`):

```bash
cp .env.example .env
```

4. **Start the development server** (runs Express + Vite middleware on port `3000`):

```bash
npm run dev
```

5. **Build and run in production** (optional):

```bash
npm run build
npm run start
```

### Available Package Scripts (`package.json`)

| Command | Script | Description |
|---|---|---|

## Repair Provider Order and Firecrawl

The repair-provider order is Cloudflare Workers AI → Gemini → Groq → enabled Theta → OpenRouter (final fallback). Cloudflare is the primary repair provider; Theta is skipped when its configured health/quota check fails rather than being retried repeatedly. Firecrawl is a separate auxiliary research/search integration, not a repair provider or part of the fallback order. Configure the relevant provider credentials as GitHub Actions secrets; never place secret values in the repository. OpenRouter is restricted to explicitly free routes (`:free`, `openrouter/free`, or catalogue models whose prompt and completion prices are both zero); paid models are never attempted. A generic provider HTTP 429 rotates to another bounded free candidate, while clear account-wide quota, balance, billing, or payment errors stop OpenRouter rotation.

Run the existing **Repair Provider Preflight (No Game Access)** workflow to test providers live without accessing Astrocade or changing games. Cloudflare receives its own 120-second repair timeout, and quota/authentication or missing-model failures open a per-batch circuit so a failing provider is not repeatedly called for every game.


## Firebase dashboard and encrypted OAuth mirror

The optional dashboard mirror uses the Firebase browser SDK and Google Sign-In. Dashboard summaries are written under owner-scoped `/users/{uid}/...` documents.

OAuth credential handoff is separate and write-only:
- The authenticated app server creates an AES-256-GCM envelope using the server-only `AUTOMATION_TOKEN_KEY`.
- The browser receives ciphertext only, then writes the envelope to `/astrocade_oauth_credentials/{uid}`.
- Firestore rules allow a verified owner to create/update only their own envelope. Browser reads, lists and deletes are denied.
- The GitHub Actions worker uses WIF to read and decrypt only the mirror whose document ID matches the configured `FIRESTORE_OAUTH_OWNER_UID` Firebase Auth UID. Other verified Firebase users' mirrors are ignored and can never become the worker credential source. The existing server-owned `astrocade_qa_automation/oauth_credentials` document remains usable when present. If the primary document is absent and the owner UID is not configured, mirror restoration fails closed.
- Raw access tokens, refresh tokens, PKCE verifiers and the encryption key are never sent to or stored in browser-readable Firestore documents.

The Firebase web API key is supplied through `VITE_FIREBASE_API_KEY`; do not commit it or any OAuth secrets. `firebase.json` and `.firebaserc` point only to the existing project and database. CI does not deploy Firestore rules. Review the currently deployed rules before deploying `firestore.rules`.

The authenticated app server exposes sanitized QA report summaries to the browser. In AI Studio preview, if the server lacks Firestore IAM, it serves its local report snapshot and the browser writes the owner-scoped mirror directly through Firebase Auth. Worker WIF readiness remains separate; a successful browser write alone does not prove worker credential restoration. The readiness gate accepts either the standard Firestore free tier or the documented Google AI Studio AI shared quota (`freeTierLimited=true`), which has daily caps and does not require a Cloud Billing account.

The encrypted OAuth handoff is explicit and user-initiated. It does not start game QA or publish games.

**Node/lockfile compatibility:** do not copy the newer AI Studio export's dependency manifests over the live repository. That export pins Firebase 13.5.1, whose locked `@firebase/*` packages declare Node.js `>=24.12.0`; the existing validation and worker workflows still use Node.js 22. The live repository intentionally pins Firebase 12.17.1, whose locked Firebase packages declare Node.js `>=20.0.0`. The current npm lockfile and Bun lockfile are aligned with `package.json`, and the Node 22 `npm ci` validation passes. Keep both lockfiles synchronized and only reconsider Firebase 13 after an explicit Node 24.12+ migration is tested across all workflows.


### Authentication-only preview bootstrap (opt-in)

The AI Studio preview can lack server-side Firestore IAM, which otherwise prevents OAuth initiation before the browser can perform the encrypted credential handoff. For that environment only, an operator may explicitly set `ASTROCADE_PREVIEW_OAUTH_HANDOFF=true`.

- Default is disabled. The normal durable Firestore OAuth flow is unchanged unless the flag is explicitly enabled.
- OAuth start and callback keep PKCE state and tokens in the same server process only; a process restart or callback routed to another instance fails closed and requires a fresh sign-in.
- Token persistence and credential clearing are suppressed for these ephemeral sessions. The server returns only an AES-256-GCM envelope from the existing explicit handoff endpoint; the browser's separate Firebase-authenticated action writes that ciphertext to the owner-scoped mirror.
- The callback does not notify or resume the automation worker.
- After the browser writes the encrypted mirror, use the existing `.github/workflows/check-oauth-key.yml` workflow. It checks WIF access and decrypts the existing credential in read-only mode; it creates no worker locks or synthetic reports and does not call Astrocade or inspect inventory.
- While enabled, MCP inventory, QA, repair, AI execution and worker mutation endpoints are blocked. Publishing remains blocked.
- This mode is not a production multi-instance OAuth design. Use a stable public HTTPS `APP_URL` callback and complete the explicit encrypted credential sync. GitHub Actions WIF must then independently verify Firestore access, decryptability and OAuth restoration before any game operation is enabled.
- Firestore rules still require a separately reviewed deployment, and the browser Firebase SDK requires the existing project's `VITE_FIREBASE_API_KEY`. This code change does not deploy rules or change IAM, billing, databases or secrets.


Set `FIRESTORE_OAUTH_OWNER_UID` as a GitHub repository variable when using the browser-authenticated mirror. It must match the Firebase Auth UID shown for the intended owner account in the dashboard. This is an identity allowlist, not a secret. Do not guess it; if it is absent, the worker will not restore an owner-scoped mirror.


## AI Studio preview OAuth handoff without server Firestore IAM

The AI Studio preview may not have permission to access the existing Firestore database directly. In that environment only, set `ASTROCADE_PREVIEW_OAUTH_HANDOFF=true` alongside the existing `AUTOMATION_TOKEN_KEY`. The opt-in is limited to development/test, is unavailable in production and GitHub Actions, and is disabled during read-only preflight or scheduled execution. It stores the pending PKCE/OAuth snapshot in the preview's local encrypted store at `.qa-data/preview-oauth`; directory and temporary-file permissions are restricted on POSIX systems.

After OAuth succeeds, return to the dashboard and use **Sync encrypted OAuth credentials**. The browser uploads only the AES-256-GCM ciphertext envelope to the existing owner-scoped Firestore mirror. GitHub Actions restores it through the existing WIF identity and requires `FIRESTORE_OAUTH_OWNER_UID` to match the Firebase Auth UID. A successful browser write alone does not prove worker credential restoration; the read-only GitHub OAuth preflight must verify decryption before game access is enabled.

Preview mode is authentication-only: MCP, inventory, QA, repairs, worker controls and publishing remain blocked. No second database or paid service is introduced.

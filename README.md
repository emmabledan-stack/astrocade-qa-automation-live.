# Astrocade Connection Tester

**Astrocade Automatic Gameplay QA and Private-Draft Repair System** — a full-stack React/Vite and Express/TypeScript diagnostic and automated QA application for verifying connectivity with the official Astrocade MCP server (`https://mcp.astrocade.com/mcp`), testing games in headless Chromium via Playwright, repairing confirmed runtime bugs in eligible unpublished private drafts, and persisting durable state in the existing Firestore database through GitHub Actions WIF.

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
- **OAuth 2.0 + PKCE & Dynamic Client Registration:** Server-side credential handling with AES-256-GCM encrypted Firestore token persistence.
- **Automatic Session & Inventory Restoration:** Sequenced startup and browser-mount initialization restores OAuth, reconnects MCP, and loads the game inventory automatically without manual refresh clicks.
- **Real Browser Gameplay QA:** Executes games in Playwright headless Chromium (`/qa-sandbox/:sandboxId/*`), discovers controls from source files, tests interactions, and captures screenshots and runtime diagnostics (`console`, `pageerror`, network failures).
- **Gated Private-Draft Repair & Retest:** Applies minimal validated patches only to verified private drafts with confirmed runtime bugs, saves via `save_draft`, and immediately re-pulls and retests in Chromium.
- **Durable QA & Audit Persistence:** Stores worker runs, per-game queue state, audit history, repair audit records, distributed locks, and encrypted OAuth snapshots in the existing Firestore database.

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
| `src/server/durableStore.ts` | Active Firestore REST durable store with GitHub Actions WIF, no-cost quota preflight, worker locks, queue/audit persistence and encrypted OAuth restoration. |
| `src/server/neonStore.ts` | Dormant legacy Neon adapter retained for compatibility tests only; it is not selected by the active default runtime. |
| `src/server/automationWorker.ts` | Unattended sequential QA worker (`AutomationWorker`, `concurrency = 1`). Filters strictly to unpublished private drafts, verifies fresh `sync_token` per draft, enforces `WORKER_MAX_MINUTES_PER_RUN` checkpoints, pauses safely on expired OAuth, and stages `PASS` / `REPAIRED_RETEST_PASSED` drafts in `ready_to_publish_queue` while keeping publishing permanently blocked. |

---

## 3. Database and Security

### Firestore WIF Persistence (Active)
`createDefaultDurableStore()` selects the existing Firestore database when server-side Firestore is explicitly configured or GitHub Actions WIF is available. The worker authenticates with the existing `github-actions` workload identity provider and service account; no service-account key file is committed.

The active database is:
- Project: `gen-lang-client-0360512290`
- Database: `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`
- Region: `europe-west2`

The no-billing preflight accepts either standard Firestore free tier (`freeTier=true`) or the documented Google AI Studio AI shared quota (`freeTierLimited=true`). The shared quota has daily caps and does not require Cloud Billing. All writes remain behind the eligibility and connectivity checks. Stale `DATABASE_URL` values are ignored; Neon is not selected as an active backend.

### Encrypted OAuth Credential Storage
As implemented in `src/server/storeShared.ts` and `src/server/durableStore.ts`:
- OAuth tokens, client registration metadata, redirect URI, PKCE state and discovery metadata (`OAuthCredentialSnapshot`) are encrypted server-side using **AES-256-GCM**.
- Each encrypted record uses a fresh 12-byte random IV and stores `{ alg: 'aes-256-gcm', iv, tag, ciphertext }`.
- The 256-bit encryption key is derived via SHA-256 from `AUTOMATION_TOKEN_KEY` (minimum 16 non-placeholder characters; 64-character hex recommended).
- The server-owned `astrocade_qa_automation/oauth_credentials` document is authoritative when present. If absent, the worker can restore one owner-scoped write-only mirror from `astrocade_oauth_credentials/{uid}`.
- The browser mirror contains only envelope fields and is not readable, listable or deletable by browser clients. Decrypted tokens remain server-side and are never serialized to browser responses or diagnostic logs.

### Environment Variables (Placeholders Only)
Configure these in the deployment secrets manager or local `.env` (never commit real values):

| Variable | Purpose | Example Placeholder |
|---|---|---|
| `FIRESTORE_PROJECT_ID` | Explicit server-side Firestore project selector (not the browser SDK project ID). | `gen-lang-client-0360512290` |
| `FIRESTORE_DATABASE_ID` | Existing Firestore database ID. | `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | Existing GitHub OIDC/WIF provider resource name (repository variable/secret). | `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-actions/providers/github` |
| `GCP_SERVICE_ACCOUNT` | Existing WIF service account email (repository variable/secret). | `astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com` |
| `AUTOMATION_TOKEN_KEY` | Server-only AES-256-GCM key; must match between the app server and GitHub worker. | `CHANGE_ME_AUTOMATION_TOKEN_KEY` |
| `SCHEDULER_SECRET` | Shared secret for scheduler triggers and remote health checks. | `CHANGE_ME_SCHEDULER_SECRET` |
| `VITE_FIREBASE_API_KEY` | Public Firebase Web SDK key for browser sign-in; do not use it as server-side Firestore authorization. | `CHANGE_ME_FIREBASE_WEB_API_KEY` |

Additional variables documented in `.env.example`:
- `GEMINI_API_KEY` — Gemini repair fallback.
- `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` — first repair provider.
- `GROQ_API_KEY`, `THETA_API_KEY`, and `OPENROUTER_API_KEY` — ordered fallback providers.
- `FIRECRAWL_API_KEY` — auxiliary public research only.
- `APP_URL` — public base URL used to construct `${APP_URL}/auth/callback`.
- `WORKER_MAX_MINUTES_PER_RUN` — soft per-run time budget before clean checkpoint pause.
- `EXTERNAL_SCHEDULER_CONFIGURED` — indicates whether an external schedule is active.

`FIREBASE_PROJECT_ID` is browser Firebase configuration only; it does not prove that the server has Firestore IAM access. GitHub Actions uses WIF for server-side Firestore access.

---

## 4. Astrocade Connection & Session Restoration

### OAuth Authentication & Automatic Startup Restoration
- Interactive sign-in uses OAuth 2.0 + PKCE (`scope: creator`) via `/api/oauth/start` and `/auth/callback` (and `/auth/callback/`).
- On server startup (`server.ts`), `restoreSessionOnStartup()` loads and decrypts the latest credential snapshot from Firestore (or the local encrypted preview store until the write-only mirror is uploaded) into an in-memory `ServerSession` (`oauthStatus: 'authenticated'`, `oauth_auth` check marked `'passed'`).
- On HTTP requests, a shared `resolveOrRestoreSession(req, res)` helper is used consistently across `/api/status`, `/api/compatibility`, `/api/qa/browser-health`, `/api/mcp/connect`, `/api/mcp/games`, and `/api/mcp/games/:gameId/pull`, ensuring stale or missing browser cookies resolve cleanly without masking an active authenticated session or triggering unnecessary re-logins.

### Sequenced Frontend Bootstrap & Deduplication
On mount or browser refresh, `src/App.tsx` runs `runSequencedAppBootstrap()` (`src/lib/connectionBootstrap.ts`) rather than firing racing requests:
1. **Session & Auth First:** Calls `GET /api/status` first to establish `sessionId` and current auth state.
2. **Diagnostics Second:** Runs `GET /api/compatibility` and `GET /api/qa/browser-health` using `mergeDiagnosticState()`, preventing slower probe responses from regressing newer connection or inventory state.
3. **Auto-Connect MCP:** If `oauthStatus === 'authenticated'` and `!oauthExpired`, automatically calls `POST /api/mcp/connect` (`StatusCards` displays `"OAuth verified · Initializing MCP connection"` while connecting).
4. **Auto-Load Inventory:** Once `mcpStatus === 'connected'`, automatically calls `POST /api/mcp/games` if `!inventoryLoaded`. A legitimately empty 0-game account (`inventoryLoaded: true, games: []`) is treated as loaded and does not trigger retry loops.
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
6. **Reporting & Queue Safety:** Structured reports flow through `repairBridge.ts` and persist to Firestore (`repair_audit_records`). Unattended batch runs (`automationWorker.ts`) process strictly one game at a time (`concurrency = 1`), acquire an atomic Firestore `worker_locks` lease, obey `pause`/`stop` control signals, and checkpoint cleanly when approaching `WORKER_MAX_MINUTES_PER_RUN`.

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
- Existing Firestore database in `gen-lang-client-0360512290` and GitHub Actions Workload Identity Federation (WIF).
- AES-256-GCM secret (`AUTOMATION_TOKEN_KEY`) configured in the server and GitHub Actions secrets.
- No Neon database is required; Neon remains dormant legacy compatibility/test code only.

### Setup Steps
1. **Install dependencies:**

```bash
bun install --frozen-lockfile
```

2. **Install Playwright Chromium browser binaries** (if not already present in the environment; optionally set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to point to an existing Chromium binary):

```bash
bunx playwright-core install --with-deps chromium
```

3. **Create a local environment file** from `.env.example` and replace placeholder values in your secrets manager (never commit `.env`):

```bash
cp .env.example .env
```

4. **Start the development server** (runs Express + Vite middleware on port `3000`):

```bash
bun run dev
```

5. **Build and run in production** (optional):

```bash
bun run build
bun run start
```

### Available Package Scripts (`package.json`)

| Command | Script | Description |
|---|---|---|

## Repair provider fallback and Firecrawl research

The repair provider order is **Cloudflare Workers AI → Gemini → Groq → Theta → OpenRouter**. Providers that fail quota/authentication preflight are skipped for the batch; the worker does not repeatedly retry a provider that has exhausted its balance.

Firecrawl remains an auxiliary research service for gathering public context. It is not a repair-generation provider and does not replace the configured AI fallback chain.

Run the existing **Repair Provider Preflight (No Game Access)** workflow to test provider readiness without accessing Astrocade or changing games.


## Firebase dashboard and encrypted OAuth mirror

The optional dashboard mirror uses the Firebase browser SDK and Google Sign-In. Dashboard summaries are written under owner-scoped `/users/{uid}/...` documents.

OAuth credential handoff is separate and write-only:
- The authenticated app server creates an AES-256-GCM envelope using the server-only `AUTOMATION_TOKEN_KEY`.
- The browser receives ciphertext only, then writes the envelope to `/astrocade_oauth_credentials/{uid}`.
- Firestore rules allow a verified owner to create/update only their own envelope. Browser reads, lists and deletes are denied.
- The GitHub Actions worker uses WIF to read the mirror and decrypt it server-side. The existing server-owned `astrocade_qa_automation/oauth_credentials` document remains authoritative when present. Ambiguous multiple mirrors fail closed.
- Raw access tokens, refresh tokens, PKCE verifiers and the encryption key are never sent to or stored in browser-readable Firestore documents.

The Firebase web API key is supplied through `VITE_FIREBASE_API_KEY`; do not commit it or any OAuth secrets. `firebase.json` and `.firebaserc` point only to the existing project and database. CI does not deploy Firestore rules. After reviewing the currently deployed rules and obtaining approval, deploy with `npx firebase-tools deploy --only firestore:rules --project gen-lang-client-0360512290`. This replaces the rules for the configured existing database; it does not create a database or enable billing. Do not run this command until the live rules have been reviewed.

GitHub Actions continues to use Workload Identity Federation (WIF) for server-side Firestore access. The dashboard summary mirror and encrypted OAuth handoff are distinct from worker WIF; a successful browser write alone does not prove worker restoration.

The readiness gate accepts either the standard Firestore free tier or the documented Google AI Studio AI shared quota (`freeTierLimited=true`). AI shared quota has daily caps and does not require a Cloud Billing account. The dashboard summary mirror remains disabled when server-side readiness fails; the encrypted OAuth handoff is an explicit, user-initiated write-only action.

Neither mirror starts game QA or publishes games.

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
- The server-owned `astrocade_qa_automation/oauth_credentials` document and the single configured-owner mirror are compared by `savedAt`; the newer valid encrypted snapshot is restored. The browser mirror is accepted only when its document ID and `ownerId` match `FIRESTORE_OAUTH_OWNER_UID`.
- Firestore rules allow a verified owner to create/update only their own envelope. Browser get/list/delete are denied. GitHub Actions uses WIF to read and decrypt the configured owner's mirror; missing/mismatched owners, multiple mirrors, malformed envelopes, or invalid timestamps fail closed.
OAuth initiation restores the existing encrypted snapshot before writing new PKCE state. Denied/malformed callbacks clear only the matching pending state while preserving valid access/refresh tokens. Current in-memory valid tokens are not replaced with an older stored pair.
PR #320 has merged: stale denied callbacks must match the exact persisted pending state even when a newer completed snapshot has no pending PKCE fields, and confirmed-expired sessions are not rehydrated from older stored tokens.
PR #324 merged at `375336d0dbb0a021b49031f3efbb7d8b143ef2ca`, adding persisted PKCE-state and expiry checks before encrypted credential writes. PR #332 then merged at `633aa85f8b12a6fc86e0bece6c601ecdbf6f60a1`, adding Firestore `currentDocument.updateTime` preconditions for updates to the primary encrypted OAuth document and `currentDocument.exists=false` for creation. Its CI passed all four workflows; the new concurrency test passed in QA Code Validation (394/394) and Direct Inventory QA validation (309/309). This prevents a stale primary-document write from overwriting a concurrent primary update. It is not a single transaction across the primary document and the separate browser mirror collection.
PR #325 has merged at `409018d276ff1e3a6740cfee8f00c05a55f1a429`. The repository now declares Node.js `>=22.18.0`; the Node 22.18.0 CI job passed `npm ci`, lint, and build, and the full repository/QA/Direct Inventory/Theta validation workflows passed.

PR #326 established the unified `Astrocade One-Run QA & Repair` workflow. PR #336 is merged and binds persistent game access to the exact repository-owner actor plus `ASTROCADE_GAME_ACCESS_APPROVED=true`; the one-run router bypass remains restricted to `github-actions[bot]` with `owner_approved=true`. PR #339 is merged: the workflow hard-caps each run at 30 eligible private unpublished drafts and targets five distinct actionable defects (effective target is reduced only when fewer than five actionable defects exist). A repair counts only after it is applied, saved, pulled back, and independently retested successfully. PR #340 is merged: the existing Apps Script's legacy 40-candidate request is clamped to 30 instead of failing. Publishing remains blocked.

PR #334 activates the owner-only `!rf repair-five` command. The saved Library file `Astrocade_Direct_Inventory_Scheduler.gs` installs exactly two triggers: **00:00 and 12:00 Europe/London**; this schedule is unchanged. It dispatches `direct-inventory-qa.yml` with `max_games=40`, `enable_game_qa=true`, and `auto_repair=true`. PR #340 makes the workflow clamp that legacy 40 request to its hard 30-draft maximum. The router's one-run bypass remains bot-only with `owner_approved=true`; scheduled runs require the exact owner actor and `ASTROCADE_GAME_ACCESS_APPROVED=true`. PR #335 has merged and adds transaction-level compare-and-set across the primary OAuth document and owner mirror, with conditional stale-callback/expiry cleanup. The exact Firebase Auth UID is supplied through repository variable `FIRESTORE_OAUTH_OWNER_UID` (the workflow retains a secret fallback); it is an identifier, not an encryption secret. The latest read-only OAuth preflight found this variable empty and no encrypted credential snapshot, so live game QA still stops before provider calls or inventory access. Published games and publishing remain blocked.

### Environment Variables (Placeholders Only)
Configure these in your deployment secrets manager or local `.env` (never commit real values):

| Variable | Purpose | Example Placeholder |
|---|---|---|
| `DURABLE_STORE_BACKEND` | Selects the active shared durable store; use `firestore` for the existing automation backend. | `firestore` |
| `FIRESTORE_PROJECT_ID` | Existing Google Cloud project used by the automation worker. | `gen-lang-client-0360512290` |
| `FIRESTORE_DATABASE_ID` | Existing Firestore Native database; do not create or switch databases. | `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197` |
| `FIRESTORE_OAUTH_OWNER_UID` | Firebase Authentication UID allowed to supply the browser-encrypted Astrocade OAuth mirror. Required for mirror restore; set as a GitHub Actions repository variable and keep it consistent with the Firebase account used for the handoff. | `your Firebase Auth UID` |
| `ASTROCADE_GAME_ACCESS_APPROVED` | Standing approval for scheduled/ordinary owner-actor Direct Inventory and the legacy daily queue. Keep false/unset until PR #336 is merged and the owner explicitly resumes. The one-run `!rf repair-five` bot path uses `owner_approved=true` and does not require this standing variable. | `false` |
| `FIRESTORE_WIF_PROVIDER` | Existing Google Workload Identity Provider resource name (or the documented `GCP_WORKLOAD_IDENTITY_PROVIDER` alias). | `projects/…/locations/global/workloadIdentityPools/…/providers/…` |
| `FIRESTORE_SERVICE_ACCOUNT` | Existing least-privilege service account (or the documented `GCP_SERVICE_ACCOUNT` alias). | `automation-worker@PROJECT_ID.iam.gserviceaccount.com` |
| `AUTOMATION_TOKEN_KEY` | Secret used to derive the AES-256-GCM key for encrypting/decrypting the Firestore `oauth_credentials` document. It must match the key used when the credentials were saved. | `CHANGE_ME_AUTOMATION_TOKEN_KEY` |
| `SCHEDULER_SECRET` | Shared secret (`x-scheduler-token` or `Authorization: Bearer ...`) required by scheduled worker triggers (`POST /api/automation/scheduler/trigger`) and remote health checks (`GET /api/automation/db-health`). | `CHANGE_ME_SCHEDULER_SECRET` |
| `VITE_FIREBASE_API_KEY` | Public Firebase Web SDK key for browser sign-in; it is not server-side Firestore authorization. | `CHANGE_ME_FIREBASE_WEB_API_KEY` |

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
- On server startup (`server.ts`), `restoreSessionOnStartup()` loads and decrypts the latest available credential snapshot into an in-memory `ServerSession`. In the legacy AI Studio preview mode (retained for historical compatibility only), if server IAM is unavailable, the authenticated browser can explicitly hand off only an AES-256-GCM ciphertext envelope to the existing Firestore database; the GitHub worker restores it through WIF.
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

## 7. Astrocade One-Run QA & Repair (Queue-Independent)

The **Astrocade One-Run QA & Repair** workflow is the single end-to-end private-draft QA and repair path. One run performs Firestore/WIF readiness, encrypted OAuth credential restoration, repair-provider health/fallback preflight, Firecrawl research, authenticated Astrocade MCP handshake, private-draft inventory selection, real Playwright/Chromium gameplay, evidence-led repairs, `save_draft`, exact re-pull verification, independent gameplay retesting, durable reporting, and artifact upload.

- Each run tests up to **40** strict eligible private unpublished drafts. Published games, ambiguous visibility records, and prohibited themes are excluded.
- The repair target is **five actionable games** when five or more actionable defects are found. If fewer than five games have confirmed actionable defects, the run targets all of them rather than inventing bugs. The report records the requested target, actionable-game count, effective target, and `repairTargetShortfall` so any shortfall is explicit.
- A repair counts only when real gameplay confirms the defect, the patch is saved to Astrocade, persisted files are re-pulled and verified byte-for-byte, and an independent Chromium retest passes.
- Inspections, attempted patches, unsaved changes, and failed or missing retests do not count as repairs.
- If actionable defects remain unresolved or a required preflight fails, the run is marked incomplete. A successful infrastructure-only hold is never reported as a completed game-QA run.
- The workflow is independent of the legacy resumable queue. It does not call `resumePausedQueue`, `startOrResumeBatch`, or mutate the legacy queue checkpoints/history.
- Published games and published originals remain untouched. Publishing and unrelated MCP mutation tools remain blocked.

API:
- `POST /api/qa/direct-inventory/run` with optional `{ "autoRepair": true, "maxGames": 30 }` (hard maximum: 30 eligible private drafts per request; target: up to five distinct actionable games, counted only after save, pull-back, and passing independent retest).
- `GET /api/qa/direct-inventory/reports` returns the independent report store.

The existing standalone Apps Script dispatcher targets this single workflow at **00:00 and 12:00 Europe/London** and sends `max_games=40`, `enable_game_qa=true`, and `auto_repair=true`; the workflow safely clamps the legacy 40 request to 30. The schedule has not been changed. Scheduled runs require `ASTROCADE_GAME_ACCESS_APPROVED=true` and the exact repository-owner actor. The legacy `.github/workflows/daily-astrocade-qa.yml` resumable-queue workflow remains separate and its automatic cron stays disabled. The exact owner-only GitHub command `!rf repair-five` can start the same full workflow as a one-off run: the router sends `owner_approved=true`, accepted only when the dispatch actor is `github-actions[bot]`; that input defaults to false. Firestore/WIF and encrypted OAuth checks remain mandatory in either path.

---


## 8. Scheduling

- `.github/workflows/daily-astrocade-qa.yml` defines the GitHub Actions workflow (`Daily Astrocade Private-Draft QA`) running `scripts/runDailyQaWorker.ts` with `concurrency` capped at 1 (`cancel-in-progress: false`).


---

## 8. Installation and Configuration

### Prerequisites
- Node.js 22.18.0+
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
- The GitHub Actions worker uses WIF to read and decrypt the mirror. The existing server-owned `astrocade_qa_automation/oauth_credentials` document remains authoritative when present. Ambiguous multiple mirrors fail closed.
- Raw access tokens, refresh tokens, PKCE verifiers and the encryption key are never sent to or stored in browser-readable Firestore documents.

The Firebase web API key is supplied through `VITE_FIREBASE_API_KEY`; do not commit it or any OAuth secrets. `firebase.json` and `.firebaserc` point only to the existing project and database. CI does not deploy Firestore rules. Review the currently deployed rules before deploying `firestore.rules`.

The authenticated app server exposes sanitized QA report summaries to the browser. In the legacy AI Studio preview mode (not used by the current architecture), if the server lacks Firestore IAM, it serves its local report snapshot and the browser writes the owner-scoped mirror directly through Firebase Auth. Worker WIF readiness remains separate; a successful browser write alone does not prove worker credential restoration. The readiness gate accepts either the standard Firestore free tier or the documented Google AI Studio AI shared quota (`freeTierLimited=true`), which has daily caps and does not require a Cloud Billing account.

The encrypted OAuth handoff is explicit and user-initiated. It does not start game QA or publish games.


## Legacy AI Studio preview OAuth handoff (not used by the current workflow)

> Historical compatibility documentation only. The active architecture is GitHub-centred: GitHub is disconnected from Google AI Studio. Do not reconnect it or enable `ASTROCADE_PREVIEW_OAUTH_HANDOFF`. Use the GitHub-centred handoff documented in `docs/GITHUB_MCP_CONTROL_PLANE.md` instead.

The AI Studio preview may not have permission to access the existing Firestore database directly. In that environment only, set `ASTROCADE_PREVIEW_OAUTH_HANDOFF=true` alongside the existing `AUTOMATION_TOKEN_KEY`. This explicit mode stores only the pending PKCE/OAuth snapshot in a local encrypted preview file so the user can complete Astrocade authorization and request the encrypted handoff envelope.

After OAuth succeeds, return to the dashboard and use **Sync encrypted credentials**. The browser uploads only the AES-256-GCM ciphertext envelope to the existing owner-scoped Firestore mirror. GitHub Actions then restores and decrypts it through the existing WIF identity.

Historical status (25 December 2026): read-only run `51832552424` passed Google OIDC/WIF and Firestore connectivity but found no encrypted OAuth snapshot and an empty `FIRESTORE_OAUTH_OWNER_UID`. Owner binding was subsequently added by PR `#342`, which is now merged; the current owner UID variable has since been confirmed present. The first one-run workflow invocation (run `51832955763`) stopped before provider calls or game inventory. No encrypted OAuth snapshot has yet been independently verified. The active GitHub-centred OAuth handoff is tracked in PR `#343` and remains unmerged pending owner approval.

The local encrypted file is stored under `.qa-data/preview-oauth` and uses the existing `AUTOMATION_TOKEN_KEY`; on POSIX systems the directory and files are restricted to `0700` and `0600`. A restart on the same preview workspace can restore this encrypted snapshot, but a different preview instance or lost workspace storage may not share it. If PKCE state cannot be restored and matched, the callback fails closed and OAuth must be restarted. The browser never receives plaintext access tokens, refresh tokens, PKCE verifiers or the encryption key.

Before enabling any dashboard controls, the frontend checks `/api/health`. If the mode cannot be verified, it keeps controls disabled. In authentication-only mode it shows only Firebase sign-in and the encrypted credential sync; disconnect, dashboard-summary sync, dashboard polling, inventory, QA, repair and worker controls are hidden.

This legacy mode never starts worker recovery, does not call `notifyOAuthReconnected`, and does not relax the Firestore gate on MCP, game inventory, QA, repair, or publishing routes. Keep the flag false; it is not part of the active GitHub-centred workflow. The normal GitHub worker continues to use the existing Firestore database through WIF; its OAuth preflight must pass before game access is enabled.

**Owner binding for browser OAuth mirrors:** The WIF worker does not trust an arbitrary first mirror. Set the repository variable `FIRESTORE_OAUTH_OWNER_UID` to the Firebase Authentication UID of the intended owner. Mirror restore fails closed if that variable is absent or the document ID/`ownerId` does not match. The server-side primary credential document remains usable without this variable; the variable is required only when restoring a browser-authenticated mirror.

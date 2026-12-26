# GitHub-Centred MCP Operations Architecture

**Status:** Architecture guide only. This document does not change production behavior.

## Purpose

GitHub is the control plane for repository work and automation coordination. ChatGPT connects to the repository through the installed GitHub MCP integration. GitHub Actions is the execution plane for repeatable CI, scheduled jobs, and controlled automation. The existing Astrocade application remains a specialised service for Astrocade OAuth, callback handling, MCP sessions, and application APIs until each dependency has been independently replaced and verified.

This design deliberately avoids creating a second orchestration application.

## System boundaries

| Layer | Responsibility | Boundary |
|---|---|---|
| ChatGPT + GitHub MCP | Repository search/read, file edits, branches, commits, PRs, issues, workflow runs and logs through available connector operations. | Not an Astrocade MCP client or Google Cloud identity. |
| GitHub Actions | CI, preflights, scheduled jobs, tests and approved automation in ephemeral runners. | Not a persistent web server; YAML dispatch support does not mean the connected MCP exposes dispatch. |
| Google WIF | Exchange GitHub Actions OIDC identity for short-lived Google credentials. | Not a service-account JSON key or browser Firebase authentication. |
| Existing Firestore | Durable automation state, locks, reports/audits and encrypted OAuth snapshots. | Raw credentials must never be browser-readable. |
| Astrocade service layer | OAuth 2.0/PKCE callback, server-side session, official Astrocade MCP requests and protected QA APIs. | Separate from GitHub repository access. |
| Firecrawl | Auxiliary public research and documentation lookup. | Not a repair provider or substitute for Astrocade authorization. |
| AI providers | Repair generation in configured fallback order. | Not authority that a repair is correct. |

## Current verified GitHub MCP surface

The connected GitHub MCP integration in this ChatGPT session exposes repository search/read, file creation and updates, branch and commit operations, pull-request creation and metadata updates, issue operations, workflow-run/job inspection, job logs, and rerunning failed workflow jobs.

The current tool inventory does not expose a general GitHub Actions workflow_dispatch operation or repository-secret read/write operations. Therefore:
- Use an authorised GitHub UI/API route when manual dispatch is required but the connector lacks that operation.
- Never claim a workflow was dispatched merely because its YAML contains workflow_dispatch.
- Never attempt to retrieve or display secret values.
- Re-check the connected tool inventory periodically; capabilities can change.

PR #305 established the owner-only GitHub issue-comment router and PR #334 extended it with the single end-to-end `!rf repair-five` command. The exact commands are `!rf help`, `!rf firestore-preflight`, `!rf oauth-check`, `!rf provider-preflight`, and `!rf repair-five`. The final command retains the legacy fixed max_games=40 dispatch input, which the Direct Inventory workflow safely clamps to 30 eligible private unpublished drafts; it also enables immediate repair and supplies the bot-only one-run authorization. It is restricted to the exact repository owner comment and cannot publish. The router is a controlled dispatch bridge, not an Astrocade MCP client.
PR #309 has been merged. The owner-only router now uses only `actions: write` and writes help/dispatch results to the Actions run summary instead of attempting a reply comment. Live smoke tests passed: `!rf help` completed successfully in [run 51824066304](https://github.com/emmabledan-stack/astrocade-qa-automation-live./actions/runs/51824066304), and `!rf oauth-check` dispatched successfully through the router before its separate read-only credential check stopped at the missing owner-bound OAuth credential gate ([run 51824160747](https://github.com/emmabledan-stack/astrocade-qa-automation-live./actions/runs/51824160747)).
PR #308 has been merged. The worker requires `FIRESTORE_OAUTH_OWNER_UID` to match the browser mirror's document ID and `ownerId`, fails closed on missing/mismatched/ambiguous mirrors, and selects the newest valid snapshot by `savedAt` when primary and mirror documents both exist. The 26 December read-only Actions log confirms the repository variable is now present; the remaining failure is that no encrypted primary or owner-scoped mirror document is currently found. The router itself does not change credential-selection policy.
PR #311 has been merged. `/api/oauth/start` now resolves or restores the existing session before starting a new PKCE flow, protecting a previously valid encrypted snapshot from being overwritten by a tokenless pending session.
PR #318 and PR #320 have been merged. OAuth persistence reads the canonical encrypted snapshot before PKCE writes, fails closed on unreadable snapshots, preserves existing tokens when a callback is denied, requires stale callbacks to match the exact persisted pending state even if a newer completed snapshot has no pending fields, refuses to revive tokens after confirmed expiry, and avoids replacing a current in-memory token pair with an older stored snapshot.
PR #324 merged at `375336d0dbb0a021b49031f3efbb7d8b143ef2ca`, adding persisted PKCE-state/expiry checks. PR #332 merged at `633aa85f8b12a6fc86e0bece6c601ecdbf6f60a1` and adds Firestore update-time compare-and-set for updates to the primary encrypted OAuth document, plus an exists=false precondition for creation. Its four CI checks passed, including the new concurrency regression; offline QA tests passed 394/394 and Direct Inventory tests 309/309. This protects the primary credential document from stale concurrent writes, but it does not make the primary document and separate browser mirror one atomic transaction.

PR #326 established the unified `Astrocade One-Run QA & Repair` workflow. Current `main` caps each run at 30 eligible private unpublished drafts and targets five distinct actionable defects (effective target reduced only when fewer than five actionable defects exist). PR #336 requires the exact owner actor plus `ASTROCADE_GAME_ACCESS_APPROVED=true` for persistent approval; the one-run bypass remains bot-only. Publishing remains blocked.

PR #334 has merged. The owner-only router exposes `!rf repair-five`, which dispatches the full one-run workflow. The saved Library Apps Script scheduler remains at **00:00 and 12:00 Europe/London** and continues to send `max_games=40`, `enable_game_qa=true`, and `auto_repair=true`; PR #340 clamps the legacy 40 request to the 30-candidate hard cap without changing the schedule. The router also retains the legacy 40 input, which is clamped by the workflow. PR #339 restores the five-actionable-game target. The latest read-only OAuth check (run 51932997331, 26 December) confirms `FIRESTORE_OAUTH_OWNER_UID` is present, but Firestore contains no encrypted credential snapshot. The separate WIF preflight (run 51933042308) passed; game QA therefore remains blocked only on the missing encrypted credential handoff.

## Current repository execution pattern

The existing workflows already run much of the application ephemerally:
1. Checkout repository and install dependencies.
2. Authenticate to Google Cloud using GitHub OIDC/WIF.
3. Run Firestore preflight and validate the approved project/database identifiers.
4. Start server.ts locally inside the GitHub Actions runner when an application API is required.
5. Call loopback API endpoints for health, OAuth/session readiness, or the requested QA operation.
6. Stop the local process when the job finishes.

This means the app does not necessarily need to be continuously hosted for scheduled QA execution. A public OAuth callback and user-facing dashboard still need a reachable service unless an independently verified replacement is introduced.

## Existing encrypted credential handoff (separate from the AI Studio GitHub integration)

The current application already contains a browser-to-Firestore credential handoff. It is not a GitHub-to-Google-AI-Studio connection and does not reconnect GitHub to AI Studio:

- The app's FirestoreSyncCard provides a separate Firebase Google sign-in and an explicit **Sync encrypted OAuth credentials** action.
- That action calls the same-origin /api/oauth/encrypted-credential-envelope endpoint. The server requires an authenticated Astrocade OAuth session and encrypts the complete token snapshot with the existing AUTOMATION_TOKEN_KEY using AES-256-GCM.
- The browser receives only the encrypted envelope and writes it to astrocade_oauth_credentials/{firebaseUid} through the Firebase client SDK. The Firestore rules permit an email-verified owner to create/update only their own ciphertext document; browser reads, lists and deletes are denied.
- GitHub Actions then reads the owner-matched document through existing WIF and decrypts it in memory. The repository variable supplies the Firebase Auth UID used to select the mirror; the UID alone does not create or retrieve an OAuth credential.
- This path requires the existing app server to be reachable, its Firebase web API key to be configured at build/runtime, a verified Firebase user session, a live authenticated Astrocade OAuth session in that app, and the owner-scoped Firestore rules to be deployed.
- The 26 December check proves the UID is now supplied but no primary or owner-scoped encrypted credential snapshot exists. A successful code build or Firestore connectivity test is not a substitute for the browser's encrypted-envelope write followed by a successful read-only GitHub WIF/decryption check.
## Preview OAuth bootstrap boundary

The AI Studio preview may not have server-side Firestore IAM. PR #302 has been merged into `main` (merge commit `4f3af3561e05e8c79347aba8147f983ccb3399f0`) and adds the optional `ASTROCADE_PREVIEW_OAUTH_HANDOFF=true` authentication bridge. It is still not a verified live deployment and does not replace the Astrocade service layer:

- It is opt-in and restricted to development/test; it is disabled in production, GitHub Actions, read-only preflight and configured scheduled execution.
- PKCE state and OAuth tokens are persisted in a separate local preview store at `.qa-data/preview-oauth`, encrypted with the existing `AUTOMATION_TOKEN_KEY`. On POSIX systems the directory is restricted to `0700` and encrypted files to `0600`; plaintext tokens and PKCE verifiers are never written to disk.
- A process restart on the same preview workspace can restore the encrypted local snapshot. A different preview instance or loss of that workspace storage may not share the file; if the pending PKCE state cannot be restored and matched, the callback fails closed and OAuth must be restarted. This is not a shared, production durable store.
- The browser writes only the AES-256-GCM ciphertext envelope to the owner-scoped Firestore mirror. Raw tokens, refresh tokens and PKCE verifiers never enter browser storage. This browser path requires the existing Firebase web API key at runtime and deployed owner-scoped Firestore rules; the repository contains linted rules but does not deploy them.
- PR #308 has been merged. The worker accepts a browser mirror only when its document ID and `ownerId` both exactly match `FIRESTORE_OAUTH_OWNER_UID`, fails closed on missing/mismatched/ambiguous mirrors, and selects the newest valid snapshot by `savedAt` when both primary and mirror documents exist. The owner UID variable must be configured before mirror restoration can succeed.
- PR #311, PR #318 and PR #320 have been merged; OAuth initiation restores the existing encrypted snapshot before persisting a new PKCE flow, and denied/stale callbacks preserve previously valid credentials and newer pending state.
- The preview server skips worker recovery and applies a default-deny allowlist to protected API/auth/sandbox routes. Only OAuth initiation/callback, encrypted credential-envelope retrieval and essential read-only health/readiness endpoints remain available. The frontend waits for the health-mode check before enabling controls; if health cannot be verified, it remains disabled. In authentication-only mode it shows only the Firebase sign-in/encrypted credential handoff card; Astrocade Disconnect, dashboard-summary sync, dashboard polling and game/worker controls are hidden. Static app assets remain available.
- PR #310 has been merged. Background Gemini discovery/health probes and the recurring model refresh are suppressed while authentication-only preview mode is active; normal dashboard mode retains its discovery behavior.
- After the browser mirror is saved, the existing `.github/workflows/check-oauth-key.yml` performs the separate read-only WIF/decryption check. It does not create worker locks, synthetic reports, or access Astrocade inventory.
- A successful browser write or unit test is not evidence of WIF credential restoration. A successful read-only OAuth check is not evidence that game QA has been enabled.



**Latest live check:** `!rf oauth-check` was dispatched through the merged owner-only router in run [51832552424](https://github.com/emmabledan-stack/astrocade-qa-automation-live./actions/runs/51832552424). WIF and Firestore metadata/connectivity passed (`freeTier=false`, `freeTierLimited=true`), but the workflow found an empty `FIRESTORE_OAUTH_OWNER_UID` and no encrypted OAuth snapshot. It failed closed before starting the app server or contacting Astrocade; no credentials were overwritten and no game inventory was accessed.

This bridge preserves the existing app only for OAuth initiation/callback and the user-facing encrypted handoff. GitHub remains the repository and automation control plane; it does not itself become the Astrocade MCP client.

## What can move to GitHub Actions

Good candidates:
- CI, type checks, unit/integration tests, dependency audits and security scans.
- WIF/Firestore infrastructure preflight with temporary synthetic worker-lock/report probes that are removed after verification.
- Separate read-only encrypted OAuth credential restoration check through WIF (`check-oauth-key.yml`).
- Scheduled or manually approved automation.
- Ephemeral execution of the existing server for protected application endpoints.
- Report/artifact storage using existing approved persistence and retention rules.
- Workflow run monitoring and failed-job reruns through available connector tools.

Keep in the Astrocade service layer for now:
- OAuth redirect initiation and callback receiver.
- PKCE state/verifier lifecycle and encrypted persistence.
- Authenticated Astrocade MCP session/client management.
- Protected server APIs that perform Astrocade reads or draft repairs.
- Browser dashboard endpoints until deliberately retired or replaced.

Never move raw OAuth tokens or AUTOMATION_TOKEN_KEY into browser code or logs.

## Approved infrastructure invariants

- Repository: emmabledan-stack/astrocade-qa-automation-live.
- Google Cloud project: gen-lang-client-0360512290.
- Firestore database: ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197.
- Region: europe-west2.
- Preserve GitHub Actions OIDC/WIF and existing service-account impersonation.
- Do not create or switch Firestore databases.
- Do not enable billing or introduce paid services.
- Do not reactivate Neon or add DATABASE_URL to active workflows.
- Preserve provider order: Cloudflare Workers AI → Gemini → Groq → Theta → OpenRouter.
- OpenRouter runtime and preflight candidates are restricted to explicitly free routes or models with both input and output pricing explicitly zero; unknown or paid models are never attempted. A generic model-specific HTTP 429 may rotate across the bounded free-model list, while account-wide quota, balance, billing or spend-cap errors stop immediately.
- Skip Theta when its balance/quota check says it cannot run; do not repeatedly retry it.
- Keep Firecrawl research-only.
- Never expose secrets, OAuth tokens, refresh tokens, PKCE verifiers or encryption keys.

## Safety gates

- Infrastructure work must not access Astrocade game inventory.
- The Direct Inventory workflow is dispatched both by the existing external Apps Script schedule and by the owner-only `!rf repair-five` GitHub command. PR #334 merged: the one-run bypass requires `owner_approved=true` from `github-actions[bot]`; the persistent approval path must require both `ASTROCADE_GAME_ACCESS_APPROVED=true` and exact owner actor `emmabledan-stack`. PR #336 is open with all CI green and adds that exact actor restriction to Direct Inventory and the legacy Daily QA workflow. Keep the persistent variable false/unset until #336 merges and the owner explicitly resumes. The workflow still fails closed at Firestore/WIF/OAuth/provider/MCP prerequisites.

PR #335 is open and adds transactional compare-and-set across the primary encrypted OAuth document and owner mirror, including conditional cleanup for stale callbacks and expired sessions. Issue #337 tracks a separate runtime guard so the hosted application cannot perform game/MCP/inventory/repair operations outside an owner-authorized GitHub Actions runner. Until #337 is implemented, treat the app as an OAuth gateway only and do not expose game APIs to public callers.
- PR #319 has merged. The daily queue cron remains commented out, both `enable_game_qa` and `resume_stopped_queue` default to `false`, and the worker additionally requires `ASTROCADE_GAME_ACCESS_APPROVED=true`. A harmless hold job records that no game access began when any gate is absent.
- The owner has explicitly authorized private-draft QA/repair targeting five actionable games per run; actual worker execution remains blocked until the encrypted OAuth preflight passes.
- Publishing remains blocked during infrastructure work.
- Never modify published games.
- Only verified private drafts may be repaired after real gameplay evidence, a saved change and independent retest.
- Do not merge pull requests without owner approval.
- Do not report a workflow, test, OAuth callback or persistence check as successful without execution evidence.

## Pull-request coordination protocol

Before modifying a shared file:
1. Fetch current main and inspect its latest commit.
2. List open pull requests and identify overlapping files/branches.
3. Read the relevant branch diff and latest CI status.
4. Make the smallest isolated change on a dedicated branch.
5. Run relevant tests and let GitHub Actions validate the PR.
6. Record exact commit SHA, changed files, test evidence and unresolved risks.
7. Leave the PR open for owner review. Never merge autonomously.

If another open PR already owns the intended change, review or coordinate with that branch instead of creating a duplicate patch.

## Deployment boundary and report endpoint caution

The Direct Inventory report-summary route is explicitly blocked by the authentication-only preview route allowlist. Outside that preview mode, it still has application-level session checks, but the deployed Cloud Run ingress/IAM policy and end-to-end caller authorization have not yet been independently verified. Do not expose it to public callers until that boundary is verified. A report endpoint must never become a route for reading raw game data, OAuth material, or another user's records.

## Retirement criteria for the continuously hosted application

Do not retire or disable the application until all of these are independently proven:
- Astrocade OAuth redirect and callback work after process restarts and across instances.
- PKCE state/verifier is durably and securely restored.
- GitHub Actions can obtain Astrocade credentials without relying on a browser session.
- All required MCP operations are available through the supported Astrocade connection.
- Dashboard functions are no longer required or have a verified replacement.
- No scheduled workflow depends on a public application URL or callback route.
- Recovery, audit and failure behavior are tested.

Until then, treat the application as a specialised service, not as the GitHub control plane.

## Operational truthfulness

Every report must separate code changes committed, CI/tests actually passed or failed, live infrastructure checks actually performed, OAuth/Firestore checks still pending, and actions requiring owner approval.

A workflow file being present is not evidence it ran. A passing unit test is not evidence of a live OAuth callback. A browser-side Firebase write is not evidence that WIF can restore encrypted credentials. A workflow rerun request is not evidence that the rerun passed.


## GitHub-centred, owner-only Astrocade OAuth handoff

The old Google AI Studio GitHub connection is not used. GitHub Actions is the control plane; Astrocade authorization is a separate OAuth 2.0 + PKCE flow.

The owner-only `github-oauth-handoff.yml` workflow uses the existing GitHub OIDC/WIF service account to read and write the existing Firestore database. It first checks for an already-restorable encrypted OAuth snapshot. If none exists, it starts the existing app in a dedicated `github_oauth_handoff` mode on the GitHub runner. That mode restores/persists OAuth credentials through the Firestore durable store and deliberately skips worker recovery and background provider discovery.

The app is exposed only through a temporary Cloudflare Quick Tunnel protected by an email one-time PIN. The workflow requires the repository secret `ASTROCADE_OAUTH_ALLOWED_EMAIL`; the visitor must verify that email before reaching the app. The Cloudflare tunnel is closed when credential restoration succeeds or the workflow times out. Quick Tunnels are temporary and do not require a Cloudflare account or domain; see [Cloudflare Quick Tunnel documentation](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

The temporary app mode is default-deny. It permits only `GET /api/health`, `GET /api/status`, `POST /api/oauth/start` and `GET /auth/callback`. MCP, game inventory, QA, repair, worker, scheduler, browser credential-mirror and publishing routes remain blocked. The callback stores the encrypted credential snapshot directly in Firestore through WIF; raw access tokens, refresh tokens and the encryption key never enter the browser.

After OAuth returns, `scripts/check-firestore-oauth.ts` independently decrypts the Firestore snapshot through WIF and verifies a refreshable access/refresh-token pair, DCR client information, a valid HTTPS callback URI matching the temporary origin, and cleared PKCE state. Only then does the workflow report success and stop the tunnel.

Required existing configuration:
- `FIRESTORE_OAUTH_OWNER_UID` repository variable (or secret), used for owner-scoped mirror lookup.
- Existing `AUTOMATION_TOKEN_KEY`, WIF provider and service-account configuration. The handoff does not need the scheduler secret because scheduler routes remain blocked.
- New `ASTROCADE_OAUTH_ALLOWED_EMAIL` repository secret, used only to protect the temporary tunnel with a one-time email PIN.

This route does not require the Firebase browser API key, a Cloud Run service, a new Firestore database, an enabled Cloud Run API, a paid service, or any Google AI Studio/GitHub reconnection. The existing optional Firebase browser dashboard mirror is preserved but is not used as the credential source for this handoff.

The `!rf oauth-handoff` command is accepted only from the exact repository owner. The router dispatches with `GITHUB_TOKEN`, so GitHub records the downstream workflow actor as `github-actions[bot]`; the fixed router payload carries a dedicated owner-router input, and the workflow checks that input before setting the server-side owner-approval marker. Direct manual dispatch still requires the exact owner actor. A collaborator cannot satisfy either path.\n\nThe handoff workflow never runs Astrocade inventory or game QA. Publishing remains blocked. After the encrypted snapshot is independently verified, the separate OAuth-check workflow can be run; only a later owner-authorized QA run may access eligible private drafts.

# Firestore WIF and encrypted OAuth readiness

The repository's minimum supported runtime is Node.js `22.18.0` (PR #325, merged); the Node 22.18.0 install/lint/build validation passed.

This document describes the existing GitHub Actions → Google Workload Identity Federation (WIF) → Firestore path. It reflects the current repository workflows and the read-only checks observed on 25 December 2026.

## Fixed infrastructure

The automation is pinned to these existing resources:

- Google Cloud project: `gen-lang-client-0360512290`
- Project number: `413450145428`
- Firestore database: `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`
- Region: `europe-west2`
- Database type: `FIRESTORE_NATIVE`
- Database edition: `ENTERPRISE`
- Existing Workload Identity Pool/provider: `github-actions/github`
- Existing service account: `astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com`
- Existing service-account role: `roles/datastore.user`

Do not create, delete, recreate, switch, or upgrade a database. Do not create a second pool, provider, or service account. Do not create or use a service-account JSON key. Do not enable Cloud Billing, reactivate Neon, or change IAM/WIF trust as part of routine troubleshooting.

The existing WIF provider trusts the exact repository `emmabledan-stack/astrocade-qa-automation-live.`. Preserve its current configuration unless a separately reviewed change demonstrates that a specific workflow cannot authenticate. Do not apply the older example in this file's history that tightened the provider to `main` without first checking every workflow that needs WIF.

## GitHub configuration

The existing workflows accept these repository variables (the documented `GCP_*` names are the preferred names):

- `GCP_WORKLOAD_IDENTITY_PROVIDER`: `projects/413450145428/locations/global/workloadIdentityPools/github-actions/providers/github`
- `GCP_SERVICE_ACCOUNT`: `astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com`
- `FIRESTORE_OAUTH_OWNER_UID`: the exact Firebase Authentication UID used for the browser-encrypted OAuth mirror. It is an identifier, not a credential; configure it as a repository variable (preferred). The daily workflow also accepts a secret fallback for compatibility, but do not treat the UID as an encryption key or OAuth secret.
- In the Google AI Studio app environment, `VITE_FIREBASE_API_KEY` must be set to the Firebase web API key for this same project so the preview Firestore Sync card can initialize Firebase Auth. This is a public client configuration value, not a service-account credential; never put OAuth tokens or service-account JSON in the browser environment.

The workflows pin the project and database IDs themselves. The existing `AUTOMATION_TOKEN_KEY` secret is required to decrypt the encrypted OAuth envelope; preserve its current value. The WIF preflight also checks the existing scheduler secret where that workflow requires it. Never print secret values in logs or comments.

No new Google credential or service-account key is required. GitHub OIDC supplies a short-lived identity assertion, which Google exchanges through the existing WIF provider.

## Firestore eligibility and current observed metadata

The selected database was checked through a read-only Firestore metadata request. The observed result was:

| Field | Observed value |
|---|---|
| Connectivity | Connected |
| Location | `europe-west2` |
| Type | `FIRESTORE_NATIVE` |
| Edition | `ENTERPRISE` |
| Data access mode | `DATA_ACCESS_MODE_ENABLED` |
| `freeTier` | `false` |
| `freeTierLimited` | `true` |

The current application and preflight readiness gate accepts either `freeTier === true` (standard free tier) or `freeTierLimited === true` (Google AI Studio AI shared quota). The selected database reported `freeTier: false` and `freeTierLimited: true`, which is consistent with the AI shared-quota path. Google documents that this AI Studio group requires no Cloud Billing account and has shared limits across the project's AI Studio databases: 1 GiB stored data, 40,000 writes/day, 50,000 reads/day, 50,000 real-time updates/day, and 10 GiB network egress/month. The code does not create or switch databases, enable billing, or upgrade the database. A successful metadata check is not a promise of unlimited reads or writes. Source: https://firebase.google.com/docs/ai-assistance/ai-studio-integration

Do not replace this database merely because `freeTier` is false. The existing selected database and its observed `freeTierLimited` status are intentional inputs to the current readiness gate.

## Two different preflights — do not confuse them

The owner-only GitHub comment router on `main` exposes only these exact commands:

- `!rf oauth-check` dispatches `.github/workflows/check-oauth-key.yml`. This is the read-only encrypted OAuth credential check. It authenticates with WIF, checks Firestore connectivity, and attempts to decrypt the existing credential snapshot. It does not create synthetic records, access Astrocade, or inspect game inventory.
- `!rf firestore-preflight` dispatches `.github/workflows/firestore-wif-preflight.yml`. In addition to read-only connectivity, it acquires and releases a synthetic worker lock and writes then removes temporary synthetic report/audit probe records. It does not access Astrocade game inventory or modify OAuth credentials.
- `!rf provider-preflight` dispatches the manual-only provider readiness workflow. Provider API calls may consume quota; do not run it just to test GitHub/WIF connectivity.

The router is owner-only, exact-match, uses fixed workflow names and the `main` ref. PR #334 added `!rf repair-five`, the only game-QA command exposed. It dispatches the unified `Astrocade One-Run QA & Repair` workflow; the workflow hard-caps each run at 30 eligible private unpublished drafts and targets five distinct actionable defects. The router does not expose arbitrary workflow names, inventory IDs, game content or publishing.

The `.github/workflows/direct-inventory-qa.yml` workflow is dispatched by the unchanged Apps Script schedule and the owner-only `!rf repair-five` command. PR #336 has merged: persistent approval requires both `ASTROCADE_GAME_ACCESS_APPROVED=true` and the exact owner actor; the one-run bypass requires `owner_approved=true` from `github-actions[bot]`. PR #339 restored the five-actionable-game repair target and a hard cap of 30 candidates. PR #340 safely clamps the existing Apps Script dispatch's `max_games=40` input to 30; it does not change the scheduler. Firestore/WIF/OAuth/provider/MCP readiness remains mandatory.

PR #319 has merged: the daily workflow's `enable_game_qa` and `resume_stopped_queue` inputs both default to `false`, and its worker requires both per-run confirmations plus `ASTROCADE_GAME_ACCESS_APPROVED=true`. If any gate is missing, a safe hold job records that no inventory or repair was started. The daily cron remains commented out. PR #312 also added the documented secret fallback for `FIRESTORE_OAUTH_OWNER_UID`; the repository variable remains preferred.

## Encrypted Astrocade OAuth handoff

The browser handoff stores only an AES-256-GCM encrypted envelope in the owner-scoped Firestore collection `astrocade_oauth_credentials/{firebaseUid}`. Raw access tokens, refresh tokens, PKCE verifiers, and `AUTOMATION_TOKEN_KEY` must never be sent to browser storage or logged.

The current application exposes this handoff in FirestoreSyncCard: sign in with the verified Firebase Google account, then use **Sync encrypted OAuth credentials** while the same app has an authenticated Astrocade OAuth session. The browser calls `/api/oauth/encrypted-credential-envelope`; the server encrypts the tokens and returns only AES-256-GCM ciphertext. The browser writes that envelope to its own owner-scoped document. This is a separate browser/Firebase-to-Firestore handoff, not the retired GitHub-to-AI-Studio integration. The Firebase Auth UID only selects/validates the document; it cannot create the credential itself.

The repository's `firestore.rules` allows a signed-in, email-verified Firebase user to create or update only their own opaque encrypted mirror. Browser reads, list operations, and deletes are denied. `firebase.json` points at these rules for the fixed existing database.

The rules are present in the repository and validated by CI, but their deployment to the existing Firestore database has not been independently verified. The browser handoff also requires the existing Firebase web configuration/API key at runtime. A successful browser write alone does not prove that GitHub Actions can restore the credential through WIF.

PR #308 has been merged. Current `main` requires the `FIRESTORE_OAUTH_OWNER_UID` repository variable and requires the mirror document ID and `ownerId` to match that Firebase UID before restoring or deleting the mirror. It chooses the newer valid snapshot when both the primary encrypted credential and the browser mirror exist. The 26 December GitHub Actions log confirms the variable is now present; it does not itself create a credential document. The Firebase UID is an identifier, not a secret.

## Latest verified result

Two separate checks were observed on 25 December 2026:

- The latest read-only `!rf oauth-check` (run [51932997331](https://github.com/emmabledan-stack/astrocade-qa-automation-live./actions/runs/51932997331), 26 December) passed GitHub OIDC/WIF and Firestore transactional reads. The log confirms `FIRESTORE_OAUTH_OWNER_UID` is present. Stage 2 failed closed because no encrypted primary or owner-scoped Astrocade OAuth credential snapshot was found. No credential was overwritten and no game access was attempted.
- The no-game Firestore WIF preflight also succeeded ([run 51933042308](https://github.com/emmabledan-stack/astrocade-qa-automation-live./actions/runs/51933042308)). It verified the existing WIF variables, OIDC authentication, database metadata, Firestore connectivity, worker-lock acquisition/release, temporary report/audit persistence and cleanup, and the local app health endpoint. It reported OAuth credential retrieval pending because the encrypted snapshot is absent. The temporary synthetic probe documents were removed.
- Neither check accessed Astrocade game inventory, ran QA, repaired games, or published anything. The WIF preflight did not overwrite existing OAuth credentials.
- The OAuth check's Cloud Run service discovery returned HTTP 403 `SERVICE_DISABLED` because the Cloud Run Admin API is disabled in the project. No Cloud Run API was enabled and no service settings were changed. This means service inventory is unknown; it does not prove that no Cloud Run service exists. Cloud Run is not required for the current GitHub Actions WIF/Firestore path.

The current verified blocker is that no encrypted Astrocade OAuth credential snapshot exists in the approved Firestore database. `FIRESTORE_OAUTH_OWNER_UID` is present in the latest GitHub Actions environment and must still match the document ID/ownerId once a mirror is written. The no-game preflight confirmed WIF and Firestore readiness. Cloud Run service discovery remains unverified because the Cloud Run Admin API returned `SERVICE_DISABLED`; no API was enabled. Game access remains blocked until a real authenticated OAuth session is encrypted and written to the owner-scoped mirror (or the existing primary document), then restored and decrypted by the read-only GitHub check.

## No Neon migration path

The active Firestore preflight and read-only OAuth check do not query Neon. Do not run legacy Neon migration scripts or restore a Neon database URL as a workaround. If the encrypted Firestore credential is missing or unreadable, the workflow fails closed and preserves the existing Firestore data.

## Safety invariants

- Keep publishing blocked.
- PR #311 has been merged. `/api/oauth/start` now resolves or restores the existing session before starting a new PKCE flow, preventing a tokenless session from overwriting a previously valid encrypted snapshot. This code-level safeguard has not itself been treated as proof of live OAuth restoration.
- PR #318 and PR #320 have been merged. OAuth persistence reads the canonical encrypted snapshot before PKCE writes, preserves existing access/refresh tokens on denied callbacks, requires stale callbacks to match the exact persisted pending state even when a newer completed snapshot has no pending fields, refuses to revive tokens after confirmed expiry, and keeps a current in-memory token pair instead of replacing it with an older stored snapshot. These are code-level safeguards; they do not prove that a live encrypted credential is currently present or decryptable.

- PR #324 has merged and provides persisted PKCE-state/expiry checks; PR #325 has merged and standardizes Node.js `>=22.18.0`. PR #332 has also merged and adds Firestore update-time compare-and-set for updates to the primary encrypted OAuth document, plus an `exists=false` precondition for first creation. Concurrent OAuth callbacks can no longer silently overwrite a newer primary snapshot. These code-level safeguards do not prove that a live encrypted credential is present or decryptable.

PR #326 established the unified one-run workflow. Current `main` hard-caps Direct Inventory at 30 eligible private unpublished drafts and targets up to five distinct actionable defects; the effective target is reduced only when fewer than five actionable defects exist. PR #336 has merged and restricts persistent approval to the exact owner actor; the one-run router bypass remains bot-only. Publishing remains blocked.

PR #335 has merged and adds transaction-level compare-and-set across the primary OAuth document and owner mirror, with conditional cleanup for stale callbacks and expired sessions. Issue #337 is closed; this status does not substitute for verifying the live encrypted OAuth handoff.

PR #334 activates the owner-only `!rf repair-five` command. The saved Library Apps Script scheduler remains at 00:00 and 12:00 Europe/London and continues to send `max_games=40`, `enable_game_qa=true`, and `auto_repair=true`; PR #340 makes the workflow clamp that request to 30 without changing the schedule. PR #339 restores the five-actionable-game target. The latest read-only OAuth check confirms the owner UID variable is present but no encrypted credential snapshot exists. The existing browser handoff is documented above; the Firebase Auth UID alone cannot create the encrypted OAuth document.
- The user has explicitly authorized private-draft QA/repair targeting five actionable games per run. Actual game access remains blocked until the encrypted OAuth credential gate passes.
- Never count a code/CI check as proof of a live OAuth callback, Firebase browser write, Firestore rules deployment, or successful WIF credential restoration.
- Keep provider preflight manual-only; do not retry Theta after an insufficient-balance response.
- Preserve existing WIF, Firestore, encryption-key, and Firebase configuration. No billing enablement, new paid service, Neon reactivation, or database migration is part of this setup.

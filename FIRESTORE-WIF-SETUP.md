# Firestore GitHub Actions authentication (no service-account keys)

The Direct Inventory, daily QA, and Firestore preflight workflows use GitHub OIDC and Google Workload Identity Federation (WIF), without a long-lived service-account JSON key or Cloud Billing account. The existing WIF provider condition is repository-scoped to `emmabledan-stack/astrocade-qa-automation-live.`; individual workflows, branch filters, protected inputs, and the owner-only safe-command router provide the additional execution gates. The latest no-game WIF preflight verified that the existing provider and service-account impersonation work. Do not change the provider condition or service-account IAM as part of routine OAuth/Firestore repairs.

**No-billing limit:** This project has two distinct no-cost Firestore eligibility paths. A standard database can report `freeTier: true` (only one standard free-tier database is eligible per project). A database provisioned by Google AI Studio can instead be in the **AI shared quota** group and report `freeTierLimited: true` while `freeTier: false`. Firebase's current AI Studio integration documentation states that this group requires no Cloud Billing account and has shared limits across the project's AI Studio databases: 1 GiB stored data, 40,000 writes/day, 50,000 reads/day, 50,000 real-time updates/day, and 10 GiB network egress/month. The selected database reported `freeTier: false` and `freeTierLimited: true`, which is consistent with the AI shared quota path. The preflight accepts `freeTier: true` OR `freeTierLimited: true`; if both are false, it fails closed. Do not add billing or upgrade the database. Keep report/audit volume bounded and monitor the shared quota. Source: https://firebase.google.com/docs/ai-assistance/ai-studio-integration

## Required GitHub Actions variables

In the repository, open **Settings → Secrets and variables → Actions → Variables** and add:

- `GCP_WORKLOAD_IDENTITY_PROVIDER` (or `FIRESTORE_WIF_PROVIDER`): the full provider resource name:
  `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID`
- `GCP_SERVICE_ACCOUNT` (or `FIRESTORE_SERVICE_ACCOUNT`): the service-account email used for impersonation.
- `FIRESTORE_OAUTH_OWNER_UID`: the exact Firebase Authentication UID shown in the Firestore Sync card after signing in with Google. This must match the owner account used for the encrypted OAuth handoff; use the UID, not the email address. It is required only for restoring the browser-encrypted OAuth mirror.

In the Google AI Studio app environment, set `VITE_FIREBASE_API_KEY` to the Firebase web API key for this same project so the preview Firestore Sync card can initialize Firebase Auth. Do not put service-account credentials or OAuth tokens in this client setting; the browser syncs only the AES-256-GCM encrypted envelope.

Both workflows already pin the Firestore target to project `gen-lang-client-0360512290` and database `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`. Keep the existing `AUTOMATION_TOKEN_KEY` repository secret unchanged; it is required to decrypt the existing encrypted Astrocade OAuth document.

## Verify the existing database before connecting

First inspect the existing database; do not create, delete, or recreate it:

```bash
gcloud firestore databases describe \
  --project="gen-lang-client-0360512290" \
  --database="ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197"
```

The WIF preflight requires these exact values:

- `locationId: europe-west2`
- `type: FIRESTORE_NATIVE`
- `databaseEdition: ENTERPRISE`
- `firestoreDataAccessMode: DATA_ACCESS_MODE_ENABLED`
- Either `freeTier: true` (standard free tier) OR `freeTierLimited: true` (Google AI Studio AI shared quota; no Cloud Billing account required).

**Important:** Firestore Enterprise defaults Firestore API data access to disabled unless it was explicitly enabled. If the existing database reports `DATA_ACCESS_MODE_DISABLED`, the API can be enabled on that same database (this does not create or delete a database and does not enable billing):

```bash
gcloud firestore databases update \
  --project="gen-lang-client-0360512290" \
  --database="ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197" \
  --enable-firestore-data-access
```

Do not run that update without checking the current database details first. If both `freeTier` and `freeTierLimited` are not `true`, stop: the workflow refuses writes rather than risk billable usage. `freeTierLimited: true` identifies the AI Studio shared-quota path; do not clear that flag or upgrade the database. The standard free tier and AI shared quota are separate no-billing eligibility paths.

## Verify and tighten the existing Google Cloud WIF resources

The existing resources are already created. **Do not run create commands and do not create a second pool, provider, or service account.** Use these exact existing IDs:

- Pool ID: `github-actions`
- OIDC provider ID: `github`
- Service account: `astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com`
- Project number: `413450145428`

The provider's existing issuer is `https://token.actions.githubusercontent.com`, and its default audience is selected. The existing attribute mappings are:

```
google.subject = assertion.sub
attribute.actor = assertion.actor
attribute.repository = assertion.repository
attribute.ref = assertion.ref
attribute.workflow = assertion.workflow
```

The repository variable values must be:

```
GCP_WORKLOAD_IDENTITY_PROVIDER=projects/413450145428/locations/global/workloadIdentityPools/github-actions/providers/github
GCP_SERVICE_ACCOUNT=astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com
```

To inspect the existing provider and service-account policy without creating resources:

```bash
gcloud iam workload-identity-pools providers describe github \
  --project="gen-lang-client-0360512290" \
  --location="global" \
  --workload-identity-pool="github-actions" \
  --format="yaml(name,state,oidc,attributeMapping,attributeCondition)"

gcloud iam service-accounts get-iam-policy \
  "astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com" \
  --project="gen-lang-client-0360512290"

gcloud projects get-iam-policy "gen-lang-client-0360512290" \
  --flatten="bindings[].members" \
  --filter="bindings.members:astrocade-qa-github@gen-lang-client-0360512290.iam.gserviceaccount.com" \
  --format="table(bindings.role,bindings.condition.title,bindings.condition.expression)"
```

**Optional hardening — requires owner approval:** The existing preflight has already verified the repository-scoped WIF provider. The command below would change the Google Cloud IAM trust condition so only `main` can exchange tokens. This is not required for the current Firestore/OAuth repair and would block any future WIF workflow running from a feature branch. Do not run it unless the owner explicitly approves that IAM change:

```bash
gcloud iam workload-identity-pools providers update-oidc github \
  --project="gen-lang-client-0360512290" \
  --location="global" \
  --workload-identity-pool="github-actions" \
  --attribute-mapping="google.subject=assertion.sub,attribute.actor=assertion.actor,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.workflow=assertion.workflow" \
  --attribute-condition="assertion.repository == 'emmabledan-stack/astrocade-qa-automation-live.' && assertion.ref == 'refs/heads/main'"
```

This changes the condition on the existing provider; it does not create or delete IAM resources, touch credentials, create a service-account key, or enable billing. The existing service-account impersonation binding should continue to use `attribute.repository` with the exact repository value. The service account must retain `roles/datastore.user` with the existing database-only IAM condition. If the inspection commands show a different service account, pool, provider, role, or condition, stop and reconcile the existing configuration before changing it.

If the required Google APIs are not enabled, an administrator may enable the Security Token Service, IAM Credentials, and Cloud Firestore APIs with:

```bash
gcloud services enable sts.googleapis.com iamcredentials.googleapis.com firestore.googleapis.com \
  --project="gen-lang-client-0360512290"
```

API enablement is separate from billing and does not create a billing account.

## First no-game preflight

The owner-only GitHub comment router can dispatch the read-only Firestore preflight with the exact comment `!rf firestore-preflight`. It verifies WIF, the selected database's no-billing eligibility, temporary worker-lock/report/audit probes (which it removes), and the app health endpoint. It does not read Astrocade game inventory or restore OAuth credentials. OAuth credential availability is a separate read-only check (`!rf oauth-check`) and requires the encrypted credential snapshot plus `FIRESTORE_OAUTH_OWNER_UID` when using the browser mirror. Do not start Direct Inventory or daily game QA until both infrastructure and OAuth checks pass and the separate game-access opt-in is approved.

## Safety and verification

- Firestore is the only active durable backend. Neon is retired and is not queried, migrated, or used as a fallback.
- The server-side primary OAuth credential snapshot is stored encrypted under `astrocade_qa_automation/oauth_credentials`. In AI Studio preview, if the preview server lacks Firestore IAM, the browser can write an AES-256-GCM encrypted, owner-scoped mirror through Firebase Auth. The browser cannot read or delete that mirror; GitHub Actions restores it through WIF.
- The WIF worker requires `FIRESTORE_OAUTH_OWNER_UID` to match the Firebase Auth UID and mirror document owner. It fails closed if the UID is missing or mismatched. The variable is not needed when the server-side primary credential document is already available.
- OAuth credential retrieval is checked separately from Firestore connectivity. A successful WIF health check alone does not prove that an encrypted Astrocade credential snapshot exists or can be restored.
- The WIF preflight creates only temporary synthetic worker-lock/report/audit probe documents and removes them before exiting. It does not read game inventory or modify existing OAuth credentials.
- Worker leases, Direct Inventory reports, repair audit records, worker control signals, ready-to-publish state, and AI Brain conversations are stored in Firestore.
- GitHub OIDC tokens are exchanged again when the short-lived Firestore access token expires, so long-running runs do not depend on a single one-hour token.
- Firecrawl remains auxiliary research. The AI provider order remains Cloudflare Workers AI → Gemini → Groq → enabled Theta → OpenRouter; OpenRouter uses free routes only.
- Direct Inventory and daily QA remain gated by explicit authorization, and publishing remains blocked.

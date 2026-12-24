# Firestore GitHub Actions authentication (no service-account keys)

The Direct Inventory and manually dispatched daily QA workflows use GitHub OIDC and Google Workload Identity Federation (WIF). It does not need a long-lived service-account JSON key and does not require enabling Google Cloud billing. The provider trust condition below restricts token exchange to the daily QA workflow (scheduled or manually dispatched), the manually dispatched Direct Inventory workflow, and the manual Firestore preflight. It also temporarily allows the dedicated Firestore preflight workflow on this feature branch so the migration can be tested before merge. Pull-request validation jobs and all other workflows/branches are excluded.

**No-billing limit:** Google documents a Firestore Enterprise free tier of 1 GiB stored data, 50,000 read units/day, 40,000 write units/day, and 10 GiB outbound transfer/month. The free tier applies to only one Firestore database per project. Confirm that this exact existing database is the project's free-tier database; this workflow never enables billing. If the applicable free quota is exhausted or this database is not the free-tier database, operations may be rejected rather than covered by a new billing account. Keep the report/audit volume bounded and monitor Firestore usage.

## Required GitHub Actions variables

In the repository, open **Settings → Secrets and variables → Actions → Variables** and add:

- `GCP_WORKLOAD_IDENTITY_PROVIDER` (or `FIRESTORE_WIF_PROVIDER`): the full provider resource name:
  `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID`
- `GCP_SERVICE_ACCOUNT` (or `FIRESTORE_SERVICE_ACCOUNT`): the service-account email used for impersonation.

Both workflows already pin the Firestore target to project `gen-lang-client-0360512290` and database `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`. Keep the existing `AUTOMATION_TOKEN_KEY` repository secret unchanged; it is required to decrypt the existing encrypted Astrocade OAuth document.

## Verify the existing database before connecting

First inspect the existing database; do not create, delete, or recreate it:

```bash
gcloud firestore databases describe \
  --project="gen-lang-client-0360512290" \
  --database="ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197"
```

The migration preflight requires all of these exact values:

- `locationId: europe-west2`
- `type: FIRESTORE_NATIVE`
- `databaseEdition: ENTERPRISE`
- `firestoreDataAccessMode: DATA_ACCESS_MODE_ENABLED`
- `freeTier: true`

**Important:** Firestore Enterprise defaults Firestore API data access to disabled unless it was explicitly enabled. If the existing database reports `DATA_ACCESS_MODE_DISABLED`, the API can be enabled on that same database (this does not create or delete a database and does not enable billing):

```bash
gcloud firestore databases update \
  --project="gen-lang-client-0360512290" \
  --database="ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197" \
  --enable-firestore-data-access
```

Do not run that update without checking the current database details first. If `freeTier` is not `true`, stop: this workflow will refuse to write anything rather than risk billable usage while no billing account is linked. The free tier is available to only one eligible database per project.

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

The provider condition previously recorded in the setup was repository-only. Once you have confirmed the existing resources above, tighten that same provider (do not recreate it) so it accepts only this repository's `main` branch:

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

GitHub only offers `workflow_dispatch` for a workflow file once that file exists on the repository's default branch. The preflight workflow is on `main`, and the Firestore migration PR #273 is merged. The preflight job is now deliberately restricted to `main`. Open **Actions → Firestore WIF Preflight (No Game Access) → Run workflow** and select `main` in the Branch dropdown. This runs the merged migration code from the default branch. Do not start Direct Inventory until this no-game preflight passes.

## Safety and verification

- The workflow first checks Firestore and preserves any existing OAuth credential document. If a Firestore credential already exists, Neon is not queried and the document is never overwritten.
- Only when the Firestore credential document is absent, the workflow performs a strictly read-only Neon `SELECT` against the existing OAuth row. It does not run schema creation or any Neon write. The source envelope must decrypt with the unchanged `AUTOMATION_TOKEN_KEY` and contain an access or refresh token before it is copied and re-encrypted into Firestore.
- The Firestore copy is read back and compared before the migration is considered successful. Neon is never cleared or modified. If the Neon read fails (including quota exhaustion), or Firestore read-after-write verification fails, the workflow stops before provider/Firecrawl calls and before any game testing. No Firestore credential is written when the source cannot be read and decrypted.
- If an existing Firestore document is unreadable or lacks usable token material, it is preserved and the workflow fails closed; it does not replace that document from Neon.
- Worker leases, Direct Inventory reports, repair audit records, worker control signals, ready-to-publish state, and AI Brain conversations are stored in Firestore.
- GitHub OIDC tokens are exchanged again when the short-lived Firestore access token expires, so long-running runs do not depend on a single one-hour token.
- Firecrawl remains in the workflow. The AI provider order remains Cloudflare Workers AI → Gemini → Groq → enabled Theta → OpenRouter.
- The Direct Inventory workflow continues to block publishing and only handles eligible private unpublished drafts.

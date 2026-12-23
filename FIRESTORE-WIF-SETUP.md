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

## One-time Google Cloud setup

Run these commands from an identity that already has permission to administer IAM in the existing project. They create IAM identity configuration only; they do not create, delete, or recreate the Firestore database and do not enable billing.

```bash
PROJECT_ID="gen-lang-client-0360512290"
POOL_ID="github-actions"
PROVIDER_ID="astrocade-qa"
SERVICE_ACCOUNT_ID="astrocade-qa-wif"
REPOSITORY="emmabledan-stack/astrocade-qa-automation-live."

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
SERVICE_ACCOUNT="$SERVICE_ACCOUNT_ID@$PROJECT_ID.iam.gserviceaccount.com"

gcloud iam workload-identity-pools create "$POOL_ID" \
  --project="$PROJECT_ID" --location="global" \
  --display-name="GitHub Actions"

gcloud iam workload-identity-pools providers create-oidc "$PROVIDER_ID" \
  --project="$PROJECT_ID" --location="global" --workload-identity-pool="$POOL_ID" \
  --display-name="Astrocade QA GitHub" \
  --issuer-uri="https://token.actions.githubusercontent.com" \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.workflow_ref=assertion.workflow_ref" \
  --attribute-condition="assertion.repository == '$REPOSITORY' && ((assertion.ref == 'refs/heads/main' && ((assertion.workflow_ref == '$REPOSITORY/.github/workflows/daily-astrocade-qa.yml@refs/heads/main' && (assertion.event_name == 'workflow_dispatch' || assertion.event_name == 'schedule')) || (assertion.workflow_ref == '$REPOSITORY/.github/workflows/direct-inventory-qa.yml@refs/heads/main' && assertion.event_name == 'workflow_dispatch') || (assertion.workflow_ref == '$REPOSITORY/.github/workflows/firestore-wif-preflight.yml@refs/heads/main' && assertion.event_name == 'workflow_dispatch'))) || (assertion.ref == 'refs/heads/feat/firestore-wif-durable-store-20261223' && assertion.event_name == 'workflow_dispatch' && assertion.workflow_ref == '$REPOSITORY/.github/workflows/firestore-wif-preflight.yml@refs/heads/feat/firestore-wif-durable-store-20261223'))"

gcloud iam service-accounts create "$SERVICE_ACCOUNT_ID" \
  --project="$PROJECT_ID" --display-name="Astrocade QA Firestore access"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$SERVICE_ACCOUNT" --role="roles/datastore.user" \
  --condition='expression=resource.name=="projects/'"$PROJECT_ID"'/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197",title=astrocade-firestore-database-only,description=Restrict QA automation access to the existing Firestore database'

gcloud iam service-accounts add-iam-policy-binding "$SERVICE_ACCOUNT" \
  --project="$PROJECT_ID" --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL_ID/attribute.repository/$REPOSITORY"

echo "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL_ID/providers/$PROVIDER_ID"
echo "GCP_SERVICE_ACCOUNT=$SERVICE_ACCOUNT"
```

If the existing project has not enabled the required APIs, an administrator may enable the Security Token Service, IAM Credentials, and Cloud Firestore APIs with:

```bash
gcloud services enable sts.googleapis.com iamcredentials.googleapis.com firestore.googleapis.com \
  --project="gen-lang-client-0360512290"
```

API enablement is separate from billing and does not create a billing account.

## First no-game preflight

GitHub only offers `workflow_dispatch` for a workflow file once that file exists on the repository's default branch. The preflight-bootstrap workflow is now on the default branch (PR #274 is merged). Open **Actions → Firestore WIF Preflight (No Game Access) → Run workflow** and select `feat/firestore-wif-durable-store-20261223` in the Branch dropdown. This runs the migration branch's code while using the preflight workflow registered on the default branch. Do not start Direct Inventory until this no-game preflight passes.

## Safety and verification

- The workflow first checks Firestore and preserves any existing OAuth credential document. If a Firestore credential already exists, Neon is not queried and the document is never overwritten.
- Only when the Firestore credential document is absent, the workflow performs a strictly read-only Neon `SELECT` against the existing OAuth row. It does not run schema creation or any Neon write. The source envelope must decrypt with the unchanged `AUTOMATION_TOKEN_KEY` and contain an access or refresh token before it is copied and re-encrypted into Firestore.
- The Firestore copy is read back and compared before the migration is considered successful. Neon is never cleared or modified. If the Neon read fails (including quota exhaustion), or Firestore read-after-write verification fails, the workflow stops before provider/Firecrawl calls and before any game testing. No Firestore credential is written when the source cannot be read and decrypted.
- If an existing Firestore document is unreadable or lacks usable token material, it is preserved and the workflow fails closed; it does not replace that document from Neon.
- Worker leases, Direct Inventory reports, repair audit records, worker control signals, ready-to-publish state, and AI Brain conversations are stored in Firestore.
- GitHub OIDC tokens are exchanged again when the short-lived Firestore access token expires, so long-running runs do not depend on a single one-hour token.
- Firecrawl remains in the workflow. The AI provider order remains Cloudflare Workers AI → Gemini → Groq → enabled Theta → OpenRouter.
- The Direct Inventory workflow continues to block publishing and only handles eligible private unpublished drafts.

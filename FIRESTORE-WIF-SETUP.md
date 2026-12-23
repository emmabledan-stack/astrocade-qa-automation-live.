# Firestore GitHub Actions authentication (no service-account keys)

The Direct Inventory workflow uses GitHub OIDC and Google Workload Identity Federation (WIF). It does not need a long-lived service-account JSON key and does not require enabling Google Cloud billing. WIF/IAM setup itself does not require billing. Firestore Enterprise has limited free-tier quotas (including 50,000 read units and 40,000 write units per day, with the free tier applying to only one database per project); usage beyond the applicable free quota may require billing. This project will not have billing enabled by this workflow, so keep usage within the free quota and treat quota-exhaustion errors as a stop condition.

## Required GitHub Actions variables

In the repository, open **Settings → Secrets and variables → Actions → Variables** and add:

- `GCP_WORKLOAD_IDENTITY_PROVIDER` (or the existing alias `FIRESTORE_WIF_PROVIDER`): the full provider resource name:
  `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID`
- `GCP_SERVICE_ACCOUNT` (or the existing alias `FIRESTORE_SERVICE_ACCOUNT`): the service-account email used for impersonation.

The workflow already pins the Firestore target to project `gen-lang-client-0360512290` and database `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`. Keep the existing `AUTOMATION_TOKEN_KEY` repository secret unchanged; it is required to decrypt the existing encrypted Astrocade OAuth document.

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
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
  --attribute-condition="assertion.repository == '$REPOSITORY'"

gcloud iam service-accounts create "$SERVICE_ACCOUNT_ID" \
  --project="$PROJECT_ID" --display-name="Astrocade QA Firestore access"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$SERVICE_ACCOUNT" --role="roles/datastore.user" \
  --condition="expression=resource.name == 'projects/$PROJECT_ID/databases/ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197',title=astrocade-firestore-database-only,description=Restrict QA automation to the existing Firestore database"

gcloud iam service-accounts add-iam-policy-binding "$SERVICE_ACCOUNT" \
  --project="$PROJECT_ID" --role="roles/iam.workloadIdentityUser" \
  --member="principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL_ID/attribute.repository/$REPOSITORY"

echo "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/$POOL_ID/providers/$PROVIDER_ID"
echo "GCP_SERVICE_ACCOUNT=$SERVICE_ACCOUNT"
```

If the existing project has not enabled the required APIs, an administrator may need to enable the Security Token Service, IAM Credentials, and Cloud Firestore APIs. API enablement is separate from billing and does not create a billing account.

## Safe first test

After the two GitHub Actions variables are configured, run **Actions → Firestore WIF Preflight (No Game Access) → Run workflow**. This checks the existing database and OAuth credential first, then verifies the worker lease and synthetic report/audit write-read-delete paths. It does not call Astrocade, run Firecrawl, call AI repair providers, or start a game batch. Only after this workflow passes should you run Direct Inventory.

## Safety and verification

- The workflow first performs a read-only Firestore database check and reads/decrypts the existing `astrocade_qa_automation/oauth_credentials` document before any writes or provider/Firecrawl requests. It then tests worker-lock acquire/renew/release and writes/reads/deletes uniquely named synthetic report and audit documents.
- If the credential document is missing or cannot be decrypted with the existing `AUTOMATION_TOKEN_KEY`, the workflow stops. It does not replace, clear, or migrate credentials automatically.
- Worker leases, Direct Inventory reports, and repair audit records are stored in Firestore. Synthetic preflight records use unique run-scoped IDs and are deleted in a `finally` cleanup.
- GitHub OIDC tokens are exchanged again when the short-lived Firestore access token expires, so long-running runs do not depend on a single one-hour token.
- Firecrawl remains in the workflow. The AI provider order remains Cloudflare Workers AI → Gemini → Groq → enabled Theta → OpenRouter.
- The Direct Inventory workflow continues to block publishing and only handles eligible private unpublished drafts.

# Firestore GitHub Actions authentication

The Direct Inventory workflow uses GitHub Actions OIDC and Google Workload Identity Federation (WIF). It does not require a service-account JSON key and does not use Neon.

## Target database

- Google Cloud project: `gen-lang-client-0360512290`
- Firestore database: `ai-studio-44cedfd0-eaed-44bf-b65f-a8f7b81be197`
- Region: `europe-west2`

The workflow deliberately refuses to run if the configured project/database differs from these values or if the encrypted Astrocade OAuth credential cannot be read and decrypted.

## One-time Google Cloud setup

This requires an identity with permission to configure Workload Identity Federation, service accounts, and IAM policies in the existing project. Do not create a service-account key and do not enable billing as part of this change.

1. In Google Cloud Console, select project `gen-lang-client-0360512290`.
2. Under **IAM & Admin → Workload Identity Federation**, create a pool (for example `github-actions`) in the global location.
3. Add an OpenID Connect provider with issuer URL `https://token.actions.githubusercontent.com`.
4. Map at least:
   - `google.subject=assertion.sub`
   - `attribute.repository=assertion.repository`
5. Add an attribute condition restricting access to this exact repository:
   `assertion.repository == 'emmabledan-stack/astrocade-qa-automation-live.'`
6. Create or select a dedicated service account for this workflow.
7. Grant the service account **Cloud Datastore User** (`roles/datastore.user`) on the project so it can read and write the Firestore database.
8. Allow the repository's federated principal set to impersonate that service account with **Workload Identity User** (`roles/iam.workloadIdentityUser`). Use the project number and pool ID shown in the Google Cloud console when constructing the principal set.
9. Ensure the Security Token Service, IAM Service Account Credentials, IAM, and Firestore APIs are available in the project. If Google Cloud requires billing to enable an API or complete this setup, stop and do not link a billing account without the user's explicit approval.

Google's official guidance:
- [Workload Identity Federation](https://docs.cloud.google.com/iam/docs/workload-identity-federation)
- [Configure Workload Identity Federation with deployment pipelines](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)
- [GitHub OIDC in Google Cloud](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-google-cloud-platform)

## GitHub repository variables

Under **Settings → Secrets and variables → Actions → Variables**, add:

- `GOOGLE_WORKLOAD_IDENTITY_PROVIDER`: full provider resource name, for example `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID`.
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`: service account email created for this workflow.

The project ID and Firestore database ID are intentionally fixed in the workflow to prevent accidental writes to another database. Keep `AUTOMATION_TOKEN_KEY` as the existing repository secret. It must remain unchanged because the encrypted Astrocade OAuth envelope is tied to it.

## OAuth credential continuity

The migration never deletes or overwrites the Neon credential row. The Firestore preflight checks that the target database already contains an encrypted OAuth credential that decrypts with the existing `AUTOMATION_TOKEN_KEY`. If it is missing or unreadable, the workflow stops before provider checks, Firecrawl requests, inventory reads, or game saves.

Because the Neon quota currently blocks the old database preflight, this branch does not pretend that the Neon credential has been migrated. If the Firestore credential is absent, the user must restore the Astrocade OAuth session through the authenticated app after Firestore is configured; the application will then save the encrypted snapshot to Firestore using the unchanged key. Do not clear the old Neon row or rotate the encryption key.

## Verification sequence

1. Confirm WIF authentication and read-only Firestore database access.
2. Confirm the existing encrypted OAuth credential is present and decryptable.
3. Confirm worker-lock acquire/renew/release operations.
4. Confirm Direct Inventory report and repair-audit persistence.
5. Confirm database health endpoint.
6. Run type-check, Firestore tests, existing QA regression tests, and production build.
7. Only then run Direct Inventory. Publishing remains blocked in this QA workflow.

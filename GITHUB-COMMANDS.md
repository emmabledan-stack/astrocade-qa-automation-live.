# GitHub comment commands

The GitHub Safe Command Router is an owner-only way to start the existing infrastructure preflights from a comment on a repository issue or pull request.

## Commands

Post one exact command as a new comment:

- `!rf help` — show this allowlist.
- `!rf firestore-preflight` — dispatch `.github/workflows/firestore-wif-preflight.yml`. Checks existing Google WIF and Firestore connectivity, acquires/renews/releases the worker lock, and writes then removes temporary synthetic report/audit documents. It does not read or modify OAuth credentials or access Astrocade game inventory.
- `!rf oauth-check` — dispatch `.github/workflows/check-oauth-key.yml`. Performs the existing read-only encrypted OAuth credential check through WIF.
- `!rf provider-preflight` — dispatch `.github/workflows/provider-preflight-only.yml`. Checks configured provider readiness without connecting to Astrocade. Provider APIs may consume quota.

## Access and safety

- The router accepts commands only from the exact repository owner login `emmabledan-stack` when GitHub reports the comment author's association as `OWNER`.
- Commands must match exactly after trimming surrounding whitespace.
- The workflow names and target ref are hard-coded. Comment text is never interpolated into a workflow name, ref, input, or shell command.
- The router uses the repository's short-lived `GITHUB_TOKEN` with only `actions: write`. It does not require issue-comment write access, repository-content access, a personal access token or an additional secret.
- Only the three infrastructure/preflight workflows above are allowlisted. Game inventory, direct QA, repair, AI execution, scheduling and publishing workflows are intentionally unavailable through this router.
- A command is dispatched as a separate `workflow_dispatch` run. The dispatch result or help text is written to the router run's Actions summary; the router does not try to post a reply comment.

## Operational boundary

The router does not enable any workflow's game-access gates, change schedules, alter Firestore/IAM settings, or publish games. Existing workflow inputs and fail-closed gates remain authoritative.

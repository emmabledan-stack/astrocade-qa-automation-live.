# GitHub comment commands

The GitHub Safe Command Router is an owner-only way to start the existing infrastructure preflights from a comment on a repository issue or pull request.

## Commands

Post one exact command as a new comment:

- `!rf help` — show this allowlist.
- `!rf firestore-preflight` — dispatch `.github/workflows/firestore-wif-preflight.yml`. Checks existing Google WIF and Firestore connectivity, acquires/renews/releases the worker lock, and writes then removes temporary synthetic report/audit documents. It does not read or modify OAuth credentials or access Astrocade game inventory.
- `!rf oauth-check` — dispatch `.github/workflows/check-oauth-key.yml`. Performs the existing read-only encrypted OAuth credential check through WIF.
- `!rf provider-preflight` — dispatch `.github/workflows/provider-preflight-only.yml`. Checks configured provider readiness without connecting to Astrocade. Provider APIs may consume quota.
- `!rf repair-five` — one owner-authorized full QA/repair run. It performs Firestore WIF and encrypted OAuth checks, provider health/fallback, Firecrawl research, real Chromium gameplay tests on up to 40 eligible private unpublished drafts, and evidence-backed repairs. The target is five distinct actionable games when at least five are found; if fewer are found, it repairs all actionable games. A repair counts only after a verified save and passing independent retest. Published games remain untouched and publishing stays blocked.

## Access and safety

- The router accepts commands only from the exact repository owner login `emmabledan-stack` when GitHub reports the comment author's association as `OWNER`.
- Commands must match exactly after trimming surrounding whitespace.
- The workflow names and target ref are hard-coded. Comment text is never interpolated into a workflow name, ref, input, or shell command.
- The router uses the repository's short-lived `GITHUB_TOKEN` with only `actions: write`. It does not require issue-comment write access, repository-content access, a personal access token or an additional secret.
- Only the three infrastructure/preflight workflows and the single fixed `direct-inventory-qa.yml` full-run command are allowlisted. Arbitrary workflow names, inputs, inventory mutations, game creation/remix/deletion, publishing, thumbnails, and published-game edits are unavailable.
- A command is dispatched as a separate `workflow_dispatch` run. The dispatch result or help text is written to the router run's Actions summary; the router does not try to post a reply comment.

## Operational boundary

The router does not change schedules, alter Firestore/IAM settings, or publish games. The `!rf repair-five` command is the only route that sends fixed one-run approval inputs, and only the exact owner account can invoke it. Scheduled dispatches are restricted to the repository owner actor; the owner-only router dispatches as `github-actions[bot]`. Both paths require `enable_game_qa=true`.

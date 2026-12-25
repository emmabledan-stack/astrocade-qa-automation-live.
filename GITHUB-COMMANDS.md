# GitHub comment commands

The GitHub Safe Command Router is an owner-only way to start infrastructure preflights or the single end-to-end Astrocade QA & Repair run from a comment on a repository issue or pull request.

## Commands

Post one exact command as a new comment:

- `!rf help` — show this allowlist.
- `!rf firestore-preflight` — dispatch `.github/workflows/firestore-wif-preflight.yml`. Checks existing Google WIF and Firestore connectivity, acquires/renews/releases the worker lock, and writes then removes temporary synthetic report/audit documents. It does not read or modify OAuth credentials or access Astrocade game inventory.
- `!rf oauth-check` — dispatch `.github/workflows/check-oauth-key.yml`. Performs the existing read-only encrypted OAuth credential check through WIF.
- `!rf provider-preflight` — dispatch `.github/workflows/provider-preflight-only.yml`. Checks configured provider readiness without connecting to Astrocade. Provider APIs may consume quota.
- `!rf run` — dispatch `.github/workflows/direct-inventory-qa.yml` with fixed inputs: up to 40 eligible private unpublished drafts, auto-repair enabled and per-run game-QA authorization enabled. The workflow performs Firestore/OAuth/MCP and provider preflights, Firecrawl research, real gameplay QA, evidence-led private-draft repair, save verification, independent retesting and durable reporting. It targets five distinct verified repairs when at least five actionable defects exist; it never invents defects or repairs healthy games. Published games are excluded and publishing remains blocked. The persistent `ASTROCADE_GAME_ACCESS_APPROVED=true` gate and all infrastructure/OAuth gates still apply.

## Access and safety

- The router accepts commands only from the exact repository owner login `emmabledan-stack` when GitHub reports the comment author's association as `OWNER`.
- Commands must match exactly after trimming surrounding whitespace.
- The workflow names and target ref are hard-coded. Comment text is never interpolated into a workflow name, ref, input, or shell command.
- The router uses the repository's short-lived `GITHUB_TOKEN` with only `actions: write`. It does not require issue-comment write access, repository-content access, a personal access token or an additional secret.
- Four exact workflows are allowlisted: the three infrastructure/preflight workflows above and the owner-only `direct-inventory-qa.yml` workflow. No arbitrary workflow names, inputs, inventory IDs or game content can be supplied through comment text.
- A command is dispatched as a separate `workflow_dispatch` run. The dispatch result or help text is written to the router run's Actions summary; the router does not try to post a reply comment.

## Operational boundary

The `!rf run` command supplies fixed per-run QA authorization and 40-game repair settings. The persistent owner opt-in, Firestore OAuth, WIF, provider-health, worker-lease and private-draft safeguards remain authoritative. The router does not change schedules, alter Firestore/IAM settings, modify published games or publish games.

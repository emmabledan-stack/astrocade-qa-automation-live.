# Agent Chrome fallback handoff

## Purpose

The `Agent Chrome Fallback Handoff` workflow creates a small, secret-free handoff artifact when one of the repository's code-only validation workflows fails. It is designed to give the ChatGPT session a reliable source-run reference for a browser-based investigation.

## What it watches

- QA Code Validation
- Direct Inventory QA validation (offline validation only)
- Theta Fallback Validation
- Validate Astrocade QA Automation (repository validation only)

It does not watch, start, rerun, or depend on the live Astrocade One-Run QA or Daily Astrocade workflows.

## What the handoff contains

The artifact contains only the source workflow name, run ID and URL, run number/attempt, branch, commit SHA, event, conclusion, and explicit safety flags. It does not include logs, game data, provider responses, credentials, tokens, environment variables, or repository secrets.

## Agent Chrome pickup

1. Open the source run URL from the artifact in the connected Agent Chrome browser.
2. Inspect the failed job and step logs in GitHub.
3. Trace the failure to the exact repository file and code path.
4. Make a scoped change on a dedicated repair branch.
5. Run code-only validation and inspect the resulting checks.
6. Leave the pull request unmerged for owner review.

## Important platform boundary

GitHub Actions cannot directly invoke the Agent Chrome extension connected to a ChatGPT session. The workflow therefore creates a durable handoff rather than pretending the browser agent is running inside the GitHub runner. ChatGPT/Agent Chrome must pick up the handoff from the artifact or source run. No browser session, external webhook, credential, or additional service is created by this workflow.

## Safety

This workflow has no Astrocade access, makes no AI-provider calls, reads no secrets, and makes no source-code changes. It does not merge pull requests, alter repository settings, or dispatch other workflows.

import assert from 'node:assert/strict';
import test from 'node:test';
import { isAuthorizedGitHubWorkflowGameAccess } from './githubWorkflowGameAccess.ts';

test('game access is denied outside GitHub Actions even if approval variables are present', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTOR: 'emmabledan-stack',
      ASTROCADE_GAME_ACCESS_APPROVED: 'true',
      ASTROCADE_ONE_RUN_OWNER_APPROVED: 'true',
    }),
    false,
  );
});

test('the repository owner may use the persistent approval path in GitHub Actions', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'emmabledan-stack',
      ASTROCADE_GAME_ACCESS_APPROVED: 'true',
    }),
    true,
  );
});

test('the repository owner is denied when persistent approval is absent', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'emmabledan-stack',
      ASTROCADE_GAME_ACCESS_APPROVED: 'false',
    }),
    false,
  );
});

test('the owner-only router bot may use the explicit one-run approval path', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'github-actions[bot]',
      ASTROCADE_ONE_RUN_OWNER_APPROVED: 'true',
    }),
    true,
  );
});

test('the router bot is denied without the explicit one-run approval', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'github-actions[bot]',
      ASTROCADE_GAME_ACCESS_APPROVED: 'true',
      ASTROCADE_ONE_RUN_OWNER_APPROVED: 'false',
    }),
    false,
  );
});

test('collaborators cannot use the persistent approval variable', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'some-collaborator',
      ASTROCADE_GAME_ACCESS_APPROVED: 'true',
    }),
    false,
  );
});

test('collaborators cannot forge the one-run approval variable', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'some-collaborator',
      ASTROCADE_ONE_RUN_OWNER_APPROVED: 'true',
    }),
    false,
  );
});

test('the owner cannot use the bot-only one-run override directly', () => {
  assert.equal(
    isAuthorizedGitHubWorkflowGameAccess({
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'emmabledan-stack',
      ASTROCADE_GAME_ACCESS_APPROVED: 'false',
      ASTROCADE_ONE_RUN_OWNER_APPROVED: 'true',
    }),
    false,
  );
});

export interface GitHubWorkflowGameAccessEnvironment {
  GITHUB_ACTIONS?: string;
  GITHUB_ACTOR?: string;
  ASTROCADE_GAME_ACCESS_APPROVED?: string;
  ASTROCADE_ONE_RUN_OWNER_APPROVED?: string;
}

/**
 * Game/MCP operations are available only inside an owner-authorized GitHub
 * Actions run. The persistent path is the repository owner's scheduled run;
 * the one-run path is the owner-only command router's GitHub Actions bot.
 */
export function isAuthorizedGitHubWorkflowGameAccess(
  env: GitHubWorkflowGameAccessEnvironment = process.env,
): boolean {
  if (env.GITHUB_ACTIONS !== 'true') return false;

  if (
    env.GITHUB_ACTOR === 'emmabledan-stack' &&
    env.ASTROCADE_GAME_ACCESS_APPROVED === 'true'
  ) {
    return true;
  }

  return (
    env.GITHUB_ACTOR === 'github-actions[bot]' &&
    env.ASTROCADE_ONE_RUN_OWNER_APPROVED === 'true'
  );
}

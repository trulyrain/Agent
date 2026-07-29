import { realpath } from "node:fs/promises";
import path from "node:path";

import { AgentHostDatabase } from "../database";
import { AgentHostError } from "../errors";
import type { GitWorkspaceRuntimeFactory } from "../service";
import { GitRepositoryStageRegistry } from "./git-repository-stage";
import { GitWorkspaceRuntime } from "./git-workspace-runtime";
import { TrustedGitExecutor } from "./trusted-git-executor";

export async function createConfiguredGitWorkspaceRuntimeFactory(input: {
  database: AgentHostDatabase;
  environment?: NodeJS.ProcessEnv;
}): Promise<GitWorkspaceRuntimeFactory | undefined> {
  const environment = input.environment ?? process.env;
  if (environment.ARI_GIT_WORKSPACE_LAUNCH !== "1") return undefined;
  const executablePath = environment.ARI_GIT_EXECUTABLE?.trim();
  const expectedSha256 = environment.ARI_GIT_EXECUTABLE_SHA256?.trim();
  const workspaceSetting = environment.ARI_WORKSPACE_ROOT?.trim();
  if (
    input.database.schemaVersion < 7 ||
    !executablePath ||
    !path.isAbsolute(executablePath) ||
    !expectedSha256 ||
    !workspaceSetting
  ) {
    throw configurationError();
  }
  try {
    const [executor, workspaceRoot] = await Promise.all([
      TrustedGitExecutor.create({
        executablePath,
        expectedSha256,
        environment,
      }),
      realpath(path.resolve(workspaceSetting)),
    ]);
    return (context) =>
      new GitWorkspaceRuntime(
        input.database,
        executor,
        workspaceRoot,
        new GitRepositoryStageRegistry(),
        context.fence,
      );
  } catch (error) {
    throw new AgentHostError(
      "git_runtime_attestation_invalid",
      "The installed Git workspace runtime failed identity verification.",
      503,
      { cause: error },
    );
  }
}

function configurationError(): AgentHostError {
  return new AgentHostError(
    "invalid_configuration",
    "The Git workspace runtime configuration is invalid.",
    500,
  );
}

import path from "node:path";

import type { ForgeConnection } from "../../core/registry";

import { AgentHostError } from "../errors";
import { TrustedGitExecutor } from "../workspace/trusted-git-executor";
import {
  GitPushStageRegistry,
  type ForgePushAction,
  type GitPushStageIdentity,
} from "./git-push-stage";

export interface CredentialIsolatedGitPushOptions {
  executor: Pick<TrustedGitExecutor, "run" | "push">;
  staging: GitPushStageRegistry;
  resolveCredential: () => Promise<string>;
  afterPush?: () => Promise<void> | void;
}

export async function createConfiguredForgeGitPush(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<
  | {
      executor: TrustedGitExecutor;
      staging: GitPushStageRegistry;
    }
  | undefined
> {
  if (environment.ARI_FORGE_GIT_PUSH_LAUNCH !== "1") return undefined;
  const executablePath = environment.ARI_GIT_EXECUTABLE?.trim();
  const expectedSha256 = environment.ARI_GIT_EXECUTABLE_SHA256?.trim();
  if (
    !executablePath ||
    !path.isAbsolute(executablePath) ||
    !expectedSha256
  ) {
    throw pushError("invalid_configuration", 500);
  }
  return {
    executor: await TrustedGitExecutor.create({
      executablePath,
      expectedSha256,
      environment,
    }),
    staging: new GitPushStageRegistry(),
  };
}

/**
 * Host-only Git push broker.
 *
 * It consumes one exact private repository stage, proves the source object
 * exists with the attested Git executable, constructs a fixed-origin HTTPS
 * remote, then gives the credential only to the short-lived Git process.
 */
export class CredentialIsolatedGitPush {
  constructor(private readonly options: CredentialIsolatedGitPushOptions) {}

  async push(input: {
    identity: Omit<GitPushStageIdentity, "action"> & {
      action: ForgePushAction;
    };
    connection: ForgeConnection;
  }): Promise<{ externalObjectId: string; alreadyApplied: boolean }> {
    if (
      input.connection.id !== input.identity.connectionId ||
      input.connection.revision !== input.identity.connectionRevision ||
      input.connection.kind !== input.identity.forgeKind
    ) {
      throw pushError("forge_git_push_connection_mismatch", 409);
    }
    const staged = this.options.staging.take(input.identity);
    const source = await this.options.executor.run({
      cwd: staged.canonicalRepository,
      args: ["cat-file", "-e", `${input.identity.action.sourceSha}^{commit}`],
    });
    source.stdout.fill(0);
    source.stderr.fill(0);
    let credential = await this.options.resolveCredential();
    if (!credential) {
      throw pushError("forge_credential_unavailable", 409);
    }
    try {
      await this.options.executor.push({
        cwd: staged.canonicalRepository,
        remoteUrl: remoteUrl(
          input.connection,
          input.identity.action.repositoryExternalId,
        ),
        branch: input.identity.action.branch,
        sourceSha: input.identity.action.sourceSha,
        ...(input.identity.action.expectedRemoteSha
          ? { expectedRemoteSha: input.identity.action.expectedRemoteSha }
          : {}),
        username:
          input.connection.kind === "github"
            ? "x-access-token"
            : "oauth2",
        credential,
      });
      await this.options.afterPush?.();
    } finally {
      credential = "";
    }
    return {
      externalObjectId: input.identity.action.branch,
      alreadyApplied: false,
    };
  }
}

function remoteUrl(
  connection: ForgeConnection,
  repositoryExternalId: string,
): string {
  const origin = new URL(connection.baseUrl);
  const parts = repositoryExternalId.split("/");
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    parts.length < 2 ||
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.length > 240,
    )
  ) {
    throw pushError("forge_git_push_destination_invalid", 409);
  }
  if (connection.kind === "github" && parts.length !== 2) {
    throw pushError("forge_git_push_destination_invalid", 409);
  }
  const pathname = `${parts.map(encodeURIComponent).join("/")}.git`;
  return new URL(pathname, `${origin.origin}/`).href;
}

function pushError(code: string, status: number): AgentHostError {
  return new AgentHostError(
    code,
    "The Host-owned Forge Git push could not be completed.",
    status,
  );
}

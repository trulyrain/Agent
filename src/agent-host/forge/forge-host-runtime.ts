import { readFile } from "node:fs/promises";

import { z } from "zod";

import {
  forgeConnectionSchema,
  type ForgeConnection,
} from "../../core/registry";

import type { AgentHostDatabase } from "../database";
import { AgentHostError } from "../errors";
import type { TrustedGitExecutor } from "../workspace/trusted-git-executor";
import { ApprovedForgeWriter } from "./approved-forge-writer";
import { CredentialIsolatedGitPush } from "./credential-isolated-git-push";
import {
  forgeActionExecuteParamsSchema,
  forgeActionExecuteResultSchema,
  forgeActionGetParamsSchema,
  forgeActionGetResultSchema,
  forgeActionListParamsSchema,
  forgeActionListResultSchema,
  FORGE_HOST_PROTOCOL_VERSION,
  type ForgeActionExecuteParams,
  type ForgeActionExecuteResult,
  type ForgeActionGetParams,
  type ForgeActionGetResult,
  type ForgeActionListParams,
  type ForgeActionListResult,
} from "./forge-host-protocol";
import { GitHubWriteAdapter } from "./github-write-adapter";
import { GitPushStageRegistry } from "./git-push-stage";
import { GitLabWriteAdapter } from "./gitlab-write-adapter";
import type { ForgeWriteAdapter } from "./forge-write-contract";

export interface ForgeHostRuntimeOptions {
  ariStorePath: string;
  secretStore: ForgeCredentialResolver;
  fetchImpl?: typeof fetch;
  gitPush?: {
    executor: Pick<TrustedGitExecutor, "run" | "push">;
    staging: GitPushStageRegistry;
    afterPush?: () => Promise<void> | void;
  };
}

export interface ForgeCredentialResolver {
  get(reference: string): Promise<string | undefined>;
}

const forgeRegistryProjectionSchema = z
  .object({
    version: z.literal(4),
    forgeConnections: z.array(forgeConnectionSchema),
  })
  .passthrough();

/**
 * Host-owned remote Forge boundary.
 *
 * RPC callers select only an immutable connection id/revision. The Host reads
 * the current Registry and resolves the DPAPI reference itself, so neither
 * the browser nor the RPC payload can provide a credential or redirect the
 * request to an unregistered origin.
 */
export class ForgeHostRuntime {
  readonly gitPushStaging?: GitPushStageRegistry;

  constructor(
    private readonly database: AgentHostDatabase,
    private readonly options: ForgeHostRuntimeOptions,
  ) {
    this.gitPushStaging = options.gitPush?.staging;
  }

  async execute(
    params: ForgeActionExecuteParams,
  ): Promise<ForgeActionExecuteResult> {
    const input = forgeActionExecuteParamsSchema.parse(params);
    const connection = await this.connection(
      input.connectionId,
      input.connectionRevision,
    );
    const adapter = this.adapter(connection, input);
    const action = await new ApprovedForgeWriter(
      this.database.forgeJournalV8(),
      adapter,
    ).execute({
      actionId: input.actionId,
      projectId: input.projectId,
      runId: input.runId,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      forgeKind: connection.kind,
      action: input.action,
      approval: input.approval,
      idempotencyKey: input.idempotencyKey,
      timestamp: input.timestamp,
    });
    return forgeActionExecuteResultSchema.parse({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      action,
    });
  }

  get(params: ForgeActionGetParams): ForgeActionGetResult {
    const input = forgeActionGetParamsSchema.parse(params);
    const action = this.database
      .forgeJournalV8()
      .byActionId(input.actionId);
    if (!action) {
      throw new AgentHostError(
        "forge_action_not_found",
        "The requested Forge action does not exist.",
        404,
      );
    }
    return forgeActionGetResultSchema.parse({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      action,
    });
  }

  list(params: ForgeActionListParams): ForgeActionListResult {
    const input = forgeActionListParamsSchema.parse(params);
    return forgeActionListResultSchema.parse({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      runId: input.runId,
      actions: this.database.forgeJournalV8().byRun(input.runId, input.limit),
    });
  }

  private async connection(
    connectionId: string,
    revision: number,
  ): Promise<ForgeConnection> {
    let store: z.infer<typeof forgeRegistryProjectionSchema>;
    try {
      store = forgeRegistryProjectionSchema.parse(
        JSON.parse(
          await readFile(this.options.ariStorePath, "utf8"),
        ) as unknown,
      );
    } catch (error) {
      throw new AgentHostError(
        "forge_registry_unavailable",
        "The Host could not validate the Ari Forge Registry.",
        503,
        { cause: error },
      );
    }
    const connection = store.forgeConnections.find(
      (item) => item.id === connectionId,
    );
    if (
      !connection ||
      connection.revision !== revision ||
      connection.userDisabled ||
      !connection.enabled ||
      connection.health !== "ready" ||
      !connection.secretConfigured ||
      connection.secretRef?.kind !== "windows-dpapi"
    ) {
      throw new AgentHostError(
        "forge_connection_unavailable",
        "The selected Forge connection is unavailable or its revision changed.",
        409,
      );
    }
    if (!(await this.options.secretStore.get(
      connection.secretRef.reference,
    ))) {
      throw new AgentHostError(
        "forge_credential_unavailable",
        "The selected Forge credential is unavailable.",
        409,
      );
    }
    return connection;
  }

  private adapter(
    connection: ForgeConnection,
    execution: Pick<
      ForgeActionExecuteParams,
      "actionId" | "projectId" | "runId"
    >,
  ): ForgeWriteAdapter {
    const origin = fixedOrigin(connection.kind, connection.baseUrl);
    const resolveCredential = async () => {
      const reference = connection.secretRef?.reference;
      const credential = reference
        ? await this.options.secretStore.get(reference)
        : undefined;
      if (!credential) {
        throw new AgentHostError(
          "forge_credential_unavailable",
          "The selected Forge credential is unavailable.",
          409,
        );
      }
      return credential;
    };
    const pushBranch = async (
      action: Extract<
        ForgeActionExecuteParams["action"],
        { kind: "push" }
      >,
    ) => {
      if (!this.options.gitPush) {
        throw new AgentHostError(
          "forge_push_transport_unavailable",
          "Host-owned credential-isolated Git push is not activated.",
          503,
        );
      }
      return new CredentialIsolatedGitPush({
        executor: this.options.gitPush.executor,
        staging: this.options.gitPush.staging,
        resolveCredential,
        ...(this.options.gitPush.afterPush
          ? { afterPush: this.options.gitPush.afterPush }
          : {}),
      }).push({
        identity: {
          actionId: execution.actionId,
          projectId: execution.projectId,
          runId: execution.runId,
          connectionId: connection.id,
          connectionRevision: connection.revision,
          forgeKind: connection.kind,
          action,
        },
        connection,
      });
    };
    if (connection.kind === "github") {
      return new GitHubWriteAdapter({
        connectionId: connection.id,
        connectionRevision: connection.revision,
        apiBaseUrl:
          origin === "https://github.com"
            ? "https://api.github.com"
            : origin,
        apiPath:
          origin === "https://github.com" ? "/" : "/api/v3/",
        resolveToken: resolveCredential,
        pushBranch,
        ...(this.options.fetchImpl
          ? { fetchImpl: this.options.fetchImpl }
          : {}),
      });
    }
    return new GitLabWriteAdapter({
      connectionId: connection.id,
      connectionRevision: connection.revision,
      baseUrl: origin,
      resolveAccessToken: resolveCredential,
      pushBranch,
      ...(this.options.fetchImpl
        ? { fetchImpl: this.options.fetchImpl }
        : {}),
    });
  }
}

function fixedOrigin(
  kind: ForgeConnection["kind"],
  value: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw invalidOrigin(error);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    (kind === "github" &&
      ["api.github.com", "raw.githubusercontent.com"].includes(
        parsed.hostname,
      ))
  ) {
    throw invalidOrigin();
  }
  return parsed.origin;
}

function invalidOrigin(cause?: unknown) {
  return new AgentHostError(
    "forge_origin_invalid",
    "The configured Forge origin is invalid.",
    409,
    cause ? { cause } : undefined,
  );
}

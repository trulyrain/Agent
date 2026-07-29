import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ForgeConnectionService } from "../server/forge/connection-service";
import { AgentHostClient } from "../server/agent-host/client";
import { MemorySecretStore } from "../server/secrets/store";
import { AriJsonStore } from "../server/store";
import { AgentHostDatabase } from "./database";
import { forgePayloadHash } from "./forge/forge-write-contract";
import { FORGE_HOST_PROTOCOL_VERSION } from "./forge/forge-host-protocol";
import { ForgeHostRuntime } from "./forge/forge-host-runtime";
import { GitPushStageRegistry } from "./forge/git-push-stage";
import { AgentHostServer } from "./server";

const NOW = "2026-07-25T15:30:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("Agent Host Forge RPC", () => {
  it("executes and retrieves one exact approved action without sending credentials in RPC", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ari-host-forge-rpc-"),
    );
    roots.push(root);
    const store = new AriJsonStore({
      dataDir: path.join(root, "ari-data"),
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const secrets = new MemorySecretStore();
    const secretReference =
      "ari:forge:forge:user:rpc:credential";
    await secrets.set(secretReference, "test-only-forge-rpc-token");
    const connection = await new ForgeConnectionService(
      store,
    ).commit({
      newConnectionId: "forge:user:rpc",
      displayName: "GitHub RPC",
      kind: "github",
      baseUrl: "https://github.com",
      enabled: true,
      secretReference,
    });
    const database = new AgentHostDatabase(
      path.join(root, "host.sqlite"),
    );
    database.orchestrationJournalV8().createRun({
      runId: "run-rpc",
      projectId: "project-rpc",
      threadId: "thread-rpc",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      timestamp: NOW,
    });
    const remote = vi.fn(async () =>
      new Response(JSON.stringify({ number: 23 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    const token = "t".repeat(48);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-forge-rpc",
      port: 0,
      forgeRuntime: new ForgeHostRuntime(database, {
        ariStorePath: store.filePath,
        secretStore: secrets,
        fetchImpl: remote,
      }),
    });
    await server.start();
    const client = new AgentHostClient({
      baseUrl: server.url,
      token,
      timeoutMs: 30_000,
    });
    const action = {
      kind: "draft-change-request" as const,
      repositoryExternalId: "trulyrain/Agent",
      sourceBranch: "ari/rpc-canary",
      targetBranch: "main",
      title: "Ari RPC canary",
      description: "RPC acceptance.",
      targetProtected: true,
    };
    const params = {
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      actionId: "forge-action-rpc",
      projectId: "project-rpc",
      runId: "run-rpc",
      connectionId: connection.id,
      connectionRevision: connection.revision,
      action,
      approval: {
        approvalId: "approval-rpc",
        actionKind: action.kind,
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2" as const,
        approvedBy: "local-user",
        approvedAt: "2026-07-25T15:29:00.000Z",
        expiresAt: "2026-07-25T15:40:00.000Z",
      },
      idempotencyKey: "run-rpc:forge:draft",
      timestamp: NOW,
    };
    try {
      const result = await client.executeForgeAction(params);
      expect(result.action).toMatchObject({
        state: "applied",
        externalObjectId: "23",
      });
      expect(
        (await client.getForgeAction({
          protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
          actionId: params.actionId,
        })).action,
      ).toEqual(result.action);
      expect(remote).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(params)).not.toContain(
        "test-only-forge-rpc-token",
      );
      expect(JSON.stringify(result)).not.toContain(secretReference);
    } finally {
      await server.close();
      database.close();
    }
  });

  it("stages a private repository path outside RPC before an approved push", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ari-host-forge-push-rpc-"),
    );
    roots.push(root);
    const store = new AriJsonStore({
      dataDir: path.join(root, "ari-data"),
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const secrets = new MemorySecretStore();
    const secretReference =
      "ari:forge:forge:user:push-rpc:credential";
    await secrets.set(
      secretReference,
      "test-only-forge-push-rpc-token",
    );
    const connection = await new ForgeConnectionService(store).commit({
      newConnectionId: "forge:user:push-rpc",
      displayName: "GitHub Push RPC",
      kind: "github",
      baseUrl: "https://github.com",
      enabled: true,
      secretReference,
    });
    const database = new AgentHostDatabase(
      path.join(root, "host.sqlite"),
    );
    database.orchestrationJournalV8().createRun({
      runId: "run-push-rpc",
      projectId: "project-push-rpc",
      threadId: "thread-push-rpc",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      timestamp: NOW,
    });
    const staging = new GitPushStageRegistry();
    const gitPush = vi.fn(async () => undefined);
    const forgeRuntime = new ForgeHostRuntime(database, {
      ariStorePath: store.filePath,
      secretStore: secrets,
      gitPush: {
        staging,
        executor: {
          run: vi.fn(async () => ({
            exitCode: 0,
            stdout: Buffer.alloc(0),
            stderr: Buffer.alloc(0),
          })),
          push: gitPush,
        },
      },
    });
    const token = "p".repeat(48);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-forge-push-rpc",
      port: 0,
      forgeRuntime,
    });
    await server.start();
    const client = new AgentHostClient({
      baseUrl: server.url,
      token,
      timeoutMs: 30_000,
    });
    const action = {
      kind: "push" as const,
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/push-rpc",
      sourceSha: "b".repeat(40),
      protectedBranch: false,
    };
    const params = {
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      actionId: "forge-action-push-rpc",
      projectId: "project-push-rpc",
      runId: "run-push-rpc",
      connectionId: connection.id,
      connectionRevision: connection.revision,
      action,
      approval: {
        approvalId: "approval-push-rpc",
        actionKind: "push" as const,
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2" as const,
        approvedBy: "local-user",
        approvedAt: "2026-07-25T15:29:00.000Z",
        expiresAt: "2026-07-25T15:40:00.000Z",
      },
      idempotencyKey: "run-push-rpc:forge:push",
      timestamp: NOW,
    };
    try {
      const staged = await client.stageForgeGitPush({
        protocolVersion: 1,
        actionId: params.actionId,
        projectId: params.projectId,
        runId: params.runId,
        connectionId: params.connectionId,
        connectionRevision: params.connectionRevision,
        forgeKind: "github",
        action,
        repositoryPath: root,
      });
      expect(staged).not.toHaveProperty("repositoryPath");
      expect(JSON.stringify(staged)).not.toContain(root);

      const result = await client.executeForgeAction(params);
      expect(result.action).toMatchObject({
        state: "applied",
        externalObjectId: action.branch,
      });
      expect(gitPush).toHaveBeenCalledWith(
        expect.objectContaining({
          remoteUrl: "https://github.com/trulyrain/Agent.git",
          credential: "test-only-forge-push-rpc-token",
        }),
      );
      expect(JSON.stringify(params)).not.toContain(root);
      expect(JSON.stringify(result)).not.toContain(root);
      expect(JSON.stringify(result)).not.toContain(secretReference);
    } finally {
      await server.close();
      database.close();
    }
  });
});

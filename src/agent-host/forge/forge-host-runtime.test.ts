import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AriJsonStore } from "@/server/store";
import { MemorySecretStore } from "@/server/secrets/store";
import { ForgeConnectionService } from "@/server/forge/connection-service";

import { AgentHostDatabase } from "../database";
import { forgePayloadHash } from "./forge-write-contract";
import {
  FORGE_HOST_PROTOCOL_VERSION,
  type ForgeActionExecuteParams,
} from "./forge-host-protocol";
import { ForgeHostRuntime } from "./forge-host-runtime";
import { GitPushStageRegistry } from "./git-push-stage";

const NOW = "2026-07-25T15:00:00.000Z";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("ForgeHostRuntime", () => {
  it("resolves the registered secret inside the Host and applies an exact approved GitHub draft once", async () => {
    const fixture = await createFixture();
    const requests: Array<{
      url: string;
      authorization?: string;
      body?: string;
    }> = [];
    const runtime = new ForgeHostRuntime(fixture.database, {
      ariStorePath: fixture.store.filePath,
      secretStore: fixture.secrets,
      fetchImpl: vi.fn(async (input, init) => {
        requests.push({
          url: String(input),
          authorization: new Headers(init?.headers).get(
            "authorization",
          ) ?? undefined,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(JSON.stringify({ number: 17 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }),
    });
    const params = approvedDraft(fixture.connection.id);

    const first = await runtime.execute(params);
    expect(first.action).toMatchObject({
      state: "applied",
      externalObjectId: "17",
      connectionId: fixture.connection.id,
      connectionRevision: 1,
      forgeKind: "github",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://api.github.com/repos/trulyrain/Agent/pulls",
      authorization: "Bearer test-only-host-forge-token",
    });
    expect(requests[0]?.body).toContain(
      '"draft":true',
    );
    expect(JSON.stringify(params)).not.toContain(
      "test-only-host-forge-token",
    );

    const replay = await runtime.execute(params);
    expect(replay.action).toEqual(first.action);
    expect(requests).toHaveLength(1);
    expect(
      runtime.get({
        protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
        actionId: params.actionId,
      }).action,
    ).toEqual(first.action);
    const history = runtime.list({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      runId: params.runId,
      limit: 50,
    });
    expect(history.actions).toMatchObject([{
      actionId: params.actionId,
      actionKind: "draft-change-request",
      state: "applied",
      payloadHash: forgePayloadHash(params.action),
      externalReceiptHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      externalObjectId: "17",
    }]);
    expect(JSON.stringify(history)).not.toContain("trulyrain/Agent");
    expect(JSON.stringify(history)).not.toContain("test-only-host-forge-token");
    fixture.database.close();
  });

  it("rejects a stale Registry revision before any remote request", async () => {
    const fixture = await createFixture();
    const remote = vi.fn<typeof fetch>();
    const runtime = new ForgeHostRuntime(fixture.database, {
      ariStorePath: fixture.store.filePath,
      secretStore: fixture.secrets,
      fetchImpl: remote,
    });
    await expect(
      runtime.execute({
        ...approvedDraft(fixture.connection.id),
        connectionRevision: 2,
      }),
    ).rejects.toMatchObject({
      code: "forge_connection_unavailable",
    });
    expect(remote).not.toHaveBeenCalled();
    fixture.database.close();
  });

  it("keeps Git push disabled until a credential-isolated Host transport exists", async () => {
    const fixture = await createFixture();
    const runtime = new ForgeHostRuntime(fixture.database, {
      ariStorePath: fixture.store.filePath,
      secretStore: fixture.secrets,
    });
    const action = {
      kind: "push" as const,
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/ac05-canary",
      expectedRemoteSha: "a".repeat(40),
      sourceSha: "b".repeat(40),
      protectedBranch: false,
    };
    const params: ForgeActionExecuteParams = {
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      actionId: "forge-action-push",
      projectId: "project-one",
      runId: "run-one",
      connectionId: fixture.connection.id,
      connectionRevision: 1,
      action,
      approval: {
        approvalId: "approval-push",
        actionKind: action.kind,
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2",
        approvedBy: "local-user",
        approvedAt: "2026-07-25T14:59:00.000Z",
        expiresAt: "2026-07-25T15:10:00.000Z",
      },
      idempotencyKey: "run-one:forge:push",
      timestamp: NOW,
    };
    await expect(runtime.execute(params)).rejects.toMatchObject({
      code: "forge_push_transport_unavailable",
    });
    expect(
      runtime.get({
        protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
        actionId: params.actionId,
      }).action.state,
    ).toBe("reconcile-required");
    fixture.database.close();
  });

  it("consumes a private repository stage for one credential-isolated push", async () => {
    const fixture = await createFixture();
    const staging = new GitPushStageRegistry();
    const run = vi.fn(async () => ({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const push = vi.fn(async () => undefined);
    const runtime = new ForgeHostRuntime(fixture.database, {
      ariStorePath: fixture.store.filePath,
      secretStore: fixture.secrets,
      gitPush: {
        executor: { run, push },
        staging,
      },
    });
    const action = {
      kind: "push" as const,
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/ac05-canary",
      sourceSha: "b".repeat(40),
      protectedBranch: false,
    };
    const params: ForgeActionExecuteParams = {
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      actionId: "forge-action-push-enabled",
      projectId: "project-one",
      runId: "run-one",
      connectionId: fixture.connection.id,
      connectionRevision: 1,
      action,
      approval: {
        approvalId: "approval-push-enabled",
        actionKind: "push",
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2",
        approvedBy: "local-user",
        approvedAt: "2026-07-25T14:59:00.000Z",
        expiresAt: "2026-07-25T15:10:00.000Z",
      },
      idempotencyKey: "run-one:forge:push-enabled",
      timestamp: NOW,
    };
    await staging.stage({
      protocolVersion: 1,
      actionId: params.actionId,
      projectId: params.projectId,
      runId: params.runId,
      connectionId: params.connectionId,
      connectionRevision: params.connectionRevision,
      forgeKind: "github",
      action,
      repositoryPath: fixture.root,
    });

    const result = await runtime.execute(params);
    expect(result.action).toMatchObject({
      state: "applied",
      externalObjectId: action.branch,
    });
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteUrl: "https://github.com/trulyrain/Agent.git",
        branch: action.branch,
        sourceSha: action.sourceSha,
        credential: "test-only-host-forge-token",
      }),
    );
    expect(
      JSON.stringify(params),
    ).not.toContain("test-only-host-forge-token");
    fixture.database.close();
  });
});

async function createFixture() {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ari-forge-host-runtime-"),
  );
  roots.push(root);
  const store = new AriJsonStore({
    dataDir: path.join(root, "ari-data"),
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  const secrets = new MemorySecretStore();
  const secretReference =
    "ari:forge:forge:user:host-runtime:credential";
  await secrets.set(
    secretReference,
    "test-only-host-forge-token",
  );
  const connection = await new ForgeConnectionService(
    store,
  ).commit({
    newConnectionId: "forge:user:host-runtime",
    displayName: "GitHub host runtime",
    kind: "github",
    baseUrl: "https://github.com",
    enabled: true,
    secretReference,
    authenticatedAccountId: "19603658",
  });
  const database = new AgentHostDatabase(
    path.join(root, "agent-host.sqlite"),
  );
  database.orchestrationJournalV8().createRun({
    runId: "run-one",
    projectId: "project-one",
    threadId: "thread-one",
    requestHash: "a".repeat(64),
    policySnapshotHash: "b".repeat(64),
    timestamp: NOW,
  });
  return { root, store, secrets, connection, database };
}

function approvedDraft(
  connectionId: string,
): ForgeActionExecuteParams {
  const action = {
    kind: "draft-change-request" as const,
    repositoryExternalId: "trulyrain/Agent",
    sourceBranch: "ari/ac05-canary",
    targetBranch: "main",
    title: "Ari AC-05 canary",
    description: "Verified Forge acceptance canary.",
    targetProtected: true,
  };
  return {
    protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
    actionId: "forge-action-draft",
    projectId: "project-one",
    runId: "run-one",
    connectionId,
    connectionRevision: 1,
    action,
    approval: {
      approvalId: "approval-draft",
      actionKind: action.kind,
      payloadHash: forgePayloadHash(action),
      riskLevel: "R2",
      approvedBy: "local-user",
      approvedAt: "2026-07-25T14:59:00.000Z",
      expiresAt: "2026-07-25T15:10:00.000Z",
    },
    idempotencyKey: "run-one:forge:draft",
    timestamp: NOW,
  };
}

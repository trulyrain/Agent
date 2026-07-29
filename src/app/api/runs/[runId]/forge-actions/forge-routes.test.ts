import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  forgePayloadHash,
  type ForgeWriteAction,
} from "@/agent-host/forge/forge-write-contract";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  getRun: vi.fn(),
  registrySnapshot: vi.fn(),
  executeForgeAction: vi.fn(),
  stageForgeGitPush: vi.fn(),
  resolveGitRepositoryWorkspace: vi.fn(),
  takeCanonicalRoot: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: mocks.initialize,
    store: {
      getRun: mocks.getRun,
      registrySnapshot: mocks.registrySnapshot,
    },
  },
}));

vi.mock("@/server/agent-host/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/agent-host/client")>();
  return {
    ...actual,
    requireAgentHostClient: () => ({
      executeForgeAction: mocks.executeForgeAction,
      stageForgeGitPush: mocks.stageForgeGitPush,
    }),
  };
});

vi.mock("@/server/workspaces/backend", () => ({
  createWorkspaceBackend: () => ({
    resolveGitRepositoryWorkspace:
      mocks.resolveGitRepositoryWorkspace,
  }),
}));

import { POST as execute } from "./execute/route";
import { POST as prepare } from "./prepare/route";

const headers = {
  host: "127.0.0.1:3100",
  origin: "http://127.0.0.1:3100",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};
const action = {
  kind: "draft-change-request",
  repositoryExternalId: "trulyrain/Agent",
  sourceBranch: "ari/ac05-canary",
  targetBranch: "main",
  title: "Ari AC-05 canary",
  description: "Verified acceptance.",
  targetProtected: true,
} satisfies ForgeWriteAction;

describe("Forge action prepare and execute routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.getRun.mockResolvedValue({
      id: "run-one",
      projectId: "project-one",
      status: "completed",
    });
    mocks.registrySnapshot.mockResolvedValue({
      forgeConnections: [
        {
          id: "forge:user:github",
          revision: 3,
          displayName: "GitHub",
          kind: "github",
          baseUrl: "https://github.com",
          enabled: true,
          health: "ready",
          secretConfigured: true,
        },
      ],
    });
    mocks.executeForgeAction.mockResolvedValue({
      protocolVersion: 1,
      action: {
        actionId: "forge-action-one",
        projectId: "project-one",
        runId: "run-one",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        forgeKind: "github",
        repositoryExternalId: "trulyrain/Agent",
        actionKind: "draft-change-request",
        riskLevel: "R2",
        payloadHash: "must-not-leak",
        correlationKey: "must-not-leak",
        state: "applied",
        version: 3,
        externalObjectId: "42",
      },
    });
    mocks.takeCanonicalRoot.mockReturnValue("C:\\private\\repository");
    mocks.resolveGitRepositoryWorkspace.mockResolvedValue({
      takeCanonicalRoot: mocks.takeCanonicalRoot,
      toJSON: () => ({
        kind: "managed-runtime-workspace-claim",
        available: true,
      }),
    });
    mocks.stageForgeGitPush.mockResolvedValue({
      schemaVersion: 1,
      actionId: "forge-action-push",
      canonicalRepositoryHash: "a".repeat(64),
      canonicalRepositoryByteCount: 21,
      replayed: false,
      expiresAtMs: Date.now() + 30_000,
    });
  });

  it("prepares an exact no-store R2 payload without remote calls", async () => {
    const response = await prepare(
      request("prepare", {
        connectionId: "forge:user:github",
        action,
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.executeForgeAction).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      runId: "run-one",
      projectId: "project-one",
      connection: {
        id: "forge:user:github",
        revision: 3,
      },
      action,
      payloadHash: forgePayloadHash(action),
      riskLevel: "R2",
      executable: true,
    });
  });

  it("mints approval only for the repeated exact hash and returns a safe receipt", async () => {
    const response = await execute(
      request("execute", {
        actionId: "forge-action-one",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action,
        approvedPayloadHash: forgePayloadHash(action),
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:draft",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.executeForgeAction).toHaveBeenCalledTimes(1);
    const call = mocks.executeForgeAction.mock.calls[0]?.[0];
    expect(call).toMatchObject({
      projectId: "project-one",
      runId: "run-one",
      connectionId: "forge:user:github",
      connectionRevision: 3,
      action,
      approval: {
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2",
        approvedBy: "local-user",
      },
    });
    const body = await response.text();
    expect(body).toContain('"externalObjectId":"42"');
    expect(body).not.toContain("must-not-leak");
    expect(body).not.toContain("correlationKey");
    expect(body).not.toContain("payloadHash");
  });

  it("rejects a changed hash and cross-origin request before Host execution", async () => {
    const changed = await execute(
      request("execute", {
        actionId: "forge-action-one",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action,
        approvedPayloadHash: "0".repeat(64),
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:draft",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(changed.status).toBe(409);

    const crossOrigin = await prepare(
      new Request(
        "http://127.0.0.1:3100/api/runs/run-one/forge-actions/prepare",
        {
          method: "POST",
          headers: {
            ...headers,
            origin: "https://attacker.example",
          },
          body: JSON.stringify({
            connectionId: "forge:user:github",
            action,
          }),
        },
      ),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(crossOrigin.status).toBe(409);
    expect(mocks.executeForgeAction).not.toHaveBeenCalled();
  });

  it("stages a workspace-relative repository privately before an exact push", async () => {
    const push = {
      kind: "push" as const,
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/ac05-push",
      sourceSha: "b".repeat(40),
      protectedBranch: false,
    };
    mocks.executeForgeAction.mockResolvedValueOnce({
      protocolVersion: 1,
      action: {
        actionId: "forge-action-push",
        projectId: "project-one",
        runId: "run-one",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        forgeKind: "github",
        repositoryExternalId: "trulyrain/Agent",
        actionKind: "push",
        riskLevel: "R2",
        state: "applied",
        version: 3,
        externalObjectId: push.branch,
      },
    });
    const response = await execute(
      request("execute", {
        actionId: "forge-action-push",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action: push,
        approvedPayloadHash: forgePayloadHash(push),
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:push",
        workspaceId: "workspace-one",
        workspaceRevision: 2,
        repositoryRelativePath: "worktrees/task-one",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(200);
    expect(
      mocks.resolveGitRepositoryWorkspace,
    ).toHaveBeenCalledWith({
      workspaceId: "workspace-one",
      revision: 2,
      projectId: "project-one",
      relativePath: "worktrees/task-one",
    });
    expect(mocks.stageForgeGitPush).toHaveBeenCalledWith(
      expect.objectContaining({
        actionId: "forge-action-push",
        projectId: "project-one",
        runId: "run-one",
        action: push,
        repositoryPath: "C:\\private\\repository",
      }),
    );
    expect(mocks.executeForgeAction).toHaveBeenCalledWith(
      expect.not.objectContaining({
        repositoryPath: expect.anything(),
      }),
    );
    expect(await response.text()).not.toContain(
      "C:\\\\private\\\\repository",
    );
  });

  it("rejects a push without an exact workspace stage before Host execution", async () => {
    const push = {
      kind: "push" as const,
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/ac05-push",
      sourceSha: "b".repeat(40),
      protectedBranch: false,
    };
    const response = await execute(
      request("execute", {
        actionId: "forge-action-push",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action: push,
        approvedPayloadHash: forgePayloadHash(push),
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:push",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(400);
    expect(mocks.stageForgeGitPush).not.toHaveBeenCalled();
    expect(mocks.executeForgeAction).not.toHaveBeenCalled();
  });
});

function request(
  operation: "prepare" | "execute",
  body: unknown,
) {
  return new Request(
    `http://127.0.0.1:3100/api/runs/run-one/forge-actions/${operation}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
  );
}

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  forgePayloadHash,
  type ForgeWriteAction,
} from "@/agent-host/forge/forge-write-contract";
import {
  createDeploymentEvidenceReceipt,
  summarizeDeploymentEvidence,
} from "@/server/deployment-evidence";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  getRun: vi.fn(),
  listRunTasks: vi.fn(),
  registrySnapshot: vi.fn(),
  executeForgeAction: vi.fn(),
  listForgeActions: vi.fn(),
  stageForgeGitPush: vi.fn(),
  resolveGitRepositoryWorkspace: vi.fn(),
  takeCanonicalRoot: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: mocks.initialize,
    store: {
      getRun: mocks.getRun,
      listRunTasks: mocks.listRunTasks,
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
      listForgeActions: mocks.listForgeActions,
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
import { GET as list } from "./route";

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
const evidenceTasks = deploymentEvidenceTasks();
const evidenceCommitment = summarizeDeploymentEvidence(evidenceTasks).commitment!;

describe("Forge action prepare and execute routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.getRun.mockResolvedValue({
      id: "run-one",
      projectId: "project-one",
      status: "completed",
      metadata: {
        completionAssessment: {
          outcome: "completed",
          verification: { status: "passed" },
        },
      },
    });
    mocks.listRunTasks.mockResolvedValue(evidenceTasks);
    mocks.registrySnapshot.mockResolvedValue({
      providerConnections: [],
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
      modelProfiles: [],
      runtimeProfiles: [],
      agentDefinitions: [],
    });
    mocks.listForgeActions.mockResolvedValue({
      protocolVersion: 1,
      runId: "run-one",
      actions: [{
        actionId: "forge-action-one",
        runId: "run-one",
        connectionId: "forge:user:github",
        forgeKind: "github",
        actionKind: "draft-change-request",
        riskLevel: "R2",
        payloadHash: "a".repeat(64),
        state: "applied",
        version: 3,
        externalReceiptHash: "b".repeat(64),
        externalObjectId: "42",
        createdAt: "2026-08-11T05:00:00.000Z",
        updatedAt: "2026-08-11T05:00:01.000Z",
        terminalAt: "2026-08-11T05:00:01.000Z",
      }],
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
      evidenceCommitment,
      riskLevel: "R2",
      executable: true,
    });
  });

  it("lists content-safe durable approval and receipt history for the exact Run", async () => {
    const response = await list(
      new Request(
        "http://127.0.0.1:3100/api/runs/run-one/forge-actions",
        { headers },
      ),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.listForgeActions).toHaveBeenCalledWith({
      protocolVersion: 1,
      runId: "run-one",
      limit: 50,
    });
    const body = await response.text();
    expect(body).toContain(`\"payloadHash\":\"${"a".repeat(64)}\"`);
    expect(body).toContain(`\"hash\":\"${"b".repeat(64)}\"`);
    expect(body).toContain("GitHub");
    expect(body).not.toContain("forge:user:github");
    expect(body).not.toContain("repositoryExternalId");
    expect(body).not.toContain("correlationKey");
  });

  it("mints approval only for the repeated exact hash and returns a safe receipt", async () => {
    const response = await execute(
      request("execute", {
        actionId: "forge-action-one",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action,
        approvedPayloadHash: forgePayloadHash(action),
        approvedEvidenceCommitment: evidenceCommitment,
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
        approvedEvidenceCommitment: evidenceCommitment,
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

  it("rejects an approval when the deployment evidence receipt drifts", async () => {
    const drifted = structuredClone(evidenceTasks);
    const receipt = drifted[0]!.metadata.deploymentEvidenceReceipt as Record<string, unknown>;
    (receipt.commitment as Record<string, unknown>).value = "0".repeat(64);
    mocks.listRunTasks.mockResolvedValue(drifted);

    const response = await execute(
      request("execute", {
        actionId: "forge-action-evidence-drift",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action,
        approvedPayloadHash: forgePayloadHash(action),
        approvedEvidenceCommitment: evidenceCommitment,
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:evidence-drift",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );

    expect(response.status).toBe(409);
    expect(mocks.executeForgeAction).not.toHaveBeenCalled();
  });

  it("rejects a status-only completion without server verification", async () => {
    mocks.getRun.mockResolvedValueOnce({
      id: "run-one",
      projectId: "project-one",
      status: "completed",
      metadata: {
        completionAssessment: {
          outcome: "completed",
          verification: { status: "failed" },
        },
      },
    });
    const prepared = await prepare(
      request("prepare", {
        connectionId: "forge:user:github",
        action,
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(prepared.status).toBe(409);
    expect(mocks.registrySnapshot).not.toHaveBeenCalled();
    expect(mocks.executeForgeAction).not.toHaveBeenCalled();
  });

  it("keeps deployment R3 reviewable but non-executable at the Web and Host boundary", async () => {
    const deployment = {
      kind: "deploy" as const,
      repositoryExternalId: "trulyrain/Agent",
      targetExternalId: "production",
      protectedTarget: true,
    };
    const prepared = await prepare(
      request("prepare", {
        connectionId: "forge:user:github",
        action: deployment,
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(prepared.status).toBe(200);
    expect(await prepared.json()).toMatchObject({
      action: deployment,
      riskLevel: "R3",
      executable: false,
      approvalInstruction: expect.stringContaining("비활성화"),
    });

    const executed = await execute(
      request("execute", {
        actionId: "forge-action-deploy",
        connectionId: "forge:user:github",
        connectionRevision: 3,
        action: deployment,
        approvedPayloadHash: forgePayloadHash(deployment),
        approvedEvidenceCommitment: evidenceCommitment,
        confirmation: "approve-exact-r2",
        idempotencyKey: "run-one:forge:deploy",
      }),
      { params: Promise.resolve({ runId: "run-one" }) },
    );
    expect(executed.status).toBe(409);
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
        approvedEvidenceCommitment: evidenceCommitment,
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
        approvedEvidenceCommitment: evidenceCommitment,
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

function deploymentEvidenceTasks() {
  const contents = [
    JSON.stringify({ schemaVersion: 1, kind: "rollback-plan", owner: "release-owner", triggers: ["health failure"], steps: ["restore prior release"], verification: ["run smoke tests"] }),
    JSON.stringify({ schemaVersion: 1, kind: "pre-deploy-health", status: "passed", checkedAt: "2026-08-11T05:00:00.000Z", checks: [{ id: "smoke", status: "passed" }] }),
    JSON.stringify({ schemaVersion: 1, kind: "post-deploy-health", status: "passed", checkedAt: "2026-08-11T05:00:00.000Z", checks: [{ id: "smoke", status: "passed" }] }),
  ];
  const paths = [
    "ops/rollback-plan.json",
    "ops/pre-deploy-health.json",
    "ops/post-deploy-health.json",
  ];
  const artifacts = paths.map((path, index) => ({
    path,
    contentSha256: `${index + 1}`.repeat(64),
    byteCount: Buffer.byteLength(contents[index]!),
  }));
  return [{
    id: "task-evidence",
    runId: "run-one",
    title: "Deployment evidence",
    description: "structured evidence",
    role: "coder" as const,
    dependsOn: [],
    status: "completed" as const,
    attempt: 1,
    metadata: {
      worktreeResult: {
        attemptId: "attempt-evidence",
        commitSha: "c".repeat(40),
        artifacts,
      },
      deploymentEvidenceReceipt: createDeploymentEvidenceReceipt({
        status: "verified",
        commitSha: "c".repeat(40),
        artifacts: artifacts.map((artifact, index) => ({
          ...artifact,
          integrity: "verified" as const,
          content: contents[index],
        })),
      }),
    },
    createdAt: "2026-08-11T05:00:00.000Z",
    updatedAt: "2026-08-11T05:00:00.000Z",
  }];
}

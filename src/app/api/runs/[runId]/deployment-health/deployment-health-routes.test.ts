import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { payloadHash } from "@/agent-host/canonical";
import type { RunTask, WorkRun } from "@/core/types";
import { createDeploymentHealthDispatch } from "@/server/deployment-health-control";

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  getRun: vi.fn(),
  listRunTasks: vi.fn(),
  getManagedToolInvocation: vi.fn(),
  listManagedToolInvocations: vi.fn(),
  getManagedToolInvocationResult: vi.fn(),
  dispatch: vi.fn(),
  approveAndExecute: vi.fn(),
  result: vi.fn(),
  readDeploymentCommitSha: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: mocks.initialize,
    store: {
      getRun: mocks.getRun,
      listRunTasks: mocks.listRunTasks,
    },
  },
}));

vi.mock("@/server/agent-host/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/agent-host/client")>();
  return {
    ...actual,
    requireAgentHostClient: () => ({
      getManagedToolInvocation: mocks.getManagedToolInvocation,
      listManagedToolInvocations: mocks.listManagedToolInvocations,
      getManagedToolInvocationResult: mocks.getManagedToolInvocationResult,
    }),
  };
});

vi.mock("@/server/agent-host/managed-tool-orchestrator", () => ({
  ManagedToolOrchestrator: class {
    dispatch = mocks.dispatch;
    approveAndExecute = mocks.approveAndExecute;
    result = mocks.result;
  },
}));

vi.mock("@/server/deployment-health-control", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/server/deployment-health-control")
  >();
  return { ...actual, readDeploymentCommitSha: mocks.readDeploymentCommitSha };
});

import { POST as execute } from "./execute/route";
import { POST as prepare } from "./prepare/route";
import { GET as history } from "./route";

const headers = {
  host: "127.0.0.1:3100",
  origin: "http://127.0.0.1:3100",
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};
const commitSha = "a".repeat(40);
const run = fixtureRun();
const tasks = [fixtureTask()];
const dispatch = createDeploymentHealthDispatch({
  run,
  tasks,
  phase: "pre-deploy",
  expectedCommitSha: commitSha,
});
const approvalHash = "e".repeat(64);
const prepared = invocation("awaiting-approval", 1);
const completed = invocation("completed", 3);

describe("deployment health exact R2 routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.initialize.mockResolvedValue(undefined);
    mocks.getRun.mockResolvedValue(run);
    mocks.listRunTasks.mockResolvedValue(tasks);
    mocks.readDeploymentCommitSha.mockResolvedValue(commitSha);
    mocks.dispatch.mockResolvedValue(prepared);
    mocks.getManagedToolInvocation.mockResolvedValue({ invocation: prepared });
    mocks.approveAndExecute.mockResolvedValue(completed);
    mocks.result.mockResolvedValue({
      mediaType: "application/json",
      text: JSON.stringify(attestation()),
      sha256: "f".repeat(64),
      byteCount: 10,
    });
    const bytes = Buffer.from(JSON.stringify(attestation()), "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    mocks.listManagedToolInvocations.mockResolvedValue({
      invocations: [{
        ...completed,
        resultHashSha256: sha256,
        resultByteCount: bytes.byteLength,
      }],
    });
    mocks.getManagedToolInvocationResult.mockResolvedValue({
      invocationId: completed.invocationId,
      mediaType: "application/json",
      sha256,
      byteCount: bytes.byteLength,
      contentBase64: bytes.toString("base64"),
    });
  });

  it("prepares only a server-derived content-free approval payload", async () => {
    const response = await prepare(request("prepare", { phase: "pre-deploy" }), {
      params: Promise.resolve({ runId: run.id }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      kind: "deployment-health-approval",
      expectedCommitSha: commitSha,
      invocation: { invocationId: dispatch.invocationId, state: "awaiting-approval" },
      approval: {
        risk: "R2",
        payloadHash: approvalHash,
        confirmation: "approve-exact-r2-health",
      },
    });
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      toolId: "mcp:deployment-health",
      operation: "deployment.health.run",
      arguments: dispatch.arguments,
      provenance: dispatch.provenance,
    }));
    const text = JSON.stringify(body);
    expect(text).not.toContain("workspace");
    expect(text).not.toContain("policyHashSha256");
    expect(text).not.toContain("packageDigestSha256");
  });

  it("executes only the matching approved invocation and returns the attestation", async () => {
    const response = await execute(request("execute", {
      phase: "pre-deploy",
      invocationId: dispatch.invocationId,
      expectedVersion: 1,
      approvedPayloadHash: approvalHash,
      confirmation: "approve-exact-r2-health",
    }), { params: Promise.resolve({ runId: run.id }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      kind: "deployment-health-attestation",
      invocation: { state: "completed" },
      attestation: { status: "passed", commitSha },
      usageTelemetry: "unavailable",
    });
    expect(mocks.approveAndExecute).toHaveBeenCalledWith(expect.objectContaining({
      invocation: prepared,
      approvalPayloadHashSha256: approvalHash,
      arguments: dispatch.arguments,
    }));
  });

  it("rejects a stale browser version before approval", async () => {
    const response = await execute(request("execute", {
      phase: "pre-deploy",
      invocationId: dispatch.invocationId,
      expectedVersion: 2,
      approvedPayloadHash: approvalHash,
      confirmation: "approve-exact-r2-health",
    }), { params: Promise.resolve({ runId: run.id }) });
    expect(response.status).toBe(409);
    expect(mocks.approveAndExecute).not.toHaveBeenCalled();
  });

  it("projects only integrity-verified content-free attestation history", async () => {
    const response = await history(new Request(
      `http://127.0.0.1:3100/api/runs/${run.id}/deployment-health`,
      { headers },
    ), { params: Promise.resolve({ runId: run.id }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.executions[0]).toMatchObject({
      invocationId: dispatch.invocationId,
      state: "completed",
      status: "passed",
      phase: "pre-deploy",
      commitSha,
      bundleId: "deployment-health-1.0.1-win32-x64",
      usageSource: "unavailable",
    });
    expect(JSON.stringify(body)).not.toContain("contentBase64");
    expect(JSON.stringify(body)).not.toContain("policyHashSha256");
  });
});

function request(action: string, body: unknown) {
  return new Request(
    `http://127.0.0.1:3100/api/runs/${run.id}/deployment-health/${action}`,
    { method: "POST", headers, body: JSON.stringify(body) },
  );
}

function invocation(state: "awaiting-approval" | "completed", version: number) {
  return {
    schemaVersion: 1 as const,
    invocationId: dispatch.invocationId,
    version,
    toolId: "mcp:deployment-health",
    configurationRevision: 2,
    runtimeRevision: 6,
    capabilityRegistryRevision: 2,
    provenance: dispatch.provenance,
    operation: "deployment.health.run",
    inputHashSha256: payloadHash(dispatch.arguments),
    inputByteCount: Buffer.byteLength(JSON.stringify(dispatch.arguments), "utf8"),
    risk: "R2" as const,
    approvalRequired: true,
    approvalPayloadHashSha256: approvalHash,
    ...(state === "completed"
      ? {
          approvalId: "health-approval:one",
          resultHashSha256: "f".repeat(64),
          resultByteCount: 10,
          resultMediaType: "application/json" as const,
          resultBlobRef: `sha256/ff/${"f".repeat(64)}`,
          usageSource: "unavailable" as const,
        }
      : {}),
    state,
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:01.000Z",
  };
}

function attestation() {
  const unsigned = {
    schemaVersion: 1 as const,
    authority: "ari-managed-tool-health-runner-v1" as const,
    integrityBoundary: "host-journal+immutable-bundle-v1" as const,
    status: "passed" as const,
    profileId: "ari-loopback-production-v1",
    phase: "pre-deploy" as const,
    commitSha,
    invocation: {
      invocationId: dispatch.invocationId,
      runId: run.id,
      taskId: tasks[0]!.id,
      attemptId: dispatch.provenance.attemptId,
      attemptGeneration: 1,
      packageDigestSha256: dispatch.provenance.packageDigestSha256,
      policyHashSha256: dispatch.provenance.policyHashSha256,
      inputHashSha256: payloadHash(dispatch.arguments),
      sourceResultHashSha256: "1".repeat(64),
      sourceResultByteCount: 10,
    },
    runner: {
      toolId: "mcp:deployment-health" as const,
      operation: "deployment.health.run" as const,
      capabilityRegistryRevision: 2,
      configurationRevision: 2,
      runtimeRevision: 6,
      commandRef: "server-command:mcp:deployment-health" as const,
      bundleId: "deployment-health-1.0.1-win32-x64",
      bundleManifestHash: "2".repeat(64),
      protocolVersion: "2025-06-18" as const,
    },
    startedAt: "2026-08-11T00:00:00.000Z",
    completedAt: "2026-08-11T00:00:01.000Z",
    checks: [
      { id: "git-head-match", status: "passed" as const, durationMs: 1 },
      { id: "web-loopback-health", status: "passed" as const, durationMs: 1 },
      { id: "agent-host-loopback-health", status: "passed" as const, durationMs: 1 },
    ],
  };
  return {
    ...unsigned,
    commitment: { algorithm: "sha256" as const, value: payloadHash(unsigned) },
  };
}

function fixtureRun(): WorkRun {
  return {
    id: "run:one",
    projectId: "project:one",
    threadId: "thread:one",
    mode: "work",
    sensitivity: "internal",
    objective: "deploy",
    status: "completed",
    executionSnapshot: {} as WorkRun["executionSnapshot"],
    approvalRequired: false,
    metadata: {
      completionAssessment: {
        outcome: "completed",
        verification: { status: "passed" },
      },
    },
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

function fixtureTask(): RunTask {
  const artifact = {
    path: "deploy/rollback-plan.json",
    contentSha256: "b".repeat(64),
    byteCount: 10,
  };
  const unsigned = {
    schemaVersion: 1,
    authority: "ari-managed-workspace-readback-v1",
    status: "verified",
    commitSha: "c".repeat(40),
    artifacts: [{
      ...artifact,
      integrity: "verified",
      category: "rollback-plan",
      validation: "passed",
    }],
  };
  return {
    id: "task:deployer",
    runId: "run:one",
    title: "Deploy",
    description: "Prepare deployment",
    role: "deployer",
    dependsOn: [],
    status: "completed",
    attempt: 1,
    metadata: {
      worktreeResult: {
        attemptId: "attempt:one",
        branchName: "ari/test",
        baseSha: "d".repeat(40),
        commitSha: unsigned.commitSha,
        artifacts: [artifact],
      },
      deploymentEvidenceReceipt: {
        ...unsigned,
        commitment: { algorithm: "sha256", value: payloadHash(unsigned) },
      },
    },
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

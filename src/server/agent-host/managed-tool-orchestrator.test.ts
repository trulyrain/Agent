import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { ManagedToolOrchestrator } from "./managed-tool-orchestrator";

const HASH = "a".repeat(64);
const NOW = "2026-08-02T05:00:00.000Z";
const provenance = {
  projectId: "project:1",
  threadId: "thread:1",
  runId: "run:1",
  taskId: "task:1",
  attemptId: "attempt:1",
  attemptGeneration: 1,
  packageDigestSha256: HASH,
  policyHashSha256: "b".repeat(64),
};

describe("AC-09F managed Tool orchestration bridge", () => {
  it("binds the current ready runtime revisions and executes an approval-free invocation", async () => {
    const host = fixture("ready");
    const orchestrator = new ManagedToolOrchestrator(host as never);
    const result = await orchestrator.dispatch({
      invocationId: "invocation:1",
      idempotencyKey: "dispatch:1",
      toolId: "mcp:docs",
      operation: "search",
      arguments: { query: "Cesium" },
      provenance,
      timestamp: NOW,
    });
    expect(host.prepareManagedToolInvocation).toHaveBeenCalledWith(expect.objectContaining({
      expectedRuntimeRegistryRevision: 4,
      configurationRevision: 2,
      runtimeRevision: 7,
      provenance,
      inputHashSha256: createHash("sha256").update('{"query":"Cesium"}').digest("hex"),
    }));
    expect(host.executeManagedToolInvocation).toHaveBeenCalledTimes(1);
    expect(result.state).toBe("completed");
    const withResult = await orchestrator.result(result);
    expect(withResult).toMatchObject({ mediaType: "application/json", text: '{"answer":"safe"}' });
  });

  it("stops at exact approval and does not execute until that approval is supplied", async () => {
    const host = fixture("awaiting-approval");
    const orchestrator = new ManagedToolOrchestrator(host as never);
    const pending = await orchestrator.dispatch({
      invocationId: "invocation:2",
      idempotencyKey: "dispatch:2",
      toolId: "mcp:docs",
      operation: "publish",
      arguments: { documentId: "doc:1" },
      provenance,
      timestamp: NOW,
    });
    expect(pending.state).toBe("awaiting-approval");
    expect(host.executeManagedToolInvocation).not.toHaveBeenCalled();
    await expect(orchestrator.approveAndExecute({ invocation: pending, approvalId: "approval:1", approvalPayloadHashSha256: "c".repeat(64), arguments: { documentId: "doc:1" }, idempotencyKey: "dispatch:2", timestamp: NOW })).rejects.toThrow(/does not match/iu);
  });
});

function fixture(state: "ready" | "awaiting-approval") {
  const resultBytes = Buffer.from('{"answer":"safe"}', "utf8");
  const resultHash = createHash("sha256").update(resultBytes).digest("hex");
  const invocation = {
    schemaVersion: 1 as const,
    invocationId: state === "ready" ? "invocation:1" : "invocation:2",
    version: 1,
    toolId: "mcp:docs",
    configurationRevision: 2,
    runtimeRevision: 7,
    capabilityRegistryRevision: 3,
    provenance,
    operation: state === "ready" ? "search" : "publish",
    inputHashSha256: HASH,
    inputByteCount: 1,
    risk: state === "ready" ? "R1" as const : "R2" as const,
    approvalRequired: state === "awaiting-approval",
    ...(state === "awaiting-approval" ? { approvalPayloadHashSha256: "d".repeat(64) } : {}),
    state,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    getManagedToolRuntimes: vi.fn(async () => ({ registry: { schemaVersion: 1, revision: 4, updatedAt: NOW, runtimes: [{ toolId: "mcp:docs", configurationRevision: 2, runtimeRevision: 7, state: "ready", dispatchReady: true }] } })),
    prepareManagedToolInvocation: vi.fn(async () => ({ invocation, replayed: false })),
    approveManagedToolInvocation: vi.fn(),
    executeManagedToolInvocation: vi.fn(async () => ({ invocation: { ...invocation, version: 3, state: "completed", resultHashSha256: resultHash, resultByteCount: resultBytes.byteLength, resultMediaType: "application/json", usageSource: "unavailable" }, replayed: false })),
    getManagedToolInvocationResult: vi.fn(async () => ({ invocationId: invocation.invocationId, mediaType: "application/json" as const, sha256: resultHash, byteCount: resultBytes.byteLength, contentBase64: resultBytes.toString("base64") })),
  };
}

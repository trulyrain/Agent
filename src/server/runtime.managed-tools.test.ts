import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type { CompleteRequest } from "./providers";
import { createManagedToolRoundTripExecutor } from "./runtime";

const resultBytes = Buffer.from('{"matches":["official"]}', "utf8");
const resultHash = createHash("sha256").update(resultBytes).digest("hex");

describe("AC-09 Work Managed Tool production composition", () => {
  it("binds package/attempt provenance and aggregates the bounded model round-trip", async () => {
    const host = hostFixture();
    const gateway = gatewayFixture();
    const execute = createManagedToolRoundTripExecutor(host as never, gateway as never)!;
    const output = await execute(input());

    expect(output.response.text).toBe("verified final");
    expect(output.modelRequestCount).toBe(2);
    expect(output.modelUsage).toHaveLength(2);
    expect(output.toolInvocationIds).toHaveLength(1);
    expect(output.response.usage).toEqual({
      inputTokens: 14,
      outputTokens: 8,
      totalTokens: 22,
      estimatedCostUsd: 0.04,
    });
    expect(host.prepareManagedToolInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolId: "mcp:docs",
      operation: "docs.search",
      provenance: {
        projectId: "project:1",
        threadId: "thread:1",
        runId: "run:1",
        taskId: "task:1",
        attemptId: "attempt:1",
        attemptGeneration: 2,
        packageDigestSha256: "a".repeat(64),
        policyHashSha256: "b".repeat(64),
      },
    }));
    const secondMessages = gateway.complete.mock.calls[1]?.[1].messages as Array<{ role: string; content: string }>;
    expect(secondMessages.some((message) => message.role === "tool" && message.content.includes("official"))).toBe(true);
  });

  it("rejects an approval-bound runtime before any model or Tool call", async () => {
    const host = hostFixture();
    host.getManagedToolRuntimes.mockResolvedValueOnce({ registry: {
      ...runtimeRegistry(),
      runtimes: [{ ...runtimeRegistry().runtimes[0], approvalPolicy: "always" }],
    } });
    const gateway = gatewayFixture();
    const execute = createManagedToolRoundTripExecutor(host as never, gateway as never)!;
    await expect(execute(input())).rejects.toThrow(/not eligible/iu);
    expect(gateway.complete).not.toHaveBeenCalled();
    expect(host.prepareManagedToolInvocation).not.toHaveBeenCalled();
  });
});

function input() {
  const request: CompleteRequest = {
    messages: [{ role: "user", content: "Find the official release." }],
    role: "researcher",
    mode: "work",
    sensitivity: "public",
    model: "model:research",
    reasoningEffort: "high",
    toolAllowlist: [],
  };
  return {
    request,
    providerId: "provider:test",
    model: "model:research",
    selection: {
      agentDefinitionId: "agent:research:v1",
      agentDefinitionRevision: 1,
      agentDisplayName: "Research Agent",
      providerId: "provider:test",
      model: "model:research",
      reasoningEffort: "high" as const,
      managedToolIds: ["mcp:docs"],
      packageBinding: { packageId: "agent.package", version: "1.0.0", digestSha256: "a".repeat(64), publisherId: "publisher:local" },
    },
    reservation: {
      attemptId: "attempt:1",
      dispatchId: "dispatch:1",
      schedulerEpoch: 1,
      managedToolProvenance: { attemptGeneration: 2, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
    },
    context: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1" },
  };
}

function runtimeRegistry() {
  return {
    schemaVersion: 1 as const,
    revision: 5,
    updatedAt: "2026-08-02T12:00:00.000Z",
    runtimes: [{
      toolId: "mcp:docs",
      capabilityRegistryRevision: 3,
      configurationRevision: 2,
      runtimeRevision: 4,
      adapterKind: "mcp-http" as const,
      endpointOrigin: "https://mcp.example",
      credentialSlotIds: [],
      operationAllowlist: ["docs.search"],
      workspaceAccess: "none" as const,
      approvalPolicy: "risk-gated" as "risk-gated" | "always",
      enabled: true,
      state: "ready" as const,
      stateCode: "ready" as const,
      dispatchReady: true,
      lastProbedAt: "2026-08-02T12:00:00.000Z",
      createdAt: "2026-08-02T12:00:00.000Z",
      updatedAt: "2026-08-02T12:00:00.000Z",
    }],
  };
}

function hostFixture() {
  return {
    getManagedToolRuntimes: vi.fn(async () => ({ registry: runtimeRegistry() })),
    getAgentCapabilityRegistry: vi.fn(async () => ({ registry: {
      schemaVersion: 1 as const,
      revision: 3,
      publishers: [],
      tools: [{ toolId: "mcp:docs", displayName: "Docs", kind: "mcp" as const, networkOrigins: ["https://mcp.example"], risk: "R1" as const, enabled: true, createdAt: "2026-08-02T12:00:00.000Z", updatedAt: "2026-08-02T12:00:00.000Z" }],
      updatedAt: "2026-08-02T12:00:00.000Z",
    } })),
    prepareManagedToolInvocation: vi.fn(async (prepared) => ({ invocation: {
      invocationId: prepared.invocationId,
      version: 1,
      state: "ready" as const,
    } })),
    executeManagedToolInvocation: vi.fn(async (execution) => ({ invocation: {
      invocationId: execution.invocationId,
      version: 3,
      state: "completed" as const,
      resultHashSha256: resultHash,
    } })),
    getManagedToolInvocationResult: vi.fn(async (invocationId) => ({
      invocationId,
      mediaType: "application/json" as const,
      sha256: resultHash,
      byteCount: resultBytes.byteLength,
      contentBase64: resultBytes.toString("base64"),
    })),
    approveManagedToolInvocation: vi.fn(),
  };
}

function gatewayFixture() {
  let request = 0;
  return { complete: vi.fn(async (_providerId: string, _request: CompleteRequest) => {
    request += 1;
    return {
      id: `response:${request}`,
      provider: "provider:test",
      model: "model:research",
      text: request === 1
        ? JSON.stringify({ type: "tool_calls", calls: [{ callId: "call:docs", toolId: "mcp:docs", operation: "docs.search", arguments: { query: "release" } }] })
        : JSON.stringify({ type: "final", text: "verified final" }),
      finishReason: "stop",
      usage: { inputTokens: 7, outputTokens: 4, totalTokens: 11, estimatedCostUsd: 0.02 },
      usageSource: "provider_reported" as const,
      costSource: "provider_reported" as const,
    };
  }) };
}

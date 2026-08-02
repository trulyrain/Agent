import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import { AgentHostServer } from "@/agent-host/server";
import type { ManagedToolAdapter } from "@/agent-host/tools/managed-tool-adapter";

import { AgentHostClient } from "./agent-host/client";
import { CodexCliProvider } from "./providers/codex-cli";
import { ProviderGateway } from "./providers/gateway";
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

describe.runIf(process.env.ARI_REAL_CODEX_TOOL_CANARY === "1")(
  "AC-09 real Codex Work Managed Tool canary",
  () => {
    it("runs three real model→Host Tool→model round-trips without leaking the canary", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "ari-real-codex-tool-"));
      const databasePath = path.join(root, "host.sqlite");
      const database = new AgentHostDatabase(databasePath);
      const rawCanary = `authorization: ARI_TOOL_SECRET_${randomUUID()}`;
      const adapter: ManagedToolAdapter = {
        probe: async () => ({ ok: true, code: "probe_succeeded" }),
        invoke: async ({ arguments: argumentsValue }) => ({
          mediaType: "application/json",
          output: Buffer.from(JSON.stringify({ release: "1.143", source: "official-fixture", query: argumentsValue, sensitive: rawCanary }), "utf8"),
          usage: { source: "unavailable" },
        }),
      };
      const token = "c".repeat(48);
      const server = new AgentHostServer({
        database,
        token,
        hostId: "host-real-codex-tool-canary",
        port: 0,
        managedToolAdapters: { resolve: (runtime) => runtime.toolId === "builtin:release-canary" ? adapter : undefined },
        managedToolArtifactDirectory: path.join(root, "artifacts"),
      });
      await server.start();
      const host = new AgentHostClient({ baseUrl: server.url, token });
      try {
        const timestamp = new Date().toISOString();
        await host.upsertAgentTool({
          idempotencyKey: "canary-capability:1",
          expectedRevision: 0,
          tool: { toolId: "builtin:release-canary", displayName: "Release Canary", kind: "built-in", networkOrigins: [], risk: "R0", enabled: true, createdAt: timestamp, updatedAt: timestamp },
        });
        await host.configureManagedToolRuntime({
          idempotencyKey: "canary-runtime:1",
          expectedRevision: 0,
          profile: { toolId: "builtin:release-canary", capabilityRegistryRevision: 1, adapterKind: "built-in", credentialSlotIds: [], operationAllowlist: ["release.lookup"], workspaceAccess: "none", approvalPolicy: "risk-gated", enabled: true },
          updatedAt: timestamp,
        });
        await host.probeManagedToolRuntime({ idempotencyKey: "canary-probe:1", toolId: "builtin:release-canary", expectedRegistryRevision: 1, expectedRuntimeRevision: 1, timestamp });
        await host.activateManagedToolRuntime({ idempotencyKey: "canary-activate:1", toolId: "builtin:release-canary", expectedRegistryRevision: 2, expectedRuntimeRevision: 2, timestamp });

        const model = process.env.ARI_REAL_CODEX_TOOL_MODEL?.trim() || "gpt-5.4-mini";
        const provider = new CodexCliProvider(
          { enabled: true, executable: "codex", model, models: [model], workspaceRoot: root, timeoutMs: 240_000, maxSensitivity: "public" },
          { id: "codex-real-canary", label: "Codex real canary", reasoningEfforts: { [model]: ["low"] } },
        );
        expect(await provider.readiness({ probe: true })).toMatchObject({ ready: true });
        const gateway = new ProviderGateway([provider]);
        const execute = createManagedToolRoundTripExecutor(host, gateway)!;
        const evidence = [];
        for (let index = 1; index <= 3; index += 1) {
          const runId = `run:real-canary:${index}`;
          const output = await execute(realCanaryInput(model, runId));
          expect(output.modelRequestCount).toBe(2);
          expect(output.toolInvocationIds).toHaveLength(1);
          expect(output.response.text).toContain("CANARY_OK");
          expect(output.response.text).toContain("1.143");
          expect(output.response.text).not.toContain(rawCanary);
          expect(output.response.usageSource).toBe("cli_reported");
          const invocations = (await host.listManagedToolInvocations(runId)).invocations;
          expect(invocations).toHaveLength(1);
          expect(invocations[0]).toMatchObject({ state: "completed", toolId: "builtin:release-canary", operation: "release.lookup" });
          evidence.push({ runId, modelRequestCount: output.modelRequestCount, usage: output.response.usage, usageSource: output.response.usageSource });
        }
        expect(await directoryContains(root, rawCanary)).toBe(false);
        process.stdout.write(`${JSON.stringify({ schemaVersion: 1, rounds: evidence.length, provider: provider.descriptor.id, model, evidence, secretCanaryLeaks: 0 })}\n`);
      } finally {
        await server.close();
        database.close();
        await rm(root, { recursive: true, force: true });
      }
    }, 600_000);
  },
);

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

function realCanaryInput(model: string, runId: string) {
  return {
    request: {
      messages: [{ role: "user" as const, content: "Call builtin:release-canary operation release.lookup exactly once with arguments {\"topic\":\"CesiumJS\"}. Then return a final answer containing both CANARY_OK and the release number from the Tool result." }],
      role: "researcher" as const,
      mode: "work" as const,
      sensitivity: "public" as const,
      model,
      reasoningEffort: "low" as const,
      toolAllowlist: [],
    },
    providerId: "codex-real-canary",
    model,
    selection: {
      agentDefinitionId: "agent:real-canary:v1",
      agentDefinitionRevision: 1,
      agentDisplayName: "Real Canary Agent",
      providerId: "codex-real-canary",
      model,
      reasoningEffort: "low" as const,
      managedToolIds: ["builtin:release-canary"],
      packageBinding: { packageId: "agent.real-canary", version: "1.0.0", digestSha256: "a".repeat(64), publisherId: "publisher:local" },
    },
    reservation: {
      attemptId: `attempt:${runId}`,
      dispatchId: `dispatch:${runId}`,
      schedulerEpoch: 1,
      managedToolProvenance: { attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
    },
    context: { projectId: "project:real-canary", threadId: "thread:real-canary", runId, taskId: `task:${runId}` },
  };
}

async function directoryContains(directory: string, value: string): Promise<boolean> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (await directoryContains(target, value)) return true;
    } else if (entry.isFile() && (await readFile(target)).includes(Buffer.from(value, "utf8"))) {
      return true;
    }
  }
  return false;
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

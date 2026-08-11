import { describe, expect, it, vi } from "vitest";

import { canonicalJson, payloadHash } from "../canonical";
import { ManagedMcpStdioAdapter, type ManagedMcpStdioSession } from "./managed-mcp-stdio-adapter";
import { encodeManagedMcpStdioMessage, ManagedMcpStdioDecoder, ManagedMcpStdioProtocolError } from "./managed-mcp-stdio-framing";
import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";

describe("AC-09 MCP stdio server-owned boundary", () => {
  it("decodes fragmented bounded newline-delimited MCP frames", () => {
    const frame = encodeManagedMcpStdioMessage({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    const decoder = new ManagedMcpStdioDecoder();
    expect(decoder.push(frame.subarray(0, 7))).toEqual([]);
    expect(decoder.push(frame.subarray(7, 29))).toEqual([]);
    expect(decoder.push(frame.subarray(29))).toEqual([{ jsonrpc: "2.0", id: 1, result: { ok: true } }]);
    decoder.finish();
    frame.fill(0);
  });

  it("rejects blank, malformed, oversized and unterminated lines", () => {
    expect(() => new ManagedMcpStdioDecoder().push(Buffer.from("\n"))).toThrow(ManagedMcpStdioProtocolError);
    expect(() => new ManagedMcpStdioDecoder().push(Buffer.from("not-json\n"))).toThrow(ManagedMcpStdioProtocolError);
    expect(() => new ManagedMcpStdioDecoder().push(Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))).toThrow(/bounded newline framing/iu);
    const truncated = new ManagedMcpStdioDecoder();
    truncated.push(Buffer.from("{}"));
    expect(() => truncated.finish()).toThrow(/bounded newline framing/iu);
  });

  it("performs initialize, initialized notification, then tools/call in one owned session", async () => {
    const session = scriptedSession();
    const supervisor = { open: vi.fn(async () => session) };
    const adapter = new ManagedMcpStdioAdapter(catalog(), supervisor);
    const result = await adapter.invoke({ runtime: runtime(), invocation: invocation({ query: "Cesium" }), operation: "docs.search", arguments: { query: "Cesium" }, credentials: new Map(), signal: new AbortController().signal });
    expect(JSON.parse(Buffer.from(result.output).toString("utf8"))).toMatchObject({ content: [{ text: "safe" }] });
    expect(session.methods).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(session.close).toHaveBeenCalledTimes(1);
    expect(supervisor.open).toHaveBeenCalledWith(expect.objectContaining({ command: expect.objectContaining({ bundleId: "mcp-docs-1.0.0-win32-x64" }) }));
  });

  it("accepts bounded server notifications but rejects unsupported server requests", async () => {
    const session = scriptedSession({ notificationBeforeToolResult: true });
    const adapter = new ManagedMcpStdioAdapter(catalog(), { open: async () => session });
    await expect(adapter.invoke({ runtime: runtime(), invocation: invocation({}), operation: "docs.search", arguments: {}, credentials: new Map(), signal: new AbortController().signal })).resolves.toMatchObject({ mediaType: "application/json" });

    const requesting = scriptedSession({ requestBeforeToolResult: true });
    const rejecting = new ManagedMcpStdioAdapter(catalog(), { open: async () => requesting });
    await expect(rejecting.invoke({ runtime: runtime(), invocation: invocation({}), operation: "docs.search", arguments: {}, credentials: new Map(), signal: new AbortController().signal })).rejects.toThrow(/sequence/iu);
    expect(requesting.close).toHaveBeenCalledTimes(1);
  });

  it("fails closed for an unregistered command reference before process open", async () => {
    const supervisor = { open: vi.fn() };
    const adapter = new ManagedMcpStdioAdapter(catalog(), supervisor);
    await expect(adapter.invoke({ runtime: { ...runtime(), commandRef: "server-command:mcp:other" }, invocation: invocation({}), operation: "docs.search", arguments: {}, credentials: new Map(), signal: new AbortController().signal })).rejects.toThrow(/not registered/iu);
    expect(supervisor.open).not.toHaveBeenCalled();
  });

  it("fails closed when durable invocation provenance drifts before process open", async () => {
    const supervisor = { open: vi.fn() };
    const adapter = new ManagedMcpStdioAdapter(catalog(), supervisor);
    await expect(adapter.invoke({ runtime: runtime(), invocation: { ...invocation({}), runtimeRevision: 2 }, operation: "docs.search", arguments: {}, credentials: new Map(), signal: new AbortController().signal })).rejects.toThrow(/provenance drifted/iu);
    expect(supervisor.open).not.toHaveBeenCalled();
  });

  it("normalizes the exact deployment health result through the stdio adapter hook", () => {
    const argumentsValue = {
      schemaVersion: 1,
      profileId: "ari-loopback-production-v1",
      phase: "pre-deploy",
      expectedCommitSha: "c".repeat(40),
    } as const;
    const healthRuntime: ManagedToolRuntime = {
      ...runtime(),
      toolId: "mcp:deployment-health",
      commandRef: "server-command:mcp:deployment-health",
      operationAllowlist: ["deployment.health.run"],
      workspaceAccess: "read",
      approvalPolicy: "always",
    };
    const healthInvocation: ManagedToolInvocation = {
      ...invocation(argumentsValue),
      invocationId: "invocation:deployment-health",
      toolId: healthRuntime.toolId,
      operation: "deployment.health.run",
      risk: "R2",
      approvalRequired: true,
      approvalPayloadHashSha256: "d".repeat(64),
      approvalId: "approval:deployment-health",
    };
    const adapter = new ManagedMcpStdioAdapter(
      healthCatalog(),
      { open: vi.fn() },
    );
    const normalized = adapter.sanitizeResult({
      runtime: healthRuntime,
      invocation: healthInvocation,
      operation: healthInvocation.operation,
      arguments: argumentsValue,
      result: {
        mediaType: "application/json",
        output: Buffer.from(JSON.stringify({
          content: [{ type: "text", text: "deployment-health-result" }],
          structuredContent: {
            schemaVersion: 1,
            kind: "deployment-health-result",
            profileId: argumentsValue.profileId,
            phase: argumentsValue.phase,
            commitSha: argumentsValue.expectedCommitSha,
            status: "passed",
            startedAt: "2026-08-11T08:00:00.000Z",
            completedAt: "2026-08-11T08:00:01.000Z",
            checks: [{ id: "git-head-match", status: "passed", durationMs: 1 }],
          },
          isError: false,
        })),
      },
    });
    expect(JSON.parse(Buffer.from(normalized.output).toString("utf8")))
      .toMatchObject({
        authority: "ari-managed-tool-health-runner-v1",
        profileId: argumentsValue.profileId,
        runner: {
          commandRef: "server-command:mcp:deployment-health",
          bundleId: "deployment-health-1.0.0-win32-x64",
        },
      });
  });
});

function scriptedSession(options: { notificationBeforeToolResult?: boolean; requestBeforeToolResult?: boolean } = {}): ManagedMcpStdioSession & { methods: string[]; close: ReturnType<typeof vi.fn> } {
  const output: Buffer[] = [];
  const methods: string[] = [];
  return {
    methods,
    write: async (bytes) => {
      const decoder = new ManagedMcpStdioDecoder();
      const [message] = decoder.push(bytes) as Array<{ id?: number; method: string }>;
      decoder.finish();
      methods.push(message!.method);
      if (message!.id === 1) output.push(encodeManagedMcpStdioMessage({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
      if (message!.id === 2) {
        if (options.notificationBeforeToolResult) output.push(encodeManagedMcpStdioMessage({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } }));
        if (options.requestBeforeToolResult) output.push(encodeManagedMcpStdioMessage({ jsonrpc: "2.0", id: 99, method: "sampling/createMessage", params: {} }));
        output.push(encodeManagedMcpStdioMessage({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "safe" }] } }));
      }
    },
    read: async () => output.shift(),
    close: vi.fn(async () => undefined),
  };
}

function catalog() { return new ManagedToolCommandCatalog({ schemaVersion: 1, catalogId: "catalog:mcp", revision: 1, commands: [{ commandRef: "server-command:mcp:docs", bundleId: "mcp-docs-1.0.0-win32-x64", bundleManifestHash: "a".repeat(64), protocolVersion: "2025-06-18", enabled: true }], updatedAt: "2026-08-02T10:00:00.000Z" }); }
function healthCatalog() { return new ManagedToolCommandCatalog({ schemaVersion: 1, catalogId: "catalog:deployment-health", revision: 1, commands: [{ commandRef: "server-command:mcp:deployment-health", bundleId: "deployment-health-1.0.0-win32-x64", bundleManifestHash: "e".repeat(64), protocolVersion: "2025-06-18", enabled: true }], updatedAt: "2026-08-11T08:00:00.000Z" }); }
function runtime(): ManagedToolRuntime { return { toolId: "mcp:docs", capabilityRegistryRevision: 1, configurationRevision: 1, runtimeRevision: 1, adapterKind: "mcp-stdio", commandRef: "server-command:mcp:docs", credentialSlotIds: [], workspaceAccess: "none", approvalPolicy: "risk-gated", enabled: true, state: "ready", stateCode: "ready", dispatchReady: true, createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" }; }
function invocation(argumentsValue: Readonly<Record<string, unknown>>): ManagedToolInvocation { return { schemaVersion: 1, invocationId: "invocation:stdio", version: 2, toolId: "mcp:docs", configurationRevision: 1, runtimeRevision: 1, capabilityRegistryRevision: 1, provenance: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) }, operation: "docs.search", inputHashSha256: payloadHash(argumentsValue), inputByteCount: Buffer.byteLength(canonicalJson(argumentsValue), "utf8"), risk: "R1", approvalRequired: false, state: "running", createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" }; }

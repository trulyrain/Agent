import { describe, expect, it, vi } from "vitest";

import type { ManagedMcpStdioSession } from "./managed-mcp-stdio-adapter";
import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import { WindowsBrokerMcpSupervisor } from "./windows-broker-mcp-supervisor";

describe("AC-09 Windows Broker MCP supervisor", () => {
  it("transfers an invoke binding once and zeroes transient launch bytes", async () => {
    const fixture = values();
    let nonce!: Uint8Array;
    const session = emptySession();
    const transport = { open: vi.fn(async (input) => { nonce = input.launchNonce; expect(input.binding).toMatchObject({ purpose: "invoke", invocationId: "invocation:mcp" }); return session; }) };
    const supervisor = new WindowsBrokerMcpSupervisor({ catalog: fixture.catalog, transport });
    await expect(supervisor.open({ command: fixture.command, runtime: fixture.runtime, purpose: "invoke", invocation: fixture.invocation, credentials: new Map(), signal: new AbortController().signal })).resolves.toBe(session);
    expect(nonce.every((byte) => byte === 0)).toBe(true);
  });

  it("uses a distinct workspace-free probe binding", async () => {
    const fixture = values();
    const transport = { open: vi.fn(async (input) => { expect(input.binding).toMatchObject({ purpose: "probe", invocationId: "mcp-probe:fixed", workspaceAccess: "none" }); return emptySession(); }) };
    const supervisor = new WindowsBrokerMcpSupervisor({ catalog: fixture.catalog, transport, probeId: () => "mcp-probe:fixed" });
    await supervisor.open({ command: fixture.command, runtime: fixture.runtime, purpose: "probe", credentials: new Map(), signal: new AbortController().signal });
    expect(transport.open).toHaveBeenCalledTimes(1);
  });

  it("fails before transport open when a read workspace cannot be resolved", async () => {
    const fixture = values();
    const transport = { open: vi.fn() };
    const supervisor = new WindowsBrokerMcpSupervisor({ catalog: fixture.catalog, transport });
    await expect(supervisor.open({ command: fixture.command, runtime: { ...fixture.runtime, workspaceAccess: "read" }, purpose: "invoke", invocation: fixture.invocation, credentials: new Map(), signal: new AbortController().signal })).rejects.toThrow(/workspace resolver/iu);
    expect(transport.open).not.toHaveBeenCalled();
  });

  it("binds workspace resolution to the exact tool operation and project", async () => {
    const fixture = values();
    const resolveWorkspace = vi.fn(async () => "E:\\Ari\\deployment");
    const transport = {
      open: vi.fn(async (input) => {
        expect(input.binding.workspaceAccess).toBe("read");
        return emptySession();
      }),
    };
    const supervisor = new WindowsBrokerMcpSupervisor({
      catalog: fixture.catalog,
      transport,
      resolveWorkspace,
    });
    await supervisor.open({
      command: fixture.command,
      runtime: { ...fixture.runtime, workspaceAccess: "read" },
      purpose: "invoke",
      invocation: fixture.invocation,
      credentials: new Map(),
      signal: new AbortController().signal,
    });
    expect(resolveWorkspace).toHaveBeenCalledWith({
      projectId: "project:1",
      toolId: "mcp:docs",
      operation: "docs.search",
    });
  });
});

function emptySession(): ManagedMcpStdioSession { return { write: async () => undefined, read: async () => undefined, close: async () => undefined }; }

function values() {
  const catalog = new ManagedToolCommandCatalog({ schemaVersion: 1, catalogId: "catalog:mcp", revision: 3, commands: [{ commandRef: "server-command:mcp:docs", bundleId: "mcp-docs-1.0.0-win32-x64", bundleManifestHash: "a".repeat(64), protocolVersion: "2025-06-18", enabled: true }], updatedAt: "2026-08-02T10:00:00.000Z" });
  const command = catalog.resolve("server-command:mcp:docs")!;
  const runtime: ManagedToolRuntime = { toolId: "mcp:docs", capabilityRegistryRevision: 4, configurationRevision: 1, runtimeRevision: 2, adapterKind: "mcp-stdio", commandRef: command.commandRef, credentialSlotIds: [], workspaceAccess: "none", approvalPolicy: "risk-gated", enabled: true, state: "ready", stateCode: "ready", dispatchReady: true, createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" };
  const invocation: ManagedToolInvocation = { schemaVersion: 1, invocationId: "invocation:mcp", version: 2, toolId: runtime.toolId, configurationRevision: 1, runtimeRevision: 2, capabilityRegistryRevision: 4, provenance: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "b".repeat(64), policyHashSha256: "c".repeat(64) }, operation: "docs.search", inputHashSha256: "d".repeat(64), inputByteCount: 2, risk: "R1", approvalRequired: false, state: "running", createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" };
  return { catalog, command, runtime, invocation };
}

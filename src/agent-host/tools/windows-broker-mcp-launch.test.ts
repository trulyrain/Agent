import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import { createOwnedWindowsBrokerMcpLaunch, createOwnedWindowsBrokerMcpProbe } from "./windows-broker-mcp-launch";

describe("AC-09 Windows Broker MCP launch plan", () => {
  it("seals exact catalog, runtime and invocation provenance without raw launch inputs", async () => {
    const fixture = values();
    const launch = createOwnedWindowsBrokerMcpLaunch({ ...fixture, credentialSlotIds: [], nonceFactory: () => Buffer.alloc(32, 7) });
    expect(launch.binding).toMatchObject({ commandCatalogRevision: 3, bundleManifestHash: "a".repeat(64), invocationId: "invocation:mcp", runtimeRevision: 2 });
    expect(JSON.stringify(launch)).toBe("{}");
    expect(inspect(launch)).toBe("OwnedWindowsBrokerMcpLaunch {}");
    let nonce!: Buffer;
    await launch.consumeAndDispose((owned) => { nonce = owned.launchNonce; expect(owned.workspacePath).toBeUndefined(); });
    expect(nonce.every((byte) => byte === 0)).toBe(true);
    await expect(launch.consumeAndDispose(() => undefined)).rejects.toThrow(/already consumed/iu);
  });

  it("zeroes the transient workspace and nonce after one authenticated transfer", async () => {
    const fixture = values();
    const launch = createOwnedWindowsBrokerMcpLaunch({ ...fixture, runtime: { ...fixture.runtime, workspaceAccess: "read" }, credentialSlotIds: [], workspacePath: "E:\\Work\\ai\\AriWorkspace", nonceFactory: () => Buffer.alloc(32, 9) });
    let nonce!: Buffer;
    let workspace!: Buffer;
    await launch.consumeAndDispose((owned) => { nonce = owned.launchNonce; workspace = owned.workspacePath!; });
    expect(nonce.every((byte) => byte === 0)).toBe(true);
    expect(workspace.every((byte) => byte === 0)).toBe(true);
  });

  it("creates a workspace-free, revision-bound probe launch", async () => {
    const fixture = values();
    const launch = createOwnedWindowsBrokerMcpProbe({ ...fixture, credentialSlotIds: [], probeId: "mcp-probe:01", nonceFactory: () => Buffer.alloc(32, 4) });
    expect(launch.binding).toMatchObject({ purpose: "probe", invocationId: "mcp-probe:01", workspaceAccess: "none" });
    await launch.consumeAndDispose(() => undefined);
  });

  it.each([
    ["catalog", (fixture: ReturnType<typeof values>) => ({ ...fixture, command: { ...fixture.command, bundleManifestHash: "f".repeat(64) } })],
    ["invocation", (fixture: ReturnType<typeof values>) => ({ ...fixture, invocation: { ...fixture.invocation, runtimeRevision: 3 } })],
    ["credential", (fixture: ReturnType<typeof values>) => ({ ...fixture, credentialSlotIds: ["credential-slot:unexpected"] })],
  ])("rejects %s drift before creating a launch plan", (_name, change) => {
    expect(() => createOwnedWindowsBrokerMcpLaunch({ ...change(values()), credentialSlotIds: change(values()).credentialSlotIds ?? [] })).toThrow(/drifted/iu);
  });
});

function values() {
  const catalog = new ManagedToolCommandCatalog({ schemaVersion: 1, catalogId: "catalog:mcp", revision: 3, commands: [{ commandRef: "server-command:mcp:docs", bundleId: "mcp-docs-1.0.0-win32-x64", bundleManifestHash: "a".repeat(64), protocolVersion: "2025-06-18", enabled: true }], updatedAt: "2026-08-02T10:00:00.000Z" });
  const command = catalog.resolve("server-command:mcp:docs")!;
  const runtime: ManagedToolRuntime = { toolId: "mcp:docs", capabilityRegistryRevision: 4, configurationRevision: 1, runtimeRevision: 2, adapterKind: "mcp-stdio", commandRef: command.commandRef, credentialSlotIds: [], workspaceAccess: "none", approvalPolicy: "risk-gated", enabled: true, state: "ready", stateCode: "ready", dispatchReady: true, createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" };
  const invocation: ManagedToolInvocation = { schemaVersion: 1, invocationId: "invocation:mcp", version: 2, toolId: runtime.toolId, configurationRevision: runtime.configurationRevision, runtimeRevision: runtime.runtimeRevision, capabilityRegistryRevision: runtime.capabilityRegistryRevision, provenance: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "b".repeat(64), policyHashSha256: "c".repeat(64) }, operation: "docs.search", inputHashSha256: "d".repeat(64), inputByteCount: 2, risk: "R1", approvalRequired: false, state: "running", createdAt: "2026-08-02T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" };
  return { catalog, command, runtime, invocation, credentialSlotIds: [] as string[] };
}

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import type { AgentCapabilityRegistry } from "../custom-agent/capability-registry-protocol";
import { ManagedToolRuntimeJournal } from "./managed-tool-runtime-journal";
import { managedToolRuntimeSchema } from "./managed-tool-runtime-protocol";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-09A managed tool runtime registry", () => {
  it("binds an MCP runtime to the exact capability revision without making it dispatchable", () => {
    const journal = fixture();
    const now = new Date().toISOString();
    const input = {
      idempotencyKey: "tool-runtime:docs:0001",
      expectedRevision: 0,
      profile: {
        toolId: "mcp:docs",
        capabilityRegistryRevision: 3,
        adapterKind: "mcp-stdio" as const,
        commandRef: "server-command:mcp:docs",
        credentialSlotIds: ["credential-slot:docs-read"],
        operationAllowlist: ["docs.search", "docs.read"],
        workspaceAccess: "read" as const,
        approvalPolicy: "risk-gated" as const,
        enabled: true,
      },
      updatedAt: now,
    };

    const first = journal.upsert(input, capabilities(now));
    expect(first.replayed).toBe(false);
    expect(first.registry.runtimes[0]).toMatchObject({
      runtimeRevision: 1,
      state: "unprobed",
      stateCode: "probe_required",
      dispatchReady: false,
      operationAllowlist: ["docs.search", "docs.read"],
    });
    expect(journal.upsert(input, capabilities(now)).replayed).toBe(true);
    expect(JSON.stringify(first.registry)).not.toContain("credentialValue");
  });

  it("fails closed on capability drift, command drift, R2 auto approval and R3 tools", () => {
    const now = new Date().toISOString();
    const base = {
      idempotencyKey: "tool-runtime:docs:0002",
      expectedRevision: 0,
      profile: {
        toolId: "mcp:docs",
        capabilityRegistryRevision: 3,
        adapterKind: "mcp-stdio" as const,
        commandRef: "server-command:mcp:docs",
        credentialSlotIds: [],
        operationAllowlist: ["docs.search"],
        workspaceAccess: "none" as const,
        approvalPolicy: "risk-gated" as const,
        enabled: true,
      },
      updatedAt: now,
    };

    expect(() => fixture().upsert({ ...base, profile: { ...base.profile, capabilityRegistryRevision: 2 } }, capabilities(now)))
      .toThrow(/revision/iu);
    expect(() => fixture().upsert({ ...base, profile: { ...base.profile, commandRef: "server-command:mcp:other" } }, capabilities(now)))
      .toThrow(/command reference/iu);
    expect(() => fixture().upsert(base, capabilities(now, "R2")))
      .toThrow(/every invocation/iu);
    expect(() => fixture().upsert({ ...base, profile: { ...base.profile, approvalPolicy: "always" as const } }, capabilities(now, "R3")))
      .toThrow(/R3/iu);
  });

  it("accepts only an exact registered HTTPS origin for remote MCP", () => {
    const journal = fixture();
    const now = new Date().toISOString();
    const registry = capabilities(now, "R1", {
      commandRef: undefined,
      networkOrigins: ["https://mcp.example"],
    });
    const result = journal.upsert({
      idempotencyKey: "tool-runtime:remote:0001",
      expectedRevision: 0,
      profile: {
        toolId: "mcp:docs",
        capabilityRegistryRevision: 3,
        adapterKind: "mcp-http",
        endpointOrigin: "https://mcp.example",
        credentialSlotIds: [],
        operationAllowlist: ["docs.search"],
        workspaceAccess: "none",
        approvalPolicy: "risk-gated",
        enabled: true,
      },
      updatedAt: now,
    }, registry);
    expect(result.registry.runtimes[0]).toMatchObject({ endpointOrigin: "https://mcp.example", dispatchReady: false });
  });

  it("rejects forged ready and inconsistent health projections", () => {
    const now = new Date().toISOString();
    const base = {
      toolId: "mcp:docs",
      capabilityRegistryRevision: 3,
      runtimeRevision: 1,
      adapterKind: "mcp-stdio" as const,
      commandRef: "server-command:mcp:docs",
      credentialSlotIds: [],
      workspaceAccess: "none" as const,
      approvalPolicy: "always" as const,
      enabled: true,
      dispatchReady: false,
      createdAt: now,
      updatedAt: now,
    };
    expect(managedToolRuntimeSchema.safeParse({ ...base, state: "ready", stateCode: "ready" }).success).toBe(false);
    expect(managedToolRuntimeSchema.safeParse({ ...base, state: "disabled", stateCode: "disabled_by_user" }).success).toBe(false);
    expect(managedToolRuntimeSchema.safeParse({ ...base, state: "unprobed", stateCode: "probe_failed" }).success).toBe(false);
  });
});

function fixture() {
  const directory = path.join(os.tmpdir(), `ari-managed-tool-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  return new ManagedToolRuntimeJournal(database);
}

function capabilities(
  now: string,
  risk: "R0" | "R1" | "R2" | "R3" = "R1",
  transport: { commandRef?: string; networkOrigins?: string[] } = {},
): AgentCapabilityRegistry {
  return {
    schemaVersion: 1,
    revision: 3,
    publishers: [],
    tools: [{
      toolId: "mcp:docs",
      displayName: "Docs MCP",
      kind: "mcp",
      commandRef: transport.commandRef === undefined && transport.networkOrigins === undefined
        ? "server-command:mcp:docs"
        : transport.commandRef,
      networkOrigins: transport.networkOrigins ?? [],
      risk,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }],
    updatedAt: now,
  };
}

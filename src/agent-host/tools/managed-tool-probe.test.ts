import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentCapabilityRegistryJournal } from "../custom-agent/capability-registry-journal";
import { AgentHostDatabase } from "../database";
import type { ManagedToolAdapter } from "./managed-tool-adapter";
import { ManagedToolCredentialJournal } from "./managed-tool-credential-journal";
import { ManagedToolEngine } from "./managed-tool-engine";
import { ManagedToolRuntimeJournal } from "./managed-tool-runtime-journal";
import { managedToolCredentialReference } from "./tool-credential-reference";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];
const NOW = "2026-08-02T01:00:00.000Z";

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-09B credential and bounded probe", () => {
  it("keeps a credential outside Host state and probes without enabling dispatch", async () => {
    const fixture = setup();
    const seen: Uint8Array[] = [];
    const adapter: ManagedToolAdapter = {
      probe: vi.fn(async ({ credentials }) => {
        seen.push(credentials.get("credential-slot:bearer")!);
        return { ok: true, code: "probe_succeeded" as const };
      }),
      invoke: vi.fn(),
    };
    fixture.credentials.record({
      idempotencyKey: "tool-credential:probe-0001",
      expectedRegistryRevision: 0,
      toolId: "mcp:docs",
      slotId: "credential-slot:bearer",
      configurationRevision: 1,
      configured: true,
      timestamp: NOW,
    }, fixture.runtimes.get());
    const engine = new ManagedToolEngine({
      runtimes: fixture.runtimes,
      credentials: fixture.credentials,
      credentialResolver: { get: async (reference) => reference === managedToolCredentialReference("mcp:docs", "credential-slot:bearer") ? "fixture-sensitive-value" : undefined },
      adapters: { resolve: () => adapter },
    });
    const result = await engine.probe({
      idempotencyKey: "tool-probe:docs-0001",
      toolId: "mcp:docs",
      expectedRegistryRevision: 1,
      expectedRuntimeRevision: 1,
      timestamp: NOW,
    });
    expect(result.registry.runtimes[0]).toMatchObject({
      configurationRevision: 1,
      runtimeRevision: 2,
      state: "probed",
      stateCode: "probe_succeeded",
      dispatchReady: false,
    });
    expect(Buffer.from(seen[0]!).every((byte) => byte === 0)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("fixture-sensitive-value");
  });

  it("reports authentication_required without calling an adapter when a slot is absent", async () => {
    const fixture = setup();
    const adapter = { probe: vi.fn(), invoke: vi.fn() } as unknown as ManagedToolAdapter;
    const result = await new ManagedToolEngine({
      runtimes: fixture.runtimes,
      credentials: fixture.credentials,
      credentialResolver: { get: vi.fn() },
      adapters: { resolve: () => adapter },
    }).probe({
      idempotencyKey: "tool-probe:docs-0002",
      toolId: "mcp:docs",
      expectedRegistryRevision: 1,
      expectedRuntimeRevision: 1,
      timestamp: NOW,
    });
    expect(result.registry.runtimes[0]).toMatchObject({ state: "unhealthy", stateCode: "authentication_required" });
    expect(adapter.probe).not.toHaveBeenCalled();
  });
});

function setup() {
  const directory = path.join(os.tmpdir(), `ari-tool-probe-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  const capabilities = new AgentCapabilityRegistryJournal(database);
  capabilities.upsertTool({
    idempotencyKey: "capability:tool:probe-0001",
    expectedRevision: 0,
    tool: {
      toolId: "mcp:docs",
      displayName: "Docs MCP",
      kind: "mcp",
      commandRef: "server-command:mcp:docs",
      networkOrigins: [],
      risk: "R1",
      enabled: true,
      createdAt: NOW,
      updatedAt: NOW,
    },
  });
  const runtimes = new ManagedToolRuntimeJournal(database);
  runtimes.upsert({
    idempotencyKey: "tool-runtime:probe-0001",
    expectedRevision: 0,
    profile: {
      toolId: "mcp:docs",
      capabilityRegistryRevision: 1,
      adapterKind: "mcp-stdio",
      commandRef: "server-command:mcp:docs",
      credentialSlotIds: ["credential-slot:bearer"],
      workspaceAccess: "none",
      approvalPolicy: "risk-gated",
      enabled: true,
    },
    updatedAt: NOW,
  }, capabilities.get());
  return { runtimes, credentials: new ManagedToolCredentialJournal(database) };
}

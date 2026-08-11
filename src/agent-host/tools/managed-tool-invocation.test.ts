import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { canonicalJson } from "../canonical";
import { AgentCapabilityRegistryJournal } from "../custom-agent/capability-registry-journal";
import { AgentHostDatabase } from "../database";
import type { ManagedToolAdapter } from "./managed-tool-adapter";
import { ManagedToolArtifactStore } from "./managed-tool-artifact-store";
import { ManagedToolCredentialJournal } from "./managed-tool-credential-journal";
import { ManagedToolEngine } from "./managed-tool-engine";
import { ManagedToolInvocationJournal, managedToolInputHash } from "./managed-tool-invocation-journal";
import { ManagedToolRuntimeJournal } from "./managed-tool-runtime-journal";

const databases: AgentHostDatabase[] = [];
const directories: string[] = [];
const NOW = "2026-08-02T02:00:00.000Z";

afterEach(async () => {
  databases.splice(0).forEach((database) => database.close());
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-09C durable managed Tool invocation", () => {
  it("executes an exact prepared input and stores only redacted result metadata", async () => {
    const fixture = readyFixture("R1", "risk-gated");
    const adapter: ManagedToolAdapter = {
      probe: vi.fn(),
      invoke: vi.fn(async () => ({
        mediaType: "text/plain" as const,
        output: Buffer.from("authorization: sensitive-output-value", "utf8"),
        usage: { source: "unavailable" as const },
      })),
    };
    const engine = new ManagedToolEngine({
      runtimes: fixture.runtimes,
      credentials: fixture.credentials,
      invocations: fixture.invocations,
      capabilities: fixture.capabilities,
      adapters: { resolve: () => adapter },
      artifacts: new ManagedToolArtifactStore(path.join(fixture.directory, "artifacts")),
    });
    const args = { query: "official documentation" };
    const serialized = canonicalJson(args);
    const prepared = engine.prepare(prepareInput(fixture, args));
    expect(prepared.invocation.state).toBe("ready");
    const result = await engine.execute({
      idempotencyKey: "tool-invocation:execute-0001",
      invocationId: prepared.invocation.invocationId,
      expectedVersion: prepared.invocation.version,
      arguments: args,
      timestamp: NOW,
    });
    expect(result.invocation).toMatchObject({ state: "completed", usageSource: "unavailable", inputByteCount: Buffer.byteLength(serialized) });
    const artifact = await engine.result(result.invocation.invocationId, result.invocation.resultHashSha256!);
    expect(Buffer.from(artifact.contentBase64, "base64").toString("utf8")).toBe("authorization=[redacted]");
    const durable = JSON.stringify(fixture.database.aggregateState("managed-tool-invocation", prepared.invocation.invocationId));
    expect(durable).not.toContain("official documentation");
    expect(durable).not.toContain("sensitive-output-value");
  });

  it("requires the exact R2 approval payload and rejects credential-shaped arguments", async () => {
    const fixture = readyFixture("R2", "always");
    const engine = new ManagedToolEngine({ runtimes: fixture.runtimes, credentials: fixture.credentials, invocations: fixture.invocations, capabilities: fixture.capabilities });
    const args = { issue: 42 };
    const prepared = engine.prepare(prepareInput(fixture, args));
    expect(prepared.invocation.state).toBe("awaiting-approval");
    expect(() => engine.approve({
      idempotencyKey: "tool-invocation:approve-bad",
      invocationId: prepared.invocation.invocationId,
      expectedVersion: prepared.invocation.version,
      approvalId: "approval:bad",
      approvalPayloadHashSha256: "0".repeat(64),
      timestamp: NOW,
    })).toThrow(/stale|match/iu);
    const approved = engine.approve({
      idempotencyKey: "tool-invocation:approve-good",
      invocationId: prepared.invocation.invocationId,
      expectedVersion: prepared.invocation.version,
      approvalId: "approval:good",
      approvalPayloadHashSha256: prepared.invocation.approvalPayloadHashSha256!,
      timestamp: NOW,
    });
    await expect(engine.execute({
      idempotencyKey: "tool-invocation:execute-secret",
      invocationId: approved.invocation.invocationId,
      expectedVersion: approved.invocation.version,
      arguments: { apiKey: "not-allowed" },
      timestamp: NOW,
    })).rejects.toThrow(/credential-shaped/iu);
  });

  it("normalizes running invocations to interrupted after restart", () => {
    const fixture = readyFixture("R1", "risk-gated");
    const args = { query: "restart" };
    const prepared = fixture.invocations.prepare(prepareInput(fixture, args), fixture.runtimes.get(), fixture.capabilities.get());
    fixture.invocations.start(prepared.invocation.invocationId, prepared.invocation.version, "tool-invocation:start-recover", NOW);
    const recovered = fixture.invocations.recover("2026-08-02T02:01:00.000Z");
    expect(recovered).toMatchObject([{ state: "interrupted", failureCode: "host_restarted" }]);
  });

  it("rejects an operation that is absent from the runtime allowlist", () => {
    const fixture = readyFixture("R1", "risk-gated");
    const engine = new ManagedToolEngine({ runtimes: fixture.runtimes, credentials: fixture.credentials, invocations: fixture.invocations, capabilities: fixture.capabilities });
    const args = { query: "blocked" };
    expect(() => engine.prepare({ ...prepareInput(fixture, args), operation: "docs.delete" }))
      .toThrow(/not allowed/iu);
    expect(fixture.invocations.list()).toEqual([]);
  });

  it("cancels an active invocation without allowing a stale adapter completion", async () => {
    const fixture = readyFixture("R1", "risk-gated");
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const adapter: ManagedToolAdapter = {
      probe: vi.fn(async () => ({ ok: true, code: "probe_succeeded" as const })),
      invoke: vi.fn(async () => {
        await wait;
        return { mediaType: "application/json" as const, output: Buffer.from('{"late":true}') };
      }),
    };
    const engine = new ManagedToolEngine({ runtimes: fixture.runtimes, credentials: fixture.credentials, invocations: fixture.invocations, capabilities: fixture.capabilities, adapters: { resolve: () => adapter } });
    const args = { query: "cancel me" };
    const prepared = engine.prepare(prepareInput(fixture, args));
    const executing = engine.execute({ idempotencyKey: "tool-invocation:execute-cancel", invocationId: prepared.invocation.invocationId, expectedVersion: prepared.invocation.version, arguments: args, timestamp: NOW });
    await vi.waitFor(() => expect(fixture.invocations.get(prepared.invocation.invocationId)?.state).toBe("running"));
    const running = fixture.invocations.get(prepared.invocation.invocationId)!;
    const cancelled = engine.cancel({ idempotencyKey: "tool-invocation:cancel-active", invocationId: running.invocationId, expectedVersion: running.version, timestamp: NOW });
    expect(cancelled.invocation.state).toBe("cancelled");
    release();
    await expect(executing).resolves.toMatchObject({ invocation: { state: "cancelled" } });
    expect(fixture.invocations.get(running.invocationId)?.state).toBe("cancelled");
  });

  it("fails closed before persistence when a deployment health adapter has no sanitizer", async () => {
    const fixture = readyFixture("R2", "always", {
      toolId: "mcp:deployment-health",
      commandRef: "server-command:mcp:deployment-health",
      operation: "deployment.health.run",
      workspaceAccess: "read",
    });
    const adapter: ManagedToolAdapter = {
      probe: vi.fn(),
      invoke: vi.fn(async () => ({
        mediaType: "application/json" as const,
        output: Buffer.from('{"untrusted":"C:\\\\private\\\\workspace"}'),
      })),
    };
    const engine = new ManagedToolEngine({
      runtimes: fixture.runtimes,
      credentials: fixture.credentials,
      invocations: fixture.invocations,
      capabilities: fixture.capabilities,
      adapters: { resolve: () => adapter },
      artifacts: new ManagedToolArtifactStore(path.join(fixture.directory, "artifacts")),
    });
    const args = {
      schemaVersion: 1,
      profileId: "profile:node:release-check",
      phase: "pre-deploy",
      expectedCommitSha: "a".repeat(40),
    };
    const prepared = engine.prepare(prepareInput(fixture, args));
    const approved = engine.approve({
      idempotencyKey: "tool-invocation:health-approve",
      invocationId: prepared.invocation.invocationId,
      expectedVersion: prepared.invocation.version,
      approvalId: "approval:health",
      approvalPayloadHashSha256: prepared.invocation.approvalPayloadHashSha256!,
      timestamp: NOW,
    });
    const failed = await engine.execute({
      idempotencyKey: "tool-invocation:health-execute",
      invocationId: approved.invocation.invocationId,
      expectedVersion: approved.invocation.version,
      arguments: args,
      timestamp: NOW,
    });
    expect(failed.invocation).toMatchObject({
      state: "failed",
      failureCode: "invalid_output",
    });
    expect(failed.invocation).not.toHaveProperty("resultHashSha256");
    await expect(engine.result(failed.invocation.invocationId, "0".repeat(64)))
      .rejects.toThrow(/unavailable/iu);
    expect(JSON.stringify(fixture.database.aggregateState(
      "managed-tool-invocation",
      failed.invocation.invocationId,
    ))).not.toContain("private");
  });
});

function readyFixture(
  risk: "R1" | "R2",
  approvalPolicy: "always" | "risk-gated",
  options: {
    toolId?: string;
    commandRef?: string;
    operation?: string;
    workspaceAccess?: "none" | "read";
  } = {},
) {
  const toolId = options.toolId ?? "mcp:docs";
  const commandRef = options.commandRef ?? "server-command:mcp:docs";
  const operation = options.operation ?? "docs.search";
  const directory = path.join(os.tmpdir(), `ari-tool-invocation-${randomUUID()}`);
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  databases.push(database);
  const capabilities = new AgentCapabilityRegistryJournal(database);
  capabilities.upsertTool({ idempotencyKey: `capability:tool:${risk.toLowerCase()}:0001`, expectedRevision: 0, tool: { toolId, displayName: "Managed MCP", kind: "mcp", commandRef, networkOrigins: [], risk, enabled: true, createdAt: NOW, updatedAt: NOW } });
  const runtimes = new ManagedToolRuntimeJournal(database);
  const configured = runtimes.upsert({ idempotencyKey: `tool-runtime:${risk.toLowerCase()}:0001`, expectedRevision: 0, profile: { toolId, capabilityRegistryRevision: 1, adapterKind: "mcp-stdio", commandRef, credentialSlotIds: [], operationAllowlist: [operation], workspaceAccess: options.workspaceAccess ?? "none", approvalPolicy, enabled: true }, updatedAt: NOW }, capabilities.get());
  const configuredRuntime = configured.registry.runtimes.find((item) => item.toolId === toolId)!;
  const probed = runtimes.recordProbe({ idempotencyKey: `tool-probe:${risk.toLowerCase()}:0001`, toolId, expectedRegistryRevision: configured.registry.revision, expectedRuntimeRevision: configuredRuntime.runtimeRevision, timestamp: NOW }, { ok: true, stateCode: "probe_succeeded" });
  const probedRuntime = probed.registry.runtimes.find((item) => item.toolId === toolId)!;
  runtimes.activate({ idempotencyKey: `tool-activate:${risk.toLowerCase()}:0001`, toolId, expectedRegistryRevision: probed.registry.revision, expectedRuntimeRevision: probedRuntime.runtimeRevision, timestamp: NOW });
  return { directory, database, capabilities, runtimes, credentials: new ManagedToolCredentialJournal(database), invocations: new ManagedToolInvocationJournal(database), operation };
}

function prepareInput(fixture: ReturnType<typeof readyFixture>, args: Record<string, unknown>) {
  const runtimeRegistry = fixture.runtimes.get()!;
  const runtime = runtimeRegistry.runtimes[0]!;
  const serialized = canonicalJson(args);
  return {
    idempotencyKey: `tool-invocation:prepare:${createHash("sha256").update(serialized).digest("hex").slice(0, 16)}`,
    invocationId: `invocation:${randomUUID()}`,
    expectedRuntimeRegistryRevision: runtimeRegistry.revision,
    toolId: runtime.toolId,
    configurationRevision: runtime.configurationRevision,
    runtimeRevision: runtime.runtimeRevision,
    provenance: {
      projectId: "project:fixture",
      threadId: "thread:fixture",
      runId: "run:fixture",
      taskId: "task:fixture",
      attemptId: "attempt:fixture",
      attemptGeneration: 1,
      packageDigestSha256: "a".repeat(64),
      policyHashSha256: "b".repeat(64),
    },
    operation: fixture.operation,
    inputHashSha256: managedToolInputHash(args),
    inputByteCount: Buffer.byteLength(serialized, "utf8"),
    timestamp: NOW,
  };
}

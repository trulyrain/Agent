import { describe, expect, it } from "vitest";

import { FORGE_HOST_PROTOCOL_VERSION } from "@/agent-host/forge/forge-host-protocol";
import type { PublicRegistrySnapshot } from "./registry/public";
import {
  deploymentForgeHistorySchema,
  toDeploymentForgeHistory,
} from "./deployment-forge-history";

const now = "2026-08-11T05:00:00.000Z";

describe("Deployment Forge history projection", () => {
  it("projects durable approval and external receipt hashes without private repository fields", () => {
    const history = toDeploymentForgeHistory({
      protocolVersion: FORGE_HOST_PROTOCOL_VERSION,
      runId: "run-one",
      actions: [{
        actionId: "action-one",
        runId: "run-one",
        connectionId: "forge-private-id",
        forgeKind: "github",
        actionKind: "draft-change-request",
        riskLevel: "R2",
        payloadHash: "a".repeat(64),
        state: "applied",
        version: 3,
        externalReceiptHash: "b".repeat(64),
        externalObjectId: "42",
        createdAt: now,
        updatedAt: now,
        terminalAt: now,
      }],
    }, registry());

    expect(history).toMatchObject({
      schemaVersion: 1,
      runId: "run-one",
      actions: [{
        actionId: "action-one",
        actionKind: "draft-change-request",
        forge: { kind: "github", displayName: "GitHub Review" },
        approval: { payloadHash: "a".repeat(64) },
        receipt: { hash: "b".repeat(64), externalObjectId: "42" },
      }],
    });
    const serialized = JSON.stringify(history);
    expect(serialized).not.toContain("forge-private-id");
    expect(serialized).not.toContain("repositoryExternalId");
    expect(serialized).not.toContain("correlationKey");
  });

  it("rejects unknown receipt claims", () => {
    expect(deploymentForgeHistorySchema.safeParse({
      schemaVersion: 1,
      runId: "run-one",
      actions: [],
      repository: "private/repository",
    }).success).toBe(false);
  });
});

function registry(): PublicRegistrySnapshot {
  return {
    providerConnections: [],
    forgeConnections: [{
      schemaVersion: 1,
      id: "forge-private-id",
      revision: 1,
      displayName: "GitHub Review",
      enabled: true,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      kind: "github",
      baseUrl: "https://github.com",
      secretConfigured: true,
      health: "ready",
    }],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [],
  };
}

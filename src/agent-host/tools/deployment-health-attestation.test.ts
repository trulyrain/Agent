import { describe, expect, it } from "vitest";

import { canonicalJson, payloadHash } from "../canonical";
import type { ManagedToolInvocationResult } from "./managed-tool-adapter";
import { ManagedToolCommandCatalog } from "./managed-tool-command-catalog";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";
import {
  deploymentHealthAttestationSchema,
  sanitizeDeploymentHealthResult,
} from "./deployment-health-attestation";

const NOW = "2026-08-11T08:00:00.000Z";
const argumentsValue = {
  schemaVersion: 1 as const,
  profileId: "profile:node:release-check",
  phase: "pre-deploy" as const,
  expectedCommitSha: "a".repeat(40),
};

describe("trusted deployment health result sanitization", () => {
  it("replaces MCP output with a content-free immutable-bundle attestation", () => {
    const sanitized = sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: runtime(),
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result(),
    });
    const text = Buffer.from(sanitized.output).toString("utf8");
    const parsed = deploymentHealthAttestationSchema.parse(JSON.parse(text));
    const { commitment, ...unsigned } = parsed;
    expect(parsed).toMatchObject({
      authority: "ari-managed-tool-health-runner-v1",
      integrityBoundary: "host-journal+immutable-bundle-v1",
      status: "passed",
      profileId: argumentsValue.profileId,
      phase: argumentsValue.phase,
      commitSha: argumentsValue.expectedCommitSha,
      runner: {
        bundleId: "deployment-health-1.0.0-win32-x64",
        commandRef: "server-command:mcp:deployment-health",
      },
    });
    expect(commitment.value).toBe(payloadHash(unsigned));
    expect(text).not.toContain("workspace");
    expect(text).not.toContain("stdout");
    expect(text).not.toContain("credential");
  });

  it("rejects request/result drift and arbitrary MCP text before persistence", () => {
    expect(() => sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: runtime(),
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result({ commitSha: "b".repeat(40) }),
    })).toThrow(/exact request/iu);

    expect(() => sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: runtime(),
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result(undefined, "C:\\private\\workspace"),
    })).toThrow();
  });

  it("rejects inconsistent aggregate status, duplicate checks, and runtime drift", () => {
    expect(() => sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: runtime(),
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result({
        status: "passed",
        checks: [{ id: "typecheck", status: "failed", durationMs: 5 }],
      }),
    })).toThrow();
    expect(() => sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: runtime(),
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result({
        checks: [
          { id: "typecheck", status: "passed", durationMs: 5 },
          { id: "typecheck", status: "passed", durationMs: 6 },
        ],
      }),
    })).toThrow();
    expect(() => sanitizeDeploymentHealthResult({
      catalog: catalog(),
      runtime: { ...runtime(), workspaceAccess: "none" },
      invocation: invocation(),
      operation: "deployment.health.run",
      arguments: argumentsValue,
      result: result(),
    })).toThrow(/binding/iu);
  });
});

function catalog() {
  return new ManagedToolCommandCatalog({
    schemaVersion: 1,
    catalogId: "catalog:deployment-health",
    revision: 1,
    commands: [{
      commandRef: "server-command:mcp:deployment-health",
      bundleId: "deployment-health-1.0.0-win32-x64",
      bundleManifestHash: "c".repeat(64),
      protocolVersion: "2025-06-18",
      enabled: true,
    }],
    updatedAt: NOW,
  });
}

function runtime(): ManagedToolRuntime {
  return {
    toolId: "mcp:deployment-health",
    capabilityRegistryRevision: 3,
    configurationRevision: 2,
    runtimeRevision: 4,
    adapterKind: "mcp-stdio",
    commandRef: "server-command:mcp:deployment-health",
    credentialSlotIds: [],
    operationAllowlist: ["deployment.health.run"],
    workspaceAccess: "read",
    approvalPolicy: "always",
    enabled: true,
    state: "ready",
    stateCode: "ready",
    dispatchReady: true,
    lastProbedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function invocation(): ManagedToolInvocation {
  const serialized = canonicalJson(argumentsValue);
  return {
    schemaVersion: 1,
    invocationId: "invocation:deployment-health",
    version: 2,
    toolId: "mcp:deployment-health",
    configurationRevision: 2,
    runtimeRevision: 4,
    capabilityRegistryRevision: 3,
    provenance: {
      projectId: "project:1",
      threadId: "thread:1",
      runId: "run:1",
      taskId: "task:tester",
      attemptId: "attempt:tester:1",
      attemptGeneration: 1,
      packageDigestSha256: "d".repeat(64),
      policyHashSha256: "e".repeat(64),
    },
    operation: "deployment.health.run",
    inputHashSha256: payloadHash(argumentsValue),
    inputByteCount: Buffer.byteLength(serialized, "utf8"),
    risk: "R2",
    approvalRequired: true,
    approvalPayloadHashSha256: "f".repeat(64),
    approvalId: "approval:health",
    state: "running",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function result(
  overrides?: Record<string, unknown>,
  contentText = "deployment-health-result",
): ManagedToolInvocationResult {
  return {
    mediaType: "application/json",
    output: Buffer.from(JSON.stringify({
      content: [{ type: "text", text: contentText }],
      structuredContent: {
        schemaVersion: 1,
        kind: "deployment-health-result",
        profileId: argumentsValue.profileId,
        phase: argumentsValue.phase,
        commitSha: argumentsValue.expectedCommitSha,
        status: "passed",
        startedAt: NOW,
        completedAt: "2026-08-11T08:00:01.000Z",
        checks: [{ id: "typecheck", status: "passed", durationMs: 1_000 }],
        ...overrides,
      },
      isError: false,
    }), "utf8"),
    usage: { source: "unavailable" },
  };
}

import { describe, expect, it } from "vitest";

import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
} from "./registry";
import {
  evaluateAc05Readiness,
  type Ac05PublicRegistry,
  type Ac05WorkspaceSummary,
} from "./ac05-readiness";

describe("evaluateAc05Readiness", () => {
  it("requires exact Codex Coder policy, dual workspace and a ready Forge", () => {
    const result = evaluateAc05Readiness(
      registry(),
      workspaces(),
      "project-one",
    );

    expect(result).toMatchObject({
      ready: true,
      readyCount: 3,
      totalCount: 3,
      workspaceProjectId: "project-one",
      checks: [
        { code: "coder", ready: true },
        { code: "workspace", ready: true },
        { code: "forge", ready: true },
      ],
    });
  });

  it("fails closed for read-only Coder, split Project bindings and GitHub-only Forge", () => {
    const input = registry();
    input.agentDefinitions[0]!.workspaceAccess = "read";
    input.forgeConnections[0]!.health = "unavailable";
    const split = workspaces();
    split[1]!.projectId = "project-two";

    const result = evaluateAc05Readiness(
      input,
      split,
      "project-one",
    );

    expect(result.ready).toBe(false);
    expect(result.readyCount).toBe(0);
    expect(result.checks).toEqual([
      expect.objectContaining({ code: "coder", ready: false }),
      expect.objectContaining({ code: "workspace", ready: false }),
      expect.objectContaining({ code: "forge", ready: false }),
    ]);
  });

  it("accepts a ready GitHub connection as the current Forge target", () => {
    const input = registry();
    input.forgeConnections[0]!.kind = "github";

    const result = evaluateAc05Readiness(input, workspaces());

    expect(result.checks).toContainEqual(
      expect.objectContaining({
        code: "forge",
        ready: true,
        targetId: "forge-gitlab",
      }),
    );
  });
});

function registry(): Ac05PublicRegistry {
  return {
    agentDefinitions: [coderAgent()],
    modelProfiles: [coderModel()],
    runtimeProfiles: [codexRuntime()],
    forgeConnections: [{
      id: "forge-gitlab",
      kind: "gitlab",
      enabled: true,
      health: "ready",
      secretConfigured: true,
    }],
  };
}

function workspaces(): Ac05WorkspaceSummary[] {
  return [
    {
      id: "workspace-managed",
      projectId: "project-one",
      kind: "managed",
      access: "write",
      status: "ready",
      enabled: true,
      managedBy: "system",
    },
    {
      id: "workspace-source",
      projectId: "project-one",
      kind: "linked-folder",
      access: "read",
      status: "ready",
      enabled: true,
      managedBy: "user",
    },
  ];
}

function coderAgent(): AgentDefinition {
  return {
    schemaVersion: 2,
    id: "agent-coder",
    revision: 1,
    displayName: "Coder",
    enabled: true,
    managedBy: "user",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    familyId: "agent-coder-family",
    isCurrent: true,
    instructionsRef: "instructions",
    instructionsHash: "hash",
    roles: ["coder"],
    modelSelector: {
      mode: "manual",
      allowedModelIds: ["model-codex"],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
    },
    runtimeSelector: {
      allowedRuntimeIds: ["runtime-codex"],
      allowedKinds: [],
    },
    defaultReasoning: "medium",
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask",
    workspaceAccess: "git-worktree",
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
  };
}

function coderModel(): ModelProfile {
  return {
    schemaVersion: 1,
    id: "model-codex",
    revision: 1,
    displayName: "Codex",
    enabled: true,
    managedBy: "user",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    runtimeProfileId: "runtime-codex",
    modelId: "gpt-5.6-terra",
    capabilities: ["chat"],
    reasoningEfforts: ["medium"],
    contextWindowSource: "unknown",
    availability: "verified",
    usageSource: "cli_reported",
  };
}

function codexRuntime(): RuntimeProfile {
  return {
    schemaVersion: 2,
    id: "runtime-codex",
    revision: 1,
    displayName: "Codex CLI",
    enabled: true,
    managedBy: "user",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
    kind: "codex-cli",
    availability: "ready",
    supportedRoles: ["coder"],
    capabilities: ["chat"],
    workspaceMode: "git-worktree",
    inputProtocol: "stdin",
    outputProtocol: "jsonl",
    maxSensitivity: "confidential",
  };
}

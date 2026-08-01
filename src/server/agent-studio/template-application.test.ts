import { describe, expect, it } from "vitest";

import type {
  AgentPackageCatalog,
  CustomAgentTemplateRegistry,
} from "@/agent-host/protocol";
import { resolveProjectTemplateApplication } from "./template-application";

describe("AC-08G Project template application", () => {
  it("pins only evaluation-passed package defaults", () => {
    const digest = "a".repeat(64);
    const result = resolveProjectTemplateApplication(registry(), [catalog(digest)], "project:research");
    expect(result.binding).toEqual({
      schemaVersion: 1,
      projectTemplateId: "project:research",
      projectTemplateVersion: 4,
      teamTemplateId: "team:research",
      teamTemplateVersion: 2,
      rolePackages: [{ role: "researcher", packageId: "ari.research", digestSha256: digest }],
    });
  });

  it("fails before Project creation if a team package has no approved default", () => {
    const pending = catalog("a".repeat(64));
    pending.defaultDigestSha256 = undefined;
    pending.versions[0].status = "candidate";
    pending.versions[0].evaluation = { status: "pending" };
    expect(() => resolveProjectTemplateApplication(registry(), [pending], "project:research"))
      .toThrow("evaluation-passed default");
  });
});

function registry(): CustomAgentTemplateRegistry {
  const now = "2026-08-02T00:00:00.000Z";
  return {
    schemaVersion: 1,
    revision: 2,
    updatedAt: now,
    teams: [{
      templateId: "team:research",
      version: 2,
      displayName: "Research team",
      assignments: [{ role: "researcher", packageId: "ari.research" }],
      createdAt: now,
      updatedAt: now,
    }],
    projects: [{
      templateId: "project:research",
      version: 4,
      displayName: "Research project",
      description: "",
      instructions: "Use primary sources.",
      sensitivity: "internal",
      defaultMode: "work",
      managedWorkspace: true,
      teamTemplateId: "team:research",
      createdAt: now,
      updatedAt: now,
    }],
  };
}

function catalog(digest: string): AgentPackageCatalog {
  const now = "2026-08-02T00:00:00.000Z";
  return {
    schemaVersion: 1,
    packageId: "ari.research",
    catalogVersion: 3,
    defaultDigestSha256: digest,
    updatedAt: now,
    versions: [{
      schemaVersion: 1,
      packageId: "ari.research",
      version: "1.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      sourceKind: "local-folder",
      agentDefinitionId: "agent:package:research",
      agentDefinitionRevision: 1,
      instructionsSha256: "b".repeat(64),
      instructionsBlobRef: `blobs/sha256/bb/${"b".repeat(64)}`,
      declaredRisk: "R0",
      workspaceAccess: "read",
      requestedTools: [],
      requestedRuntimeCapabilities: ["chat"],
      evaluation: {
        status: "passed",
        evaluationId: "evaluation:fixture",
        resultDigestSha256: "c".repeat(64),
        evaluatedAt: now,
      },
      approvalId: "11111111-1111-4111-8111-111111111111",
      publishedAt: now,
      status: "published",
    }],
  };
}

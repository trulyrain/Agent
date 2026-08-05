import { describe, expect, it } from "vitest";

import type { WorkspaceBinding } from "@/core/registry";
import type { Project, Thread } from "@/core/types";

import {
  deletedAssistantScheduleScopeHash,
  projectAssistantScheduleEligibility,
  threadAssistantScheduleEligibility,
} from "./scope-commitment";

const project: Project = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Marine twin",
  description: "Private description",
  instructions: "Private instructions",
  sensitivity: "internal",
  status: "active",
  agentTemplateBinding: {
    schemaVersion: 1,
    projectTemplateId: "template:project",
    projectTemplateVersion: 2,
    teamTemplateId: "template:team",
    teamTemplateVersion: 3,
    rolePackages: [
      {
        role: "researcher",
        packageId: "package:researcher",
        digestSha256: "a".repeat(64),
      },
      {
        role: "main",
        packageId: "package:main",
        digestSha256: "b".repeat(64),
      },
    ],
  },
  createdAt: "2026-08-05T00:00:00.000Z",
  updatedAt: "2026-08-05T01:00:00.000Z",
};

const thread: Thread = {
  id: "22222222-2222-4222-8222-222222222222",
  projectId: project.id,
  title: "Research",
  mode: "work",
  status: "active",
  temporary: false,
  createdAt: "2026-08-05T00:00:00.000Z",
  updatedAt: "2026-08-05T01:00:00.000Z",
  lastMessageAt: "2026-08-05T01:00:00.000Z",
};

function workspace(
  id: string,
  rootPath: string,
  overrides: Partial<WorkspaceBinding> = {},
): WorkspaceBinding {
  return {
    schemaVersion: 1,
    id,
    revision: 1,
    displayName: id,
    enabled: true,
    managedBy: "system",
    projectId: project.id,
    kind: "managed",
    rootPath,
    access: "write",
    status: "ready",
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
    ...overrides,
  };
}

describe("AC-10G-2 private Schedule scope commitments", () => {
  it("hashes execution-relevant Project state without depending on input order", () => {
    const first = workspace("workspace:a", "E:\\private\\alpha");
    const second = workspace("workspace:b", "E:\\private\\beta", {
      kind: "linked-folder",
      access: "read",
    });
    const reversedTemplate: Project = {
      ...project,
      agentTemplateBinding: {
        ...project.agentTemplateBinding!,
        rolePackages: [...project.agentTemplateBinding!.rolePackages].reverse(),
      },
    };

    const expected = projectAssistantScheduleEligibility(
      project,
      [first, second],
    );
    expect(projectAssistantScheduleEligibility(
      reversedTemplate,
      [second, first],
    )).toEqual(expected);
    expect(expected).toMatchObject({
      eligible: true,
      storeUpdatedAt: project.updatedAt,
    });
    expect(expected.eligibilityHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(expected)).not.toContain("Private instructions");
    expect(JSON.stringify(expected)).not.toContain("E:\\private");
  });

  it("changes the Project commitment for content, policy or workspace changes", () => {
    const base = projectAssistantScheduleEligibility(
      project,
      [workspace("workspace:a", "E:\\private\\alpha")],
    ).eligibilityHash;

    expect(projectAssistantScheduleEligibility(
      { ...project, instructions: "Changed" },
      [workspace("workspace:a", "E:\\private\\alpha")],
    ).eligibilityHash).not.toBe(base);
    expect(projectAssistantScheduleEligibility(
      project,
      [workspace("workspace:a", "E:\\private\\other")],
    ).eligibilityHash).not.toBe(base);
    expect(projectAssistantScheduleEligibility(
      { ...project, sensitivity: "confidential" },
      [workspace("workspace:a", "E:\\private\\alpha")],
    )).toMatchObject({ eligible: false });
  });

  it("hashes only execution-relevant Thread state", () => {
    const expected = threadAssistantScheduleEligibility(thread);
    expect(threadAssistantScheduleEligibility({
      ...thread,
      title: "Renamed",
      pinnedAt: "2026-08-05T02:00:00.000Z",
      lastMessageAt: "2026-08-05T03:00:00.000Z",
    }).eligibilityHash).toBe(expected.eligibilityHash);
    expect(threadAssistantScheduleEligibility({
      ...thread,
      mode: "chat",
    })).toMatchObject({ eligible: false });
    expect(threadAssistantScheduleEligibility({
      ...thread,
      temporary: true,
      expiresAt: "2026-08-06T00:00:00.000Z",
    })).toMatchObject({ eligible: false });
  });

  it("uses deterministic, kind-separated deletion tombstones", () => {
    const projectHash = deletedAssistantScheduleScopeHash(
      "project",
      project.id,
    );
    expect(deletedAssistantScheduleScopeHash("project", project.id)).toBe(
      projectHash,
    );
    expect(deletedAssistantScheduleScopeHash("thread", project.id)).not.toBe(
      projectHash,
    );
  });
});

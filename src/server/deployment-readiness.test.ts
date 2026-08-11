import { describe, expect, it } from "vitest";

import type { AriStoreData } from "@/core/types";
import { createDeploymentReadinessSnapshot } from "./deployment-readiness";

const now = "2026-08-11T03:00:00.000Z";

describe("createDeploymentReadinessSnapshot", () => {
  it("projects bounded readiness evidence without identifiers, paths, origins, or secrets", () => {
    const snapshot = createDeploymentReadinessSnapshot(data({ ready: true }), "project-a", now);

    expect(snapshot).toMatchObject({
      schemaVersion: 1,
      scope: "project",
      capturedAt: now,
      status: "ready-for-review",
      project: { status: "active", sensitivity: "confidential" },
      workspace: { bindings: 1, ready: 1, writable: 1, gitWorktrees: 1 },
      forge: { connections: 1, ready: 1, credentialReady: 1, kinds: ["github"] },
      runEvidence: {
        completedRuns: 1,
        verifiedCompletedRuns: 1,
        failedRuns: 1,
        activeRuns: 1,
        completedTasks: 1,
        failedTasks: 1,
        worktreeResultTasks: 1,
      },
      executionPolicy: { externalMutation: "disabled" },
      blockers: [],
    });
    const serialized = JSON.stringify(snapshot);
    for (const forbidden of [
      "project-a",
      "run-completed",
      "C:\\\\private\\\\workspace",
      "https://github.example.test",
      "secret:forge",
      "private-account",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("fails closed when project, workspace, forge, or completed-work evidence is unavailable", () => {
    const snapshot = createDeploymentReadinessSnapshot(data({ ready: false }), "project-a", now);

    expect(snapshot).toMatchObject({
      status: "blocked",
      blockers: [
        "project_not_active",
        "workspace_not_ready",
        "forge_connection_not_ready",
        "completed_work_unavailable",
      ],
      executionPolicy: {
        externalMutation: "disabled",
        blockedActionKinds: ["deploy", "merge", "delete"],
      },
    });
  });

  it("does not produce evidence for an unknown project", () => {
    expect(createDeploymentReadinessSnapshot(data({ ready: true }), "missing", now))
      .toBeUndefined();
  });
});

function data({ ready }: { ready: boolean }) {
  return {
    projects: [{
      id: "project-a",
      name: "Private project name",
      description: "Private description",
      instructions: "Private instructions",
      sensitivity: "confidential",
      status: ready ? "active" : "archived",
      createdAt: now,
      updatedAt: now,
    }],
    workspaceBindings: [{
      schemaVersion: 1,
      id: "workspace-private-id",
      revision: 1,
      displayName: "Private workspace",
      enabled: true,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      projectId: "project-a",
      kind: "git-worktree",
      rootPath: "C:\\private\\workspace",
      access: "write",
      status: ready ? "ready" : "unavailable",
    }, {
      schemaVersion: 1,
      id: "workspace-other-project",
      revision: 1,
      displayName: "Other",
      enabled: true,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      projectId: "project-b",
      kind: "managed",
      rootPath: "C:\\other",
      access: "write",
      status: "ready",
    }],
    forgeConnections: [{
      schemaVersion: 1,
      id: "forge-private-id",
      revision: 1,
      displayName: "Private forge",
      enabled: true,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      kind: "github",
      baseUrl: "https://github.example.test",
      secretRef: { kind: "windows-credential", reference: "secret:forge" },
      secretConfigured: ready,
      health: ready ? "ready" : "unavailable",
      authenticatedAccountId: "private-account",
    }],
    runs: ready ? [{
      id: "run-completed",
      projectId: "project-a",
      threadId: "thread-a",
      mode: "work",
      sensitivity: "confidential",
      objective: "Private objective",
      status: "completed",
      approvalRequired: false,
      metadata: {
        completionAssessment: {
          outcome: "completed",
          verification: { status: "passed", notes: [] },
        },
      },
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "legacy-unresolved",
        policyVersion: "test",
        resolvedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    }, {
      id: "run-failed",
      projectId: "project-a",
      threadId: "thread-a",
      mode: "work",
      sensitivity: "confidential",
      objective: "Private objective",
      status: "failed",
      approvalRequired: false,
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "legacy-unresolved",
        policyVersion: "test",
        resolvedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    }, {
      id: "run-active",
      projectId: "project-a",
      threadId: "thread-a",
      mode: "work",
      sensitivity: "confidential",
      objective: "Private objective",
      status: "running",
      approvalRequired: false,
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "legacy-unresolved",
        policyVersion: "test",
        resolvedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    }] : [],
    runTasks: ready ? [{
      id: "task-completed",
      runId: "run-completed",
      title: "Private task",
      description: "Private details",
      role: "coder",
      dependsOn: [],
      status: "completed",
      attempt: 1,
      metadata: { worktreeResult: { commitSha: "private-sha" } },
      createdAt: now,
      updatedAt: now,
    }, {
      id: "task-failed",
      runId: "run-failed",
      title: "Private task",
      description: "Private details",
      role: "tester",
      dependsOn: [],
      status: "failed",
      attempt: 1,
      createdAt: now,
      updatedAt: now,
    }] : [],
  } as unknown as Pick<
    AriStoreData,
    "projects" | "runs" | "runTasks" | "workspaceBindings" | "forgeConnections"
  >;
}

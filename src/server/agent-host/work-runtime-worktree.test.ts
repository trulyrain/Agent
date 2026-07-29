import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  HostOwnedWorkRuntimeWorktreeProvisioner,
  type ProvisionedWorkRuntimeWorktree,
  type WorkRuntimeGitHost,
  type WorkRuntimeWorktreeResolver,
} from "./work-runtime-worktree";

const BASE_SHA = "a".repeat(40);

describe("HostOwnedWorkRuntimeWorktreeProvisioner", () => {
  it("stages a private source twice and returns only durable worktree provenance", async () => {
    const takeSource = vi
      .fn()
      .mockReturnValueOnce("C:\\private\\source")
      .mockReturnValueOnce("C:\\private\\source");
    const takeWorktree = vi.fn().mockReturnValue(
      "C:\\private\\managed\\worktrees\\attempts\\attempt-one",
    );
    const resolveGitRepositoryWorkspace = vi.fn(
      async (input: { workspaceId: string }) =>
        input.workspaceId === "workspace-source"
          ? claim(takeSource)
          : claim(takeWorktree),
    );
    const stageGitRepository = vi.fn().mockResolvedValue({
      canonicalRepositoryHash: "b".repeat(64),
    });
    const registerGitRepository = vi
      .fn()
      .mockResolvedValue({
        repository: {
          protocolVersion: 1,
          repositoryId: "repository:placeholder",
          revision: 2,
        },
        baseSha: BASE_SHA,
        replayed: false,
      });
    const createGitWorktree = vi.fn().mockResolvedValue({
      attempt: {
        protocolVersion: 1,
        attemptId: "attempt-one",
        runId: "run-one",
        taskId: "task-one",
        projectId: "project-one",
        repositoryId: "repository:placeholder",
        repositoryRevision: 2,
        baseSha: BASE_SHA,
        headSha: BASE_SHA,
        branchName:
          "ari/project-one/run-one/task-one/attempt-one",
        relativeStorageRef: "attempts/attempt-one",
        baseDriftPolicy: "replan",
        ownerHostId: "host-one",
        ownerHostCreationTime: "2026-07-27T00:00:00.000Z",
        schedulerLeaseName: "scheduler",
        schedulerEpoch: 1,
        state: "ready",
        stateVersion: 2,
        dirty: false,
        createdAt: "2026-07-27T00:00:00.000Z",
        updatedAt: "2026-07-27T00:00:00.000Z",
      },
      replayed: false,
      replanRequired: false,
    });
    const provisioner =
      new HostOwnedWorkRuntimeWorktreeProvisioner(
        {
          stageGitRepository,
          registerGitRepository,
          createGitWorktree,
        } as unknown as WorkRuntimeGitHost,
        {
          resolveGitRepositoryWorkspace,
        } as unknown as WorkRuntimeWorktreeResolver,
      );

    const result = await provisioner.provision({
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      attemptId: "attempt-one",
      selection: {
        sourceWorkspaceBindingId: "workspace-source",
        sourceWorkspaceBindingRevision: 2,
        sourceRepositoryRelativePath: "",
        runtimeWorkspaceBindingId: "workspace-managed",
        runtimeWorkspaceBindingRevision: 4,
      },
    });

    expect(stageGitRepository).toHaveBeenCalledTimes(2);
    expect(stageGitRepository).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        repositoryPath: "C:\\private\\source",
      }),
    );
    expect(registerGitRepository).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-one",
        workspaceBindingId: "workspace-source",
        workspaceBindingRevision: 2,
      }),
    );
    expect(createGitWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: "attempt-one",
        baseSha: BASE_SHA,
        baseDriftPolicy: "replan",
      }),
    );
    expect(resolveGitRepositoryWorkspace).toHaveBeenLastCalledWith({
      workspaceId: "workspace-managed",
      revision: 4,
      projectId: "project-one",
      relativePath: "worktrees/attempts/attempt-one",
    });
    expect(result).toMatchObject({
      repositoryRevision: 2,
      relativeStorageRef: "attempts/attempt-one",
      baseSha: BASE_SHA,
      headSha: BASE_SHA,
      stateVersion: 2,
    });
    expect(JSON.stringify(result)).not.toContain("C:\\\\private");
    expect(result.workspace.takeCanonicalRoot()).toBe(
      "C:\\private\\managed\\worktrees\\attempts\\attempt-one",
    );
  });

  it("fails closed when base drift requires replanning", async () => {
    const resolver = {
      resolveGitRepositoryWorkspace: vi
        .fn()
        .mockResolvedValue(claim(() => "C:\\private\\source")),
    };
    const host = {
      stageGitRepository: vi.fn(),
      registerGitRepository: vi.fn().mockResolvedValue({
        repository: {},
        baseSha: BASE_SHA,
        replayed: false,
      }),
      createGitWorktree: vi.fn().mockResolvedValue({
        attempt: {
          state: "failed",
          relativeStorageRef: "attempts/attempt-one",
        },
        replayed: false,
        replanRequired: true,
        currentBaseSha: "c".repeat(40),
      }),
    };
    const provisioner =
      new HostOwnedWorkRuntimeWorktreeProvisioner(
        host as unknown as WorkRuntimeGitHost,
        resolver as unknown as WorkRuntimeWorktreeResolver,
      );

    await expect(
      provisioner.provision({
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        attemptId: "attempt-one",
        selection: {
          sourceWorkspaceBindingId: "workspace-source",
          sourceWorkspaceBindingRevision: 2,
          sourceRepositoryRelativePath: "",
          runtimeWorkspaceBindingId: "workspace-managed",
          runtimeWorkspaceBindingRevision: 4,
        },
      }),
    ).rejects.toThrow(/new plan/u);
  });

  it("restages the exact source and materializes only the same Attempt", async () => {
    const source = vi.fn().mockReturnValue("C:\\private\\source");
    const stageGitRepository = vi.fn();
    const stageGitEdit = vi.fn().mockResolvedValue({
      schemaVersion: 1,
      attemptId: "attempt-one",
      editHash: "e".repeat(64),
      fileCount: 1,
      totalByteCount: 7,
      replayed: false,
      expiresAtMs: Date.now() + 30_000,
    });
    const materializeGitWorktree = vi.fn().mockResolvedValue({
      commitSha: "c".repeat(40),
    });
    const provisioner =
      new HostOwnedWorkRuntimeWorktreeProvisioner(
        {
          stageGitRepository,
          stageGitEdit,
          materializeGitWorktree,
        } as unknown as WorkRuntimeGitHost,
        {
          resolveGitRepositoryWorkspace: vi
            .fn()
            .mockResolvedValue(claim(source)),
        } as unknown as WorkRuntimeWorktreeResolver,
      );
    const input = {
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      attemptId: "attempt-one",
      selection: {
        sourceWorkspaceBindingId: "workspace-source",
        sourceWorkspaceBindingRevision: 2,
        sourceRepositoryRelativePath: "",
        runtimeWorkspaceBindingId: "workspace-managed",
        runtimeWorkspaceBindingRevision: 4,
      },
    };
    const provisioned = {
      workspace: claim(() => "C:\\private\\worktree"),
      repositoryId: `repository:${createHash("sha256")
        .update("project-one", "utf8")
        .update("\0", "utf8")
        .update("workspace-source", "utf8")
        .update("\0", "utf8")
        .update("", "utf8")
        .digest("hex")
        .slice(0, 48)}`,
      repositoryRevision: 2,
      branchName: "ari/project/run/task/attempt",
      relativeStorageRef: "attempts/attempt-one",
      baseSha: BASE_SHA,
      headSha: BASE_SHA,
      stateVersion: 2,
    };

    await provisioner.materialize(
      input,
      provisioned as unknown as ProvisionedWorkRuntimeWorktree,
      [{ path: "src/result.txt", content: "result\n" }],
    );

    expect(stageGitEdit).toHaveBeenCalledWith({
      protocolVersion: 1,
      attemptId: "attempt-one",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      files: [{ path: "src/result.txt", content: "result\n" }],
    });
    expect(stageGitRepository).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryPath: "C:\\private\\source",
      }),
    );
    expect(materializeGitWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: "attempt-one",
        expectedStateVersion: 2,
        editHash: "e".repeat(64),
        fileCount: 1,
        totalByteCount: 7,
      }),
    );
  });
});

function claim(takeCanonicalRoot: () => string) {
  return {
    takeCanonicalRoot,
    toJSON: () => ({
      kind: "managed-runtime-workspace-claim",
      available: true,
    }),
  };
}

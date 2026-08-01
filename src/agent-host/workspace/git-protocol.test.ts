import { describe, expect, it } from "vitest";

import {
  artifactRecordSchema,
  gitBranchNameSchema,
  repositoryRegisterParamsSchema,
  worktreeCreateParamsSchema,
  worktreeDiffParamsSchema,
  worktreeDiffResultSchema,
} from "./git-protocol";

describe("AC-04 Git workspace protocol", () => {
  it("accepts only path-free repository registration metadata", () => {
    const input = {
      protocolVersion: 1,
      repositoryId: "repository-one",
      repositoryRevision: 1,
      projectId: "project-one",
      workspaceBindingId: "workspace-one",
      workspaceBindingRevision: 3,
      expectedDefaultBranch: "main",
      idempotencyKey: "repository-register-one",
    };
    expect(repositoryRegisterParamsSchema.parse(input)).toEqual(input);
    expect(
      repositoryRegisterParamsSchema.safeParse({
        ...input,
        repositoryPath: "C:\\private\\repository",
      }).success,
    ).toBe(false);
    expect(
      repositoryRegisterParamsSchema.safeParse({
        ...input,
        executable: "git.exe",
      }).success,
    ).toBe(false);
    expect(
      repositoryRegisterParamsSchema.safeParse({
        ...input,
        credential: "not-allowed",
      }).success,
    ).toBe(false);
  });

  it.each([
    "-danger",
    "../escape",
    "refs/heads/main",
    "feature..drift",
    "feature@{one",
    "feature/.hidden",
    "feature/end.lock",
    "feature\\windows",
    "feature with space",
  ])("rejects unsafe branch name %s", (branchName) => {
    expect(gitBranchNameSchema.safeParse(branchName).success).toBe(
      false,
    );
  });

  it("binds an attempt to an immutable run/task/repository/base tuple", () => {
    const input = {
      protocolVersion: 1,
      attemptId: "attempt-one",
      runId: "run-one",
      taskId: "task-one",
      projectId: "project-one",
      repositoryId: "repository-one",
      repositoryRevision: 2,
      baseSha: "a".repeat(40),
      baseDriftPolicy: "stop",
      idempotencyKey: "worktree-create-one",
    };
    expect(worktreeCreateParamsSchema.parse(input)).toEqual(input);
    expect(
      worktreeCreateParamsSchema.safeParse({
        ...input,
        branchName: "agent-supplied",
      }).success,
    ).toBe(false);
    expect(
      worktreeCreateParamsSchema.safeParse({
        ...input,
        worktreePath: "C:\\private\\attempt",
      }).success,
    ).toBe(false);
  });

  it("accepts only attempt-scoped artifact metadata and relative paths", () => {
    const input = {
      protocolVersion: 1,
      artifactId: "artifact-one",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      attemptId: "attempt-one",
      kind: "test-report",
      relativePath: "reports/test-results.json",
      contentSha256: "b".repeat(64),
      byteCount: 512,
      mediaType: "application/json",
      createdAt: "2027-04-01T10:00:00.000Z",
    };
    expect(artifactRecordSchema.parse(input)).toEqual(input);
    for (const relativePath of [
      "../secret",
      "/absolute",
      "C:/absolute",
      "nested\\windows",
      "nested//empty",
    ]) {
      expect(
        artifactRecordSchema.safeParse({
          ...input,
          relativePath,
        }).success,
      ).toBe(false);
    }
  });

  it("projects bounded diff metadata without patch content or absolute paths", () => {
    const params = {
      protocolVersion: 1,
      attemptId: "attempt-one",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      expectedStateVersion: 3,
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    };
    expect(worktreeDiffParamsSchema.parse(params)).toEqual(params);
    expect(
      worktreeDiffParamsSchema.safeParse({
        ...params,
        worktreePath: "C:\\private\\attempt",
      }).success,
    ).toBe(false);

    const result = {
      protocolVersion: 1,
      attemptId: "attempt-one",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      diffSha256: "c".repeat(64),
      fileCount: 1,
      additions: 2,
      deletions: 1,
      truncated: false,
      files: [
        {
          relativePath: "src/result.ts",
          additions: 2,
          deletions: 1,
          binary: false,
        },
      ],
    };
    expect(worktreeDiffResultSchema.parse(result)).toEqual(result);
    expect(
      worktreeDiffResultSchema.safeParse({
        ...result,
        files: [{ ...result.files[0], patch: "+ private content" }],
      }).success,
    ).toBe(false);
    for (const relativePath of ["C:/secret", "../secret", "bad\nname.ts"]) {
      expect(
        worktreeDiffResultSchema.safeParse({
          ...result,
          files: [{ ...result.files[0], relativePath }],
        }).success,
      ).toBe(false);
    }
  });
});

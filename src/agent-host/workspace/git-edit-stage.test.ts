import { describe, expect, it } from "vitest";

import { GIT_WORKSPACE_PROTOCOL_VERSION } from "./git-protocol";
import {
  GitEditStageRegistry,
  zeroStagedGitTextFiles,
} from "./git-edit-stage";

function request(files = [{ path: "src/result.txt", content: "safe result\n" }]) {
  return {
    protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
    attemptId: "attempt-one",
    projectId: "project-one",
    runId: "run-one",
    taskId: "task-one",
    files,
  };
}

describe("GitEditStageRegistry", () => {
  it("stages only hashes and counts publicly, replays exact bytes, and transfers once", () => {
    const registry = new GitEditStageRegistry(() => 1_000, 30_000);
    const first = registry.stage(request());
    const replay = registry.stage(request());

    expect(first).toMatchObject({
      schemaVersion: 1,
      attemptId: "attempt-one",
      fileCount: 1,
      totalByteCount: 12,
      replayed: false,
      expiresAtMs: 31_000,
    });
    expect(replay).toEqual({ ...first, replayed: true });
    expect(JSON.stringify(first)).not.toContain("safe result");

    const transferred = registry.take({
      attemptId: "attempt-one",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      editHash: first.editHash,
      fileCount: first.fileCount,
      totalByteCount: first.totalByteCount,
    });
    expect(transferred.files[0]?.bytes.toString("utf8")).toBe(
      "safe result\n",
    );
    expect(() =>
      registry.take({
        attemptId: "attempt-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        editHash: first.editHash,
        fileCount: first.fileCount,
        totalByteCount: first.totalByteCount,
      }),
    ).toThrow(/private Git edit stage was rejected/u);

    zeroStagedGitTextFiles(transferred.files);
    expect([...transferred.files[0]!.bytes]).toEqual(
      Array(12).fill(0),
    );
  });

  it("fails closed for mismatched replay, provenance, expiry, and unsafe files", () => {
    let now = 1_000;
    const registry = new GitEditStageRegistry(() => now, 10);
    const staged = registry.stage(request());
    expect(() =>
      registry.stage(
        request([{ path: "src/result.txt", content: "different\n" }]),
      ),
    ).toThrow(/private Git edit stage was rejected/u);
    expect(() =>
      registry.take({
        attemptId: "attempt-one",
        projectId: "wrong-project",
        runId: "run-one",
        taskId: "task-one",
        editHash: staged.editHash,
        fileCount: staged.fileCount,
        totalByteCount: staged.totalByteCount,
      }),
    ).toThrow(/private Git edit stage was rejected/u);

    now = 1_011;
    expect(() =>
      registry.take({
        attemptId: "attempt-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        editHash: staged.editHash,
        fileCount: staged.fileCount,
        totalByteCount: staged.totalByteCount,
      }),
    ).toThrow(/private Git edit stage was rejected/u);

    for (const files of [
      [
        { path: "same.txt", content: "one" },
        { path: "same.txt", content: "two" },
      ],
      [{ path: "../escape.txt", content: "no" }],
      [{ path: ".git/config", content: "no" }],
      [{ path: "safe.txt", content: "nul\0byte" }],
    ]) {
      expect(() =>
        new GitEditStageRegistry().stage(request(files)),
      ).toThrow();
    }
  });
});

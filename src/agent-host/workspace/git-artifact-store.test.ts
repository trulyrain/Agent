import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { GitArtifactStore } from "./git-artifact-store";
import { GitWorktreeManager } from "./git-worktree-manager";
import { TrustedGitExecutor } from "./trusted-git-executor";

const exec = promisify(execFile);
const roots: string[] = [];
let gitPath = "";
let gitHash = "";

beforeAll(async () => {
  const located =
    process.platform === "win32"
      ? await exec("where.exe", ["git.exe"])
      : await exec("which", ["git"]);
  gitPath = located.stdout.trim().split(/\r?\n/u)[0]!;
  gitHash = createHash("sha256")
    .update(await readFile(gitPath))
    .digest("hex");
});

afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

describe("GitArtifactStore", () => {
  it("captures exact content identity without cross-attempt provenance", async () => {
    const fixture = await createFixture();
    const content = Buffer.from("verified report\n", "utf8");
    await writeFile(
      path.join(fixture.worktree.peek().canonicalWorktree, "report.json"),
      content,
    );
    const record = fixture.store.capture({
      artifactId: "artifact-one",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      attemptId: "attempt-one",
      kind: "test-report",
      relativePath: "report.json",
      mediaType: "application/json",
      worktree: fixture.worktree,
      timestamp: "2026-07-25T02:00:00.000Z",
    });
    expect(record.contentSha256).toBe(
      createHash("sha256").update(content).digest("hex"),
    );
    expect(record.byteCount).toBe(content.byteLength);
    expect(await readFile(fixture.store.contentPath(record.contentSha256))).toEqual(
      content,
    );
    expect(() =>
      fixture.store.capture({
        artifactId: "artifact-cross",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        attemptId: "attempt-other",
        kind: "test-report",
        relativePath: "report.json",
        mediaType: "application/json",
        worktree: fixture.worktree,
        timestamp: "2026-07-25T02:00:00.000Z",
      }),
    ).toThrow(/artifact/i);
    content.fill(0);
  });
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-artifact-store-"));
  roots.push(root);
  const repository = path.join(root, "repository");
  await exec(gitPath, ["init", "-b", "main", repository], { cwd: root });
  await exec(gitPath, ["config", "user.name", "Ari Test"], { cwd: repository });
  await exec(gitPath, ["config", "user.email", "ari@example.invalid"], {
    cwd: repository,
  });
  await writeFile(path.join(repository, "README.md"), "initial\n");
  await exec(gitPath, ["add", "README.md"], { cwd: repository });
  await exec(gitPath, ["commit", "-m", "initial"], { cwd: repository });
  const executor = await TrustedGitExecutor.create({
    executablePath: gitPath,
    expectedSha256: gitHash,
  });
  const manager = await GitWorktreeManager.create({
    executor,
    managedRoot: path.join(root, "managed"),
  });
  const repositoryClaim = await manager.attestRepository({
    repositoryId: "repo-one",
    repositoryPath: repository,
  });
  const created = await manager.createWorktree({
    repository: repositoryClaim.claim,
    attemptId: "attempt-one",
    projectId: "project-one",
    runId: "run-one",
    taskId: "task-one",
    expectedBaseSha: repositoryClaim.receipt.baseSha,
    baseDriftPolicy: "stop",
  });
  return {
    worktree: created.worktree,
    store: new GitArtifactStore(path.join(root, "artifacts")),
  };
}

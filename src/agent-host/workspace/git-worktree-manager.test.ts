import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  GitWorktreeManager,
  ManagedWorktreeClaim,
  managedWorktreeBranchName,
} from "./git-worktree-manager";
import { TrustedGitExecutor } from "./trusted-git-executor";
import type { StagedGitTextFile } from "./git-edit-stage";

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

describe("GitWorktreeManager real local Git acceptance", () => {
  it("derives one bounded branch identity for long durable Attempt ids", () => {
    const branch = managedWorktreeBranchName({
      projectId: "301b07da-aac2-4f14-b4c4-81baa073b8a7",
      runId: "765a8c1d-0f83-48dc-aa23-65c320415b1d",
      taskId: "dd78f6d3-d641-4f80-acb1-986dc89579c2",
      attemptId:
        "attempt-513ad7473e004f931d808072f0affc98287a9afca88901d5",
    });

    expect(branch).toBe(
      "ari/301b07da-aac2-4f14-b4c4-81baa073b8a7/765a8c1d-0f83-48dc-aa23-65c320415b1d/dd78f6d3-d641-4f80-acb1-986dc89579c2/attempt-513ad7473e004f931d808072f0affc98287a9afc",
    );
    expect(branch.length).toBeLessThanOrEqual(240);
  });

  it("creates three isolated worktrees and rejects stale base implicitly changing", async () => {
    const fixture = await createFixture();
    const attested = await fixture.manager.attestRepository({
      repositoryId: "repo-one",
      repositoryPath: fixture.repository,
    });
    expect(attested.receipt.remoteOriginHash).toBeUndefined();
    const attempts = await Promise.all(
      ["one", "two", "three"].map((suffix) =>
        fixture.manager.createWorktree({
          repository: attested.claim,
          attemptId: `attempt-${suffix}`,
          projectId: "project-one",
          runId: "run-one",
          taskId: `task-${suffix}`,
          expectedBaseSha: attested.receipt.baseSha,
          baseDriftPolicy: "stop",
        }),
      ),
    );
    expect(new Set(attempts.map((item) => item.record.branchName)).size).toBe(3);
    expect(
      new Set(attempts.map((item) => item.record.relativeStorageRef)).size,
    ).toBe(3);
    for (const [index, attempt] of attempts.entries()) {
      const cwd = attempt.worktree.peek().canonicalWorktree;
      await writeFile(path.join(cwd, `agent-${index}.txt`), `${index}\n`);
      const own = await fixture.manager.status(attempt.worktree);
      expect(own.dirty).toBe(true);
      for (const [otherIndex, other] of attempts.entries()) {
        if (otherIndex === index) continue;
        await expect(
          readFile(
            path.join(other.worktree.peek().canonicalWorktree, `agent-${index}.txt`),
          ),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }
    }

    await appendFile(path.join(fixture.repository, "README.md"), "next\n");
    await runGit(fixture.repository, ["add", "README.md"]);
    await runGit(fixture.repository, ["commit", "-m", "advance"]);
    await expect(
      fixture.manager.createWorktree({
        repository: attested.claim,
        attemptId: "attempt-stale-stop",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-stale",
        expectedBaseSha: attested.receipt.baseSha,
        baseDriftPolicy: "stop",
      }),
    ).rejects.toMatchObject({ code: "git_base_drift" });
    const replan = await fixture.manager.createWorktree({
      repository: attested.claim,
      attemptId: "attempt-stale-replan",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-stale",
      expectedBaseSha: attested.receipt.baseSha,
      baseDriftPolicy: "replan",
    });
    expect(replan.replanRequired).toBe(true);
    expect(replan.currentBaseSha).not.toBe(attested.receipt.baseSha);
  }, 120_000);

  it("removes only clean owned direct attempts", async () => {
    const fixture = await createFixture();
    const attested = await fixture.manager.attestRepository({
      repositoryId: "repo-one",
      repositoryPath: fixture.repository,
    });
    const clean = await fixture.manager.createWorktree({
      repository: attested.claim,
      attemptId: "attempt-clean",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-clean",
      expectedBaseSha: attested.receipt.baseSha,
      baseDriftPolicy: "stop",
    });
    await fixture.manager.removeCleanOwnedWorktree(clean.worktree);
    await expect(
      readFile(path.join(clean.worktree.peek().canonicalWorktree, "README.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const dirty = await fixture.manager.createWorktree({
      repository: attested.claim,
      attemptId: "attempt-dirty",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-dirty",
      expectedBaseSha: attested.receipt.baseSha,
      baseDriftPolicy: "stop",
    });
    await writeFile(
      path.join(dirty.worktree.peek().canonicalWorktree, "dirty.txt"),
      "dirty",
    );
    await expect(
      fixture.manager.removeCleanOwnedWorktree(dirty.worktree),
    ).rejects.toMatchObject({ code: "git_worktree_dirty" });

    await expect(
      fixture.manager.removeCleanOwnedWorktree(
        new ManagedWorktreeClaim({
          attemptId: "attempt-unowned",
          repositoryId: "repo-one",
          canonicalRepository: fixture.repository,
          canonicalWorktree: fixture.repository,
          attemptsRoot: fixture.managedRoot,
          branchName: "main",
        }),
      ),
    ).rejects.toMatchObject({ code: "git_worktree_unowned" });
  }, 120_000);

  it("materializes bounded text edits into one clean attempt commit and replays it", async () => {
    const fixture = await createFixture();
    const attested = await fixture.manager.attestRepository({
      repositoryId: "repo-one",
      repositoryPath: fixture.repository,
    });
    const attempt = await fixture.manager.createWorktree({
      repository: attested.claim,
      attemptId: "attempt-materialize",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      expectedBaseSha: attested.receipt.baseSha,
      baseDriftPolicy: "stop",
    });
    const files = [
      stagedFile("README.md", "updated\n"),
      stagedFile("src/generated.txt", "generated\n"),
    ];

    const first = await fixture.manager.materializeTextFiles({
      worktree: attempt.worktree,
      attemptId: "attempt-materialize",
      files,
    });
    expect(first.replayed).toBe(false);
    expect(first.files).toEqual(
      files.map(({ path: filePath, sha256, byteCount }) => ({
        path: filePath,
        contentSha256: sha256,
        byteCount,
      })),
    );
    expect(
      (await runGit(
        attempt.worktree.peek().canonicalWorktree,
        ["log", "-1", "--format=%B"],
      )).stdout,
    ).toContain("Ari-Attempt: attempt-materialize");
    expect(
      await readFile(
        path.join(
          attempt.worktree.peek().canonicalWorktree,
          "src",
          "generated.txt",
        ),
        "utf8",
      ),
    ).toBe("generated\n");
    const diff = await fixture.manager.diffSummary({
      worktree: attempt.worktree,
      attemptId: "attempt-materialize",
      baseSha: attempt.record.baseSha,
      headSha: first.commitSha,
    });
    expect(diff).toMatchObject({
      attemptId: "attempt-materialize",
      baseSha: attempt.record.baseSha,
      headSha: first.commitSha,
      fileCount: 2,
      additions: 2,
      deletions: 1,
      truncated: false,
      files: [
        {
          relativePath: "README.md",
          additions: 1,
          deletions: 1,
          binary: false,
        },
        {
          relativePath: "src/generated.txt",
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ],
    });
    expect(JSON.stringify(diff)).not.toContain("updated");
    await expect(
      fixture.manager.diffSummary({
        worktree: attempt.worktree,
        attemptId: "attempt-materialize",
        baseSha: attempt.record.baseSha,
        headSha: attempt.record.baseSha,
      }),
    ).rejects.toMatchObject({ code: "git_diff_head_mismatch" });
    expect(
      await fixture.manager.status(attempt.worktree),
    ).toMatchObject({
      headSha: first.commitSha,
      dirty: false,
    });

    const replay = await fixture.manager.materializeTextFiles({
      worktree: attempt.worktree,
      attemptId: "attempt-materialize",
      files,
    });
    expect(replay).toEqual({ ...first, replayed: true });
  }, 120_000);

  it("rejects another attempt identity and unsafe staged bytes", async () => {
    const fixture = await createFixture();
    const attested = await fixture.manager.attestRepository({
      repositoryId: "repo-one",
      repositoryPath: fixture.repository,
    });
    const attempt = await fixture.manager.createWorktree({
      repository: attested.claim,
      attemptId: "attempt-safe",
      projectId: "project-one",
      runId: "run-one",
      taskId: "task-one",
      expectedBaseSha: attested.receipt.baseSha,
      baseDriftPolicy: "stop",
    });
    await expect(
      fixture.manager.materializeTextFiles({
        worktree: attempt.worktree,
        attemptId: "attempt-other",
        files: [stagedFile("safe.txt", "safe\n")],
      }),
    ).rejects.toMatchObject({ code: "git_worktree_unowned" });
    const tampered = stagedFile("safe.txt", "safe\n");
    tampered.bytes[0] = 0;
    await expect(
      fixture.manager.materializeTextFiles({
        worktree: attempt.worktree,
        attemptId: "attempt-safe",
        files: [tampered],
      }),
    ).rejects.toMatchObject({ code: "git_edit_set_invalid" });
  }, 120_000);
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-git-manager-"));
  roots.push(root);
  const repository = path.join(root, "repository");
  const managedRoot = path.join(root, "managed");
  await runGit(root, ["init", "-b", "main", repository]);
  await runGit(repository, ["config", "user.name", "Ari Test"]);
  await runGit(repository, ["config", "user.email", "ari@example.invalid"]);
  await writeFile(path.join(repository, "README.md"), "initial\n");
  await runGit(repository, ["add", "README.md"]);
  await runGit(repository, ["commit", "-m", "initial"]);
  const executor = await TrustedGitExecutor.create({
    executablePath: gitPath,
    expectedSha256: gitHash,
  });
  return {
    repository,
    managedRoot,
    manager: await GitWorktreeManager.create({ executor, managedRoot }),
  };
}

async function runGit(cwd: string, args: string[]) {
  return exec(gitPath, args, { cwd });
}

function stagedFile(
  filePath: string,
  content: string,
): StagedGitTextFile {
  const bytes = Buffer.from(content, "utf8");
  return {
    path: filePath,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteCount: bytes.byteLength,
  };
}

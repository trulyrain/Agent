import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { AgentHostDatabase } from "./database";
import { AgentHostServer } from "./server";
import { GIT_WORKSPACE_PROTOCOL_VERSION } from "./workspace/git-protocol";
import { GitRepositoryStageRegistry } from "./workspace/git-repository-stage";
import { GitWorkspaceRuntime } from "./workspace/git-workspace-runtime";
import { TrustedGitExecutor } from "./workspace/trusted-git-executor";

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
  while (roots.length) {
    await rm(roots.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("Agent Host Git workspace RPC", () => {
  it("stages paths privately and replays register/create/artifact without public paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-host-git-rpc-"));
    roots.push(root);
    const repository = path.join(root, "repository");
    const workspaceRoot = path.join(root, "workspaces");
    await exec(gitPath, ["init", "-b", "main", repository], { cwd: root });
    await exec(gitPath, ["config", "user.name", "Ari Test"], { cwd: repository });
    await exec(gitPath, ["config", "user.email", "ari@example.invalid"], {
      cwd: repository,
    });
    await writeFile(path.join(repository, "README.md"), "initial\n");
    await exec(gitPath, ["add", "README.md"], { cwd: repository });
    await exec(gitPath, ["commit", "-m", "initial"], { cwd: repository });
    await mkdir(workspaceRoot, { recursive: true });

    const databasePath = path.join(root, "host.sqlite");
    let database = new AgentHostDatabase(databasePath);
    const executor = await TrustedGitExecutor.create({
      executablePath: gitPath,
      expectedSha256: gitHash,
    });
    const staging = new GitRepositoryStageRegistry();
    const runtime = new GitWorkspaceRuntime(
      database,
      executor,
      workspaceRoot,
      staging,
      () => ({
        hostId: "host-git-one",
        hostCreationTime: "2026-07-25T03:00:00.000Z",
        schedulerLeaseName: "scheduler",
        schedulerEpoch: 1,
      }),
      () => Date.parse("2026-07-25T03:00:00.000Z"),
    );
    const token = "t".repeat(48);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-git-one",
      port: 0,
      gitWorkspaceRuntime: runtime,
    });
    await server.start();
    const client = new AgentHostClient({
      baseUrl: server.url,
      token,
      timeoutMs: 30_000,
    });
    let originalClosed = false;
    let restartedServer: AgentHostServer | undefined;
    const registration = {
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      repositoryId: "repository-one",
      repositoryRevision: 1,
      projectId: "project-one",
      workspaceBindingId: "binding-one",
      workspaceBindingRevision: 1,
      expectedDefaultBranch: "main",
      idempotencyKey: "register-repository-one",
    };
    try {
      await client.stageGitRepository({ registration, repositoryPath: repository });
      const registered = await client.registerGitRepository(registration);
      expect(JSON.stringify(registered)).not.toContain(repository);

      const baseSha = (
        await exec(gitPath, ["rev-parse", "HEAD"], { cwd: repository })
      ).stdout.trim();
      expect(registered.baseSha).toBe(baseSha);
      const create = {
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        attemptId: "attempt-one",
        runId: "run-one",
        taskId: "task-one",
        projectId: "project-one",
        repositoryId: "repository-one",
        repositoryRevision: 1,
        baseSha,
        baseDriftPolicy: "stop" as const,
        idempotencyKey: "create-worktree-one",
      };
      await client.stageGitRepository({ registration, repositoryPath: repository });
      const created = await client.createGitWorktree(create);
      expect(created.attempt.state).toBe("ready");
      expect(created.attempt.stateVersion).toBe(2);
      expect(JSON.stringify(created)).not.toContain(root);

      await client.stageGitRepository({ registration, repositoryPath: repository });
      expect((await client.createGitWorktree(create)).replayed).toBe(true);

      const worktreePath = path.join(
        workspaceRoot,
        "projects",
        "project-one",
        "worktrees",
        "attempts",
        "attempt-one",
      );
      const edit = {
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        attemptId: "attempt-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        files: [
          { path: "README.md", content: "implemented\n" },
          { path: "src/result.txt", content: "result\n" },
        ],
      };
      const editStage = await client.stageGitEdit(edit);
      expect(JSON.stringify(editStage)).not.toContain("implemented");
      await client.stageGitRepository({ registration, repositoryPath: repository });
      const materialize = {
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        attemptId: "attempt-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        expectedStateVersion: created.attempt.stateVersion,
        editHash: editStage.editHash,
        fileCount: editStage.fileCount,
        totalByteCount: editStage.totalByteCount,
        idempotencyKey: "materialize-worktree-one",
      };
      const materialized =
        await client.materializeGitWorktree(materialize);
      expect(materialized).toMatchObject({
        replayed: false,
        attempt: {
          state: "retained",
          stateVersion: 3,
          dirty: false,
        },
      });
      expect(materialized.files.map((file) => file.path)).toEqual([
        "README.md",
        "src/result.txt",
      ]);
      expect(JSON.stringify(materialized)).not.toContain(root);
      expect(JSON.stringify(materialized)).not.toContain("implemented");
      expect(
        await readFile(path.join(worktreePath, "README.md"), "utf8"),
      ).toBe("implemented\n");

      await client.stageGitRepository({ registration, repositoryPath: repository });
      const diff = await client.getGitWorktreeDiff({
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        attemptId: "attempt-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        expectedStateVersion: materialized.attempt.stateVersion,
        baseSha: materialized.attempt.baseSha,
        headSha: materialized.attempt.headSha,
      });
      expect(diff).toMatchObject({
        attemptId: "attempt-one",
        fileCount: 2,
        additions: 2,
        deletions: 1,
        truncated: false,
        files: [
          { relativePath: "README.md", additions: 1, deletions: 1 },
          { relativePath: "src/result.txt", additions: 1, deletions: 0 },
        ],
      });
      expect(JSON.stringify(diff)).not.toContain(root);
      expect(JSON.stringify(diff)).not.toContain("implemented");

      await client.stageGitEdit(edit);
      await client.stageGitRepository({ registration, repositoryPath: repository });
      expect(
        await client.materializeGitWorktree(materialize),
      ).toEqual({ ...materialized, replayed: true });

      await writeFile(path.join(worktreePath, "report.json"), "{\"ok\":true}\n");
      const artifactRequest = {
        protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
        artifactId: "artifact-one",
        projectId: "project-one",
        runId: "run-one",
        taskId: "task-one",
        attemptId: "attempt-one",
        kind: "test-report" as const,
        relativePath: "report.json",
        mediaType: "application/json",
        idempotencyKey: "capture-artifact-one",
      };
      await client.stageGitRepository({ registration, repositoryPath: repository });
      const artifact = await client.captureGitArtifact(artifactRequest);
      expect(artifact.artifact.byteCount).toBe(12);
      expect(JSON.stringify(artifact)).not.toContain(root);

      await server.close();
      originalClosed = true;
      database.close();
      database = new AgentHostDatabase(databasePath);
      const restartedRuntime = new GitWorkspaceRuntime(
        database,
        executor,
        workspaceRoot,
        new GitRepositoryStageRegistry(),
        () => ({
          hostId: "host-git-one",
          hostCreationTime: "2026-07-25T03:00:00.000Z",
          schedulerLeaseName: "scheduler",
          schedulerEpoch: 1,
        }),
        () => Date.parse("2026-07-25T03:00:00.000Z"),
      );
      restartedServer = new AgentHostServer({
        database,
        token,
        hostId: "host-git-one",
        port: 0,
        gitWorkspaceRuntime: restartedRuntime,
      });
      await restartedServer.start();
      const restartedClient = new AgentHostClient({
        baseUrl: restartedServer.url,
        token,
        timeoutMs: 30_000,
      });
      await restartedClient.stageGitEdit(edit);
      await restartedClient.stageGitRepository({
        registration,
        repositoryPath: repository,
      });
      expect(
        await restartedClient.materializeGitWorktree(materialize),
      ).toEqual({ ...materialized, replayed: true });
      await restartedClient.stageGitRepository({
        registration,
        repositoryPath: repository,
      });
      expect(
        await restartedClient.getGitWorktreeDiff({
          protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
          attemptId: "attempt-one",
          projectId: "project-one",
          runId: "run-one",
          taskId: "task-one",
          expectedStateVersion: materialized.attempt.stateVersion,
          baseSha: materialized.attempt.baseSha,
          headSha: materialized.attempt.headSha,
        }),
      ).toEqual(diff);
    } finally {
      if (restartedServer) await restartedServer.close();
      if (!originalClosed) await server.close();
      database.close();
    }
  }, 60_000);
});

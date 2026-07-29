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

import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { AgentHostDatabase } from "@/agent-host/database";
import type {
  RuntimeSessionRecordDto,
  RuntimeSessionStartParams,
} from "@/agent-host/protocol";
import type {
  RuntimeStageMetadata,
  RuntimeStageReceipt,
} from "@/agent-host/runtime/stage-coordinator";
import { AgentHostServer } from "@/agent-host/server";
import { GitRepositoryStageRegistry } from "@/agent-host/workspace/git-repository-stage";
import { GitWorkspaceRuntime } from "@/agent-host/workspace/git-workspace-runtime";
import { TrustedGitExecutor } from "@/agent-host/workspace/trusted-git-executor";
import {
  LocalWorkspaceBackend,
  type ManagedRuntimeWorkspaceClaim,
} from "@/server/workspaces/backend";
import { AriJsonStore } from "@/server/store";

import { AgentHostClient } from "./client";
import {
  HostOwnedWorkRuntimeExecutor,
  type WorkRuntimeExecutionInput,
  type WorkRuntimeHost,
} from "./work-runtime-executor";
import {
  HostOwnedWorkRuntimeWorktreeProvisioner,
} from "./work-runtime-worktree";

const HASH = "a".repeat(64);
const TIMESTAMP = "2026-07-22T00:00:00.000Z";
const exec = promisify(execFile);
const temporaryRoots: string[] = [];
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
  while (temporaryRoots.length) {
    await rm(temporaryRoots.pop()!, {
      recursive: true,
      force: true,
    });
  }
});

describe("HostOwnedWorkRuntimeExecutor", () => {
  it("stages the prompt privately, grants live search and settles measured output", async () => {
    const host = new FakeWorkRuntimeHost();
    const executor = new HostOwnedWorkRuntimeExecutor({
      host,
      workspaceResolver: {
        async resolveManagedRuntimeWorkspace() {
          return {
            takeCanonicalRoot: () => "C:\\Ari\\managed-workspace",
          } as unknown as ManagedRuntimeWorkspaceClaim;
        },
      },
      pollIntervalMs: 1,
      delay: async () => undefined,
    });
    const input = executionInput();

    const response = await executor.execute(input);

    expect(response).toMatchObject({
      provider: "runtime:user:codex",
      model: "gpt-5.6-terra",
      text: "Verified research result.",
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      usageSource: "cli_reported",
      costSource: "unavailable",
      runtimeSession: { generation: 1, state: "completed" },
      evidence: [{
        kind: "web-search",
        status: "completed",
        sources: [{ url: "https://example.com/release", domain: "example.com" }],
      }],
    });
    expect(host.start?.toolGrant).toEqual(["web-search"]);
    expect(host.start).not.toHaveProperty("prompt");
    expect(host.stagePromptReference && [...host.stagePromptReference].every((byte) => byte === 0)).toBe(true);
    expect(JSON.stringify(host.start)).not.toContain("private research prompt");
  });

  it("fails closed on an output integrity gap", async () => {
    const host = new FakeWorkRuntimeHost();
    host.outputGap = true;
    const executor = new HostOwnedWorkRuntimeExecutor({
      host,
      workspaceResolver: {
        async resolveManagedRuntimeWorkspace() {
          return {
            takeCanonicalRoot: () => "C:\\Ari\\managed-workspace",
          } as unknown as ManagedRuntimeWorkspaceClaim;
        },
      },
      delay: async () => undefined,
    });

    await expect(executor.execute(executionInput())).rejects.toMatchObject({
      code: "runtime_output_integrity",
    });
  });

  it("binds an exact durable Coder Attempt to its private Host worktree", async () => {
    const host = new FakeWorkRuntimeHost();
    host.finalText = JSON.stringify({
      summary: "Implemented the bounded change.",
      files: [{ path: "src/result.txt", content: "result\n" }],
      verification: ["Host artifact capture required."],
    });
    let managedRootRequested = false;
    const provision = vi.fn().mockResolvedValue({
      workspace: {
        takeCanonicalRoot: () =>
          "C:\\Ari\\managed\\worktrees\\attempts\\attempt-one",
      },
      repositoryId: "repository:one",
      repositoryRevision: 2,
      branchName: "ari/project/run/task/attempt",
      relativeStorageRef: "attempts/attempt-one",
      baseSha: "b".repeat(40),
      headSha: "b".repeat(40),
      stateVersion: 2,
    });
    const materialize = vi.fn().mockResolvedValue({
      attempt: {
        attemptId: "attempt-one",
        branchName: "ari/project/run/task/attempt",
        baseSha: "b".repeat(40),
      },
      commitSha: "c".repeat(40),
      artifacts: [{
        artifactId: "artifact:one",
        relativePath: "src/result.txt",
        contentSha256: "d".repeat(64),
        byteCount: 7,
        mediaType: "text/plain; charset=utf-8",
      }],
    });
    const executor = new HostOwnedWorkRuntimeExecutor({
      host,
      workspaceResolver: {
        async resolveManagedRuntimeWorkspace() {
          managedRootRequested = true;
          throw new Error("managed root must not be used");
        },
      },
      worktreeProvisioner: {
        provision,
        materialize,
      } as unknown as HostOwnedWorkRuntimeWorktreeProvisioner,
      pollIntervalMs: 1,
      delay: async () => undefined,
    });
    const input = executionInput();
    input.taskId = "task-one";
    input.attemptId = "attempt-one";
    input.request.role = "coder";
    input.request.toolAllowlist = [];
    input.selection.agentDefinitionId = "agent:user:coder:v1";
    input.selection.toolGrant = [];
    input.selection.worktree = {
      sourceWorkspaceBindingId: "workspace:source",
      sourceWorkspaceBindingRevision: 2,
      sourceRepositoryRelativePath: "",
    };

    const response = await executor.execute(input);

    expect(managedRootRequested).toBe(false);
    expect(provision).toHaveBeenCalledWith({
      projectId: "project:test",
      runId: "run:test",
      taskId: "task-one",
      attemptId: "attempt-one",
      selection: {
        sourceWorkspaceBindingId: "workspace:source",
        sourceWorkspaceBindingRevision: 2,
        sourceRepositoryRelativePath: "",
        runtimeWorkspaceBindingId: "workspace:managed:test",
        runtimeWorkspaceBindingRevision: 1,
      },
    });
    expect(host.start?.attemptId).toBe("attempt-one");
    expect(host.start?.effectiveSandbox).toBe("read-only");
    expect(materialize).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: "attempt-one",
        taskId: "task-one",
      }),
      expect.objectContaining({
        stateVersion: 2,
      }),
      [{ path: "src/result.txt", content: "result\n" }],
    );
    expect(response.text).toContain("Host commit");
    expect(response.text).not.toContain("result\n");
    expect(response.worktreeResult).toEqual({
      attemptId: "attempt-one",
      branchName: "ari/project/run/task/attempt",
      baseSha: "b".repeat(40),
      commitSha: "c".repeat(40),
      artifacts: [{
        artifactId: "artifact:one",
        path: "src/result.txt",
        contentSha256: "d".repeat(64),
        byteCount: 7,
        mediaType: "text/plain; charset=utf-8",
      }],
    });
    expect(
      Buffer.from(host.stagePromptReference ?? []).toString("utf8"),
    ).not.toContain("result\n");
  });

  it("fails closed instead of writing malformed Coder output", async () => {
    const host = new FakeWorkRuntimeHost();
    host.finalText = "not-json";
    const materialize = vi.fn();
    const executor = new HostOwnedWorkRuntimeExecutor({
      host,
      workspaceResolver: {
        async resolveManagedRuntimeWorkspace() {
          throw new Error("managed root must not be used");
        },
      },
      worktreeProvisioner: {
        provision: vi.fn().mockResolvedValue({
          workspace: {
            takeCanonicalRoot: () => "C:\\Ari\\attempt-one",
          },
          repositoryId: "repository:one",
          repositoryRevision: 1,
          branchName: "ari/project/run/task/attempt",
          relativeStorageRef: "attempts/attempt-one",
          baseSha: "b".repeat(40),
          headSha: "b".repeat(40),
          stateVersion: 2,
        }),
        materialize,
      } as unknown as HostOwnedWorkRuntimeWorktreeProvisioner,
      pollIntervalMs: 1,
      delay: async () => undefined,
    });
    const input = executionInput();
    input.taskId = "task-one";
    input.attemptId = "attempt-one";
    input.request.role = "coder";
    input.request.toolAllowlist = [];
    input.selection.toolGrant = [];
    input.selection.worktree = {
      sourceWorkspaceBindingId: "workspace:source",
      sourceWorkspaceBindingRevision: 1,
      sourceRepositoryRelativePath: "",
    };

    await expect(executor.execute(input)).rejects.toMatchObject({
      code: "runtime_coder_output_invalid",
    });
    expect(materialize).not.toHaveBeenCalled();
  });

  it("commits a Coder proposal through the real Host Git boundary and exposes the managed artifact", async () => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "ari-coder-worktree-integration-"),
    );
    temporaryRoots.push(root);
    const sourceRepository = path.join(root, "source");
    const workspaceRoot = path.join(root, "workspaces");
    await exec(gitPath, ["init", "-b", "main", sourceRepository]);
    await writeFile(
      path.join(sourceRepository, "README.md"),
      "source\n",
      "utf8",
    );
    await exec(gitPath, ["add", "README.md"], {
      cwd: sourceRepository,
    });
    await exec(
      gitPath,
      [
        "-c",
        "user.name=Ari Integration",
        "-c",
        "user.email=ari@example.invalid",
        "commit",
        "-m",
        "initial",
      ],
      { cwd: sourceRepository },
    );

    const store = new AriJsonStore({
      dataDir: path.join(root, "data"),
      defaultProjectName: "Coder integration",
    });
    await store.initialize();
    const project = (await store.listProjects())[0]!;
    const workspaceBackend = new LocalWorkspaceBackend(store, {
      workspaceRoot,
    });
    const managed = await workspaceBackend.bindProject({
      projectId: project.id,
      kind: "managed",
    });
    const source = await workspaceBackend.bindProject({
      projectId: project.id,
      kind: "linked-folder",
      linkedRoot: sourceRepository,
    });

    const database = new AgentHostDatabase(
      path.join(root, "agent-host.sqlite"),
    );
    const gitExecutor = await TrustedGitExecutor.create({
      executablePath: gitPath,
      expectedSha256: gitHash,
    });
    const gitRuntime = new GitWorkspaceRuntime(
      database,
      gitExecutor,
      workspaceRoot,
      new GitRepositoryStageRegistry(),
      () => ({
        hostId: "host-coder-integration",
        hostCreationTime: TIMESTAMP,
        schedulerLeaseName: "scheduler",
        schedulerEpoch: 1,
      }),
    );
    const token = "i".repeat(48);
    const server = new AgentHostServer({
      database,
      token,
      hostId: "host-coder-integration",
      port: 0,
      gitWorkspaceRuntime: gitRuntime,
    });
    await server.start();
    try {
      const client = new AgentHostClient({
        baseUrl: server.url,
        token,
        timeoutMs: 30_000,
      });
      const runtimeHost = new FakeWorkRuntimeHost();
      runtimeHost.finalText = JSON.stringify({
        summary: "Implemented the requested report.",
        files: [
          {
            path: "docs/research-report.md",
            content: "# Verified report\n\nHost-owned artifact.\n",
          },
        ],
        verification: ["The Host must commit and capture this file."],
      });
      const executor = new HostOwnedWorkRuntimeExecutor({
        host: runtimeHost,
        workspaceResolver: workspaceBackend,
        worktreeProvisioner:
          new HostOwnedWorkRuntimeWorktreeProvisioner(
            client,
            workspaceBackend,
          ),
        pollIntervalMs: 1,
        delay: async () => undefined,
      });
      const input = executionInput();
      input.projectId = project.id;
      input.threadId = "thread-integration";
      input.runId = "run-integration";
      input.taskId = "task-integration";
      input.attemptId = "attempt-integration";
      input.request.role = "coder";
      input.request.toolAllowlist = [];
      input.selection.agentDefinitionId = "agent-coder-integration";
      input.selection.toolGrant = [];
      input.selection.workspaceBindingId = managed.id;
      input.selection.workspaceBindingRevision = managed.revision;
      input.selection.worktree = {
        sourceWorkspaceBindingId: source.id,
        sourceWorkspaceBindingRevision: source.revision,
        sourceRepositoryRelativePath: "",
      };

      const response = await executor.execute(input);

      expect(response.worktreeResult).toMatchObject({
        attemptId: "attempt-integration",
        artifacts: [{
          path: "docs/research-report.md",
          mediaType: "text/markdown; charset=utf-8",
        }],
      });
      expect(response.text).toContain(
        "Host materialization receipt (produced after the read-only model Runtime exited):",
      );
      expect(response.text).toContain(
        "Model-provided pre-materialization verification notes",
      );
      expect(JSON.stringify(response)).not.toContain(sourceRepository);
      expect(JSON.stringify(response)).not.toContain("Host-owned artifact.");
      const artifactPath =
        "worktrees/attempts/attempt-integration/docs/research-report.md";
      expect(
        (await workspaceBackend.textContent(managed.id, artifactPath)).content,
      ).toBe("# Verified report\n\nHost-owned artifact.\n");
      const worktreePath = path.join(
        workspaceRoot,
        "projects",
        project.id,
        "worktrees",
        "attempts",
        "attempt-integration",
      );
      expect(
        (
          await exec(gitPath, ["status", "--porcelain"], {
            cwd: worktreePath,
          })
        ).stdout,
      ).toBe("");
      expect(
        (
          await exec(
            gitPath,
            ["show", "-s", "--format=%B", "HEAD"],
            { cwd: worktreePath },
          )
        ).stdout,
      ).toContain("Ari-Attempt: attempt-integration");
    } finally {
      await server.close();
      database.close();
    }
  });
});

class FakeWorkRuntimeHost implements WorkRuntimeHost {
  start?: RuntimeSessionStartParams;
  stagePromptReference?: Uint8Array;
  outputGap = false;
  finalText = "Verified research result.";

  async stageRuntimeSession(metadata: RuntimeStageMetadata, promptBytes: Uint8Array) {
    this.stagePromptReference = promptBytes;
    const receipt: RuntimeStageReceipt = {
      schemaVersion: 2,
      sessionId: metadata.start.sessionId,
      responseId: metadata.responseId,
      generation: 1,
      agentDefinitionId: metadata.agentDefinitionId,
      agentDefinitionRevision: metadata.agentDefinitionRevision,
      workspaceBindingId: metadata.start.workspaceBindingId,
      workspaceBindingRevision: metadata.workspaceBindingRevision,
      metadataHash: HASH,
      promptHash: metadata.start.promptHash,
      promptByteCount: metadata.start.promptByteCount,
      canonicalWorkspaceHash: HASH,
      canonicalWorkspaceByteCount: 24,
      expiresAtMs: Date.now() + 60_000,
    };
    return { receipt, replayed: false };
  }

  async startRuntimeSession(params: RuntimeSessionStartParams) {
    this.start = structuredClone(params);
    return { session: runtimeSession(params, "running"), replayed: false };
  }

  async getRuntimeSession() {
    if (!this.start) throw new Error("not started");
    return {
      session: runtimeSession(
        this.start,
        "completed",
        this.finalText,
      ),
    };
  }

  async readRuntimeOutput() {
    const payload = JSON.stringify({
      state: "completed",
      sources: [
        { url: "https://example.com/release?query=private", domain: "ignored.example" },
        { url: "http://localhost/private", domain: "localhost" },
      ],
    });
    return {
      sessionId: this.start!.sessionId,
      generation: 1,
      frames: [{
        sessionId: this.start!.sessionId,
        generation: 1,
        sequence: 1,
        kind: "web-search" as const,
        byteLength: Buffer.byteLength(payload, "utf8"),
        sha256: HASH,
        payload,
      }],
      cursor: { sessionId: this.start!.sessionId, generation: 1, sequence: 1 },
      nextSequence: 2,
      hasMore: false,
      tornTail: false,
      ...(this.outputGap
        ? { gap: { reason: "sequence-gap" as const, byteOffset: 0 } }
        : {}),
    };
  }

  async cancelRuntimeSession() {
    if (!this.start) throw new Error("not started");
    return {
      session: runtimeSession(this.start, "cancelled"),
      cancellationRequested: true,
    };
  }
}

function runtimeSession(
  start: RuntimeSessionStartParams,
  state: "running" | "completed" | "cancelled",
  finalText = "Verified research result.",
): RuntimeSessionRecordDto {
  const { toolGrant: _toolGrant, ...base } = start;
  return {
    ...base,
    generation: 1,
    state,
    version: state === "running" ? 2 : 3,
    ...(state === "running" ? { processId: 42 } : { exitCode: state === "completed" ? 0 : 1 }),
    lastOutputSequence: state === "running" ? 0 : 1,
    outputCheckpoint: state === "running" ? { sequence: 0 } : { sequence: 1, hash: HASH },
    ...(state === "completed"
      ? {
          sanitizedFinalResponse: { text: finalText, finishReason: "stop" as const },
          sanitizedReportedUsage: {
            source: "cli_reported" as const,
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 150,
          },
          completedAt: TIMESTAMP,
        }
      : {}),
    ...(state === "cancelled" ? { cancelledAt: TIMESTAMP } : {}),
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    startedAt: TIMESTAMP,
  };
}

function executionInput(): WorkRuntimeExecutionInput {
  return {
    projectId: "project:test",
    threadId: "thread:test",
    runId: "run:test",
    taskId: "task:test",
    request: {
      messages: [{ role: "user", content: "private research prompt" }],
      role: "researcher",
      mode: "work",
      sensitivity: "public",
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
      toolAllowlist: ["web-search"],
    },
    selection: {
      runtimeKind: "codex-cli",
      runtimeProfileId: "runtime:user:codex",
      runtimeProfileRevision: 2,
      modelProfileId: "model:user:terra",
      modelProfileRevision: 3,
      workspaceBindingId: "workspace:managed:test",
      workspaceBindingRevision: 1,
      permissionPolicyId: "policy:default:ask",
      permissionPolicyHash: HASH,
      agentDefinitionId: "agent:user:research:v1",
      agentDefinitionRevision: 4,
      providerId: "runtime:user:codex",
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
      toolGrant: ["web-search"],
    },
  };
}

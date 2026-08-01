import { createHash } from "node:crypto";
import path from "node:path";

import { AgentHostDatabase } from "../database";
import { AgentHostError } from "../errors";
import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  artifactCaptureParamsSchema,
  artifactCaptureResultSchema,
  repositoryRegisterParamsSchema,
  repositoryRegisterResultSchema,
  worktreeCreateParamsSchema,
  worktreeCreateResultSchema,
  worktreeDiffParamsSchema,
  worktreeDiffResultSchema,
  worktreeGetParamsSchema,
  worktreeGetResultSchema,
  worktreeMaterializeParamsSchema,
  worktreeMaterializeResultSchema,
  type ArtifactCaptureResult,
  type RepositoryRegisterResult,
  type WorktreeCreateResult,
  type WorktreeDiffResult,
  type WorktreeGetResult,
  type WorktreeMaterializeResult,
} from "./git-protocol";
import {
  GitEditStageRegistry,
  zeroStagedGitTextFiles,
} from "./git-edit-stage";
import { GitArtifactStore } from "./git-artifact-store";
import { GitRepositoryStageRegistry } from "./git-repository-stage";
import {
  GitWorktreeManager,
  managedWorktreeBranchName,
} from "./git-worktree-manager";
import { TrustedGitExecutor } from "./trusted-git-executor";

export interface GitRuntimeFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
}

export class GitWorkspaceRuntime {
  readonly #journal;
  readonly #artifactStore: GitArtifactStore;
  readonly #managers = new Map<string, Promise<GitWorktreeManager>>();

  constructor(
    database: AgentHostDatabase,
    private readonly executor: TrustedGitExecutor,
    private readonly workspaceRoot: string,
    readonly staging: GitRepositoryStageRegistry,
    private readonly fence: () => GitRuntimeFence | undefined,
    private readonly now: () => number = Date.now,
    readonly editStaging = new GitEditStageRegistry(),
  ) {
    if (
      database.schemaVersion < 7 ||
      !path.isAbsolute(workspaceRoot)
    ) {
      throw runtimeError("git_runtime_configuration_invalid", 500);
    }
    this.#journal = database.gitWorkspaceJournalV7();
    this.#artifactStore = new GitArtifactStore(
      path.join(path.dirname(database.filePath), "git-artifacts"),
    );
  }

  async registerRepository(params: unknown): Promise<RepositoryRegisterResult> {
    const input = repositoryRegisterParamsSchema.parse(params);
    const staged = this.staging.take(
      input.repositoryId,
      input.repositoryRevision,
    );
    if (
      JSON.stringify(staged.registration) !== JSON.stringify(input)
    ) {
      throw runtimeError("git_stage_mismatch", 409);
    }
    const manager = await this.manager(input.projectId);
    const attested = await manager.attestRepository({
      repositoryId: input.repositoryId,
      repositoryPath: staged.canonicalPath,
    });
    if (
      input.expectedDefaultBranch &&
      input.expectedDefaultBranch !== attested.receipt.defaultBranch
    ) {
      throw runtimeError("git_default_branch_mismatch", 409);
    }
    const result = this.#journal.registerRepository({
      params: input,
      revision: input.repositoryRevision,
      objectFormat: attested.receipt.objectFormat,
      defaultBranch: attested.receipt.defaultBranch,
      canonicalRepositoryHash: attested.receipt.canonicalHash,
      canonicalRepositoryByteCount: attested.receipt.canonicalByteCount,
      remoteOriginHash: attested.receipt.remoteOriginHash,
      timestamp: this.timestamp(),
    });
    return repositoryRegisterResultSchema.parse({
      repository: result.value,
      baseSha: attested.receipt.baseSha,
      replayed: result.replayed,
    });
  }

  async createWorktree(params: unknown): Promise<WorktreeCreateResult> {
    const input = worktreeCreateParamsSchema.parse(params);
    const scheduler = this.fence();
    if (!scheduler) throw runtimeError("git_scheduler_unavailable", 503);
    const repository = this.#journal.repository(
      input.repositoryId,
      input.repositoryRevision,
    );
    if (!repository) throw runtimeError("git_repository_unavailable", 404);
    const staged = this.staging.take(
      input.repositoryId,
      input.repositoryRevision,
    );
    const manager = await this.manager(input.projectId);
    const attested = await manager.attestRepository({
      repositoryId: input.repositoryId,
      repositoryPath: staged.canonicalPath,
    });
    if (
      attested.receipt.canonicalHash !==
        repository.canonicalRepositoryHash ||
      attested.receipt.canonicalByteCount !==
        repository.canonicalRepositoryByteCount
    ) {
      throw runtimeError("git_repository_identity_changed", 409);
    }
    const branchName = managedWorktreeBranchName(input);
    const reserved = this.#journal.createAttempt({
      params: input,
      branchName,
      ownerHostId: scheduler.hostId,
      ownerHostCreationTime: scheduler.hostCreationTime,
      schedulerLeaseName: scheduler.schedulerLeaseName,
      schedulerEpoch: scheduler.schedulerEpoch,
      timestamp: this.timestamp(),
    });
    if (reserved.value.state !== "provisioning") {
      return worktreeCreateResultSchema.parse({
        attempt: reserved.value,
        replayed: true,
        replanRequired: reserved.value.failureCode === "base_drift_replan",
      });
    }
    const created = await manager.createWorktree({
      repository: attested.claim,
      attemptId: input.attemptId,
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      expectedBaseSha: input.baseSha,
      baseDriftPolicy: input.baseDriftPolicy,
    });
    const timestamp = this.timestamp();
    const settled = this.#journal.transitionAttempt({
      attemptId: input.attemptId,
      expectedStateVersion: 1,
      nextState: created.replanRequired ? "failed" : "ready",
      headSha: created.replanRequired
        ? input.baseSha
        : created.record.headSha,
      dirty: false,
      idempotencyKey: `${input.idempotencyKey}:settle`,
      timestamp,
      ...(created.replanRequired
        ? { failureCode: "base_drift_replan", terminalAt: timestamp }
        : {}),
    });
    return worktreeCreateResultSchema.parse({
      attempt: settled.value,
      replayed: reserved.replayed && settled.replayed,
      replanRequired: created.replanRequired,
      ...(created.currentBaseSha
        ? { currentBaseSha: created.currentBaseSha }
        : {}),
    });
  }

  getWorktree(params: unknown): WorktreeGetResult {
    const input = worktreeGetParamsSchema.parse(params);
    const attempt = this.#journal.attempt(input.attemptId);
    if (!attempt) throw runtimeError("git_worktree_not_found", 404);
    return worktreeGetResultSchema.parse({ attempt });
  }

  async diffWorktree(params: unknown): Promise<WorktreeDiffResult> {
    const input = worktreeDiffParamsSchema.parse(params);
    const attempt = this.#journal.attempt(input.attemptId);
    if (
      !attempt ||
      attempt.projectId !== input.projectId ||
      attempt.runId !== input.runId ||
      attempt.taskId !== input.taskId ||
      attempt.stateVersion !== input.expectedStateVersion ||
      attempt.baseSha !== input.baseSha ||
      attempt.headSha !== input.headSha ||
      !["ready", "retained"].includes(attempt.state)
    ) {
      throw runtimeError("git_diff_provenance_invalid", 409);
    }
    const repositoryRecord = this.#journal.repository(
      attempt.repositoryId,
      attempt.repositoryRevision,
    );
    if (
      !repositoryRecord ||
      repositoryRecord.projectId !== input.projectId ||
      repositoryRecord.state !== "ready"
    ) {
      throw runtimeError("git_diff_repository_unavailable", 409);
    }
    const staged = this.staging.take(
      attempt.repositoryId,
      attempt.repositoryRevision,
    );
    if (
      staged.registration.projectId !== input.projectId ||
      staged.registration.workspaceBindingId !==
        repositoryRecord.workspaceBindingId ||
      staged.registration.workspaceBindingRevision !==
        repositoryRecord.workspaceBindingRevision
    ) {
      throw runtimeError("git_diff_stage_mismatch", 409);
    }
    const manager = await this.manager(input.projectId);
    const repository = await manager.attestRepository({
      repositoryId: attempt.repositoryId,
      repositoryPath: staged.canonicalPath,
    });
    if (
      repository.receipt.canonicalHash !==
        repositoryRecord.canonicalRepositoryHash ||
      repository.receipt.canonicalByteCount !==
        repositoryRecord.canonicalRepositoryByteCount
    ) {
      throw runtimeError("git_repository_identity_changed", 409);
    }
    const worktree = await manager.claimExisting(
      repository.claim,
      attempt,
    );
    return worktreeDiffResultSchema.parse({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      ...(await manager.diffSummary({
        worktree,
        attemptId: input.attemptId,
        baseSha: input.baseSha,
        headSha: input.headSha,
      })),
    });
  }

  async materializeWorktree(
    params: unknown,
  ): Promise<WorktreeMaterializeResult> {
    const input = worktreeMaterializeParamsSchema.parse(params);
    const attempt = this.#journal.attempt(input.attemptId);
    if (
      !attempt ||
      attempt.projectId !== input.projectId ||
      attempt.runId !== input.runId ||
      attempt.taskId !== input.taskId ||
      (attempt.state !== "ready" &&
        attempt.state !== "retained")
    ) {
      throw runtimeError("git_edit_provenance_invalid", 409);
    }
    const stagedEdits = this.editStaging.take(input);
    try {
      const stagedRepository = this.staging.take(
        attempt.repositoryId,
        attempt.repositoryRevision,
      );
      const manager = await this.manager(input.projectId);
      const repository = await manager.attestRepository({
        repositoryId: attempt.repositoryId,
        repositoryPath: stagedRepository.canonicalPath,
      });
      const worktree = await manager.claimExisting(
        repository.claim,
        attempt,
      );
      const materialized = await manager.materializeTextFiles({
        worktree,
        attemptId: input.attemptId,
        files: stagedEdits.files,
      });
      const transitioned = this.#journal.transitionAttempt({
        attemptId: input.attemptId,
        expectedStateVersion: input.expectedStateVersion,
        nextState: "retained",
        headSha: materialized.commitSha,
        dirty: false,
        idempotencyKey: input.idempotencyKey,
        timestamp: this.timestamp(),
      });
      const artifacts = materialized.files.map((file) => {
        const artifactHash = createHash("sha256")
          .update(input.attemptId, "utf8")
          .update("\0", "utf8")
          .update(file.path, "utf8")
          .digest("hex");
        const artifact = this.#artifactStore.capture({
          artifactId: `artifact:${artifactHash}`,
          projectId: input.projectId,
          runId: input.runId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          kind: "file",
          relativePath: file.path,
          mediaType: textMediaType(file.path),
          worktree,
          timestamp: this.timestamp(),
        });
        if (
          artifact.contentSha256 !== file.contentSha256 ||
          artifact.byteCount !== file.byteCount
        ) {
          throw runtimeError("git_edit_artifact_mismatch", 500);
        }
        return this.#journal.recordArtifact({
          artifact,
          idempotencyKey: `artifact-record:${artifactHash}`,
        });
      });
      return worktreeMaterializeResultSchema.parse({
        attempt: transitioned.value,
        files: materialized.files,
        artifacts: artifacts.map((item) => item.value),
        commitSha: materialized.commitSha,
        replayed:
          materialized.replayed ||
          transitioned.replayed ||
          artifacts.some((item) => item.replayed),
      });
    } finally {
      zeroStagedGitTextFiles(stagedEdits.files);
    }
  }

  async captureArtifact(params: unknown): Promise<ArtifactCaptureResult> {
    const input = artifactCaptureParamsSchema.parse(params);
    const attempt = this.#journal.attempt(input.attemptId);
    if (
      !attempt ||
      attempt.projectId !== input.projectId ||
      attempt.runId !== input.runId ||
      attempt.taskId !== input.taskId
    ) {
      throw runtimeError("git_artifact_provenance_invalid", 409);
    }
    const staged = this.staging.take(
      attempt.repositoryId,
      attempt.repositoryRevision,
    );
    const manager = await this.manager(input.projectId);
    const repository = await manager.attestRepository({
      repositoryId: attempt.repositoryId,
      repositoryPath: staged.canonicalPath,
    });
    const worktree = await manager.claimExisting(
      repository.claim,
      attempt,
    );
    const artifact = this.#artifactStore.capture({
      artifactId: input.artifactId,
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      attemptId: input.attemptId,
      kind: input.kind,
      relativePath: input.relativePath,
      mediaType: input.mediaType,
      worktree,
      timestamp: this.timestamp(),
    });
    const recorded = this.#journal.recordArtifact({
      artifact,
      idempotencyKey: input.idempotencyKey,
    });
    return artifactCaptureResultSchema.parse({
      artifact: recorded.value,
      replayed: recorded.replayed,
    });
  }

  private manager(projectId: string): Promise<GitWorktreeManager> {
    let manager = this.#managers.get(projectId);
    if (!manager) {
      manager = GitWorktreeManager.create({
        executor: this.executor,
        managedRoot: path.join(
          this.workspaceRoot,
          "projects",
          projectId,
          "worktrees",
        ),
      });
      this.#managers.set(projectId, manager);
    }
    return manager;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

function runtimeError(code: string, status: number): AgentHostError {
  return new AgentHostError(
    code,
    "The Host-owned Git workspace operation could not be completed.",
    status,
  );
}

function textMediaType(relativePath: string): string {
  const extension = path.extname(relativePath).toLowerCase();
  if (extension === ".json") return "application/json";
  if (extension === ".md" || extension === ".markdown") {
    return "text/markdown; charset=utf-8";
  }
  if (extension === ".html" || extension === ".htm") {
    return "text/html; charset=utf-8";
  }
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    return "text/javascript; charset=utf-8";
  }
  if (extension === ".ts" || extension === ".tsx") {
    return "text/typescript; charset=utf-8";
  }
  return "text/plain; charset=utf-8";
}

import { createHash } from "node:crypto";

import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  type RepositoryRegisterParams,
  type RepositoryRegisterResult,
  type WorktreeCreateParams,
  type WorktreeCreateResult,
  type WorktreeMaterializeParams,
  type WorktreeMaterializeResult,
} from "@/agent-host/workspace/git-protocol";
import type {
  GitEditStageParams,
  GitEditStageResult,
} from "@/agent-host/workspace/git-edit-stage";
import type {
  GitRepositoryWorkspaceRequest,
  ManagedRuntimeWorkspaceClaim,
} from "@/server/workspaces/backend";

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export interface WorkRuntimeWorktreeSelection {
  sourceWorkspaceBindingId: string;
  sourceWorkspaceBindingRevision: number;
  sourceRepositoryRelativePath: string;
  runtimeWorkspaceBindingId: string;
  runtimeWorkspaceBindingRevision: number;
}

export interface WorkRuntimeWorktreeInput {
  projectId: string;
  runId: string;
  taskId: string;
  attemptId: string;
  selection: WorkRuntimeWorktreeSelection;
}

export interface WorkRuntimeGitHost {
  stageGitRepository(input: {
    registration: RepositoryRegisterParams;
    repositoryPath: string;
  }): Promise<unknown>;
  registerGitRepository(
    params: RepositoryRegisterParams,
  ): Promise<RepositoryRegisterResult>;
  createGitWorktree(
    params: WorktreeCreateParams,
  ): Promise<WorktreeCreateResult>;
  stageGitEdit(
    params: GitEditStageParams,
  ): Promise<GitEditStageResult>;
  materializeGitWorktree(
    params: WorktreeMaterializeParams,
  ): Promise<WorktreeMaterializeResult>;
}

export interface WorkRuntimeWorktreeResolver {
  resolveGitRepositoryWorkspace(
    input: GitRepositoryWorkspaceRequest,
  ): Promise<ManagedRuntimeWorkspaceClaim>;
}

export interface ProvisionedWorkRuntimeWorktree {
  workspace: ManagedRuntimeWorkspaceClaim;
  repositoryId: string;
  repositoryRevision: number;
  branchName: string;
  relativeStorageRef: string;
  baseSha: string;
  headSha: string;
  stateVersion: number;
}

export interface WorkRuntimeTextFile {
  path: string;
  content: string;
}

/**
 * Provisions one Host-owned Git worktree for an already-reserved durable
 * Coder Attempt. Absolute source/worktree paths cross only private stage
 * boundaries and are consumed immediately; durable and browser-visible
 * records retain only IDs, revisions, SHAs and relative storage references.
 */
export class HostOwnedWorkRuntimeWorktreeProvisioner {
  constructor(
    private readonly host: WorkRuntimeGitHost,
    private readonly workspaceResolver: WorkRuntimeWorktreeResolver,
  ) {}

  async provision(
    input: WorkRuntimeWorktreeInput,
  ): Promise<ProvisionedWorkRuntimeWorktree> {
    validateInput(input);
    const repositoryId = derivedRepositoryId(input);
    const registration = repositoryRegistration(input);

    await this.stageSource(input, registration);
    const registered =
      await this.host.registerGitRepository(registration);

    await this.stageSource(input, registration);
    const created = await this.host.createGitWorktree({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: input.attemptId,
      runId: input.runId,
      taskId: input.taskId,
      projectId: input.projectId,
      repositoryId,
      repositoryRevision: registration.repositoryRevision,
      baseSha: registered.baseSha,
      baseDriftPolicy: "replan",
      idempotencyKey: `worktree-create:${input.attemptId}`,
    });
    if (
      created.replanRequired ||
      created.attempt.state !== "ready"
    ) {
      throw new Error(
        "The Coder worktree requires a new plan because its base changed.",
      );
    }
    const workspace =
      await this.workspaceResolver.resolveGitRepositoryWorkspace({
        workspaceId:
          input.selection.runtimeWorkspaceBindingId,
        revision:
          input.selection.runtimeWorkspaceBindingRevision,
        projectId: input.projectId,
        relativePath: `worktrees/${created.attempt.relativeStorageRef}`,
      });
    return {
      workspace,
      repositoryId,
      repositoryRevision: registration.repositoryRevision,
      branchName: created.attempt.branchName,
      relativeStorageRef: created.attempt.relativeStorageRef,
      baseSha: created.attempt.baseSha,
      headSha: created.attempt.headSha,
      stateVersion: created.attempt.stateVersion,
    };
  }

  async materialize(
    input: WorkRuntimeWorktreeInput,
    provisioned: ProvisionedWorkRuntimeWorktree,
    files: readonly WorkRuntimeTextFile[],
  ): Promise<WorktreeMaterializeResult> {
    validateInput(input);
    if (
      provisioned.repositoryId !== derivedRepositoryId(input) ||
      provisioned.repositoryRevision !==
        input.selection.sourceWorkspaceBindingRevision ||
      provisioned.relativeStorageRef !==
        `attempts/${input.attemptId}` ||
      !Number.isSafeInteger(provisioned.stateVersion) ||
      provisioned.stateVersion < 1
    ) {
      throw new Error(
        "The Coder worktree provenance changed before materialization.",
      );
    }
    const registration = repositoryRegistration(input);
    const edit = await this.host.stageGitEdit({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: input.attemptId,
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      files: files.map((file) => ({
        path: file.path,
        content: file.content,
      })),
    });
    await this.stageSource(input, registration);
    return this.host.materializeGitWorktree({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: input.attemptId,
      projectId: input.projectId,
      runId: input.runId,
      taskId: input.taskId,
      expectedStateVersion: provisioned.stateVersion,
      editHash: edit.editHash,
      fileCount: edit.fileCount,
      totalByteCount: edit.totalByteCount,
      idempotencyKey: `worktree-materialize:${input.attemptId}`,
    });
  }

  private async stageSource(
    input: WorkRuntimeWorktreeInput,
    registration: RepositoryRegisterParams,
  ): Promise<void> {
    const claim =
      await this.workspaceResolver.resolveGitRepositoryWorkspace({
        workspaceId:
          input.selection.sourceWorkspaceBindingId,
        revision:
          input.selection.sourceWorkspaceBindingRevision,
        projectId: input.projectId,
        relativePath:
          input.selection.sourceRepositoryRelativePath,
      });
    let repositoryPath = claim.takeCanonicalRoot();
    try {
      await this.host.stageGitRepository({
        registration,
        repositoryPath,
      });
    } finally {
      repositoryPath = "";
    }
  }
}

export function derivedRepositoryId(
  input: Pick<WorkRuntimeWorktreeInput, "projectId"> & {
    selection: Pick<
      WorkRuntimeWorktreeSelection,
      | "sourceWorkspaceBindingId"
      | "sourceRepositoryRelativePath"
    >;
  },
): string {
  const digest = createHash("sha256")
    .update(input.projectId, "utf8")
    .update("\0", "utf8")
    .update(input.selection.sourceWorkspaceBindingId, "utf8")
    .update("\0", "utf8")
    .update(
      input.selection.sourceRepositoryRelativePath,
      "utf8",
    )
    .digest("hex")
    .slice(0, 48);
  return `repository:${digest}`;
}

function repositoryRegistration(
  input: WorkRuntimeWorktreeInput,
): RepositoryRegisterParams {
  const repositoryId = derivedRepositoryId(input);
  return {
    protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
    repositoryId,
    repositoryRevision:
      input.selection.sourceWorkspaceBindingRevision,
    projectId: input.projectId,
    workspaceBindingId:
      input.selection.sourceWorkspaceBindingId,
    workspaceBindingRevision:
      input.selection.sourceWorkspaceBindingRevision,
    idempotencyKey: `repo-register:${repositoryId}:${input.selection.sourceWorkspaceBindingRevision}`,
  };
}

function validateInput(input: WorkRuntimeWorktreeInput): void {
  const identifiers = [
    input.projectId,
    input.runId,
    input.taskId,
    input.attemptId,
    input.selection.sourceWorkspaceBindingId,
    input.selection.runtimeWorkspaceBindingId,
  ];
  if (
    identifiers.some((value) => !SAFE_IDENTIFIER.test(value)) ||
    !Number.isSafeInteger(
      input.selection.sourceWorkspaceBindingRevision,
    ) ||
    input.selection.sourceWorkspaceBindingRevision < 1 ||
    !Number.isSafeInteger(
      input.selection.runtimeWorkspaceBindingRevision,
    ) ||
    input.selection.runtimeWorkspaceBindingRevision < 1 ||
    typeof input.selection.sourceRepositoryRelativePath !== "string"
  ) {
    throw new TypeError(
      "The Work Runtime worktree input is invalid.",
    );
  }
}

import Database from "better-sqlite3";

import { canonicalJson, payloadHash, sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostIntegrityError,
} from "../errors";
import {
  GIT_WORKSPACE_PROTOCOL_VERSION,
  artifactRecordSchema,
  repositoryRecordSchema,
  repositoryRegisterParamsSchema,
  worktreeAttemptRecordSchema,
  worktreeCreateParamsSchema,
  type ArtifactRecord,
  type RepositoryRecord,
  type RepositoryRegisterParams,
  type WorktreeAttemptRecord,
  type WorktreeCreateParams,
} from "./git-protocol";

const HASH = /^[a-f0-9]{64}$/u;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export interface RegisterRepositoryInput {
  params: RepositoryRegisterParams;
  revision: number;
  objectFormat: "sha1" | "sha256";
  defaultBranch: string;
  canonicalRepositoryHash: string;
  canonicalRepositoryByteCount: number;
  remoteOriginHash?: string;
  timestamp: string;
}

export interface CreateWorktreeAttemptInput {
  params: WorktreeCreateParams;
  branchName: string;
  ownerHostId: string;
  ownerHostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
  timestamp: string;
}

export interface TransitionWorktreeAttemptInput {
  attemptId: string;
  expectedStateVersion: number;
  nextState: WorktreeAttemptRecord["state"];
  headSha: string;
  dirty: boolean;
  idempotencyKey: string;
  timestamp: string;
  failureCode?: string;
  terminalAt?: string;
}

export interface RecordGitArtifactInput {
  artifact: ArtifactRecord;
  idempotencyKey: string;
}

export interface JournalMutationResult<T> {
  replayed: boolean;
  value: T;
}

interface RepositoryRow {
  record_schema_version: 1;
  repository_id: string;
  revision: number;
  project_id: string;
  workspace_binding_id: string;
  workspace_binding_revision: number;
  object_format: "sha1" | "sha256";
  default_branch: string;
  canonical_repository_hash: string;
  canonical_repository_byte_count: number;
  remote_origin_hash: string | null;
  state: RepositoryRecord["state"];
  is_current: 0 | 1;
  register_idempotency_key_hash: string;
  register_request_hash: string;
  created_at: string;
  updated_at: string;
}

interface WorktreeRow {
  record_schema_version: 1;
  attempt_id: string;
  run_id: string;
  task_id: string;
  project_id: string;
  repository_id: string;
  repository_revision: number;
  base_sha: string;
  head_sha: string;
  branch_name: string;
  relative_storage_ref: string;
  base_drift_policy: WorktreeAttemptRecord["baseDriftPolicy"];
  owner_host_id: string;
  owner_host_creation_time: string;
  scheduler_lease_name: string;
  scheduler_epoch: number;
  state: WorktreeAttemptRecord["state"];
  dirty: 0 | 1;
  create_idempotency_key_hash: string;
  create_request_hash: string;
  state_version: number;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
  terminal_at: string | null;
}

interface ArtifactRow {
  record_schema_version: 1;
  artifact_id: string;
  project_id: string;
  run_id: string;
  task_id: string;
  attempt_id: string;
  artifact_kind: ArtifactRecord["kind"];
  relative_path: string;
  content_sha256: string;
  byte_count: number;
  media_type: string;
  created_at: string;
}

interface CommandRow {
  command_id: string;
  action_kind: string;
  idempotency_key_hash: string;
  payload_hash: string;
  state: "reserved" | "applied" | "failed";
  result_hash: string | null;
}

const REPOSITORY_COLUMNS = `
  record_schema_version, repository_id, revision, project_id,
  workspace_binding_id, workspace_binding_revision, object_format,
  default_branch, canonical_repository_hash,
  canonical_repository_byte_count, remote_origin_hash, state, is_current,
  register_idempotency_key_hash, register_request_hash, created_at, updated_at
`;

const WORKTREE_COLUMNS = `
  record_schema_version, attempt_id, run_id, task_id, project_id,
  repository_id, repository_revision, base_sha, head_sha, branch_name,
  relative_storage_ref, base_drift_policy, owner_host_id,
  owner_host_creation_time, scheduler_lease_name, scheduler_epoch, state,
  dirty, create_idempotency_key_hash, create_request_hash, state_version,
  failure_code, created_at, updated_at, terminal_at
`;

const ARTIFACT_COLUMNS = `
  record_schema_version, artifact_id, project_id, run_id, task_id,
  attempt_id, artifact_kind, relative_path, content_sha256, byte_count,
  media_type, created_at
`;

/**
 * Schema-v7 sole-writer journal for local Git provenance. Absolute paths,
 * executable names and credentials are deliberately absent from every input.
 */
export class GitWorkspaceJournalV7 {
  constructor(private readonly database: Database.Database) {}

  registerRepository(
    input: RegisterRepositoryInput,
  ): JournalMutationResult<RepositoryRecord> {
    const params = repositoryRegisterParamsSchema.parse(input.params);
    assertPositiveInteger(input.revision);
    if (input.revision !== params.repositoryRevision) {
      throw integrityError();
    }
    assertTimestamp(input.timestamp);
    assertHash(input.canonicalRepositoryHash);
    if (input.remoteOriginHash) assertHash(input.remoteOriginHash);
    if (
      !Number.isSafeInteger(input.canonicalRepositoryByteCount) ||
      input.canonicalRepositoryByteCount < 1 ||
      input.canonicalRepositoryByteCount > 32 * 1024
    ) {
      throw integrityError();
    }
    const requestHash = payloadHash({
      params,
      revision: input.revision,
      objectFormat: input.objectFormat,
      defaultBranch: input.defaultBranch,
      canonicalRepositoryHash: input.canonicalRepositoryHash,
      canonicalRepositoryByteCount: input.canonicalRepositoryByteCount,
      remoteOriginHash: input.remoteOriginHash ?? null,
    });
    return this.transaction(() => {
      const command = this.reserveCommand(
        "repository-register",
        undefined,
        params.idempotencyKey,
        requestHash,
        input.timestamp,
      );
      if (command.replayed) {
        const existing = this.repository(
          params.repositoryId,
          input.revision,
        );
        if (!existing || command.row.result_hash !== payloadHash(existing)) {
          throw integrityError();
        }
        return { replayed: true, value: existing };
      }
      const prior = this.currentRepository(params.repositoryId);
      if (prior) {
        if (
          prior.revision === input.revision &&
          prior.register_request_hash === requestHash &&
          prior.register_idempotency_key_hash ===
            sha256(params.idempotencyKey)
        ) {
          const value = toRepository(prior);
          this.applyCommand(command.row.command_id, payloadHash(value), input.timestamp);
          return { replayed: true, value };
        }
        this.database
          .prepare(
            `UPDATE git_repositories
             SET is_current = 0, updated_at = ?
             WHERE repository_id = ? AND is_current = 1`,
          )
          .run(input.timestamp, params.repositoryId);
      }
      this.database
        .prepare(
          `INSERT INTO git_repositories(
             ${REPOSITORY_COLUMNS}
           ) VALUES (
             1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', 1, ?, ?, ?, ?
           )`,
        )
        .run(
          params.repositoryId,
          input.revision,
          params.projectId,
          params.workspaceBindingId,
          params.workspaceBindingRevision,
          input.objectFormat,
          input.defaultBranch,
          input.canonicalRepositoryHash,
          input.canonicalRepositoryByteCount,
          input.remoteOriginHash ?? null,
          sha256(params.idempotencyKey),
          requestHash,
          input.timestamp,
          input.timestamp,
        );
      const value = this.repository(params.repositoryId, input.revision);
      if (!value) throw integrityError();
      this.applyCommand(command.row.command_id, payloadHash(value), input.timestamp);
      return { replayed: false, value };
    });
  }

  createAttempt(
    input: CreateWorktreeAttemptInput,
  ): JournalMutationResult<WorktreeAttemptRecord> {
    const params = worktreeCreateParamsSchema.parse(input.params);
    assertIdentifier(input.ownerHostId);
    assertIdentifier(input.schedulerLeaseName);
    assertTimestamp(input.ownerHostCreationTime);
    assertTimestamp(input.timestamp);
    assertPositiveInteger(input.schedulerEpoch);
    const requestHash = payloadHash({
      params,
      branchName: input.branchName,
      ownerHostId: input.ownerHostId,
      ownerHostCreationTime: input.ownerHostCreationTime,
      schedulerLeaseName: input.schedulerLeaseName,
      schedulerEpoch: input.schedulerEpoch,
    });
    return this.transaction(() => {
      const repository = this.repository(
        params.repositoryId,
        params.repositoryRevision,
      );
      if (
        !repository ||
        repository.projectId !== params.projectId ||
        repository.state !== "ready"
      ) {
        throw new AgentHostConflictError(
          "The repository revision is not ready for this project.",
        );
      }
      const existing = this.attempt(params.attemptId);
      if (existing) {
        const command = this.reserveCommand(
          "worktree-create",
          params.attemptId,
          params.idempotencyKey,
          requestHash,
          input.timestamp,
        );
        if (command.replayed) {
          return { replayed: true, value: existing };
        }
        throw new AgentHostConflictError(
          "The worktree attempt already exists with another request.",
        );
      }
      this.database
        .prepare(
          `INSERT INTO git_worktree_attempts(
             ${WORKTREE_COLUMNS}
           ) VALUES (
             1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             'provisioning', 0, ?, ?, 1, NULL, ?, ?, NULL
           )`,
        )
        .run(
          params.attemptId,
          params.runId,
          params.taskId,
          params.projectId,
          params.repositoryId,
          params.repositoryRevision,
          params.baseSha,
          params.baseSha,
          input.branchName,
          `attempts/${params.attemptId}`,
          params.baseDriftPolicy,
          input.ownerHostId,
          input.ownerHostCreationTime,
          input.schedulerLeaseName,
          input.schedulerEpoch,
          sha256(params.idempotencyKey),
          requestHash,
          input.timestamp,
          input.timestamp,
        );
      const command = this.reserveCommand(
        "worktree-create",
        params.attemptId,
        params.idempotencyKey,
        requestHash,
        input.timestamp,
      );
      const value = this.attempt(params.attemptId);
      if (!value) throw integrityError();
      this.applyCommand(command.row.command_id, payloadHash(value), input.timestamp);
      return { replayed: false, value };
    });
  }

  transitionAttempt(
    input: TransitionWorktreeAttemptInput,
  ): JournalMutationResult<WorktreeAttemptRecord> {
    assertIdentifier(input.attemptId);
    assertPositiveInteger(input.expectedStateVersion);
    assertHashLikeGitObject(input.headSha);
    assertTimestamp(input.timestamp);
    if (input.terminalAt) assertTimestamp(input.terminalAt);
    if (input.failureCode) assertIdentifier(input.failureCode);
    const requestHash = payloadHash(input);
    return this.transaction(() => {
      const command = this.reserveCommand(
        stateAction(input.nextState),
        input.attemptId,
        input.idempotencyKey,
        requestHash,
        input.timestamp,
      );
      if (command.replayed) {
        const existing = this.attempt(input.attemptId);
        if (!existing || command.row.result_hash !== payloadHash(existing)) {
          throw integrityError();
        }
        return { replayed: true, value: existing };
      }
      const result = this.database
        .prepare(
          `UPDATE git_worktree_attempts
           SET state = ?, head_sha = ?, dirty = ?, state_version = state_version + 1,
               failure_code = ?, updated_at = ?, terminal_at = ?
           WHERE attempt_id = ? AND state_version = ?`,
        )
        .run(
          input.nextState,
          input.headSha,
          input.dirty ? 1 : 0,
          input.failureCode ?? null,
          input.timestamp,
          input.terminalAt ?? null,
          input.attemptId,
          input.expectedStateVersion,
        );
      if (result.changes !== 1) {
        throw new AgentHostConflictError(
          "The worktree attempt state changed before this transition.",
        );
      }
      const value = this.attempt(input.attemptId);
      if (!value) throw integrityError();
      this.applyCommand(command.row.command_id, payloadHash(value), input.timestamp);
      return { replayed: false, value };
    });
  }

  recordArtifact(
    input: RecordGitArtifactInput,
  ): JournalMutationResult<ArtifactRecord> {
    const artifact = artifactRecordSchema.parse(input.artifact);
    const requestHash = payloadHash(artifact);
    return this.transaction(() => {
      const command = this.reserveCommand(
        "artifact-record",
        artifact.attemptId,
        input.idempotencyKey,
        requestHash,
        artifact.createdAt,
      );
      if (command.replayed) {
        const existing = this.artifact(artifact.artifactId);
        if (!existing || command.row.result_hash !== payloadHash(existing)) {
          throw integrityError();
        }
        return { replayed: true, value: existing };
      }
      const attempt = this.attempt(artifact.attemptId);
      if (
        !attempt ||
        attempt.projectId !== artifact.projectId ||
        attempt.runId !== artifact.runId ||
        attempt.taskId !== artifact.taskId
      ) {
        throw new AgentHostConflictError(
          "The artifact provenance does not match its worktree attempt.",
        );
      }
      this.database
        .prepare(
          `INSERT INTO git_artifacts(${ARTIFACT_COLUMNS})
           VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          artifact.artifactId,
          artifact.projectId,
          artifact.runId,
          artifact.taskId,
          artifact.attemptId,
          artifact.kind,
          artifact.relativePath,
          artifact.contentSha256,
          artifact.byteCount,
          artifact.mediaType,
          artifact.createdAt,
        );
      const value = this.artifact(artifact.artifactId);
      if (!value) throw integrityError();
      this.applyCommand(command.row.command_id, payloadHash(value), artifact.createdAt);
      return { replayed: false, value };
    });
  }

  repository(
    repositoryId: string,
    revision: number,
  ): RepositoryRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT ${REPOSITORY_COLUMNS}
         FROM git_repositories
         WHERE repository_id = ? AND revision = ?`,
      )
      .get(repositoryId, revision) as RepositoryRow | undefined;
    return row ? toRepository(row) : undefined;
  }

  attempt(attemptId: string): WorktreeAttemptRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT ${WORKTREE_COLUMNS}
         FROM git_worktree_attempts WHERE attempt_id = ?`,
      )
      .get(attemptId) as WorktreeRow | undefined;
    return row ? toAttempt(row) : undefined;
  }

  artifact(artifactId: string): ArtifactRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT ${ARTIFACT_COLUMNS}
         FROM git_artifacts WHERE artifact_id = ?`,
      )
      .get(artifactId) as ArtifactRow | undefined;
    return row ? toArtifact(row) : undefined;
  }

  private currentRepository(repositoryId: string): RepositoryRow | undefined {
    return this.database
      .prepare(
        `SELECT ${REPOSITORY_COLUMNS}
         FROM git_repositories
         WHERE repository_id = ? AND is_current = 1`,
      )
      .get(repositoryId) as RepositoryRow | undefined;
  }

  private reserveCommand(
    actionKind: string,
    attemptId: string | undefined,
    idempotencyKey: string,
    requestHash: string,
    timestamp: string,
  ): { replayed: boolean; row: CommandRow } {
    if (
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 200 ||
      !IDENTIFIER.test(idempotencyKey)
    ) {
      throw integrityError();
    }
    const keyHash = sha256(idempotencyKey);
    const existing = this.database
      .prepare(
        `SELECT command_id, action_kind, idempotency_key_hash,
                payload_hash, state, result_hash
         FROM git_action_commands WHERE idempotency_key_hash = ?`,
      )
      .get(keyHash) as CommandRow | undefined;
    if (existing) {
      if (
        existing.action_kind !== actionKind ||
        existing.payload_hash !== requestHash ||
        existing.state !== "applied" ||
        !existing.result_hash
      ) {
        throw new AgentHostConflictError(
          "The Git action idempotency key was already used.",
        );
      }
      return { replayed: true, row: existing };
    }
    const commandId = `git:${actionKind}:${keyHash.slice(0, 32)}`;
    this.database
      .prepare(
        `INSERT INTO git_action_commands(
           command_id, attempt_id, action_kind, risk_level,
           idempotency_key_hash, payload_hash, state,
           result_hash, command_version, created_at, updated_at, applied_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', NULL, 1, ?, ?, NULL)`,
      )
      .run(
        commandId,
        attemptId ?? null,
        actionKind,
        riskFor(actionKind),
        keyHash,
        requestHash,
        timestamp,
        timestamp,
      );
    return {
      replayed: false,
      row: {
        command_id: commandId,
        action_kind: actionKind,
        idempotency_key_hash: keyHash,
        payload_hash: requestHash,
        state: "reserved",
        result_hash: null,
      },
    };
  }

  private applyCommand(
    commandId: string,
    resultHash: string,
    timestamp: string,
  ): void {
    const result = this.database
      .prepare(
        `UPDATE git_action_commands
         SET state = 'applied', result_hash = ?, command_version = command_version + 1,
             updated_at = ?, applied_at = ?
         WHERE command_id = ? AND state = 'reserved'`,
      )
      .run(resultHash, timestamp, timestamp, commandId);
    if (result.changes !== 1) throw integrityError();
  }

  private transaction<T>(callback: () => T): T {
    return this.database.transaction(callback).immediate();
  }
}

function toRepository(row: RepositoryRow): RepositoryRecord {
  return repositoryRecordSchema.parse({
    protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
    repositoryId: row.repository_id,
    revision: row.revision,
    projectId: row.project_id,
    workspaceBindingId: row.workspace_binding_id,
    workspaceBindingRevision: row.workspace_binding_revision,
    objectFormat: row.object_format,
    defaultBranch: row.default_branch,
    canonicalRepositoryHash: row.canonical_repository_hash,
    canonicalRepositoryByteCount: row.canonical_repository_byte_count,
    ...(row.remote_origin_hash
      ? { remoteOriginHash: row.remote_origin_hash }
      : {}),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function toAttempt(row: WorktreeRow): WorktreeAttemptRecord {
  return worktreeAttemptRecordSchema.parse({
    protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
    attemptId: row.attempt_id,
    runId: row.run_id,
    taskId: row.task_id,
    projectId: row.project_id,
    repositoryId: row.repository_id,
    repositoryRevision: row.repository_revision,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    branchName: row.branch_name,
    relativeStorageRef: row.relative_storage_ref,
    baseDriftPolicy: row.base_drift_policy,
    ownerHostId: row.owner_host_id,
    ownerHostCreationTime: row.owner_host_creation_time,
    schedulerLeaseName: row.scheduler_lease_name,
    schedulerEpoch: row.scheduler_epoch,
    state: row.state,
    stateVersion: row.state_version,
    dirty: row.dirty === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.terminal_at ? { terminalAt: row.terminal_at } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
  });
}

function toArtifact(row: ArtifactRow): ArtifactRecord {
  return artifactRecordSchema.parse({
    protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
    artifactId: row.artifact_id,
    projectId: row.project_id,
    runId: row.run_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.artifact_kind,
    relativePath: row.relative_path,
    contentSha256: row.content_sha256,
    byteCount: row.byte_count,
    mediaType: row.media_type,
    createdAt: row.created_at,
  });
}

function stateAction(
  state: WorktreeAttemptRecord["state"],
): "worktree-status" | "worktree-retain" | "worktree-remove" {
  if (state === "retained") return "worktree-retain";
  if (state === "removing" || state === "removed") {
    return "worktree-remove";
  }
  return "worktree-status";
}

function riskFor(action: string): "R0" | "R1" {
  return action === "worktree-status" ? "R0" : "R1";
}

function assertHash(value: string): void {
  if (!HASH.test(value)) throw integrityError();
}

function assertHashLikeGitObject(value: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) {
    throw integrityError();
  }
}

function assertIdentifier(value: string): void {
  if (!IDENTIFIER.test(value)) throw integrityError();
}

function assertPositiveInteger(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw integrityError();
}

function assertTimestamp(value: string): void {
  if (
    typeof value !== "string" ||
    Number.isNaN(Date.parse(value)) ||
    canonicalJson(value).length > 42
  ) {
    throw integrityError();
  }
}

function integrityError(): AgentHostIntegrityError {
  return new AgentHostIntegrityError(
    "The durable Git workspace journal rejected invalid state.",
  );
}

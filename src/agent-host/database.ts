import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { canonicalJson, payloadHash, sha256 } from "./canonical";
import {
  AgentHostConflictError,
  AgentHostIntegrityError,
} from "./errors";
import { AGENT_HOST_SCHEMA_VERSION } from "./protocol";

const MIGRATION_ONE_SQL = `
CREATE TABLE host_instances (
  host_id TEXT PRIMARY KEY,
  process_id INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE scheduler_leases (
  lease_name TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0),
  expires_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE durable_commands (
  idempotency_key TEXT PRIMARY KEY,
  method TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('in_progress', 'completed', 'failed')),
  result_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE queue_jobs (
  job_id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  available_at_ms INTEGER NOT NULL,
  lease_owner_id TEXT,
  lease_epoch INTEGER,
  lease_expires_at_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX queue_jobs_ready_idx
  ON queue_jobs(state, available_at_ms, lease_expires_at_ms);

CREATE TABLE aggregate_states (
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (aggregate_type, aggregate_id)
);

CREATE TABLE outbox_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT
);

CREATE INDEX outbox_events_unpublished_idx
  ON outbox_events(published_at, sequence);

CREATE TABLE migration_runs (
  run_id TEXT PRIMARY KEY,
  source_version INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  imported_hash TEXT NOT NULL,
  source_size_bytes INTEGER NOT NULL,
  record_count INTEGER NOT NULL,
  collection_counts_json TEXT NOT NULL,
  snapshot_json TEXT,
  state TEXT NOT NULL CHECK(state IN ('committed', 'rolled_back')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE migration_records (
  run_id TEXT NOT NULL REFERENCES migration_runs(run_id) ON DELETE CASCADE,
  collection_name TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  record_key TEXT NOT NULL,
  record_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, collection_name, ordinal)
);
`;

const MIGRATION_TWO_SQL = `
ALTER TABLE queue_jobs
  ADD COLUMN recovery_policy TEXT NOT NULL DEFAULT 'retry'
  CHECK(recovery_policy IN ('retry', 'interrupt'));

CREATE TABLE runtime_sessions (
  session_id TEXT PRIMARY KEY,
  runtime_kind TEXT NOT NULL CHECK(runtime_kind = 'codex-cli'),
  runtime_profile_id TEXT NOT NULL,
  runtime_profile_revision INTEGER NOT NULL CHECK(runtime_profile_revision > 0),
  model_profile_id TEXT NOT NULL,
  model_profile_revision INTEGER NOT NULL CHECK(model_profile_revision > 0),
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT,
  attempt_id TEXT,
  agent_session_id TEXT,
  workspace_binding_id TEXT NOT NULL,
  permission_policy_id TEXT NOT NULL,
  permission_policy_hash TEXT NOT NULL,
  effective_sandbox TEXT NOT NULL CHECK(effective_sandbox = 'read-only'),
  requested_model TEXT NOT NULL,
  resolved_model TEXT NOT NULL,
  requested_reasoning TEXT NOT NULL CHECK(
    requested_reasoning IN ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
  ),
  resolved_reasoning TEXT NOT NULL CHECK(
    resolved_reasoning IN ('auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra')
  ),
  prompt_hash TEXT NOT NULL,
  prompt_byte_count INTEGER NOT NULL CHECK(prompt_byte_count >= 0),
  owner_id TEXT NOT NULL,
  scheduler_epoch INTEGER NOT NULL CHECK(scheduler_epoch > 0),
  generation INTEGER NOT NULL CHECK(generation > 0),
  state TEXT NOT NULL CHECK(
    state IN (
      'queued', 'starting', 'running', 'cancelling',
      'completed', 'failed', 'cancelled', 'interrupted'
    )
  ),
  version INTEGER NOT NULL CHECK(version > 0),
  process_id INTEGER CHECK(process_id IS NULL OR process_id > 0),
  exit_code INTEGER,
  failure_code TEXT,
  failure_detail TEXT,
  last_output_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_output_sequence >= 0),
  output_checkpoint_sequence INTEGER NOT NULL DEFAULT 0 CHECK(output_checkpoint_sequence >= 0),
  output_checkpoint_hash TEXT,
  final_response_json TEXT,
  reported_usage_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  cancel_requested_at TEXT,
  cancelled_at TEXT,
  interrupted_at TEXT,
  completed_at TEXT,
  CHECK(output_checkpoint_sequence <= last_output_sequence)
);

CREATE INDEX runtime_sessions_state_idx
  ON runtime_sessions(state, updated_at, session_id);

CREATE INDEX runtime_sessions_owner_idx
  ON runtime_sessions(owner_id, scheduler_epoch, state);

CREATE INDEX runtime_sessions_thread_idx
  ON runtime_sessions(thread_id, created_at, session_id);
`;

const MIGRATIONS = [
  {
    version: 1,
    sql: MIGRATION_ONE_SQL,
    checksum: sha256(MIGRATION_ONE_SQL),
  },
  {
    version: 2,
    sql: MIGRATION_TWO_SQL,
    checksum: sha256(MIGRATION_TWO_SQL),
  },
] as const;

export interface LeaseResult {
  acquired: boolean;
  leaseName: string;
  ownerId?: string;
  epoch?: number;
  expiresAt?: string;
}

export interface StateTransitionInput {
  aggregateType: string;
  aggregateId: string;
  expectedVersion?: number;
  nextState: string;
  statePayload?: unknown;
  eventType: string;
  eventPayload?: unknown;
  idempotencyKey: string;
  commandPayload: unknown;
  failPoint?: "after-state" | "after-outbox";
}

export interface StateTransitionResult {
  aggregateType: string;
  aggregateId: string;
  state: string;
  version: number;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
}

export interface OutboxEventRecord {
  sequence: number;
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  eventType: string;
  payload: unknown;
  createdAt: string;
  publishedAt?: string;
}

export interface JsonMigrationResult {
  runId?: string;
  mode: "dry-run" | "committed";
  sourceVersion: number;
  sourceHash: string;
  importedHash: string;
  sourceSizeBytes: number;
  recordCount: number;
  collectionCounts: Record<string, number>;
}

export interface QueueJobRecord {
  jobId: string;
  jobType: string;
  payload: unknown;
  state: "queued" | "running" | "completed" | "failed" | "cancelled";
  recoveryPolicy: "retry" | "interrupt";
  availableAt: string;
  leaseOwnerId?: string;
  leaseEpoch?: number;
  leaseExpiresAt?: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
}

export type RuntimeSessionState =
  | "queued"
  | "starting"
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export type RuntimeReasoningEffort =
  | "auto"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export interface RuntimeSessionRecord {
  sessionId: string;
  runtimeKind: "codex-cli";
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  projectId: string;
  threadId: string;
  runId?: string;
  taskId?: string;
  attemptId?: string;
  agentSessionId?: string;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
  ownerId: string;
  schedulerEpoch: number;
  generation: number;
  state: RuntimeSessionState;
  version: number;
  processId?: number;
  exitCode?: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
  lastOutputSequence: number;
  outputCheckpoint: {
    sequence: number;
    hash?: string;
  };
  sanitizedFinalResponse?: RuntimeFinalResponse;
  sanitizedReportedUsage?: RuntimeReportedUsage;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  cancelRequestedAt?: string;
  cancelledAt?: string;
  interruptedAt?: string;
  completedAt?: string;
}

export interface RuntimeFinalResponse {
  text: string;
  finishReason: "stop" | "length" | "error" | "cancelled";
}

export interface RuntimeReportedUsage {
  source: "cli_reported" | "unavailable";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface RuntimeSessionStartInput {
  sessionId: string;
  runtimeKind: "codex-cli";
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  projectId: string;
  threadId: string;
  runId?: string;
  taskId?: string;
  attemptId?: string;
  agentSessionId?: string;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  effectiveSandbox: "read-only";
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: RuntimeReasoningEffort;
  resolvedReasoning: RuntimeReasoningEffort;
  promptHash: string;
  promptByteCount: number;
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  generation?: number;
  idempotencyKey: string;
  nowMs?: number;
}

export interface RuntimeSessionStartResult {
  session: RuntimeSessionRecord;
  jobId: string;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
}

export interface RuntimeSessionTransitionInput {
  sessionId: string;
  expectedState: RuntimeSessionState;
  nextState: RuntimeSessionState;
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  generation: number;
  idempotencyKey: string;
  processId?: number;
  exitCode?: number;
  failureCode?: string;
  sanitizedFailureDetail?: string;
  lastOutputSequence?: number;
  outputCheckpoint?: {
    sequence: number;
    hash?: string;
  };
  sanitizedFinalResponse?: RuntimeFinalResponse;
  sanitizedReportedUsage?: RuntimeReportedUsage;
  terminalJobState?: "completed" | "failed" | "cancelled";
  nowMs?: number;
}

export interface RuntimeSessionTransitionResult {
  session: RuntimeSessionRecord;
  eventId: string;
  outboxSequence: number;
  replayed: boolean;
}

interface LeaseRow {
  lease_name: string;
  owner_id: string;
  epoch: number;
  expires_at_ms: number;
}

interface CommandRow {
  payload_hash: string;
  state: "in_progress" | "completed" | "failed";
  result_json: string | null;
}

interface AggregateRow {
  state: string;
  version: number;
  payload_json: string;
}

interface OutboxRow {
  sequence: number;
  event_id: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  event_type: string;
  payload_json: string;
  created_at: string;
  published_at: string | null;
}

interface QueueJobRow {
  job_id: string;
  job_type: string;
  payload_json: string;
  state: QueueJobRecord["state"];
  recovery_policy: QueueJobRecord["recoveryPolicy"];
  available_at_ms: number;
  lease_owner_id: string | null;
  lease_epoch: number | null;
  lease_expires_at_ms: number | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
}

interface RuntimeSessionRow {
  session_id: string;
  runtime_kind: "codex-cli";
  runtime_profile_id: string;
  runtime_profile_revision: number;
  model_profile_id: string;
  model_profile_revision: number;
  project_id: string;
  thread_id: string;
  run_id: string | null;
  task_id: string | null;
  attempt_id: string | null;
  agent_session_id: string | null;
  workspace_binding_id: string;
  permission_policy_id: string;
  permission_policy_hash: string;
  effective_sandbox: "read-only";
  requested_model: string;
  resolved_model: string;
  requested_reasoning: RuntimeReasoningEffort;
  resolved_reasoning: RuntimeReasoningEffort;
  prompt_hash: string;
  prompt_byte_count: number;
  owner_id: string;
  scheduler_epoch: number;
  generation: number;
  state: RuntimeSessionState;
  version: number;
  process_id: number | null;
  exit_code: number | null;
  failure_code: string | null;
  failure_detail: string | null;
  last_output_sequence: number;
  output_checkpoint_sequence: number;
  output_checkpoint_hash: string | null;
  final_response_json: string | null;
  reported_usage_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  cancel_requested_at: string | null;
  cancelled_at: string | null;
  interrupted_at: string | null;
  completed_at: string | null;
}

export class AgentHostDatabase {
  private readonly database: Database.Database;
  readonly schemaVersion: number;

  constructor(readonly filePath: string) {
    const resolved = path.resolve(filePath);
    mkdirSync(path.dirname(resolved), { recursive: true });
    this.database = new Database(resolved);
    try {
      this.database.pragma("foreign_keys = ON");
      this.database.pragma("busy_timeout = 5000");
      this.database.pragma("synchronous = FULL");
      this.database.pragma("journal_mode = WAL");
      this.database.pragma("wal_autocheckpoint = 1000");
      this.schemaVersion = this.applyMigrations(resolved);
      this.assertIntegrity();
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  journalMode(): string {
    return String(this.database.pragma("journal_mode", { simple: true }));
  }

  assertIntegrity(): void {
    const result = String(this.database.pragma("quick_check", { simple: true }));
    if (result !== "ok") {
      throw new AgentHostIntegrityError("Agent Host database integrity check failed.");
    }
  }

  registerHost(hostId: string, processId: number, startedAt: string): void {
    this.database
      .prepare(
        `INSERT INTO host_instances(host_id, process_id, started_at, heartbeat_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(host_id) DO UPDATE SET
           process_id = excluded.process_id,
           started_at = excluded.started_at,
           heartbeat_at = excluded.heartbeat_at`,
      )
      .run(hostId, processId, startedAt, startedAt);
  }

  heartbeatHost(hostId: string, timestamp = new Date().toISOString()): boolean {
    const result = this.database
      .prepare("UPDATE host_instances SET heartbeat_at = ? WHERE host_id = ?")
      .run(timestamp, hostId);
    return result.changes === 1;
  }

  acquireLease(
    leaseName: string,
    ownerId: string,
    ttlMs: number,
    nowMs = Date.now(),
  ): LeaseResult {
    assertPositiveDuration(ttlMs);
    return this.database.transaction(() => {
      const current = this.database
        .prepare("SELECT lease_name, owner_id, epoch, expires_at_ms FROM scheduler_leases WHERE lease_name = ?")
        .get(leaseName) as LeaseRow | undefined;

      if (current && current.owner_id !== ownerId && current.expires_at_ms > nowMs) {
        return leaseResult(current, false);
      }

      const epoch = current
        ? current.owner_id === ownerId && current.expires_at_ms > nowMs
          ? current.epoch
          : current.epoch + 1
        : 1;
      const expiresAtMs = nowMs + ttlMs;
      const updatedAt = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO scheduler_leases(lease_name, owner_id, epoch, expires_at_ms, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(lease_name) DO UPDATE SET
             owner_id = excluded.owner_id,
             epoch = excluded.epoch,
             expires_at_ms = excluded.expires_at_ms,
             updated_at = excluded.updated_at`,
        )
        .run(leaseName, ownerId, epoch, expiresAtMs, updatedAt);
      return leaseResult(
        { lease_name: leaseName, owner_id: ownerId, epoch, expires_at_ms: expiresAtMs },
        true,
      );
    }).immediate();
  }

  renewLease(
    leaseName: string,
    ownerId: string,
    epoch: number,
    ttlMs: number,
    nowMs = Date.now(),
  ): LeaseResult {
    assertPositiveDuration(ttlMs);
    const expiresAtMs = nowMs + ttlMs;
    const result = this.database
      .prepare(
        `UPDATE scheduler_leases
         SET expires_at_ms = ?, updated_at = ?
         WHERE lease_name = ? AND owner_id = ? AND epoch = ? AND expires_at_ms > ?`,
      )
      .run(expiresAtMs, new Date(nowMs).toISOString(), leaseName, ownerId, epoch, nowMs);
    if (result.changes !== 1) {
      return { acquired: false, leaseName };
    }
    return leaseResult(
      { lease_name: leaseName, owner_id: ownerId, epoch, expires_at_ms: expiresAtMs },
      true,
    );
  }

  releaseLease(leaseName: string, ownerId: string, epoch: number): boolean {
    return (
      this.database
        .prepare(
          `UPDATE scheduler_leases
           SET expires_at_ms = 0, updated_at = ?
           WHERE lease_name = ? AND owner_id = ? AND epoch = ?`,
        )
        .run(new Date().toISOString(), leaseName, ownerId, epoch)
        .changes === 1
    );
  }

  currentLease(leaseName: string, nowMs = Date.now()): LeaseResult {
    const row = this.database
      .prepare("SELECT lease_name, owner_id, epoch, expires_at_ms FROM scheduler_leases WHERE lease_name = ?")
      .get(leaseName) as LeaseRow | undefined;
    return row && row.expires_at_ms > nowMs
      ? leaseResult(row, true)
      : { acquired: false, leaseName };
  }

  enqueueJob(input: {
    jobId: string;
    jobType: string;
    payload: unknown;
    recoveryPolicy?: QueueJobRecord["recoveryPolicy"];
    availableAtMs?: number;
  }): QueueJobRecord {
    const nowMs = Date.now();
    const availableAtMs = input.availableAtMs ?? nowMs;
    const recoveryPolicy = input.recoveryPolicy ?? "retry";
    const payload = canonicalJson(input.payload);
    return this.database.transaction(() => {
      const current = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow | undefined;
      if (current) {
        if (
          current.job_type !== input.jobType ||
          current.payload_json !== payload ||
          current.recovery_policy !== recoveryPolicy
        ) {
          throw new AgentHostConflictError("The queue job ID was already used with a different payload.");
        }
        return queueJob(current);
      }
      const now = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO queue_jobs(
             job_id, job_type, payload_json, state, recovery_policy,
             available_at_ms, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(
          input.jobId,
          input.jobType,
          payload,
          recoveryPolicy,
          availableAtMs,
          now,
          now,
        );
      return queueJob(
        this.database
          .prepare(
            `SELECT job_id, job_type, payload_json, state, recovery_policy,
                    available_at_ms,
                    lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                    created_at, updated_at
             FROM queue_jobs WHERE job_id = ?`,
          )
          .get(input.jobId) as QueueJobRow,
      );
    }).immediate();
  }

  claimJobs(input: {
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    limit?: number;
    jobLeaseMs?: number;
    nowMs?: number;
  }): QueueJobRecord[] {
    const nowMs = input.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 1)));
    const leaseMs = input.jobLeaseMs ?? 30_000;
    assertPositiveDuration(leaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const rows = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs
           WHERE state = 'queued' AND available_at_ms <= ?
           ORDER BY available_at_ms ASC, created_at ASC, job_id ASC
           LIMIT ?`,
        )
        .all(nowMs, limit) as QueueJobRow[];
      const expiresAtMs = nowMs + leaseMs;
      const now = new Date(nowMs).toISOString();
      const update = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'running', lease_owner_id = ?, lease_epoch = ?,
             lease_expires_at_ms = ?, attempt_count = attempt_count + 1, updated_at = ?
         WHERE job_id = ? AND state = 'queued'`,
      );
      const claimed: QueueJobRecord[] = [];
      for (const row of rows) {
        if (update.run(input.ownerId, input.epoch, expiresAtMs, now, row.job_id).changes !== 1) {
          continue;
        }
        claimed.push(
          queueJob({
            ...row,
            state: "running",
            lease_owner_id: input.ownerId,
            lease_epoch: input.epoch,
            lease_expires_at_ms: expiresAtMs,
            attempt_count: row.attempt_count + 1,
            updated_at: now,
          }),
        );
      }
      return claimed;
    }).immediate();
  }

  claimJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    jobLeaseMs?: number;
    nowMs?: number;
  }): QueueJobRecord | undefined {
    const nowMs = input.nowMs ?? Date.now();
    const leaseMs = input.jobLeaseMs ?? 30_000;
    assertPositiveDuration(leaseMs);
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const expiresAtMs = nowMs + leaseMs;
      const now = new Date(nowMs).toISOString();
      const result = this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = 'running', lease_owner_id = ?, lease_epoch = ?,
               lease_expires_at_ms = ?, attempt_count = attempt_count + 1,
               updated_at = ?
           WHERE job_id = ? AND state = 'queued' AND available_at_ms <= ?`,
        )
        .run(
          input.ownerId,
          input.epoch,
          expiresAtMs,
          now,
          input.jobId,
          nowMs,
        );
      if (result.changes !== 1) return undefined;
      const row = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, recovery_policy,
                  available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow;
      return queueJob(row);
    }).immediate();
  }

  completeJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    nowMs?: number;
  }): boolean {
    return this.finishJob({ ...input, nextState: "completed" });
  }

  failJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    retryDelayMs?: number;
    nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    if (input.retryDelayMs !== undefined && input.retryDelayMs < 0) {
      throw new AgentHostConflictError("Retry delay cannot be negative.");
    }
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      const retry = input.retryDelayMs !== undefined;
      const result = this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = CASE
                 WHEN ? = 1 AND recovery_policy = 'retry' THEN 'queued'
                 ELSE 'failed'
               END,
               available_at_ms = CASE
                 WHEN ? = 1 AND recovery_policy = 'retry' THEN ?
                 ELSE ?
               END,
               lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          retry ? 1 : 0,
          retry ? 1 : 0,
          retry ? nowMs + input.retryDelayMs! : nowMs,
          nowMs,
          new Date(nowMs).toISOString(),
          input.jobId,
          input.ownerId,
          input.epoch,
          nowMs,
        );
      return result.changes === 1;
    }).immediate();
  }

  recoverExpiredJobs(nowMs = Date.now()): number {
    return this.database
      .prepare(
        `UPDATE queue_jobs
         SET state = CASE recovery_policy
               WHEN 'retry' THEN 'queued'
               ELSE 'failed'
             END,
             available_at_ms = ?, lease_owner_id = NULL,
             lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
         WHERE state = 'running' AND lease_expires_at_ms <= ?`,
      )
      .run(nowMs, new Date(nowMs).toISOString(), nowMs).changes;
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT job_id, job_type, payload_json, state, recovery_policy,
                available_at_ms,
                lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                created_at, updated_at
         FROM queue_jobs WHERE job_id = ?`,
      )
      .get(jobId) as QueueJobRow | undefined;
    return row ? queueJob(row) : undefined;
  }

  createRuntimeSession(
    input: RuntimeSessionStartInput,
  ): RuntimeSessionStartResult {
    assertRuntimeSessionStartInput(input);
    const generation = input.generation ?? 1;
    const commandPayload = {
      sessionId: input.sessionId,
      runtimeKind: input.runtimeKind,
      runtimeProfileId: input.runtimeProfileId,
      runtimeProfileRevision: input.runtimeProfileRevision,
      modelProfileId: input.modelProfileId,
      modelProfileRevision: input.modelProfileRevision,
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
      workspaceBindingId: input.workspaceBindingId,
      permissionPolicyId: input.permissionPolicyId,
      permissionPolicyHash: input.permissionPolicyHash,
      effectiveSandbox: input.effectiveSandbox,
      requestedModel: input.requestedModel,
      resolvedModel: input.resolvedModel,
      requestedReasoning: input.requestedReasoning,
      resolvedReasoning: input.resolvedReasoning,
      promptHash: input.promptHash,
      promptByteCount: input.promptByteCount,
      generation,
    };
    const jobId = runtimeSessionJobId(input.sessionId);
    const queuePayload = {
      sessionId: input.sessionId,
      runtimeKind: input.runtimeKind,
      runtimeProfileId: input.runtimeProfileId,
      runtimeProfileRevision: input.runtimeProfileRevision,
      modelProfileId: input.modelProfileId,
      modelProfileRevision: input.modelProfileRevision,
      projectId: input.projectId,
      threadId: input.threadId,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      ...(input.agentSessionId ? { agentSessionId: input.agentSessionId } : {}),
      workspaceBindingId: input.workspaceBindingId,
      permissionPolicyId: input.permissionPolicyId,
      permissionPolicyHash: input.permissionPolicyHash,
      effectiveSandbox: input.effectiveSandbox,
      requestedModel: input.requestedModel,
      resolvedModel: input.resolvedModel,
      requestedReasoning: input.requestedReasoning,
      resolvedReasoning: input.resolvedReasoning,
      promptHash: input.promptHash,
      promptByteCount: input.promptByteCount,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      generation,
    };
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const replay = this.replayRuntimeCommand<RuntimeSessionStartResult>(
        input.idempotencyKey,
        hash,
      );
      if (replay) return { ...replay, replayed: true };

      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const existingSession = this.runtimeSessionRow(input.sessionId);
      if (existingSession) {
        throw new AgentHostConflictError(
          "The runtime session ID is already in use.",
        );
      }

      const now = new Date(nowMs).toISOString();
      this.insertRuntimeCommand(
        "runtime.session.start",
        input.idempotencyKey,
        hash,
        now,
      );
      this.database
        .prepare(
          `INSERT INTO runtime_sessions(
             session_id, runtime_kind, runtime_profile_id, runtime_profile_revision,
             model_profile_id, model_profile_revision,
              project_id, thread_id, run_id, task_id, attempt_id, agent_session_id,
              workspace_binding_id, permission_policy_id, permission_policy_hash,
              effective_sandbox,
              requested_model, resolved_model, requested_reasoning, resolved_reasoning,
             prompt_hash, prompt_byte_count,
             owner_id, scheduler_epoch, generation, state, version, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?,
             ?, ?, ?, 'queued', 1, ?, ?
           )`,
        )
        .run(
          input.sessionId,
          input.runtimeKind,
          input.runtimeProfileId,
          input.runtimeProfileRevision,
          input.modelProfileId,
          input.modelProfileRevision,
          input.projectId,
          input.threadId,
          input.runId ?? null,
          input.taskId ?? null,
          input.attemptId ?? null,
          input.agentSessionId ?? null,
          input.workspaceBindingId,
          input.permissionPolicyId,
          input.permissionPolicyHash,
          input.effectiveSandbox,
          input.requestedModel,
          input.resolvedModel,
          input.requestedReasoning,
          input.resolvedReasoning,
          input.promptHash,
          input.promptByteCount,
          input.ownerId,
          input.schedulerEpoch,
          generation,
          now,
          now,
        );
      this.database
        .prepare(
          `INSERT INTO queue_jobs(
             job_id, job_type, payload_json, state, recovery_policy,
             available_at_ms, created_at, updated_at
           ) VALUES (?, 'runtime.session.start', ?, 'queued', 'interrupt', ?, ?, ?)`,
        )
        .run(jobId, canonicalJson(queuePayload), nowMs, now, now);
      const event = this.appendRuntimeSessionEvent(
        input.sessionId,
        1,
        "runtime.session.queued",
        {
          sessionId: input.sessionId,
          jobId,
          state: "queued",
          generation,
        },
        now,
      );
      const result: RuntimeSessionStartResult = {
        session: runtimeSession(this.runtimeSessionRow(input.sessionId)!),
        jobId,
        eventId: event.eventId,
        outboxSequence: event.sequence,
        replayed: false,
      };
      this.completeRuntimeCommand(input.idempotencyKey, result, now);
      return result;
    }).immediate();
  }

  getRuntimeSession(sessionId: string): RuntimeSessionRecord | undefined {
    assertRuntimeIdentifier(sessionId, "Runtime session ID");
    const row = this.runtimeSessionRow(sessionId);
    return row ? runtimeSession(row) : undefined;
  }

  transitionRuntimeSession(
    input: RuntimeSessionTransitionInput,
  ): RuntimeSessionTransitionResult {
    assertRuntimeSessionTransitionInput(input);
    const commandPayload = {
      sessionId: input.sessionId,
      expectedState: input.expectedState,
      nextState: input.nextState,
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      generation: input.generation,
      ...(input.processId !== undefined ? { processId: input.processId } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
      ...(input.sanitizedFailureDetail
        ? { sanitizedFailureDetail: input.sanitizedFailureDetail }
        : {}),
      ...(input.lastOutputSequence !== undefined
        ? { lastOutputSequence: input.lastOutputSequence }
        : {}),
      ...(input.outputCheckpoint
        ? { outputCheckpoint: input.outputCheckpoint }
        : {}),
      ...(input.sanitizedFinalResponse
        ? { sanitizedFinalResponse: input.sanitizedFinalResponse }
        : {}),
      ...(input.sanitizedReportedUsage
        ? { sanitizedReportedUsage: input.sanitizedReportedUsage }
        : {}),
      ...(input.terminalJobState
        ? { terminalJobState: input.terminalJobState }
        : {}),
    };
    const hash = payloadHash(commandPayload);
    return this.database.transaction(() => {
      const replay = this.replayRuntimeCommand<RuntimeSessionTransitionResult>(
        input.idempotencyKey,
        hash,
      );
      if (replay) return { ...replay, replayed: true };

      const nowMs = input.nowMs ?? Date.now();
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const current = this.runtimeSessionRow(input.sessionId);
      if (!current) {
        throw new AgentHostConflictError("The runtime session does not exist.");
      }
      if (
        current.owner_id !== input.ownerId ||
        current.scheduler_epoch !== input.schedulerEpoch ||
        current.generation !== input.generation
      ) {
        throw new AgentHostConflictError(
          "The runtime session fence is stale.",
        );
      }
      if (current.state !== input.expectedState) {
        throw new AgentHostConflictError(
          "The runtime session state changed before transition.",
        );
      }
      assertRuntimeTransition(current, input);

      const now = new Date(nowMs).toISOString();
      this.insertRuntimeCommand(
        "runtime.session.transition",
        input.idempotencyKey,
        hash,
        now,
      );
      const processId =
        input.nextState === "running"
          ? input.processId!
          : current.process_id;
      const terminal = isTerminalRuntimeState(input.nextState);
      const lastOutputSequence =
        input.lastOutputSequence ?? current.last_output_sequence;
      const checkpointSequence =
        input.outputCheckpoint?.sequence ??
        current.output_checkpoint_sequence;
      const checkpointHash =
        input.outputCheckpoint?.hash ??
        current.output_checkpoint_hash;
      const result = this.database
        .prepare(
          `UPDATE runtime_sessions
           SET state = ?, version = version + 1,
               process_id = ?, exit_code = ?, failure_code = ?, failure_detail = ?,
               last_output_sequence = ?, output_checkpoint_sequence = ?,
               output_checkpoint_hash = ?, final_response_json = ?,
               reported_usage_json = ?,
               updated_at = ?,
               started_at = CASE WHEN ? = 'running' THEN COALESCE(started_at, ?) ELSE started_at END,
               cancel_requested_at = CASE WHEN ? = 'cancelling'
                 THEN COALESCE(cancel_requested_at, ?) ELSE cancel_requested_at END,
               cancelled_at = CASE WHEN ? = 'cancelled'
                 THEN COALESCE(cancelled_at, ?) ELSE cancelled_at END,
               interrupted_at = CASE WHEN ? = 'interrupted'
                 THEN COALESCE(interrupted_at, ?) ELSE interrupted_at END,
               completed_at = CASE WHEN ? = 1 THEN COALESCE(completed_at, ?) ELSE completed_at END
           WHERE session_id = ? AND state = ? AND owner_id = ?
             AND scheduler_epoch = ? AND generation = ?`,
        )
        .run(
          input.nextState,
          processId,
          terminal ? input.exitCode ?? null : null,
          terminal ? input.failureCode ?? null : null,
          terminal ? input.sanitizedFailureDetail ?? null : null,
          lastOutputSequence,
          checkpointSequence,
          checkpointHash,
          terminal && input.sanitizedFinalResponse
            ? canonicalJson(input.sanitizedFinalResponse)
            : current.final_response_json,
          terminal && input.sanitizedReportedUsage
            ? canonicalJson(input.sanitizedReportedUsage)
            : current.reported_usage_json,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          input.nextState,
          now,
          terminal ? 1 : 0,
          now,
          input.sessionId,
          input.expectedState,
          input.ownerId,
          input.schedulerEpoch,
          input.generation,
        );
      if (result.changes !== 1) {
        throw new AgentHostConflictError(
          "The runtime session changed before transition.",
        );
      }
      if (
        input.terminalJobState &&
        !this.finishClaimedJob({
          jobId: runtimeSessionJobId(input.sessionId),
          ownerId: input.ownerId,
          epoch: input.schedulerEpoch,
          nextState: input.terminalJobState,
          nowMs,
        })
      ) {
        throw new AgentHostConflictError(
          "The runtime session job changed before terminal transition.",
        );
      }
      const updated = runtimeSession(this.runtimeSessionRow(input.sessionId)!);
      const event = this.appendRuntimeSessionEvent(
        input.sessionId,
        updated.version,
        `runtime.session.${input.nextState}`,
        {
          sessionId: input.sessionId,
          state: input.nextState,
          generation: input.generation,
          ...(terminal && input.exitCode !== undefined
            ? { exitCode: input.exitCode }
            : {}),
          ...(terminal && input.failureCode
            ? { failureCode: input.failureCode }
            : {}),
        },
        now,
      );
      const transition: RuntimeSessionTransitionResult = {
        session: updated,
        eventId: event.eventId,
        outboxSequence: event.sequence,
        replayed: false,
      };
      this.completeRuntimeCommand(input.idempotencyKey, transition, now);
      return transition;
    }).immediate();
  }

  interruptStaleRuntimeSessions(input: {
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    nowMs?: number;
  }): RuntimeSessionRecord[] {
    assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
    assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
    assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.schedulerEpoch,
        nowMs,
      );
      const rows = this.database
        .prepare(
          `SELECT ${RUNTIME_SESSION_COLUMNS}
           FROM runtime_sessions
           WHERE state IN ('queued', 'starting', 'running', 'cancelling')
             AND (owner_id <> ? OR scheduler_epoch <> ?)
           ORDER BY created_at ASC, session_id ASC`,
        )
        .all(input.ownerId, input.schedulerEpoch) as RuntimeSessionRow[];
      if (!rows.length) return [];

      const now = new Date(nowMs).toISOString();
      const update = this.database.prepare(
        `UPDATE runtime_sessions
         SET state = 'interrupted', version = version + 1,
             failure_code = 'host_restarted',
             failure_detail = 'The owning Agent Host restarted.',
             updated_at = ?, interrupted_at = COALESCE(interrupted_at, ?),
             completed_at = COALESCE(completed_at, ?)
         WHERE session_id = ? AND state = ? AND owner_id = ?
           AND scheduler_epoch = ? AND generation = ?`,
      );
      const failRuntimeJob = this.database.prepare(
        `UPDATE queue_jobs
         SET state = 'failed', lease_owner_id = NULL, lease_epoch = NULL,
             lease_expires_at_ms = NULL, updated_at = ?
         WHERE job_id = ? AND recovery_policy = 'interrupt'
           AND state IN ('queued', 'running')`,
      );
      const interrupted: RuntimeSessionRecord[] = [];
      for (const row of rows) {
        if (
          update.run(
            now,
            now,
            now,
            row.session_id,
            row.state,
            row.owner_id,
            row.scheduler_epoch,
            row.generation,
          ).changes !== 1
        ) {
          throw new AgentHostConflictError(
            "A runtime session changed during startup reconciliation.",
          );
        }
        failRuntimeJob.run(now, runtimeSessionJobId(row.session_id));
        const updated = runtimeSession(this.runtimeSessionRow(row.session_id)!);
        this.appendRuntimeSessionEvent(
          row.session_id,
          updated.version,
          "runtime.session.interrupted",
          {
            sessionId: row.session_id,
            state: "interrupted",
            generation: row.generation,
            failureCode: "host_restarted",
          },
          now,
        );
        interrupted.push(updated);
      }
      return interrupted;
    }).immediate();
  }

  transitionState(input: StateTransitionInput): StateTransitionResult {
    assertRuntimeIdempotencyKey(input.idempotencyKey);
    const method = "state.transition";
    const hash = payloadHash(input.commandPayload);
    const commandKey = durableCommandKey(input.idempotencyKey);
    return this.database.transaction(() => {
      const existing = this.database
        .prepare(
          "SELECT payload_hash, state, result_json FROM durable_commands WHERE idempotency_key = ?",
        )
        .get(commandKey) as CommandRow | undefined;
      if (existing) {
        if (existing.payload_hash !== hash) {
          throw new AgentHostConflictError(
            "The idempotency key was already used with a different payload.",
          );
        }
        if (existing.state !== "completed" || !existing.result_json) {
          throw new AgentHostConflictError("The idempotent command is not complete.");
        }
        return {
          ...(JSON.parse(existing.result_json) as Omit<StateTransitionResult, "replayed">),
          replayed: true,
        };
      }

      const now = new Date().toISOString();
      this.database
        .prepare(
          `INSERT INTO durable_commands(
             idempotency_key, method, payload_hash, state, created_at, updated_at
           ) VALUES (?, ?, ?, 'in_progress', ?, ?)`,
        )
        .run(commandKey, method, hash, now, now);

      const current = this.database
        .prepare(
          `SELECT state, version, payload_json FROM aggregate_states
           WHERE aggregate_type = ? AND aggregate_id = ?`,
        )
        .get(input.aggregateType, input.aggregateId) as AggregateRow | undefined;
      const currentVersion = current?.version ?? 0;
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== currentVersion
      ) {
        throw new AgentHostConflictError("The aggregate version changed before transition.");
      }
      const version = currentVersion + 1;
      this.database
        .prepare(
          `INSERT INTO aggregate_states(
             aggregate_type, aggregate_id, state, version, payload_json, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(aggregate_type, aggregate_id) DO UPDATE SET
             state = excluded.state,
             version = excluded.version,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.aggregateType,
          input.aggregateId,
          input.nextState,
          version,
          canonicalJson(input.statePayload ?? {}),
          now,
        );
      if (input.failPoint === "after-state") {
        throw new Error("Injected failure after aggregate state update.");
      }

      const eventId = randomUUID();
      const eventResult = this.database
        .prepare(
          `INSERT INTO outbox_events(
             event_id, aggregate_type, aggregate_id, aggregate_version,
             event_type, payload_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          input.aggregateType,
          input.aggregateId,
          version,
          input.eventType,
          canonicalJson(input.eventPayload ?? {}),
          now,
        );
      if (input.failPoint === "after-outbox") {
        throw new Error("Injected failure after outbox append.");
      }

      const result: StateTransitionResult = {
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        state: input.nextState,
        version,
        eventId,
        outboxSequence: Number(eventResult.lastInsertRowid),
        replayed: false,
      };
      this.database
        .prepare(
          `UPDATE durable_commands
           SET state = 'completed', result_json = ?, updated_at = ?
           WHERE idempotency_key = ?`,
        )
        .run(canonicalJson({ ...result, replayed: false }), now, commandKey);
      return result;
    }).immediate();
  }

  aggregateState(
    aggregateType: string,
    aggregateId: string,
  ): { state: string; version: number; payload: unknown } | undefined {
    const row = this.database
      .prepare(
        `SELECT state, version, payload_json FROM aggregate_states
         WHERE aggregate_type = ? AND aggregate_id = ?`,
      )
      .get(aggregateType, aggregateId) as AggregateRow | undefined;
    return row
      ? { state: row.state, version: row.version, payload: JSON.parse(row.payload_json) }
      : undefined;
  }

  listOutbox(afterSequence = 0, limit = 100): OutboxEventRecord[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.database
      .prepare(
        `SELECT sequence, event_id, aggregate_type, aggregate_id, aggregate_version,
                event_type, payload_json, created_at, published_at
         FROM outbox_events
         WHERE sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(afterSequence, boundedLimit) as OutboxRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      eventId: row.event_id,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: row.aggregate_version,
      eventType: row.event_type,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
      ...(row.published_at ? { publishedAt: row.published_at } : {}),
    }));
  }

  acknowledgeOutbox(sequence: number, timestamp = new Date().toISOString()): boolean {
    return (
      this.database
        .prepare(
          `UPDATE outbox_events SET published_at = COALESCE(published_at, ?)
           WHERE sequence = ?`,
        )
        .run(timestamp, sequence).changes === 1
    );
  }

  migrateJson(
    sourceText: string,
    mode: "dry-run" | "commit",
    idempotencyKey?: string,
  ): JsonMigrationResult {
    if (Buffer.byteLength(sourceText, "utf8") > 50 * 1024 * 1024) {
      throw new AgentHostIntegrityError("The migration source exceeds the 50 MiB limit.");
    }
    const prepared = prepareJsonMigration(sourceText);
    if (mode === "dry-run") {
      return { mode: "dry-run", ...prepared.summary };
    }

    const runId = idempotencyKey
      ? `migration:${sha256(idempotencyKey)}`
      : randomUUID();
    const existing = this.database
      .prepare(
        `SELECT source_version, source_hash, imported_hash, source_size_bytes,
                record_count, collection_counts_json, state
         FROM migration_runs WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          source_version: number;
          source_hash: string;
          imported_hash: string;
          source_size_bytes: number;
          record_count: number;
          collection_counts_json: string;
          state: "committed" | "rolled_back";
        }
      | undefined;
    if (existing) {
      if (existing.source_hash !== prepared.summary.sourceHash) {
        throw new AgentHostConflictError(
          "The migration idempotency key was already used with different source data.",
        );
      }
      if (existing.state !== "committed") {
        throw new AgentHostConflictError("The migration idempotency key belongs to a rolled-back import.");
      }
      return {
        runId,
        mode: "committed",
        sourceVersion: existing.source_version,
        sourceHash: existing.source_hash,
        importedHash: existing.imported_hash,
        sourceSizeBytes: existing.source_size_bytes,
        recordCount: existing.record_count,
        collectionCounts: JSON.parse(existing.collection_counts_json) as Record<string, number>,
      };
    }
    const now = new Date().toISOString();
    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO migration_runs(
             run_id, source_version, source_hash, imported_hash, source_size_bytes,
             record_count, collection_counts_json, snapshot_json, state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
        )
        .run(
          runId,
          prepared.summary.sourceVersion,
          prepared.summary.sourceHash,
          prepared.summary.importedHash,
          prepared.summary.sourceSizeBytes,
          prepared.summary.recordCount,
          canonicalJson(prepared.summary.collectionCounts),
          prepared.snapshot,
          now,
          now,
        );
      const insert = this.database.prepare(
        `INSERT INTO migration_records(
           run_id, collection_name, ordinal, record_key, record_hash, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const record of prepared.records) {
        insert.run(
          runId,
          record.collection,
          record.ordinal,
          record.key,
          record.hash,
          record.payload,
        );
      }
    }).immediate();

    const roundTrip = this.migrationSnapshot(runId);
    if (!roundTrip || sha256(roundTrip) !== prepared.summary.importedHash) {
      this.rollbackMigration(runId);
      throw new AgentHostIntegrityError("The SQLite migration round-trip checksum did not match.");
    }
    return { runId, mode: "committed", ...prepared.summary };
  }

  migrationSnapshot(runId: string): string | undefined {
    const row = this.database
      .prepare(
        "SELECT snapshot_json FROM migration_runs WHERE run_id = ? AND state = 'committed'",
      )
      .get(runId) as { snapshot_json: string | null } | undefined;
    return row?.snapshot_json ?? undefined;
  }

  rollbackMigration(runId: string): boolean {
    return this.database.transaction(() => {
      const deleted = this.database
        .prepare("DELETE FROM migration_records WHERE run_id = ?")
        .run(runId);
      const updated = this.database
        .prepare(
          `UPDATE migration_runs
           SET state = 'rolled_back', snapshot_json = NULL, updated_at = ?
           WHERE run_id = ? AND state = 'committed'`,
        )
        .run(new Date().toISOString(), runId);
      return updated.changes === 1 && deleted.changes >= 0;
    }).immediate();
  }

  migrationRecordCount(runId: string): number {
    const row = this.database
      .prepare("SELECT COUNT(*) AS count FROM migration_records WHERE run_id = ?")
      .get(runId) as { count: number };
    return row.count;
  }

  async backup(destination: string): Promise<void> {
    const resolved = path.resolve(destination);
    mkdirSync(path.dirname(resolved), { recursive: true });
    await this.database.backup(resolved);
  }

  close(): void {
    if (!this.database.open) return;
    this.database.pragma("wal_checkpoint(TRUNCATE)");
    this.database.close();
  }

  private applyMigrations(databasePath: string): number {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    const row = this.database
      .prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations")
      .get() as { version: number };
    if (
      row.version > 0 &&
      row.version < AGENT_HOST_SCHEMA_VERSION
    ) {
      this.ensurePreMigrationBackup(
        databasePath,
        row.version,
        AGENT_HOST_SCHEMA_VERSION,
      );
    }
    if (row.version > AGENT_HOST_SCHEMA_VERSION) {
      throw new AgentHostIntegrityError(
        "The Agent Host database was created by a newer schema version.",
      );
    }

    for (const migration of MIGRATIONS) {
      const existing = this.database
        .prepare("SELECT checksum FROM schema_migrations WHERE version = ?")
        .get(migration.version) as { checksum: string } | undefined;
      if (existing) {
        if (existing.checksum !== migration.checksum) {
          throw new AgentHostIntegrityError("An applied Agent Host migration checksum changed.");
        }
        continue;
      }
      this.database.transaction(() => {
        this.database.exec(migration.sql);
        this.database
          .prepare(
            "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (?, ?, ?)",
          )
          .run(migration.version, migration.checksum, new Date().toISOString());
      }).immediate();
    }
    return AGENT_HOST_SCHEMA_VERSION;
  }

  private ensurePreMigrationBackup(
    databasePath: string,
    fromVersion: number,
    toVersion: number,
  ): void {
    const destination =
      `${databasePath}.pre-v${fromVersion}-to-v${toVersion}.bak`;
    if (!existsSync(destination)) {
      this.database.pragma("wal_checkpoint(FULL)");
      this.database.prepare("VACUUM INTO ?").run(destination);
    }

    const backup = new Database(destination, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const integrity = String(
        backup.pragma("quick_check", { simple: true }),
      );
      const version = (
        backup
          .prepare(
            "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
          )
          .get() as { version: number }
      ).version;
      if (integrity !== "ok" || version !== fromVersion) {
        throw new AgentHostIntegrityError(
          "The pre-migration Agent Host backup could not be verified.",
        );
      }
    } finally {
      backup.close();
    }
  }

  private assertLeaseFence(
    leaseName: string,
    ownerId: string,
    epoch: number,
    nowMs: number,
  ): void {
    const row = this.database
      .prepare(
        `SELECT lease_name, owner_id, epoch, expires_at_ms
         FROM scheduler_leases
         WHERE lease_name = ? AND owner_id = ? AND epoch = ? AND expires_at_ms > ?`,
      )
      .get(leaseName, ownerId, epoch, nowMs) as LeaseRow | undefined;
    if (!row) throw new AgentHostConflictError("The scheduler lease fence is no longer valid.");
  }

  private runtimeSessionRow(
    sessionId: string,
  ): RuntimeSessionRow | undefined {
    return this.database
      .prepare(
        `SELECT ${RUNTIME_SESSION_COLUMNS}
         FROM runtime_sessions WHERE session_id = ?`,
      )
      .get(sessionId) as RuntimeSessionRow | undefined;
  }

  private replayRuntimeCommand<T>(
    idempotencyKey: string,
    hash: string,
  ): T | undefined {
    const commandKey = durableCommandKey(idempotencyKey);
    const existing = this.database
      .prepare(
        "SELECT payload_hash, state, result_json FROM durable_commands WHERE idempotency_key = ?",
      )
      .get(commandKey) as CommandRow | undefined;
    if (!existing) return undefined;
    if (existing.payload_hash !== hash) {
      throw new AgentHostConflictError(
        "The idempotency key was already used with a different payload.",
      );
    }
    if (existing.state !== "completed" || !existing.result_json) {
      throw new AgentHostConflictError(
        "The idempotent runtime command is not complete.",
      );
    }
    return JSON.parse(existing.result_json) as T;
  }

  private insertRuntimeCommand(
    method: string,
    idempotencyKey: string,
    hash: string,
    timestamp: string,
  ): void {
    const commandKey = durableCommandKey(idempotencyKey);
    this.database
      .prepare(
        `INSERT INTO durable_commands(
           idempotency_key, method, payload_hash, state, created_at, updated_at
         ) VALUES (?, ?, ?, 'in_progress', ?, ?)`,
      )
      .run(commandKey, method, hash, timestamp, timestamp);
  }

  private completeRuntimeCommand(
    idempotencyKey: string,
    result: unknown,
    timestamp: string,
  ): void {
    const commandKey = durableCommandKey(idempotencyKey);
    this.database
      .prepare(
        `UPDATE durable_commands
         SET state = 'completed', result_json = ?, updated_at = ?
         WHERE idempotency_key = ? AND state = 'in_progress'`,
      )
      .run(canonicalJson(result), timestamp, commandKey);
  }

  private appendRuntimeSessionEvent(
    sessionId: string,
    aggregateVersion: number,
    eventType: string,
    payload: unknown,
    timestamp: string,
  ): { eventId: string; sequence: number } {
    const eventId = randomUUID();
    const result = this.database
      .prepare(
        `INSERT INTO outbox_events(
           event_id, aggregate_type, aggregate_id, aggregate_version,
           event_type, payload_json, created_at
         ) VALUES (?, 'runtime-session', ?, ?, ?, ?, ?)`,
      )
      .run(
        eventId,
        sessionId,
        aggregateVersion,
        eventType,
        canonicalJson(payload),
        timestamp,
      );
    return { eventId, sequence: Number(result.lastInsertRowid) };
  }

  private finishJob(input: {
    jobId: string;
    schedulerLeaseName: string;
    ownerId: string;
    epoch: number;
    nextState: "completed" | "cancelled";
    nowMs?: number;
  }): boolean {
    const nowMs = input.nowMs ?? Date.now();
    return this.database.transaction(() => {
      this.assertLeaseFence(
        input.schedulerLeaseName,
        input.ownerId,
        input.epoch,
        nowMs,
      );
      return this.finishClaimedJob({
        jobId: input.jobId,
        ownerId: input.ownerId,
        epoch: input.epoch,
        nextState: input.nextState,
        nowMs,
      });
    }).immediate();
  }

  private finishClaimedJob(input: {
    jobId: string;
    ownerId: string;
    epoch: number;
    nextState: "completed" | "failed" | "cancelled";
    nowMs: number;
  }): boolean {
    return (
      this.database
        .prepare(
          `UPDATE queue_jobs
           SET state = ?, lease_owner_id = NULL, lease_epoch = NULL,
               lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          input.nextState,
          new Date(input.nowMs).toISOString(),
          input.jobId,
          input.ownerId,
          input.epoch,
          input.nowMs,
        ).changes === 1
    );
  }
}

function leaseResult(row: LeaseRow, acquired: boolean): LeaseResult {
  return {
    acquired,
    leaseName: row.lease_name,
    ownerId: row.owner_id,
    epoch: row.epoch,
    expiresAt: new Date(row.expires_at_ms).toISOString(),
  };
}

function assertPositiveDuration(value: number): void {
  if (!Number.isFinite(value) || value < 1_000 || value > 24 * 60 * 60 * 1_000) {
    throw new AgentHostConflictError("Lease duration must be between 1 second and 24 hours.");
  }
}

function queueJob(row: QueueJobRow): QueueJobRecord {
  return {
    jobId: row.job_id,
    jobType: row.job_type,
    payload: JSON.parse(row.payload_json),
    state: row.state,
    recoveryPolicy: row.recovery_policy,
    availableAt: new Date(row.available_at_ms).toISOString(),
    ...(row.lease_owner_id ? { leaseOwnerId: row.lease_owner_id } : {}),
    ...(row.lease_epoch !== null ? { leaseEpoch: row.lease_epoch } : {}),
    ...(row.lease_expires_at_ms !== null
      ? { leaseExpiresAt: new Date(row.lease_expires_at_ms).toISOString() }
      : {}),
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runtimeSessionJobId(sessionId: string): string {
  return `runtime:${sessionId}`;
}

const RUNTIME_SESSION_COLUMNS = `
  session_id, runtime_kind, runtime_profile_id, runtime_profile_revision,
  model_profile_id, model_profile_revision,
  project_id, thread_id, run_id, task_id, attempt_id, agent_session_id,
  workspace_binding_id, permission_policy_id, permission_policy_hash,
  effective_sandbox,
  requested_model, resolved_model, requested_reasoning, resolved_reasoning,
  prompt_hash, prompt_byte_count,
  owner_id, scheduler_epoch, generation, state, version, process_id, exit_code,
  failure_code, failure_detail, last_output_sequence,
  output_checkpoint_sequence, output_checkpoint_hash, final_response_json,
  reported_usage_json, created_at, updated_at, started_at,
  cancel_requested_at, cancelled_at, interrupted_at, completed_at
`;

const RUNTIME_REASONING_EFFORTS = new Set<RuntimeReasoningEffort>([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const RUNTIME_TRANSITIONS: Readonly<
  Record<RuntimeSessionState, ReadonlySet<RuntimeSessionState>>
> = {
  queued: new Set(["starting", "cancelling"]),
  starting: new Set(["running", "cancelling", "failed", "interrupted"]),
  running: new Set(["cancelling", "completed", "failed", "interrupted"]),
  cancelling: new Set(["cancelled", "failed", "interrupted"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  interrupted: new Set(),
};

function runtimeSession(row: RuntimeSessionRow): RuntimeSessionRecord {
  return {
    sessionId: row.session_id,
    runtimeKind: row.runtime_kind,
    runtimeProfileId: row.runtime_profile_id,
    runtimeProfileRevision: row.runtime_profile_revision,
    modelProfileId: row.model_profile_id,
    modelProfileRevision: row.model_profile_revision,
    projectId: row.project_id,
    threadId: row.thread_id,
    ...(row.run_id ? { runId: row.run_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
    ...(row.agent_session_id ? { agentSessionId: row.agent_session_id } : {}),
    workspaceBindingId: row.workspace_binding_id,
    permissionPolicyId: row.permission_policy_id,
    permissionPolicyHash: row.permission_policy_hash,
    effectiveSandbox: row.effective_sandbox,
    requestedModel: row.requested_model,
    resolvedModel: row.resolved_model,
    requestedReasoning: row.requested_reasoning,
    resolvedReasoning: row.resolved_reasoning,
    promptHash: row.prompt_hash,
    promptByteCount: row.prompt_byte_count,
    ownerId: row.owner_id,
    schedulerEpoch: row.scheduler_epoch,
    generation: row.generation,
    state: row.state,
    version: row.version,
    ...(row.process_id !== null ? { processId: row.process_id } : {}),
    ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.failure_detail
      ? { sanitizedFailureDetail: row.failure_detail }
      : {}),
    lastOutputSequence: row.last_output_sequence,
    outputCheckpoint: {
      sequence: row.output_checkpoint_sequence,
      ...(row.output_checkpoint_hash
        ? { hash: row.output_checkpoint_hash }
        : {}),
    },
    ...(row.final_response_json
      ? {
          sanitizedFinalResponse: JSON.parse(
            row.final_response_json,
          ) as RuntimeFinalResponse,
        }
      : {}),
    ...(row.reported_usage_json
      ? {
          sanitizedReportedUsage: JSON.parse(
            row.reported_usage_json,
          ) as RuntimeReportedUsage,
        }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.cancel_requested_at
      ? { cancelRequestedAt: row.cancel_requested_at }
      : {}),
    ...(row.cancelled_at ? { cancelledAt: row.cancelled_at } : {}),
    ...(row.interrupted_at ? { interruptedAt: row.interrupted_at } : {}),
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function assertRuntimeSessionStartInput(
  input: RuntimeSessionStartInput,
): void {
  assertRuntimeIdentifier(input.sessionId, "Runtime session ID");
  if (input.runtimeKind !== "codex-cli") {
    throw new AgentHostConflictError(
      "Only the Codex CLI runtime is supported by this schema.",
    );
  }
  assertRuntimeIdentifier(input.runtimeProfileId, "Runtime profile ID");
  assertPositiveInteger(
    input.runtimeProfileRevision,
    "Runtime profile revision",
  );
  assertRuntimeIdentifier(input.modelProfileId, "Model profile ID");
  assertPositiveInteger(input.modelProfileRevision, "Model profile revision");
  assertRuntimeIdentifier(input.projectId, "Project ID");
  assertRuntimeIdentifier(input.threadId, "Thread ID");
  if (input.runId) assertRuntimeIdentifier(input.runId, "Run ID");
  if (input.taskId) assertRuntimeIdentifier(input.taskId, "Task ID");
  if (input.attemptId) {
    assertRuntimeIdentifier(input.attemptId, "Attempt ID");
  }
  if (input.agentSessionId) {
    assertRuntimeIdentifier(input.agentSessionId, "Agent session ID");
  }
  assertRuntimeIdentifier(
    input.workspaceBindingId,
    "Workspace binding ID",
  );
  assertRuntimeIdentifier(
    input.permissionPolicyId,
    "Permission policy ID",
  );
  assertRuntimeHash(
    input.permissionPolicyHash,
    "Permission policy hash",
  );
  if (input.effectiveSandbox !== "read-only") {
    throw new AgentHostConflictError(
      "The effective runtime sandbox must be read-only.",
    );
  }
  assertRuntimeModel(input.requestedModel);
  assertRuntimeModel(input.resolvedModel);
  if (
    !RUNTIME_REASONING_EFFORTS.has(input.requestedReasoning) ||
    !RUNTIME_REASONING_EFFORTS.has(input.resolvedReasoning)
  ) {
    throw new AgentHostConflictError(
      "The runtime reasoning provenance is invalid.",
    );
  }
  assertRuntimeHash(input.promptHash, "Prompt hash");
  if (
    !Number.isInteger(input.promptByteCount) ||
    input.promptByteCount < 0 ||
    input.promptByteCount > 50 * 1024 * 1024
  ) {
    throw new AgentHostConflictError(
      "The prompt byte count is invalid.",
    );
  }
  assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
  assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
  assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
  assertPositiveInteger(input.generation ?? 1, "Runtime generation");
  assertRuntimeIdempotencyKey(input.idempotencyKey);
}

function assertRuntimeSessionTransitionInput(
  input: RuntimeSessionTransitionInput,
): void {
  assertRuntimeIdentifier(input.sessionId, "Runtime session ID");
  assertRuntimeIdentifier(input.schedulerLeaseName, "Scheduler lease name");
  assertRuntimeIdentifier(input.ownerId, "Runtime owner ID");
  assertPositiveInteger(input.schedulerEpoch, "Scheduler epoch");
  assertPositiveInteger(input.generation, "Runtime generation");
  assertRuntimeIdempotencyKey(input.idempotencyKey);
  if (input.processId !== undefined) {
    assertPositiveInteger(input.processId, "Runtime process ID");
  }
  if (
    input.exitCode !== undefined &&
    (!Number.isInteger(input.exitCode) ||
      input.exitCode < -2_147_483_648 ||
      input.exitCode > 2_147_483_647)
  ) {
    throw new AgentHostConflictError("The runtime exit code is invalid.");
  }
  if (input.failureCode !== undefined) {
    if (
      !/^[a-z0-9][a-z0-9._-]{0,159}$/i.test(input.failureCode)
    ) {
      throw new AgentHostConflictError(
        "The runtime failure code is invalid.",
      );
    }
  }
  if (input.sanitizedFailureDetail !== undefined) {
    assertSanitizedText(
      input.sanitizedFailureDetail,
      "The sanitized runtime failure detail",
      2_000,
    );
  }
  if (input.lastOutputSequence !== undefined) {
    assertNonnegativeInteger(
      input.lastOutputSequence,
      "Last runtime output sequence",
    );
  }
  if (input.outputCheckpoint) {
    assertNonnegativeInteger(
      input.outputCheckpoint.sequence,
      "Runtime output checkpoint sequence",
    );
    if (input.outputCheckpoint.hash) {
      assertRuntimeHash(
        input.outputCheckpoint.hash,
        "Runtime output checkpoint hash",
      );
    }
  }
  if (input.sanitizedFinalResponse) {
    assertExactObjectKeys(
      input.sanitizedFinalResponse,
      new Set(["text", "finishReason"]),
      "The sanitized final response",
    );
    assertSanitizedText(
      input.sanitizedFinalResponse.text,
      "The sanitized final response",
      256 * 1024,
    );
    if (
      !["stop", "length", "error", "cancelled"].includes(
        input.sanitizedFinalResponse.finishReason,
      )
    ) {
      throw new AgentHostConflictError(
        "The runtime final response reason is invalid.",
      );
    }
  }
  if (input.sanitizedReportedUsage) {
    assertRuntimeReportedUsage(input.sanitizedReportedUsage);
  }
  if (
    input.terminalJobState !== undefined &&
    !["completed", "failed", "cancelled"].includes(
      input.terminalJobState,
    )
  ) {
    throw new AgentHostConflictError(
      "The runtime terminal job state is invalid.",
    );
  }
}

function assertRuntimeTransition(
  current: RuntimeSessionRow,
  input: RuntimeSessionTransitionInput,
): void {
  if (!RUNTIME_TRANSITIONS[current.state].has(input.nextState)) {
    throw new AgentHostConflictError(
      `Runtime session cannot transition from '${current.state}' to '${input.nextState}'.`,
    );
  }
  if (input.nextState === "running") {
    if (input.processId === undefined) {
      throw new AgentHostConflictError(
        "A running runtime session requires a process ID.",
      );
    }
    if (
      current.process_id !== null &&
      current.process_id !== input.processId
    ) {
      throw new AgentHostConflictError(
        "The runtime process identity cannot change.",
      );
    }
  } else if (input.processId !== undefined) {
    throw new AgentHostConflictError(
      "A process ID can only be recorded when entering the running state.",
    );
  }
  const terminal = isTerminalRuntimeState(input.nextState);
  if (!terminal && (input.exitCode !== undefined || input.failureCode)) {
    throw new AgentHostConflictError(
      "Exit metadata is allowed only for a terminal runtime state.",
    );
  }
  if (!terminal && input.sanitizedFailureDetail) {
    throw new AgentHostConflictError(
      "Failure detail is allowed only for a terminal runtime state.",
    );
  }
  if (input.nextState === "completed" && input.exitCode !== 0) {
    throw new AgentHostConflictError(
      "A completed runtime session requires exit code 0.",
    );
  }
  if (
    (input.nextState === "failed" || input.nextState === "interrupted") &&
    !input.failureCode
  ) {
    throw new AgentHostConflictError(
      "Failed and interrupted runtime sessions require a failure code.",
    );
  }
  if (
    input.nextState !== "failed" &&
    input.nextState !== "interrupted" &&
    input.failureCode
  ) {
    throw new AgentHostConflictError(
      "Only failed or interrupted runtime sessions can store a failure code.",
    );
  }
  if (
    input.nextState !== "failed" &&
    input.nextState !== "interrupted" &&
    input.sanitizedFailureDetail
  ) {
    throw new AgentHostConflictError(
      "Only failed or interrupted runtime sessions can store failure detail.",
    );
  }
  if (
    input.lastOutputSequence !== undefined &&
    input.lastOutputSequence < current.last_output_sequence
  ) {
    throw new AgentHostConflictError(
      "The runtime output sequence cannot move backwards.",
    );
  }
  const lastOutputSequence =
    input.lastOutputSequence ?? current.last_output_sequence;
  if (input.outputCheckpoint) {
    if (
      input.outputCheckpoint.sequence <
      current.output_checkpoint_sequence
    ) {
      throw new AgentHostConflictError(
        "The runtime output checkpoint cannot move backwards.",
      );
    }
    if (input.outputCheckpoint.sequence > lastOutputSequence) {
      throw new AgentHostConflictError(
        "The runtime output checkpoint cannot exceed the last output sequence.",
      );
    }
    if (
      input.outputCheckpoint.sequence > 0 &&
      !input.outputCheckpoint.hash
    ) {
      throw new AgentHostConflictError(
        "A non-empty runtime output checkpoint requires a hash.",
      );
    }
  }
  if (
    input.sanitizedFinalResponse &&
    input.nextState !== "completed"
  ) {
    throw new AgentHostConflictError(
      "Only a completed runtime session can store a final response.",
    );
  }
  if (input.sanitizedReportedUsage && !terminal) {
    throw new AgentHostConflictError(
      "Reported usage is allowed only for a terminal runtime state.",
    );
  }
  if (input.terminalJobState && !terminal) {
    throw new AgentHostConflictError(
      "A runtime job can only finish with a terminal session transition.",
    );
  }
}

function isTerminalRuntimeState(state: RuntimeSessionState): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "cancelled" ||
    state === "interrupted"
  );
}

function assertRuntimeIdentifier(value: string, label: string): void {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 300 ||
    /[\0\r\n]/.test(value)
  ) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertRuntimeModel(value: string): void {
  if (
    !value ||
    value.length > 300 ||
    !/^[a-zA-Z0-9._:/-]+$/.test(value)
  ) {
    throw new AgentHostConflictError("The runtime model ID is invalid.");
  }
}

function assertRuntimeHash(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/i.test(value)) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertSanitizedText(
  value: string,
  label: string,
  maximumBytes: number,
): void {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") > maximumBytes ||
    value.includes("\0")
  ) {
    throw new AgentHostConflictError(`${label} is invalid.`);
  }
}

function assertNonnegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AgentHostConflictError(`${label} must be a nonnegative integer.`);
  }
}

function assertRuntimeReportedUsage(usage: RuntimeReportedUsage): void {
  assertExactObjectKeys(
    usage,
    new Set([
      "source",
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cachedInputTokens",
      "reasoningTokens",
    ]),
    "The runtime usage report",
  );
  if (Buffer.byteLength(canonicalJson(usage), "utf8") > 4 * 1024) {
    throw new AgentHostConflictError(
      "The runtime usage report is too large.",
    );
  }
  if (usage.source !== "cli_reported" && usage.source !== "unavailable") {
    throw new AgentHostConflictError(
      "The runtime usage source is invalid.",
    );
  }
  const values = [
    usage.inputTokens,
    usage.outputTokens,
    usage.totalTokens,
    usage.cachedInputTokens,
    usage.reasoningTokens,
  ].filter((value): value is number => value !== undefined);
  if (
    values.some(
      (value) =>
        !Number.isSafeInteger(value) ||
        value < 0 ||
        value > 1_000_000_000_000_000,
    )
  ) {
    throw new AgentHostConflictError(
      "Runtime usage token counts must be nonnegative integers.",
    );
  }
  if (
    usage.source === "unavailable" &&
    values.length > 0
  ) {
    throw new AgentHostConflictError(
      "Unavailable runtime usage cannot contain token counts.",
    );
  }
  if (
    usage.totalTokens !== undefined &&
    usage.inputTokens !== undefined &&
    usage.outputTokens !== undefined &&
    usage.totalTokens < usage.inputTokens + usage.outputTokens
  ) {
    throw new AgentHostConflictError(
      "Runtime total tokens cannot be less than input plus output tokens.",
    );
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AgentHostConflictError(`${label} must be a positive integer.`);
  }
}

function assertExactObjectKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowedKeys.has(key))
  ) {
    throw new AgentHostConflictError(`${label} has an invalid shape.`);
  }
}

function assertRuntimeIdempotencyKey(value: string): void {
  if (
    typeof value !== "string" ||
    !/^(?!((?:sk|api[-_]?key|token|bearer|password|secret)[._:-]))[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/i.test(
      value,
    )
  ) {
    throw new AgentHostConflictError(
      "The runtime idempotency key is invalid.",
    );
  }
}

function durableCommandKey(idempotencyKey: string): string {
  assertRuntimeIdempotencyKey(idempotencyKey);
  return sha256(`ari-idempotency-v1\0${idempotencyKey}`);
}

function prepareJsonMigration(sourceText: string) {
  let value: unknown;
  try {
    value = JSON.parse(sourceText);
  } catch (error) {
    throw new AgentHostIntegrityError("The JSON migration source is invalid.", {
      cause: error,
    });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentHostIntegrityError("The JSON migration source must be an object.");
  }
  const root = value as Record<string, unknown>;
  if (root.version !== 3) {
    throw new AgentHostIntegrityError("Only validated Ari JSON schema version 3 can be imported.");
  }
  const requiredCollections = [
    "projects",
    "threads",
    "messages",
    "runs",
    "runTasks",
    "runEvents",
    "usageEntries",
    "providerStatuses",
    "providerConnections",
    "modelProfiles",
    "runtimeProfiles",
    "agentDefinitions",
    "agentSessions",
    "workspaceBindings",
    "registryEvents",
  ] as const;
  for (const collection of requiredCollections) {
    if (!Array.isArray(root[collection])) {
      throw new AgentHostIntegrityError(
        `Ari JSON v3 collection '${collection}' is missing or invalid.`,
      );
    }
  }
  if (!root.settings || typeof root.settings !== "object" || Array.isArray(root.settings)) {
    throw new AgentHostIntegrityError("Ari JSON v3 settings are missing or invalid.");
  }
  const snapshot = canonicalJson(root);
  const collectionCounts: Record<string, number> = {};
  const records: Array<{
    collection: string;
    ordinal: number;
    key: string;
    hash: string;
    payload: string;
  }> = [];
  for (const [collection, candidate] of Object.entries(root)) {
    const values = Array.isArray(candidate)
      ? candidate
      : collection === "settings"
        ? [candidate]
        : [];
    if (values.length === 0) continue;
    collectionCounts[collection] = values.length;
    values.forEach((record, ordinal) => {
      const payload = canonicalJson(record);
      const recordKey =
        record && typeof record === "object" && !Array.isArray(record) &&
        typeof (record as Record<string, unknown>).id === "string"
          ? String((record as Record<string, unknown>).id)
          : `${collection}:${ordinal}`;
      records.push({
        collection,
        ordinal,
        key: recordKey,
        hash: sha256(payload),
        payload,
      });
    });
  }
  const hash = sha256(snapshot);
  return {
    snapshot,
    records,
    summary: {
      sourceVersion: 3,
      sourceHash: hash,
      importedHash: hash,
      sourceSizeBytes: Buffer.byteLength(sourceText, "utf8"),
      recordCount: records.length,
      collectionCounts,
    },
  };
}

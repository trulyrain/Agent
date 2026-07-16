import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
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

const MIGRATIONS = [
  {
    version: 1,
    sql: MIGRATION_ONE_SQL,
    checksum: sha256(MIGRATION_ONE_SQL),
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
  availableAt: string;
  leaseOwnerId?: string;
  leaseEpoch?: number;
  leaseExpiresAt?: string;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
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
  available_at_ms: number;
  lease_owner_id: string | null;
  lease_epoch: number | null;
  lease_expires_at_ms: number | null;
  attempt_count: number;
  created_at: string;
  updated_at: string;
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
      this.schemaVersion = this.applyMigrations();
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
        .prepare("DELETE FROM scheduler_leases WHERE lease_name = ? AND owner_id = ? AND epoch = ?")
        .run(leaseName, ownerId, epoch).changes === 1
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
    availableAtMs?: number;
  }): QueueJobRecord {
    const nowMs = Date.now();
    const availableAtMs = input.availableAtMs ?? nowMs;
    const payload = canonicalJson(input.payload);
    return this.database.transaction(() => {
      const current = this.database
        .prepare(
          `SELECT job_id, job_type, payload_json, state, available_at_ms,
                  lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                  created_at, updated_at
           FROM queue_jobs WHERE job_id = ?`,
        )
        .get(input.jobId) as QueueJobRow | undefined;
      if (current) {
        if (current.job_type !== input.jobType || current.payload_json !== payload) {
          throw new AgentHostConflictError("The queue job ID was already used with a different payload.");
        }
        return queueJob(current);
      }
      const now = new Date(nowMs).toISOString();
      this.database
        .prepare(
          `INSERT INTO queue_jobs(
             job_id, job_type, payload_json, state, available_at_ms, created_at, updated_at
           ) VALUES (?, ?, ?, 'queued', ?, ?, ?)`,
        )
        .run(input.jobId, input.jobType, payload, availableAtMs, now, now);
      return queueJob(
        this.database
          .prepare(
            `SELECT job_id, job_type, payload_json, state, available_at_ms,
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
          `SELECT job_id, job_type, payload_json, state, available_at_ms,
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
           SET state = ?, available_at_ms = ?, lease_owner_id = NULL,
               lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
           WHERE job_id = ? AND state = 'running'
             AND lease_owner_id = ? AND lease_epoch = ? AND lease_expires_at_ms > ?`,
        )
        .run(
          retry ? "queued" : "failed",
          retry ? nowMs + input.retryDelayMs! : nowMs,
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
         SET state = 'queued', available_at_ms = ?, lease_owner_id = NULL,
             lease_epoch = NULL, lease_expires_at_ms = NULL, updated_at = ?
         WHERE state = 'running' AND lease_expires_at_ms <= ?`,
      )
      .run(nowMs, new Date(nowMs).toISOString(), nowMs).changes;
  }

  getJob(jobId: string): QueueJobRecord | undefined {
    const row = this.database
      .prepare(
        `SELECT job_id, job_type, payload_json, state, available_at_ms,
                lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
                created_at, updated_at
         FROM queue_jobs WHERE job_id = ?`,
      )
      .get(jobId) as QueueJobRow | undefined;
    return row ? queueJob(row) : undefined;
  }

  transitionState(input: StateTransitionInput): StateTransitionResult {
    const method = "state.transition";
    const hash = payloadHash(input.commandPayload);
    return this.database.transaction(() => {
      const existing = this.database
        .prepare(
          "SELECT payload_hash, state, result_json FROM durable_commands WHERE idempotency_key = ?",
        )
        .get(input.idempotencyKey) as CommandRow | undefined;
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
        .run(input.idempotencyKey, method, hash, now, now);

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
        .run(canonicalJson({ ...result, replayed: false }), now, input.idempotencyKey);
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

  private applyMigrations(): number {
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
            new Date(nowMs).toISOString(),
            input.jobId,
            input.ownerId,
            input.epoch,
            nowMs,
          ).changes === 1
      );
    }).immediate();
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

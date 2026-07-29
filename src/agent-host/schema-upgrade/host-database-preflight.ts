import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";

import Database from "better-sqlite3";

import { sqliteApplicationSchemaFingerprint } from "./sqlite-schema-fingerprint";

const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_DATABASE_IMAGE_BYTES = 512 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;
const MIN_SOURCE_SCHEMA_VERSION = 1;
const DEFAULT_LIVE_HEARTBEAT_WINDOW_MS = 30_000;
const migrationPreflightProofs = new WeakSet<object>();
const v5MigrationPreflightProofs = new WeakSet<object>();
const v6MigrationPreflightProofs = new WeakSet<object>();
const inspectionMetadata = new WeakMap<object, HostDatabaseInspectionMetadata>();

type HostDatabaseSchemaVersion = 1 | 2 | 3 | 4 | 5;
type HostDatabaseSchemaObjectType = "table" | "index" | "trigger";

const BASE_SCHEMA_OBJECTS = new Map<string, "table" | "index">([
  ["schema_migrations", "table"],
  ["host_instances", "table"],
  ["scheduler_leases", "table"],
  ["durable_commands", "table"],
  ["queue_jobs", "table"],
  ["queue_jobs_ready_idx", "index"],
  ["aggregate_states", "table"],
  ["outbox_events", "table"],
  ["outbox_events_unpublished_idx", "index"],
  ["migration_runs", "table"],
  ["migration_records", "table"],
]);
const SCHEMA_TWO_OBJECTS = new Map<string, "table" | "index">([
  ["runtime_sessions", "table"],
  ["runtime_sessions_state_idx", "index"],
  ["runtime_sessions_owner_idx", "index"],
  ["runtime_sessions_thread_idx", "index"],
]);
const SCHEMA_THREE_OBJECTS = new Map<string, "table" | "index">([
  ["runtime_terminal_commits", "table"],
  ["runtime_terminal_commits_recovery_idx", "index"],
]);
const SCHEMA_FOUR_OBJECTS = new Map<string, HostDatabaseSchemaObjectType>([
  ["runtime_session_result_consumer_immutable", "trigger"],
  ["runtime_session_result_consumer_required", "trigger"],
  ["runtime_terminal_consumers", "table"],
  ["outbox_events_terminal_tuple_unique", "index"],
  ["runtime_terminal_deliveries", "table"],
  ["runtime_terminal_deliveries_due_idx", "index"],
  ["runtime_terminal_deliveries_claim_idx", "index"],
  ["runtime_terminal_delivery_tuple_immutable", "trigger"],
  ["runtime_terminal_delivery_append_only", "trigger"],
  ["runtime_terminal_outbox_tuple_immutable", "trigger"],
]);
const SCHEMA_FIVE_OBJECTS = new Map<string, HostDatabaseSchemaObjectType>([
  ["runtime_sessions_identity_unique", "index"],
  ["runtime_controllers", "table"],
  ["runtime_controller_recovery_claims", "table"],
  ["runtime_controller_recovery_claims_owner_idx", "index"],
  ["runtime_controllers_state_idx", "index"],
  ["runtime_controllers_owner_idx", "index"],
  ["runtime_controllers_recovery_idx", "index"],
  ["runtime_controller_binding_immutable", "trigger"],
  ["runtime_controller_state_monotonic", "trigger"],
  ["runtime_controller_version_cas", "trigger"],
  ["runtime_controller_recovery_claim_monotonic", "trigger"],
  ["runtime_controller_recovery_claim_journal", "trigger"],
  ["runtime_controller_recovery_claims_append_only_update", "trigger"],
  ["runtime_controller_recovery_claims_append_only_delete", "trigger"],
  ["runtime_controller_empty_immutable", "trigger"],
  ["runtime_controller_append_only", "trigger"],
  ["runtime_controller_requires_active_session", "trigger"],
  ["runtime_session_terminal_requires_empty_controller", "trigger"],
]);

const BASE_TABLE_COLUMNS = new Map<string, readonly string[]>([
  ["schema_migrations", ["version", "checksum", "applied_at"]],
  ["host_instances", ["host_id", "process_id", "started_at", "heartbeat_at"]],
  ["scheduler_leases", ["lease_name", "owner_id", "epoch", "expires_at_ms", "updated_at"]],
  ["durable_commands", ["idempotency_key", "method", "payload_hash", "state", "result_json", "error_code", "created_at", "updated_at"]],
  ["queue_jobs", ["job_id", "job_type", "payload_json", "state", "available_at_ms", "lease_owner_id", "lease_epoch", "lease_expires_at_ms", "attempt_count", "created_at", "updated_at"]],
  ["aggregate_states", ["aggregate_type", "aggregate_id", "state", "version", "payload_json", "updated_at"]],
  ["outbox_events", ["sequence", "event_id", "aggregate_type", "aggregate_id", "aggregate_version", "event_type", "payload_json", "created_at", "published_at"]],
  ["migration_runs", ["run_id", "source_version", "source_hash", "imported_hash", "source_size_bytes", "record_count", "collection_counts_json", "snapshot_json", "state", "created_at", "updated_at"]],
  ["migration_records", ["run_id", "collection_name", "ordinal", "record_key", "record_hash", "payload_json"]],
]);
const RUNTIME_SESSION_COLUMNS = [
  "session_id", "runtime_kind", "runtime_profile_id", "runtime_profile_revision",
  "model_profile_id", "model_profile_revision", "project_id", "thread_id",
  "run_id", "task_id", "attempt_id", "agent_session_id", "workspace_binding_id",
  "permission_policy_id", "permission_policy_hash", "effective_sandbox",
  "requested_model", "resolved_model", "requested_reasoning", "resolved_reasoning",
  "prompt_hash", "prompt_byte_count", "owner_id", "scheduler_epoch", "generation",
  "state", "version", "process_id", "exit_code", "failure_code", "failure_detail",
  "last_output_sequence", "output_checkpoint_sequence", "output_checkpoint_hash",
  "final_response_json", "reported_usage_json", "created_at", "updated_at",
  "started_at", "cancel_requested_at", "cancelled_at", "interrupted_at", "completed_at",
] as const;
const RUNTIME_TERMINAL_COMMIT_COLUMNS = [
  "envelope_version", "session_id", "generation", "scheduler_lease_name", "owner_id",
  "scheduler_epoch", "expected_session_version", "expected_state", "next_state",
  "exit_code", "failure_code", "failure_detail", "last_output_sequence",
  "output_checkpoint_sequence", "output_checkpoint_hash", "terminal_frame_sequence",
  "terminal_frame_hash", "final_response_json", "reported_usage_json", "payload_hash",
  "commit_state", "committed_session_version", "outbox_sequence", "created_at",
  "updated_at", "committed_at",
] as const;
const RUNTIME_TERMINAL_CONSUMER_COLUMNS = [
  "consumer_id", "protocol_version", "scan_after_sequence", "state",
  "version", "created_at", "updated_at",
] as const;
const RUNTIME_TERMINAL_DELIVERY_COLUMNS = [
  "consumer_id", "outbox_sequence", "event_id", "aggregate_id",
  "aggregate_version", "state", "claim_owner_id", "claim_nonce_hash",
  "claim_expires_at_ms", "transition_owner_id", "transition_nonce_hash",
  "transition_claim_version", "attempt_count", "next_attempt_at_ms",
  "failure_code", "acknowledged_at", "created_at", "updated_at", "version",
] as const;
const RUNTIME_CONTROLLER_COLUMNS = [
  "record_schema_version", "session_id", "generation", "controller_id",
  "broker_instance_id", "broker_protocol_version", "broker_abi",
  "broker_build_hash", "channel_binding_hash", "broker_attestation_hash",
  "entrypoint_bundle_id", "entrypoint_bundle_hash", "launch_identity_hash",
  "owner_host_id", "owner_host_creation_time", "scheduler_lease_name",
  "scheduler_epoch", "root_pid", "root_creation_time", "state",
  "arm_nonce_hash", "durable_arm_proof_hash", "recovery_owner_id",
  "recovery_owner_creation_time", "recovery_epoch", "recovery_nonce_hash",
  "recovery_claim_hash", "recovery_claimed_at", "proof_kind",
  "proof_payload_hash", "broker_proof_hash", "controller_version",
  "created_at", "updated_at", "armed_at", "resumed_at", "terminating_at",
  "emptied_at",
] as const;
const RUNTIME_CONTROLLER_RECOVERY_CLAIM_COLUMNS = [
  "record_schema_version", "session_id", "generation", "recovery_epoch",
  "recovery_owner_id", "recovery_owner_creation_time",
  "recovery_nonce_hash", "recovery_claim_hash", "recovery_claimed_at",
] as const;

export const HOST_DATABASE_PREFLIGHT_MAX_BYTES = MAX_DATABASE_IMAGE_BYTES;

export interface HostDatabaseMigrationManifestEntry {
  id: 1 | 2 | 3;
  checksum: string;
  schemaChecksum: string;
}

export interface HostDatabasePreflightOptions {
  databasePath: string;
  migrationManifest: readonly HostDatabaseMigrationManifestEntry[];
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}

export interface HostDatabasePreflightSnapshot {
  schemaVersion: 1;
  sourceSchemaVersion: 1 | 2 | 3;
  migrationCount: number;
  identity: {
    byteCount: number;
    sha256: string;
  };
}

export interface HostDatabaseV5MigrationManifestEntry {
  id: HostDatabaseSchemaVersion;
  checksum: string;
  schemaChecksum: string;
}

export interface HostDatabaseV5PreflightOptions {
  databasePath: string;
  migrationManifest: readonly HostDatabaseV5MigrationManifestEntry[];
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}

export interface HostDatabaseV5PreflightSnapshot {
  schemaVersion: 1;
  sourceSchemaVersion: 4;
  migrationCount: 4;
  identity: {
    byteCount: number;
    sha256: string;
  };
}

export interface HostDatabaseV6PreflightOptions {
  databasePath: string;
  migrationManifest: readonly HostDatabaseV5MigrationManifestEntry[];
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}

export interface HostDatabaseV6PreflightSnapshot {
  schemaVersion: 1;
  sourceSchemaVersion: 5;
  migrationCount: 5;
  identity: {
    byteCount: number;
    sha256: string;
  };
}

export type HostDatabasePreflightErrorCode =
  | "invalid_options"
  | "invalid_manifest"
  | "source_unavailable"
  | "source_too_large"
  | "active_sidecar"
  | "source_changed"
  | "database_unreadable"
  | "integrity_failure"
  | "foreign_key_failure"
  | "unsupported_schema"
  | "migration_manifest_mismatch"
  | "active_scheduler_lease"
  | "live_host_heartbeat";

const SAFE_ERROR_MESSAGES: Record<HostDatabasePreflightErrorCode, string> = {
  invalid_options: "The Host database preflight options are invalid.",
  invalid_manifest: "The Host database migration manifest is invalid.",
  source_unavailable: "The Host database source is unavailable.",
  source_too_large: "The Host database source exceeds the preflight limit.",
  active_sidecar: "The Host database has an active SQLite sidecar.",
  source_changed: "The Host database source changed during preflight.",
  database_unreadable: "The Host database could not be read safely.",
  integrity_failure: "The Host database integrity check failed.",
  foreign_key_failure: "The Host database foreign-key check failed.",
  unsupported_schema: "The Host database schema version is not supported.",
  migration_manifest_mismatch:
    "The Host database migration manifest does not match the source.",
  active_scheduler_lease:
    "The Host database still has an unexpired scheduler lease.",
  live_host_heartbeat:
    "The Host database still has a recent Host heartbeat.",
};

export class HostDatabasePreflightError extends Error {
  constructor(readonly code: HostDatabasePreflightErrorCode) {
    super(SAFE_ERROR_MESSAGES[code]);
    this.name = "HostDatabasePreflightError";
  }
}

interface StableFileState {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface FileFingerprint {
  byteCount: number;
  sha256: string;
  state: StableFileState;
}

interface HostDatabaseInspectionMetadata {
  canonicalPath: string;
  state: StableFileState;
  sidecars: {
    wal: OptionalSidecarState;
    shm: OptionalSidecarState;
    journal: OptionalSidecarState;
  };
}

type OptionalSidecarState =
  | { exists: false }
  | { exists: true; state: StableFileState };

interface AppliedMigrationRow {
  version: unknown;
  checksum: unknown;
}

interface LeaseExpiryRow {
  expires_at_ms: unknown;
}

interface HeartbeatRow {
  heartbeat_at: unknown;
}

/**
 * Proves that a stopped v1-v3 Host database is a stable, integrity-checked
 * migration input. The source is opened only with better-sqlite3's readonly
 * and fileMustExist flags. No source path, row value, or native SQLite error is
 * copied into the result or an error.
 */
export async function inspectHostDatabaseForV4Migration(
  options: HostDatabasePreflightOptions,
): Promise<HostDatabasePreflightSnapshot> {
  return inspectStableHostDatabase(options, [1, 2, 3], 3) as Promise<HostDatabasePreflightSnapshot>;
}

/**
 * Proves that a stopped, exact v4 Host database is a stable migration input
 * for the candidate v5 controller schema. This contract is deliberately
 * detached from AgentHostDatabase and cannot perform or authorize a write.
 */
export async function inspectHostDatabaseForV5Migration(
  options: HostDatabaseV5PreflightOptions,
): Promise<HostDatabaseV5PreflightSnapshot> {
  return inspectStableHostDatabase(options, [4], 4) as Promise<HostDatabaseV5PreflightSnapshot>;
}

/**
 * Proves that a stopped, exact v5 Host database is a stable migration input
 * for the detached AC-03B terminal schema candidate.
 */
export async function inspectHostDatabaseForV6Migration(
  options: HostDatabaseV6PreflightOptions,
): Promise<HostDatabaseV6PreflightSnapshot> {
  return inspectStableHostDatabase(options, [5], 5) as Promise<HostDatabaseV6PreflightSnapshot>;
}

interface InternalPreflightOptions {
  databasePath: string;
  migrationManifest: readonly HostDatabaseV5MigrationManifestEntry[];
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}

interface InternalPreflightSnapshot {
  schemaVersion: 1;
  sourceSchemaVersion: HostDatabaseSchemaVersion;
  migrationCount: number;
  identity: { byteCount: number; sha256: string };
}

async function inspectStableHostDatabase(
  options: InternalPreflightOptions,
  acceptedSourceVersions: readonly HostDatabaseSchemaVersion[],
  manifestLength: 3 | 4 | 5,
): Promise<InternalPreflightSnapshot> {
  const normalized = normalizeOptions(options, manifestLength);
  const canonicalPath = await canonicalDatabasePath(normalized.databasePath);
  const before = await fingerprintFile(
    normalized.databasePath,
    "before",
    normalized.maxDatabaseBytes,
  );
  const sidecarsBefore = await inspectSidecars(normalized.databasePath, true);
  const databaseImage = await readStableDatabaseImage(
    normalized.databasePath,
    before,
  );
  normalizePrivateWalHeader(databaseImage);

  let inspection: {
    sourceSchemaVersion: HostDatabaseSchemaVersion;
    migrationCount: number;
  } | undefined;
  let inspectionError: HostDatabasePreflightError | undefined;
  let database: Database.Database | undefined;

  try {
    // A path-backed readonly open still creates empty WAL/SHM files for a
    // clean WAL database on Windows. Opening the already identity-checked
    // private image preserves the stronger zero-write invariant. The source
    // itself was required to exist by fingerprintFile/readStableDatabaseImage,
    // and the SQLite handle is still explicitly readonly + fileMustExist.
    database = new Database(databaseImage, {
      readonly: true,
      fileMustExist: true,
      timeout: 0,
    });
    if (!database.readonly) {
      throw new HostDatabasePreflightError("database_unreadable");
    }
    inspection = inspectDatabase(
      database,
      normalized.migrationManifest,
      normalized.nowMs,
      normalized.liveHeartbeatWindowMs,
      acceptedSourceVersions,
    );
  } catch (error) {
    inspectionError = normalizeInspectionError(error);
  } finally {
    if (database?.open) {
      try {
        database.close();
      } catch {
        inspectionError ??= new HostDatabasePreflightError(
          "database_unreadable",
        );
      }
    }
    databaseImage.fill(0);
  }

  const after = await fingerprintFile(
    normalized.databasePath,
    "after",
    normalized.maxDatabaseBytes,
  );
  const sidecarsAfter = await inspectSidecars(normalized.databasePath, false);
  if (
    !sameFingerprint(before, after) ||
    !sameSidecarState(sidecarsBefore.wal, sidecarsAfter.wal) ||
    !sameSidecarState(sidecarsBefore.shm, sidecarsAfter.shm) ||
    !sameSidecarState(sidecarsBefore.journal, sidecarsAfter.journal)
  ) {
    throw new HostDatabasePreflightError("source_changed");
  }
  if (inspectionError) throw inspectionError;
  if (!inspection) {
    throw new HostDatabasePreflightError("database_unreadable");
  }

  let canonicalPathAfter: string;
  try {
    canonicalPathAfter = await realpath(normalized.databasePath);
  } catch {
    throw new HostDatabasePreflightError("source_changed");
  }
  if (canonicalPathAfter !== canonicalPath) {
    throw new HostDatabasePreflightError("source_changed");
  }
  const snapshot = Object.freeze({
    schemaVersion: 1,
    sourceSchemaVersion: inspection.sourceSchemaVersion,
    migrationCount: inspection.migrationCount,
    identity: Object.freeze({
      byteCount: before.byteCount,
      sha256: before.sha256,
    }),
  });
  inspectionMetadata.set(snapshot, {
    canonicalPath,
    state: before.state,
    sidecars: sidecarsBefore,
  });
  return snapshot;
}

export async function preflightHostDatabaseForV4Migration(
  options: HostDatabasePreflightOptions,
): Promise<HostDatabasePreflightSnapshot> {
  const snapshot = await inspectHostDatabaseForV4Migration(options);
  migrationPreflightProofs.add(snapshot);
  return snapshot;
}

export async function preflightHostDatabaseForV5Migration(
  options: HostDatabaseV5PreflightOptions,
): Promise<HostDatabaseV5PreflightSnapshot> {
  const snapshot = await inspectHostDatabaseForV5Migration(options);
  v5MigrationPreflightProofs.add(snapshot);
  return snapshot;
}

export async function preflightHostDatabaseForV6Migration(
  options: HostDatabaseV6PreflightOptions,
): Promise<HostDatabaseV6PreflightSnapshot> {
  const snapshot = await inspectHostDatabaseForV6Migration(options);
  v6MigrationPreflightProofs.add(snapshot);
  return snapshot;
}

export async function consumeHostDatabaseMigrationPreflightProof(
  snapshot: HostDatabasePreflightSnapshot,
  reverified: HostDatabasePreflightSnapshot,
  expectedDatabasePath: string,
): Promise<boolean> {
  const initialMetadata = inspectionMetadata.get(snapshot);
  const currentMetadata = inspectionMetadata.get(reverified);
  const expectedCanonicalPath = await canonicalDatabasePath(
    expectedDatabasePath,
  ).catch(() => undefined);
  if (
    !migrationPreflightProofs.has(snapshot) ||
    !initialMetadata ||
    !currentMetadata ||
    expectedCanonicalPath === undefined
  ) {
    return false;
  }
  migrationPreflightProofs.delete(snapshot);
  inspectionMetadata.delete(snapshot);
  return (
    initialMetadata.canonicalPath === expectedCanonicalPath &&
    currentMetadata.canonicalPath === expectedCanonicalPath &&
    sameFileState(initialMetadata.state, currentMetadata.state) &&
    sameSidecarState(
      initialMetadata.sidecars.wal,
      currentMetadata.sidecars.wal,
    ) &&
    sameSidecarState(
      initialMetadata.sidecars.shm,
      currentMetadata.sidecars.shm,
    ) &&
    sameSidecarState(
      initialMetadata.sidecars.journal,
      currentMetadata.sidecars.journal,
    )
  );
}

export async function consumeHostDatabaseV5MigrationPreflightProof(
  snapshot: HostDatabaseV5PreflightSnapshot,
  reverified: HostDatabaseV5PreflightSnapshot,
  expectedDatabasePath: string,
): Promise<boolean> {
  return consumePreflightProof(
    v5MigrationPreflightProofs,
    snapshot,
    reverified,
    expectedDatabasePath,
  );
}

export async function consumeHostDatabaseV6MigrationPreflightProof(
  snapshot: HostDatabaseV6PreflightSnapshot,
  reverified: HostDatabaseV6PreflightSnapshot,
  expectedDatabasePath: string,
): Promise<boolean> {
  const initialMetadata = inspectionMetadata.get(snapshot);
  const currentMetadata = inspectionMetadata.get(reverified);
  const expectedCanonicalPath = await canonicalDatabasePath(
    expectedDatabasePath,
  ).catch(() => undefined);
  if (
    !v6MigrationPreflightProofs.has(snapshot) ||
    !initialMetadata ||
    !currentMetadata ||
    expectedCanonicalPath === undefined
  ) {
    return false;
  }
  v6MigrationPreflightProofs.delete(snapshot);
  inspectionMetadata.delete(snapshot);
  return (
    initialMetadata.canonicalPath === expectedCanonicalPath &&
    currentMetadata.canonicalPath === expectedCanonicalPath &&
    sameFileState(initialMetadata.state, currentMetadata.state) &&
    sameSidecarState(
      initialMetadata.sidecars.wal,
      currentMetadata.sidecars.wal,
    ) &&
    sameSidecarState(
      initialMetadata.sidecars.shm,
      currentMetadata.sidecars.shm,
    ) &&
    sameSidecarState(
      initialMetadata.sidecars.journal,
      currentMetadata.sidecars.journal,
    )
  );
}

async function consumePreflightProof(
  proofs: WeakSet<object>,
  snapshot: object,
  reverified: object,
  expectedDatabasePath: string,
): Promise<boolean> {
  const initialMetadata = inspectionMetadata.get(snapshot);
  const currentMetadata = inspectionMetadata.get(reverified);
  const expectedCanonicalPath = await canonicalDatabasePath(
    expectedDatabasePath,
  ).catch(() => undefined);
  if (
    !proofs.has(snapshot) ||
    !initialMetadata ||
    !currentMetadata ||
    expectedCanonicalPath === undefined
  ) {
    return false;
  }
  proofs.delete(snapshot);
  inspectionMetadata.delete(snapshot);
  return (
    initialMetadata.canonicalPath === expectedCanonicalPath &&
    currentMetadata.canonicalPath === expectedCanonicalPath &&
    sameFileState(initialMetadata.state, currentMetadata.state) &&
    sameSidecarState(initialMetadata.sidecars.wal, currentMetadata.sidecars.wal) &&
    sameSidecarState(initialMetadata.sidecars.shm, currentMetadata.sidecars.shm) &&
    sameSidecarState(initialMetadata.sidecars.journal, currentMetadata.sidecars.journal)
  );
}

function normalizeOptions(
  options: InternalPreflightOptions,
  manifestLength: 3 | 4 | 5,
): {
  databasePath: string;
  migrationManifest: readonly HostDatabaseV5MigrationManifestEntry[];
  nowMs: number;
  liveHeartbeatWindowMs: number;
  maxDatabaseBytes: number;
} {
  if (
    !options ||
    typeof options.databasePath !== "string" ||
    options.databasePath.trim().length === 0
  ) {
    throw new HostDatabasePreflightError("invalid_options");
  }
  const nowMs = options.nowMs ?? Date.now();
  const liveHeartbeatWindowMs =
    options.liveHeartbeatWindowMs ?? DEFAULT_LIVE_HEARTBEAT_WINDOW_MS;
  const maxDatabaseBytes =
    options.maxDatabaseBytes ?? MAX_DATABASE_IMAGE_BYTES;
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(liveHeartbeatWindowMs) ||
    liveHeartbeatWindowMs <= 0 ||
    !Number.isSafeInteger(maxDatabaseBytes) ||
    maxDatabaseBytes <= 0 ||
    maxDatabaseBytes > MAX_DATABASE_IMAGE_BYTES
  ) {
    throw new HostDatabasePreflightError("invalid_options");
  }
  if (!isExactMigrationManifest(options.migrationManifest, manifestLength)) {
    throw new HostDatabasePreflightError("invalid_manifest");
  }
  return {
    databasePath: options.databasePath,
    migrationManifest: options.migrationManifest.map((entry) => ({ ...entry })),
    nowMs,
    liveHeartbeatWindowMs,
    maxDatabaseBytes,
  };
}

async function canonicalDatabasePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    throw new HostDatabasePreflightError("source_unavailable");
  }
}

function isExactMigrationManifest(
  candidate: readonly HostDatabaseV5MigrationManifestEntry[],
  manifestLength: 3 | 4 | 5,
): boolean {
  if (!Array.isArray(candidate) || candidate.length !== manifestLength) return false;
  return candidate.every(
    (entry, index) =>
      isRecord(entry) &&
      Object.keys(entry).length === 3 &&
      entry.id === index + 1 &&
      typeof entry.checksum === "string" &&
      SHA256.test(entry.checksum) &&
      typeof entry.schemaChecksum === "string" &&
      SHA256.test(entry.schemaChecksum),
  );
}

function inspectDatabase(
  database: Database.Database,
  manifest: readonly HostDatabaseV5MigrationManifestEntry[],
  nowMs: number,
  liveHeartbeatWindowMs: number,
  acceptedSourceVersions: readonly HostDatabaseSchemaVersion[],
): { sourceSchemaVersion: HostDatabaseSchemaVersion; migrationCount: number } {
  if (String(database.pragma("quick_check", { simple: true })) !== "ok") {
    throw new HostDatabasePreflightError("integrity_failure");
  }
  if (String(database.pragma("integrity_check", { simple: true })) !== "ok") {
    throw new HostDatabasePreflightError("integrity_failure");
  }
  const foreignKeyFailures = database.pragma(
    "foreign_key_check",
  ) as unknown;
  if (!Array.isArray(foreignKeyFailures)) {
    throw new HostDatabasePreflightError("database_unreadable");
  }
  if (foreignKeyFailures.length !== 0) {
    throw new HostDatabasePreflightError("foreign_key_failure");
  }

  const rows = database
    .prepare("SELECT version, checksum FROM schema_migrations ORDER BY version")
    .all() as AppliedMigrationRow[];
  if (rows.length < MIN_SOURCE_SCHEMA_VERSION) {
    throw new HostDatabasePreflightError("unsupported_schema");
  }
  const lastVersion = rows.at(-1)?.version;
  if (
    typeof lastVersion !== "number" ||
    !Number.isSafeInteger(lastVersion) ||
    lastVersion < MIN_SOURCE_SCHEMA_VERSION ||
    lastVersion > 5 ||
    !acceptedSourceVersions.includes(lastVersion as HostDatabaseSchemaVersion)
  ) {
    throw new HostDatabasePreflightError("unsupported_schema");
  }
  if (rows.length !== lastVersion) {
    throw new HostDatabasePreflightError("migration_manifest_mismatch");
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const expected = manifest[index];
    if (
      !row ||
      !expected ||
      row.version !== expected.id ||
      row.checksum !== expected.checksum
    ) {
      throw new HostDatabasePreflightError("migration_manifest_mismatch");
    }
  }
  validateRequiredSchemaManifest(database, lastVersion as HostDatabaseSchemaVersion);
  const expectedSchema = manifest[lastVersion - 1];
  if (
    !expectedSchema ||
    sqliteApplicationSchemaFingerprint(database) !==
      expectedSchema.schemaChecksum
  ) {
    throw new HostDatabasePreflightError("migration_manifest_mismatch");
  }

  const leaseRows = database
    .prepare("SELECT expires_at_ms FROM scheduler_leases")
    .all() as LeaseExpiryRow[];
  for (const row of leaseRows) {
    if (
      typeof row.expires_at_ms !== "number" ||
      !Number.isSafeInteger(row.expires_at_ms)
    ) {
      throw new HostDatabasePreflightError("database_unreadable");
    }
    if (row.expires_at_ms > nowMs) {
      throw new HostDatabasePreflightError("active_scheduler_lease");
    }
  }

  const heartbeatRows = database
    .prepare("SELECT heartbeat_at FROM host_instances")
    .all() as HeartbeatRow[];
  const liveThresholdMs = nowMs - liveHeartbeatWindowMs;
  for (const row of heartbeatRows) {
    if (typeof row.heartbeat_at !== "string") {
      throw new HostDatabasePreflightError("database_unreadable");
    }
    const heartbeatMs = Date.parse(row.heartbeat_at);
    if (
      !Number.isFinite(heartbeatMs) ||
      new Date(heartbeatMs).toISOString() !== row.heartbeat_at
    ) {
      throw new HostDatabasePreflightError("database_unreadable");
    }
    if (heartbeatMs >= liveThresholdMs) {
      throw new HostDatabasePreflightError("live_host_heartbeat");
    }
  }

  return {
    sourceSchemaVersion: lastVersion as HostDatabaseSchemaVersion,
    migrationCount: rows.length,
  };
}

function normalizeInspectionError(error: unknown): HostDatabasePreflightError {
  return error instanceof HostDatabasePreflightError
    ? error
    : new HostDatabasePreflightError("database_unreadable");
}

function validateRequiredSchemaManifest(
  database: Database.Database,
  sourceVersion: HostDatabaseSchemaVersion,
): void {
  const expectedObjects = new Map<string, HostDatabaseSchemaObjectType>(BASE_SCHEMA_OBJECTS);
  if (sourceVersion >= 2) {
    for (const entry of SCHEMA_TWO_OBJECTS) expectedObjects.set(...entry);
  }
  if (sourceVersion >= 3) {
    for (const entry of SCHEMA_THREE_OBJECTS) expectedObjects.set(...entry);
  }
  if (sourceVersion >= 4) {
    for (const entry of SCHEMA_FOUR_OBJECTS) expectedObjects.set(...entry);
  }
  if (sourceVersion >= 5) {
    for (const entry of SCHEMA_FIVE_OBJECTS) expectedObjects.set(...entry);
  }
  const actualObjects = database
    .prepare(
      `SELECT type, name
       FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL`,
    )
    .all() as Array<{ type: unknown; name: unknown }>;
  if (actualObjects.length !== expectedObjects.size) {
    throw new HostDatabasePreflightError("migration_manifest_mismatch");
  }
  for (const row of actualObjects) {
    if (
      typeof row.name !== "string" ||
      (row.type !== "table" && row.type !== "index" && row.type !== "trigger") ||
      expectedObjects.get(row.name) !== row.type
    ) {
      throw new HostDatabasePreflightError("migration_manifest_mismatch");
    }
  }

  const expectedColumns = new Map(BASE_TABLE_COLUMNS);
  if (sourceVersion >= 2) {
    expectedColumns.set("queue_jobs", [
      ...(BASE_TABLE_COLUMNS.get("queue_jobs") ?? []),
      "recovery_policy",
    ]);
    expectedColumns.set("runtime_sessions", RUNTIME_SESSION_COLUMNS);
  }
  if (sourceVersion >= 3) {
    expectedColumns.set(
      "runtime_terminal_commits",
      RUNTIME_TERMINAL_COMMIT_COLUMNS,
    );
  }
  if (sourceVersion >= 4) {
    expectedColumns.set("runtime_sessions", [
      ...RUNTIME_SESSION_COLUMNS,
      "result_consumer",
    ]);
    expectedColumns.set(
      "runtime_terminal_consumers",
      RUNTIME_TERMINAL_CONSUMER_COLUMNS,
    );
    expectedColumns.set(
      "runtime_terminal_deliveries",
      RUNTIME_TERMINAL_DELIVERY_COLUMNS,
    );
  }
  if (sourceVersion >= 5) {
    expectedColumns.set("runtime_controllers", RUNTIME_CONTROLLER_COLUMNS);
    expectedColumns.set(
      "runtime_controller_recovery_claims",
      RUNTIME_CONTROLLER_RECOVERY_CLAIM_COLUMNS,
    );
  }
  for (const [tableName, columns] of expectedColumns) {
    const actualColumns = (
      database.pragma(`table_info(${tableName})`) as Array<{ name: unknown }>
    ).map((column) => column.name);
    if (
      actualColumns.length !== columns.length ||
      actualColumns.some((column, index) => column !== columns[index])
    ) {
      throw new HostDatabasePreflightError("migration_manifest_mismatch");
    }
  }
}

async function fingerprintFile(
  filePath: string,
  phase: "before" | "after",
  maxDatabaseBytes: number,
): Promise<FileFingerprint> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    throw new HostDatabasePreflightError(
      phase === "before" ? "source_unavailable" : "source_changed",
    );
  }

  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
      throw new HostDatabasePreflightError(
        phase === "before" ? "source_unavailable" : "source_changed",
      );
    }
    if (before.size > BigInt(maxDatabaseBytes)) {
      throw new HostDatabasePreflightError(
        phase === "before" ? "source_too_large" : "source_changed",
      );
    }
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new HostDatabasePreflightError("source_unavailable");
    }

    const expectedSize = Number(before.size);
    const hash = createHash("sha256");
    let byteCount = 0;
    while (byteCount < expectedSize) {
      const read = await handle.read(
        chunk,
        0,
        Math.min(chunk.byteLength, expectedSize - byteCount),
        byteCount,
      );
      if (read.bytesRead === 0) break;
      hash.update(chunk.subarray(0, read.bytesRead));
      byteCount += read.bytesRead;
    }

    const after = await handle.stat({ bigint: true });
    let pathState;
    try {
      pathState = await stat(filePath, { bigint: true });
    } catch {
      throw new HostDatabasePreflightError("source_changed");
    }
    if (
      byteCount !== expectedSize ||
      !sameFileState(before, after) ||
      !sameFileState(after, pathState)
    ) {
      throw new HostDatabasePreflightError("source_changed");
    }
    return {
      byteCount,
      sha256: hash.digest("hex"),
      state: toStableFileState(after),
    };
  } catch (error) {
    if (error instanceof HostDatabasePreflightError) throw error;
    throw new HostDatabasePreflightError(
      phase === "before" ? "source_unavailable" : "source_changed",
    );
  } finally {
    chunk.fill(0);
    await handle.close().catch(() => undefined);
  }
}

async function readStableDatabaseImage(
  filePath: string,
  expected: FileFingerprint,
): Promise<Buffer> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    throw new HostDatabasePreflightError("source_changed");
  }

  let image: Buffer | undefined;
  try {
    image = Buffer.allocUnsafe(expected.byteCount);
    let byteCount = 0;
    while (byteCount < image.byteLength) {
      const read = await handle.read(
        image,
        byteCount,
        image.byteLength - byteCount,
        byteCount,
      );
      if (read.bytesRead === 0) break;
      byteCount += read.bytesRead;
    }
    const handleState = await handle.stat({ bigint: true });
    let pathState;
    try {
      pathState = await stat(filePath, { bigint: true });
    } catch {
      throw new HostDatabasePreflightError("source_changed");
    }
    const sha256 = createHash("sha256")
      .update(image.subarray(0, byteCount))
      .digest("hex");
    if (
      byteCount !== expected.byteCount ||
      sha256 !== expected.sha256 ||
      !sameFileState(expected.state, handleState) ||
      !sameFileState(handleState, pathState)
    ) {
      throw new HostDatabasePreflightError("source_changed");
    }
    const owned = image;
    image = undefined;
    return owned;
  } catch (error) {
    if (error instanceof HostDatabasePreflightError) throw error;
    throw new HostDatabasePreflightError("database_unreadable");
  } finally {
    image?.fill(0);
    await handle.close().catch(() => undefined);
  }
}

function normalizePrivateWalHeader(image: Buffer): void {
  if (image.byteLength < 20) return;
  const writeVersion = image[18];
  const readVersion = image[19];
  if (writeVersion === 2 && readVersion === 2) {
    image[18] = 1;
    image[19] = 1;
  }
}

async function inspectSidecars(
  databasePath: string,
  rejectNonempty: boolean,
): Promise<{
  wal: OptionalSidecarState;
  shm: OptionalSidecarState;
  journal: OptionalSidecarState;
}> {
  const wal = await inspectSidecar(`${databasePath}-wal`, rejectNonempty);
  const shm = await inspectSidecar(`${databasePath}-shm`, rejectNonempty);
  const journal = await inspectSidecar(
    `${databasePath}-journal`,
    rejectNonempty,
  );
  return { wal, shm, journal };
}

async function inspectSidecar(
  sidecarPath: string,
  rejectNonempty: boolean,
): Promise<OptionalSidecarState> {
  try {
    const metadata = await stat(sidecarPath, { bigint: true });
    if (!metadata.isFile() || metadata.nlink !== 1n) {
      throw new HostDatabasePreflightError(
        rejectNonempty ? "active_sidecar" : "source_changed",
      );
    }
    if (rejectNonempty && metadata.size > 0n) {
      throw new HostDatabasePreflightError("active_sidecar");
    }
    return { exists: true, state: toStableFileState(metadata) };
  } catch (error) {
    if (error instanceof HostDatabasePreflightError) throw error;
    if (isMissingFileError(error)) return { exists: false };
    throw new HostDatabasePreflightError(
      rejectNonempty ? "source_unavailable" : "source_changed",
    );
  }
}

function sameFingerprint(left: FileFingerprint, right: FileFingerprint): boolean {
  return (
    left.byteCount === right.byteCount &&
    left.sha256 === right.sha256 &&
    sameFileState(left.state, right.state)
  );
}

function sameSidecarState(
  left: OptionalSidecarState,
  right: OptionalSidecarState,
): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return sameFileState(left.state, right.state);
}

function sameFileState(left: StableFileState, right: StableFileState): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function toStableFileState(metadata: StableFileState): StableFileState {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    nlink: metadata.nlink,
    mode: metadata.mode,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
  };
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

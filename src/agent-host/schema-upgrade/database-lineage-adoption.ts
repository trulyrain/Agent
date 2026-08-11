import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
} from "../../offline-maintenance-lock";
import { canonicalJson, sha256 } from "../canonical";
import {
  inspectAgentHostDatabaseImage,
} from "../database";
import { AGENT_HOST_SCHEMA_VERSION } from "../protocol";

const IDENTITY_TYPE = "assistant-request-store-owner";
const IDENTITY_ID = "database";
const ADOPTION_TYPE = "assistant-request-store-owner-adoption";
const QUARANTINE_TYPE = "assistant-request-store-owner-quarantine";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const NAMESPACE = /^[a-f0-9]{64}$/u;
const MAX_OWNER_BYTES = 256;

export type DatabaseLineageAdoptionReason =
  | "eligible"
  | "already_shared"
  | "canonical_identity_missing"
  | "candidate_has_schedules"
  | "candidate_request_namespace_not_empty";

export interface DatabaseLineageAdoptionPreflight {
  schemaVersion: 1;
  eligible: boolean;
  reason: DatabaseLineageAdoptionReason;
  confirmationToken?: string;
  canonical: {
    databaseBasename: string;
    namespaceId?: string;
  };
  candidate: {
    databaseBasename: string;
    namespaceId?: string;
    scheduleCount: number;
  };
}

export interface DatabaseLineageAdoptionReceipt {
  schemaVersion: 1;
  operationId: string;
  canonicalDatabaseBasename: string;
  candidateDatabaseBasename: string;
  previousNamespaceId?: string;
  adoptedNamespaceId: string;
  completedAt: string;
}

export interface DatabaseLineageQuarantinePreflight {
  schemaVersion: 1;
  eligible: boolean;
  reason:
    | "eligible"
    | "canonical_identity_missing"
    | "candidate_identity_missing"
    | "already_shared"
    | "adoption_preferred";
  confirmationToken?: string;
  canonical: { databaseBasename: string; namespaceId?: string };
  candidate: {
    databaseBasename: string;
    namespaceId?: string;
    scheduleCount: number;
    requestFileCount: number;
    requestByteCount: number;
  };
}

export interface DatabaseLineageQuarantineReceipt {
  schemaVersion: 1;
  operationId: string;
  candidateDatabaseBasename: string;
  candidateNamespaceId: string;
  canonicalNamespaceId: string;
  scheduleCount: number;
  requestFileCount: number;
  requestByteCount: number;
  completedAt: string;
}

export class DatabaseLineageAdoptionError extends Error {
  constructor(
    readonly code:
      | "invalid_configuration"
      | "offline_lock_failed"
      | "database_invalid"
      | "adoption_not_eligible"
      | "confirmation_mismatch"
      | "adoption_failed",
  ) {
    super("The database lineage adoption did not complete safely.");
    this.name = "DatabaseLineageAdoptionError";
  }
}

export function preflightDatabaseLineageAdoption(input: {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
}): DatabaseLineageAdoptionPreflight {
  return withLockedDatabases(input, (normalized) => inspect(normalized));
}

export function coordinateDatabaseLineageAdoption(input: {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
  confirmationToken: string;
}): DatabaseLineageAdoptionReceipt {
  return withLockedDatabases(input, (normalized, locks) => {
    const canonicalIdentityBefore = readIdentity(
      normalized.canonicalDatabasePath,
    );
    const candidateIdentityBefore = readIdentity(
      normalized.candidateDatabasePath,
    );
    const replay = readAdoption(
      normalized.candidateDatabasePath,
      input.confirmationToken,
    );
    if (
      replay &&
      canonicalIdentityBefore === replay.adoptedDatabaseId &&
      candidateIdentityBefore === replay.adoptedDatabaseId
    ) {
      return adoptionReceipt(normalized, input.confirmationToken, replay);
    }
    const preflight = inspect(normalized);
    if (!preflight.eligible || !preflight.confirmationToken) {
      throw new DatabaseLineageAdoptionError("adoption_not_eligible");
    }
    if (input.confirmationToken !== preflight.confirmationToken) {
      throw new DatabaseLineageAdoptionError("confirmation_mismatch");
    }
    for (const lock of locks) {
      assertOfflineMaintenanceLockOwned(lock.handle, lock.path);
    }
    const canonicalIdentity = readIdentity(normalized.canonicalDatabasePath);
    if (!canonicalIdentity) {
      throw new DatabaseLineageAdoptionError("adoption_not_eligible");
    }
    const previousIdentity = readIdentity(normalized.candidateDatabasePath);
    const operationId = preflight.confirmationToken;
    let completedAt: string | undefined;
    const database = new Database(normalized.candidateDatabasePath, {
      fileMustExist: true,
      timeout: 0,
    });
    try {
      database.pragma("busy_timeout = 0");
      database.pragma("foreign_keys = ON");
      database.pragma("synchronous = FULL");
      database.pragma("journal_mode = DELETE");
      database.exec("BEGIN EXCLUSIVE");
      try {
        const timestamp = new Date().toISOString();
        completedAt = timestamp;
        const payload = canonicalJson({
          schemaVersion: 1,
          databaseId: canonicalIdentity,
        });
        const existing = database.prepare(
          `SELECT payload_json FROM aggregate_states
           WHERE aggregate_type = ? AND aggregate_id = ?`,
        ).get(IDENTITY_TYPE, IDENTITY_ID) as { payload_json: string } | undefined;
        if (existing) {
          database.prepare(
            `UPDATE aggregate_states
             SET state = 'active', version = 1, payload_json = ?, updated_at = ?
             WHERE aggregate_type = ? AND aggregate_id = ?`,
          ).run(payload, timestamp, IDENTITY_TYPE, IDENTITY_ID);
        } else {
          database.prepare(
            `INSERT INTO aggregate_states(
               aggregate_type, aggregate_id, state, version, payload_json, updated_at
             ) VALUES (?, ?, 'active', 1, ?, ?)`,
          ).run(IDENTITY_TYPE, IDENTITY_ID, payload, timestamp);
        }
        database.prepare(
          `INSERT INTO aggregate_states(
             aggregate_type, aggregate_id, state, version, payload_json, updated_at
           ) VALUES (?, ?, 'completed', 1, ?, ?)`,
        ).run(
          ADOPTION_TYPE,
          operationId,
          canonicalJson({
            schemaVersion: 1,
            operationId,
            previousDatabaseId: previousIdentity ?? null,
            adoptedDatabaseId: canonicalIdentity,
            completedAt: timestamp,
          }),
          timestamp,
        );
        database.exec("COMMIT");
      } catch (error) {
        if (database.inTransaction) database.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      if (error instanceof DatabaseLineageAdoptionError) throw error;
      throw new DatabaseLineageAdoptionError("adoption_failed");
    } finally {
      database.close();
    }
    const adopted = readIdentity(normalized.candidateDatabasePath);
    if (adopted !== canonicalIdentity) {
      throw new DatabaseLineageAdoptionError("adoption_failed");
    }
    if (!completedAt) {
      throw new DatabaseLineageAdoptionError("adoption_failed");
    }
    return adoptionReceipt(normalized, operationId, {
      previousDatabaseId: previousIdentity,
      adoptedDatabaseId: canonicalIdentity,
      completedAt,
    });
  });
}

export function preflightDatabaseLineageQuarantine(input: {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
}): DatabaseLineageQuarantinePreflight {
  return withLockedDatabases(input, (normalized) =>
    inspectQuarantine(normalized));
}

export function coordinateDatabaseLineageQuarantine(input: {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
  confirmationToken: string;
}): DatabaseLineageQuarantineReceipt {
  return withLockedDatabases(input, (normalized, locks) => {
    const replay = readQuarantine(
      normalized.candidateDatabasePath,
      input.confirmationToken,
    );
    if (replay) {
      const canonicalIdentity = readIdentity(normalized.canonicalDatabasePath);
      const candidateIdentity = readIdentity(normalized.candidateDatabasePath);
      if (
        canonicalIdentity !== replay.canonicalDatabaseId ||
        candidateIdentity !== replay.candidateDatabaseId
      ) throw new DatabaseLineageAdoptionError("confirmation_mismatch");
      return quarantineReceipt(normalized, input.confirmationToken, replay);
    }
    const preflight = inspectQuarantine(normalized);
    if (!preflight.eligible || !preflight.confirmationToken) {
      throw new DatabaseLineageAdoptionError("adoption_not_eligible");
    }
    if (preflight.confirmationToken !== input.confirmationToken) {
      throw new DatabaseLineageAdoptionError("confirmation_mismatch");
    }
    for (const lock of locks) {
      assertOfflineMaintenanceLockOwned(lock.handle, lock.path);
    }
    const canonicalIdentity = readIdentity(normalized.canonicalDatabasePath);
    const candidateIdentity = readIdentity(normalized.candidateDatabasePath);
    if (!canonicalIdentity || !candidateIdentity) {
      throw new DatabaseLineageAdoptionError("adoption_not_eligible");
    }
    const database = new Database(normalized.candidateDatabasePath, {
      fileMustExist: true,
      timeout: 0,
    });
    let completedAt: string | undefined;
    try {
      database.pragma("busy_timeout = 0");
      database.pragma("foreign_keys = ON");
      database.pragma("synchronous = FULL");
      database.pragma("journal_mode = DELETE");
      database.exec("BEGIN EXCLUSIVE");
      try {
        completedAt = new Date().toISOString();
        database.prepare(
          `INSERT INTO aggregate_states(
             aggregate_type, aggregate_id, state, version, payload_json, updated_at
           ) VALUES (?, ?, 'quarantined', 1, ?, ?)`,
        ).run(
          QUARANTINE_TYPE,
          input.confirmationToken,
          canonicalJson({
            schemaVersion: 1,
            operationId: input.confirmationToken,
            canonicalDatabaseId: canonicalIdentity,
            candidateDatabaseId: candidateIdentity,
            scheduleCount: preflight.candidate.scheduleCount,
            requestFileCount: preflight.candidate.requestFileCount,
            requestByteCount: preflight.candidate.requestByteCount,
            completedAt,
          }),
          completedAt,
        );
        database.exec("COMMIT");
      } catch (error) {
        if (database.inTransaction) database.exec("ROLLBACK");
        throw error;
      }
    } catch {
      throw new DatabaseLineageAdoptionError("adoption_failed");
    } finally {
      database.close();
    }
    const stored = readQuarantine(
      normalized.candidateDatabasePath,
      input.confirmationToken,
    );
    if (!stored || !completedAt) {
      throw new DatabaseLineageAdoptionError("adoption_failed");
    }
    return quarantineReceipt(normalized, input.confirmationToken, stored);
  });
}

function inspect(input: NormalizedInput): DatabaseLineageAdoptionPreflight {
  assertDatabase(input.canonicalDatabasePath);
  assertDatabase(input.candidateDatabasePath);
  const canonicalIdentity = readIdentity(input.canonicalDatabasePath);
  const candidateIdentity = readIdentity(input.candidateDatabasePath);
  const scheduleCount = countSchedules(input.candidateDatabasePath);
  const canonicalNamespace = canonicalIdentity
    ? namespaceId(canonicalIdentity)
    : undefined;
  const candidateNamespace = candidateIdentity
    ? namespaceId(candidateIdentity)
    : undefined;
  let reason: DatabaseLineageAdoptionReason = "eligible";
  if (!canonicalIdentity) reason = "canonical_identity_missing";
  else if (candidateIdentity === canonicalIdentity) reason = "already_shared";
  else if (scheduleCount !== 0) reason = "candidate_has_schedules";
  else if (
    candidateNamespace &&
    !requestNamespaceEmpty(input.candidateRequestDirectory, candidateNamespace)
  ) reason = "candidate_request_namespace_not_empty";
  const eligible = reason === "eligible";
  const confirmationToken = eligible && canonicalIdentity
    ? sha256(canonicalJson({
        schemaVersion: 1,
        action: "adopt-database-lineage",
        canonicalPath: input.canonicalDatabasePath,
        candidatePath: input.candidateDatabasePath,
        candidateRequestDirectory: input.candidateRequestDirectory,
        canonicalIdentity,
        candidateIdentity: candidateIdentity ?? null,
        canonicalState: fileState(input.canonicalDatabasePath),
        candidateState: fileState(input.candidateDatabasePath),
      }))
    : undefined;
  return Object.freeze({
    schemaVersion: 1,
    eligible,
    reason,
    ...(confirmationToken ? { confirmationToken } : {}),
    canonical: {
      databaseBasename: path.basename(input.canonicalDatabasePath),
      ...(canonicalNamespace ? { namespaceId: canonicalNamespace } : {}),
    },
    candidate: {
      databaseBasename: path.basename(input.candidateDatabasePath),
      ...(candidateNamespace ? { namespaceId: candidateNamespace } : {}),
      scheduleCount,
    },
  });
}

function inspectQuarantine(
  input: NormalizedInput,
): DatabaseLineageQuarantinePreflight {
  assertDatabase(input.canonicalDatabasePath);
  assertDatabase(input.candidateDatabasePath);
  const canonicalIdentity = readIdentity(input.canonicalDatabasePath);
  const candidateIdentity = readIdentity(input.candidateDatabasePath);
  const canonicalNamespace = canonicalIdentity
    ? namespaceId(canonicalIdentity)
    : undefined;
  const candidateNamespace = candidateIdentity
    ? namespaceId(candidateIdentity)
    : undefined;
  const scheduleCount = countSchedules(input.candidateDatabasePath);
  const inventory = candidateNamespace
    ? requestNamespaceInventory(
        input.candidateRequestDirectory,
        candidateNamespace,
      )
    : { fileCount: 0, byteCount: 0 };
  let reason: DatabaseLineageQuarantinePreflight["reason"] = "eligible";
  if (!canonicalIdentity) reason = "canonical_identity_missing";
  else if (!candidateIdentity) reason = "candidate_identity_missing";
  else if (canonicalIdentity === candidateIdentity) reason = "already_shared";
  else if (scheduleCount === 0 && inventory.fileCount === 0) {
    reason = "adoption_preferred";
  }
  const eligible = reason === "eligible";
  const confirmationToken = eligible && canonicalIdentity && candidateIdentity
    ? sha256(canonicalJson({
        schemaVersion: 1,
        action: "quarantine-divergent-database-lineage",
        canonicalPath: input.canonicalDatabasePath,
        candidatePath: input.candidateDatabasePath,
        candidateRequestDirectory: input.candidateRequestDirectory,
        canonicalIdentity,
        candidateIdentity,
        scheduleCount,
        requestFileCount: inventory.fileCount,
        requestByteCount: inventory.byteCount,
        canonicalState: fileState(input.canonicalDatabasePath),
        candidateState: fileState(input.candidateDatabasePath),
      }))
    : undefined;
  return Object.freeze({
    schemaVersion: 1,
    eligible,
    reason,
    ...(confirmationToken ? { confirmationToken } : {}),
    canonical: {
      databaseBasename: path.basename(input.canonicalDatabasePath),
      ...(canonicalNamespace ? { namespaceId: canonicalNamespace } : {}),
    },
    candidate: {
      databaseBasename: path.basename(input.candidateDatabasePath),
      ...(candidateNamespace ? { namespaceId: candidateNamespace } : {}),
      scheduleCount,
      requestFileCount: inventory.fileCount,
      requestByteCount: inventory.byteCount,
    },
  });
}

interface NormalizedInput {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
}

function withLockedDatabases<T>(
  input: {
    canonicalDatabasePath: string;
    candidateDatabasePath: string;
    candidateRequestDirectory: string;
  },
  action: (
    normalized: NormalizedInput,
    locks: readonly { path: string; handle: OfflineMaintenanceLock }[],
  ) => T,
): T {
  const normalized = normalize(input);
  const lockPaths = [
    normalized.canonicalDatabasePath,
    normalized.candidateDatabasePath,
  ].sort((left, right) => left.localeCompare(right, "en-US"));
  const locks: Array<{ path: string; handle: OfflineMaintenanceLock }> = [];
  try {
    for (const databasePath of lockPaths) {
      locks.push({
        path: databasePath,
        handle: acquireOfflineMaintenanceLock(databasePath),
      });
    }
    return action(normalized, locks);
  } catch (error) {
    if (error instanceof DatabaseLineageAdoptionError) throw error;
    throw new DatabaseLineageAdoptionError(
      locks.length < lockPaths.length ? "offline_lock_failed" : "database_invalid",
    );
  } finally {
    for (const lock of locks.reverse()) {
      releaseOfflineMaintenanceLock(lock.handle);
    }
  }
}

function normalize(input: {
  canonicalDatabasePath: string;
  candidateDatabasePath: string;
  candidateRequestDirectory: string;
}): NormalizedInput {
  for (const value of [
    input.canonicalDatabasePath,
    input.candidateDatabasePath,
    input.candidateRequestDirectory,
  ]) {
    if (!path.isAbsolute(value) || value.startsWith("\\\\") || /[\0\r\n]/u.test(value)) {
      throw new DatabaseLineageAdoptionError("invalid_configuration");
    }
  }
  const canonicalDatabasePath = path.resolve(input.canonicalDatabasePath);
  const candidateDatabasePath = path.resolve(input.candidateDatabasePath);
  if (canonicalDatabasePath === candidateDatabasePath) {
    throw new DatabaseLineageAdoptionError("invalid_configuration");
  }
  const candidateRequestDirectory = path.resolve(
    input.candidateRequestDirectory,
  );
  if (
    candidateRequestDirectory !== path.join(
      path.dirname(candidateDatabasePath),
      "assistant-schedules",
    )
  ) {
    throw new DatabaseLineageAdoptionError("invalid_configuration");
  }
  return {
    canonicalDatabasePath,
    candidateDatabasePath,
    candidateRequestDirectory,
  };
}

function assertDatabase(databasePath: string): void {
  try {
    const metadata = lstatSync(databasePath, { bigint: true });
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) {
      throw new Error("unsupported file identity");
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (existsSync(`${databasePath}${suffix}`)) throw new Error("active sidecar");
    }
    const image = withDatabaseSnapshot(
      databasePath,
      (snapshotPath) => inspectAgentHostDatabaseImage(snapshotPath),
    );
    if (image.schemaVersion !== AGENT_HOST_SCHEMA_VERSION) {
      throw new Error("unsupported schema");
    }
  } catch {
    throw new DatabaseLineageAdoptionError("database_invalid");
  }
}

function readIdentity(databasePath: string): string | undefined {
  return withReadonlyDatabase(databasePath, (database) => {
    const row = database.prepare(
      `SELECT state, version, payload_json FROM aggregate_states
       WHERE aggregate_type = ? AND aggregate_id = ?`,
    ).get(IDENTITY_TYPE, IDENTITY_ID) as {
      state: string;
      version: number;
      payload_json: string;
    } | undefined;
    if (!row) return undefined;
    if (row.state !== "active" || row.version !== 1) {
      throw new DatabaseLineageAdoptionError("database_invalid");
    }
    const value = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (
      value.schemaVersion !== 1 ||
      typeof value.databaseId !== "string" ||
      !UUID.test(value.databaseId) ||
      Object.keys(value).sort().join(",") !== "databaseId,schemaVersion"
    ) throw new DatabaseLineageAdoptionError("database_invalid");
    return value.databaseId;
  });
}

interface AdoptionRecord {
  previousDatabaseId?: string;
  adoptedDatabaseId: string;
  completedAt: string;
}

interface QuarantineRecord {
  canonicalDatabaseId: string;
  candidateDatabaseId: string;
  scheduleCount: number;
  requestFileCount: number;
  requestByteCount: number;
  completedAt: string;
}

function readAdoption(
  databasePath: string,
  operationId: string,
): AdoptionRecord | undefined {
  if (!NAMESPACE.test(operationId)) return undefined;
  return withReadonlyDatabase(databasePath, (database) => {
    const row = database.prepare(
      `SELECT state, version, payload_json FROM aggregate_states
       WHERE aggregate_type = ? AND aggregate_id = ?`,
    ).get(ADOPTION_TYPE, operationId) as {
      state: string;
      version: number;
      payload_json: string;
    } | undefined;
    if (!row) return undefined;
    if (row.state !== "completed" || row.version !== 1) {
      throw new DatabaseLineageAdoptionError("database_invalid");
    }
    const value = JSON.parse(row.payload_json) as Record<string, unknown>;
    const previous = value.previousDatabaseId;
    if (
      value.schemaVersion !== 1 ||
      value.operationId !== operationId ||
      typeof value.adoptedDatabaseId !== "string" ||
      !UUID.test(value.adoptedDatabaseId) ||
      typeof value.completedAt !== "string" ||
      !Number.isFinite(Date.parse(value.completedAt)) ||
      !(previous === null ||
        (typeof previous === "string" && UUID.test(previous))) ||
      Object.keys(value).sort().join(",") !==
        "adoptedDatabaseId,completedAt,operationId,previousDatabaseId,schemaVersion"
    ) throw new DatabaseLineageAdoptionError("database_invalid");
    return {
      ...(typeof previous === "string"
        ? { previousDatabaseId: previous }
        : {}),
      adoptedDatabaseId: value.adoptedDatabaseId,
      completedAt: value.completedAt,
    };
  });
}

function adoptionReceipt(
  input: NormalizedInput,
  operationId: string,
  record: AdoptionRecord,
): DatabaseLineageAdoptionReceipt {
  return Object.freeze({
    schemaVersion: 1,
    operationId,
    canonicalDatabaseBasename: path.basename(input.canonicalDatabasePath),
    candidateDatabaseBasename: path.basename(input.candidateDatabasePath),
    ...(record.previousDatabaseId
      ? { previousNamespaceId: namespaceId(record.previousDatabaseId) }
      : {}),
    adoptedNamespaceId: namespaceId(record.adoptedDatabaseId),
    completedAt: record.completedAt,
  });
}

function readQuarantine(
  databasePath: string,
  operationId: string,
): QuarantineRecord | undefined {
  if (!NAMESPACE.test(operationId)) return undefined;
  return withReadonlyDatabase(databasePath, (database) => {
    const row = database.prepare(
      `SELECT state, version, payload_json FROM aggregate_states
       WHERE aggregate_type = ? AND aggregate_id = ?`,
    ).get(QUARANTINE_TYPE, operationId) as {
      state: string;
      version: number;
      payload_json: string;
    } | undefined;
    if (!row) return undefined;
    if (row.state !== "quarantined" || row.version !== 1) {
      throw new DatabaseLineageAdoptionError("database_invalid");
    }
    const value = JSON.parse(row.payload_json) as Record<string, unknown>;
    const numeric = [
      value.scheduleCount,
      value.requestFileCount,
      value.requestByteCount,
    ];
    if (
      value.schemaVersion !== 1 ||
      value.operationId !== operationId ||
      typeof value.canonicalDatabaseId !== "string" ||
      !UUID.test(value.canonicalDatabaseId) ||
      typeof value.candidateDatabaseId !== "string" ||
      !UUID.test(value.candidateDatabaseId) ||
      numeric.some((item) =>
        typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) ||
      typeof value.completedAt !== "string" ||
      !Number.isFinite(Date.parse(value.completedAt)) ||
      Object.keys(value).sort().join(",") !==
        "candidateDatabaseId,canonicalDatabaseId,completedAt,operationId,requestByteCount,requestFileCount,scheduleCount,schemaVersion"
    ) throw new DatabaseLineageAdoptionError("database_invalid");
    return {
      canonicalDatabaseId: value.canonicalDatabaseId,
      candidateDatabaseId: value.candidateDatabaseId,
      scheduleCount: value.scheduleCount as number,
      requestFileCount: value.requestFileCount as number,
      requestByteCount: value.requestByteCount as number,
      completedAt: value.completedAt,
    };
  });
}

function quarantineReceipt(
  input: NormalizedInput,
  operationId: string,
  record: QuarantineRecord,
): DatabaseLineageQuarantineReceipt {
  return Object.freeze({
    schemaVersion: 1,
    operationId,
    candidateDatabaseBasename: path.basename(input.candidateDatabasePath),
    candidateNamespaceId: namespaceId(record.candidateDatabaseId),
    canonicalNamespaceId: namespaceId(record.canonicalDatabaseId),
    scheduleCount: record.scheduleCount,
    requestFileCount: record.requestFileCount,
    requestByteCount: record.requestByteCount,
    completedAt: record.completedAt,
  });
}

function countSchedules(databasePath: string): number {
  return withReadonlyDatabase(databasePath, (database) => Number(
    (database.prepare(
      "SELECT COUNT(*) AS count FROM aggregate_states WHERE aggregate_type = 'assistant-schedule'",
    ).get() as { count: number | bigint }).count,
  ));
}

function withReadonlyDatabase<T>(
  databasePath: string,
  action: (database: Database.Database) => T,
): T {
  return withDatabaseSnapshot(databasePath, (snapshotPath) => {
    const database = new Database(snapshotPath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      database.pragma("query_only = ON");
      return action(database);
    } finally {
      database.close();
    }
  });
}

function withDatabaseSnapshot<T>(
  databasePath: string,
  action: (snapshotPath: string) => T,
): T {
  const root = mkdtempSync(path.join(os.tmpdir(), "ari-lineage-snapshot-"));
  const snapshotPath = path.join(root, "host.db");
  try {
    copyFileSync(databasePath, snapshotPath);
    return action(snapshotPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function requestNamespaceEmpty(root: string, ownerId: string): boolean {
  if (!NAMESPACE.test(ownerId)) return false;
  const namespaceRoot = path.join(root, "databases", ownerId);
  if (!existsSync(namespaceRoot)) return true;
  try {
    const entries = readdirSync(namespaceRoot);
    if (entries.length === 0) return true;
    if (entries.length !== 1 || entries[0] !== "owner.json") return false;
    const ownerPath = path.join(namespaceRoot, "owner.json");
    const metadata = lstatSync(ownerPath, { bigint: true });
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n ||
      metadata.size > BigInt(MAX_OWNER_BYTES)) return false;
    const owner = JSON.parse(readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
    return owner.schemaVersion === 1 && owner.ownerId === ownerId &&
      Object.keys(owner).sort().join(",") === "ownerId,schemaVersion";
  } catch {
    return false;
  }
}

function requestNamespaceInventory(
  root: string,
  ownerId: string,
): { fileCount: number; byteCount: number } {
  if (!NAMESPACE.test(ownerId)) {
    throw new DatabaseLineageAdoptionError("database_invalid");
  }
  const namespaceRoot = path.join(root, "databases", ownerId);
  if (!existsSync(namespaceRoot)) return { fileCount: 0, byteCount: 0 };
  let fileCount = 0;
  let byteCount = 0;
  const pending = [namespaceRoot];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    for (const name of readdirSync(current)) {
      const entryPath = path.join(current, name);
      const metadata = lstatSync(entryPath, { bigint: true });
      if (metadata.isSymbolicLink()) {
        throw new DatabaseLineageAdoptionError("database_invalid");
      }
      if (metadata.isDirectory()) {
        pending.push(entryPath);
        continue;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n) {
        throw new DatabaseLineageAdoptionError("database_invalid");
      }
      if (entryPath === path.join(namespaceRoot, "owner.json")) {
        if (metadata.size > BigInt(MAX_OWNER_BYTES)) {
          throw new DatabaseLineageAdoptionError("database_invalid");
        }
        const owner = JSON.parse(readFileSync(entryPath, "utf8")) as
          Record<string, unknown>;
        if (
          owner.schemaVersion !== 1 ||
          owner.ownerId !== ownerId ||
          Object.keys(owner).sort().join(",") !== "ownerId,schemaVersion"
        ) throw new DatabaseLineageAdoptionError("database_invalid");
        continue;
      }
      fileCount += 1;
      byteCount += Number(metadata.size);
      if (fileCount > 100_000 || !Number.isSafeInteger(byteCount)) {
        throw new DatabaseLineageAdoptionError("database_invalid");
      }
    }
  }
  return { fileCount, byteCount };
}

function namespaceId(databaseId: string): string {
  return sha256(`ari:assistant-schedule-request-store:v2\0${databaseId}`);
}

function fileState(databasePath: string) {
  const metadata = statSync(databasePath, { bigint: true });
  return {
    dev: metadata.dev.toString(),
    ino: metadata.ino.toString(),
    size: metadata.size.toString(),
    mtimeNs: metadata.mtimeNs.toString(),
    ctimeNs: metadata.ctimeNs.toString(),
  };
}

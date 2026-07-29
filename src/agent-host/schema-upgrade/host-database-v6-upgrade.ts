import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  authorizeOfflineMaintenanceReplacement,
  cancelOfflineMaintenanceReplacement,
  commitOfflineMaintenanceReplacement,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
  type OfflineMaintenanceReplacementClaim,
} from "../../offline-maintenance-lock";
import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  assertMigrationPathTopology,
} from "../database";
import { canonicalJson } from "../canonical";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS,
  TERMINAL_SCHEMA_V6_SQL,
} from "../terminal/terminal-schema-v6";
import {
  inspectHostDatabaseForV6Migration,
  preflightHostDatabaseForV6Migration,
  type HostDatabaseV5MigrationManifestEntry,
} from "./host-database-preflight";
import {
  consumeHostDatabaseV6MigrationPermit,
  issueHostDatabaseV6MigrationPermit,
  type HostDatabaseV6ProofPair,
} from "./host-database-v6-migration-permit";

const SOURCE_MANIFEST =
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
    0,
    5,
  ) as readonly HostDatabaseV5MigrationManifestEntry[];
const FILE_HASH_BUFFER_BYTES = 64 * 1024;

export type HostDatabaseV6UpgradeFailureStage =
  | "after-backup"
  | "after-permit"
  | "after-schema"
  | "after-commit";

export interface HostDatabaseV6UpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 5;
  targetSchemaVersion: 6;
  databaseBasename: string;
  backupBasename: string;
  sourceSha256: string;
  sourceByteCount: number;
  backupSha256: string;
  backupByteCount: number;
  migratedSha256: string;
  migratedByteCount: number;
  migrationChecksum: string;
  completedAt: string;
}

export interface HostDatabaseV6RollbackReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 6;
  targetSchemaVersion: 5;
  databaseBasename: string;
  backupBasename: string;
  restoredSha256: string;
  restoredByteCount: number;
  completedAt: string;
}

export class HostDatabaseV6UpgradeError extends Error {
  constructor(
    readonly code:
      | "upgrade_invalid"
      | "backup_failed"
      | "permit_failed"
      | "migration_failed"
      | "verification_failed"
      | "restore_failed"
      | "rollback_invalid"
      | "post_migration_write_detected",
  ) {
    super("The Host database v6 upgrade did not complete safely.");
    this.name = "HostDatabaseV6UpgradeError";
  }
}

/**
 * Detached offline v5 -> v6 coordinator. It never runs during Host startup and
 * never touches the Ari JSON store. The exact source, an independent backup,
 * a single-use permit, the transaction and the post-image are verified before
 * a receipt is returned.
 */
export async function coordinateHostDatabaseV6Upgrade(input: {
  databasePath: string;
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
  testFailureStage?: HostDatabaseV6UpgradeFailureStage;
}): Promise<HostDatabaseV6UpgradeReceipt> {
  assertInput(input);
  assertMigrationPathTopology(input.databasePath);
  const databasePath = path.resolve(input.databasePath);
  const backupPath = `${databasePath}.pre-v5-to-v6.bak`;
  const receiptPath = `${databasePath}.v6-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  let backup: FileIdentity | undefined;
  let migrationMayHaveWritten = false;
  let receiptWritten = false;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    if (existsSync(receiptPath)) {
      throw new HostDatabaseV6UpgradeError("upgrade_invalid");
    }
    const sourcePair = await proofPair(databasePath, input);
    const source = sourcePair.reverified.identity;
    backup = ensureBackup(databasePath, backupPath, source);
    failAt(input.testFailureStage, "after-backup");

    const permit = await issueHostDatabaseV6MigrationPermit({
      source: sourcePair,
      backup: await proofPair(backupPath, input),
    }).catch(() => {
      throw new HostDatabaseV6UpgradeError("permit_failed");
    });
    failAt(input.testFailureStage, "after-permit");
    const accepted = await consumeHostDatabaseV6MigrationPermit({
      permit,
      source: await proofPair(databasePath, input),
      backup: await proofPair(backupPath, input),
    }).catch(() => false);
    if (!accepted) throw new HostDatabaseV6UpgradeError("permit_failed");
    assertOfflineMaintenanceLockOwned(lock, databasePath);

    migrationMayHaveWritten = true;
    applyMigration(databasePath, input.testFailureStage);
    failAt(input.testFailureStage, "after-commit");
    const migrated = inspectV6Image(databasePath);
    const receipt = Object.freeze({
      schemaVersion: 1,
      sourceSchemaVersion: 5,
      targetSchemaVersion: 6,
      databaseBasename: path.basename(databasePath),
      backupBasename: path.basename(backupPath),
      sourceSha256: source.sha256,
      sourceByteCount: source.byteCount,
      backupSha256: backup.sha256,
      backupByteCount: backup.byteCount,
      migratedSha256: migrated.sha256,
      migratedByteCount: migrated.byteCount,
      migrationChecksum: TERMINAL_SCHEMA_V6_CHECKSUM,
      completedAt: new Date().toISOString(),
    }) satisfies HostDatabaseV6UpgradeReceipt;
    writeUpgradeReceipt(receiptPath, receipt);
    receiptWritten = true;
    return receipt;
  } catch (error) {
    if (migrationMayHaveWritten && backup && lock) {
      try {
        restoreBackup(databasePath, backupPath, backup, lock);
        if (receiptWritten) unlinkSync(receiptPath);
      } catch {
        throw new HostDatabaseV6UpgradeError("restore_failed");
      }
    }
    if (error instanceof HostDatabaseV6UpgradeError) throw error;
    throw new HostDatabaseV6UpgradeError(
      migrationMayHaveWritten ? "migration_failed" : "upgrade_invalid",
    );
  } finally {
    if (lock) {
      try {
        releaseOfflineMaintenanceLock(lock);
      } catch {
        throw new HostDatabaseV6UpgradeError("restore_failed");
      }
    }
  }
}

/**
 * Manual rollback is intentionally narrow: it is allowed only while the exact
 * successful v6 image is unchanged. Once the Host or any other process writes
 * to it, rollback is denied and both images are preserved.
 */
export async function coordinateHostDatabaseV6Rollback(input: {
  databasePath: string;
}): Promise<HostDatabaseV6RollbackReceipt> {
  assertInput(input);
  assertMigrationPathTopology(input.databasePath);
  const databasePath = path.resolve(input.databasePath);
  const backupPath = `${databasePath}.pre-v5-to-v6.bak`;
  const receiptPath = `${databasePath}.v6-upgrade-receipt.json`;
  const rolledBackReceiptPath =
    `${databasePath}.v6-upgrade-rolled-back.json`;
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    if (
      !existsSync(backupPath) ||
      !existsSync(receiptPath) ||
      existsSync(rolledBackReceiptPath)
    ) {
      throw new HostDatabaseV6UpgradeError("rollback_invalid");
    }
    const receipt = readUpgradeReceipt(
      receiptPath,
      databasePath,
      backupPath,
    );
    const current = inspectV6Image(databasePath);
    if (
      current.byteCount !== receipt.migratedByteCount ||
      current.sha256 !== receipt.migratedSha256
    ) {
      throw new HostDatabaseV6UpgradeError(
        "post_migration_write_detected",
      );
    }
    const backup = stableFileIdentity(backupPath);
    if (
      backup.byteCount !== receipt.backupByteCount ||
      backup.sha256 !== receipt.backupSha256 ||
      backup.byteCount !== receipt.sourceByteCount ||
      backup.sha256 !== receipt.sourceSha256
    ) {
      throw new HostDatabaseV6UpgradeError("rollback_invalid");
    }
    restoreBackup(databasePath, backupPath, backup, lock);
    await proofPair(databasePath, {});
    renameSync(receiptPath, rolledBackReceiptPath);
    return Object.freeze({
      schemaVersion: 1,
      sourceSchemaVersion: 6,
      targetSchemaVersion: 5,
      databaseBasename: path.basename(databasePath),
      backupBasename: path.basename(backupPath),
      restoredSha256: backup.sha256,
      restoredByteCount: backup.byteCount,
      completedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (error instanceof HostDatabaseV6UpgradeError) throw error;
    throw new HostDatabaseV6UpgradeError("restore_failed");
  } finally {
    if (lock) {
      try {
        releaseOfflineMaintenanceLock(lock);
      } catch {
        throw new HostDatabaseV6UpgradeError("restore_failed");
      }
    }
  }
}

interface FileIdentity {
  byteCount: number;
  sha256: string;
}

async function proofPair(
  databasePath: string,
  policy: {
    nowMs?: number;
    liveHeartbeatWindowMs?: number;
    maxDatabaseBytes?: number;
  },
): Promise<HostDatabaseV6ProofPair> {
  const options = {
    databasePath,
    migrationManifest: SOURCE_MANIFEST,
    ...(policy.nowMs !== undefined ? { nowMs: policy.nowMs } : {}),
    ...(policy.liveHeartbeatWindowMs !== undefined
      ? { liveHeartbeatWindowMs: policy.liveHeartbeatWindowMs }
      : {}),
    ...(policy.maxDatabaseBytes !== undefined
      ? { maxDatabaseBytes: policy.maxDatabaseBytes }
      : {}),
  };
  return {
    proof: await preflightHostDatabaseForV6Migration(options),
    reverified: await inspectHostDatabaseForV6Migration(options),
    databasePath,
  };
}

function ensureBackup(
  databasePath: string,
  backupPath: string,
  source: FileIdentity,
): FileIdentity {
  if (existsSync(backupPath)) {
    const existing = stableFileIdentity(backupPath);
    if (!sameIdentity(existing, source)) {
      throw new HostDatabaseV6UpgradeError("backup_failed");
    }
    return existing;
  }
  const temporary = `${backupPath}.${randomUUID()}.tmp`;
  try {
    copyFileSync(databasePath, temporary, constants.COPYFILE_EXCL);
    flushFile(temporary);
    const identity = stableFileIdentity(temporary);
    if (!sameIdentity(identity, source)) {
      throw new HostDatabaseV6UpgradeError("backup_failed");
    }
    renameSync(temporary, backupPath);
    return stableFileIdentity(backupPath);
  } catch (error) {
    unlinkIfExists(temporary);
    if (error instanceof HostDatabaseV6UpgradeError) throw error;
    throw new HostDatabaseV6UpgradeError("backup_failed");
  }
}

function applyMigration(
  databasePath: string,
  failureStage?: HostDatabaseV6UpgradeFailureStage,
): void {
  let database: Database.Database | undefined;
  try {
    database = new Database(databasePath, {
      fileMustExist: true,
      timeout: 0,
    });
    database.pragma("busy_timeout = 0");
    database.pragma("synchronous = FULL");
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = DELETE");
    database.exec("BEGIN EXCLUSIVE");
    try {
      assertExactV5Manifest(database);
      database.exec(TERMINAL_SCHEMA_V6_SQL);
      failAt(failureStage, "after-schema");
      database
        .prepare(
          "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (6, ?, ?)",
        )
        .run(TERMINAL_SCHEMA_V6_CHECKSUM, new Date().toISOString());
      database.exec("COMMIT");
    } catch (error) {
      if (database.inTransaction) database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database?.close();
  }
}

function assertExactV5Manifest(database: Database.Database): void {
  const rows = database
    .prepare(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    )
    .all() as Array<{ version: number; checksum: string }>;
  if (
    rows.length !== SOURCE_MANIFEST.length ||
    rows.some(
      (row, index) =>
        row.version !== SOURCE_MANIFEST[index].id ||
        row.checksum !== SOURCE_MANIFEST[index].checksum,
    )
  ) {
    throw new HostDatabaseV6UpgradeError("migration_failed");
  }
}

function inspectV6Image(databasePath: string): FileIdentity {
  const bytes = readFileSync(databasePath);
  let database: Database.Database | undefined;
  try {
    database = new Database(bytes, {
      readonly: true,
      fileMustExist: true,
      timeout: 0,
    });
    const integrity = database.pragma("integrity_check") as Array<{
      integrity_check: string;
    }>;
    const foreignKeys = database.pragma("foreign_key_check") as unknown[];
    if (
      integrity.length !== 1 ||
      integrity[0].integrity_check !== "ok" ||
      foreignKeys.length !== 0
    ) {
      throw new HostDatabaseV6UpgradeError("verification_failed");
    }
    const rows = database
      .prepare(
        "SELECT version, checksum FROM schema_migrations ORDER BY version",
      )
      .all() as Array<{ version: number; checksum: string }>;
    if (
      rows.length !== 6 ||
      rows.slice(0, 5).some(
        (row, index) =>
          row.version !== SOURCE_MANIFEST[index].id ||
          row.checksum !== SOURCE_MANIFEST[index].checksum,
      ) ||
      rows[5].version !== 6 ||
      rows[5].checksum !== TERMINAL_SCHEMA_V6_CHECKSUM
    ) {
      throw new HostDatabaseV6UpgradeError("verification_failed");
    }
    const objects = new Set(
      (
        database
          .prepare(
            "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
          )
          .all() as Array<{ name: string }>
      ).map(({ name }) => name),
    );
    if (
      TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS.some(
        (name) => !objects.has(name),
      )
    ) {
      throw new HostDatabaseV6UpgradeError("verification_failed");
    }
  } finally {
    database?.close();
    bytes.fill(0);
  }
  return stableFileIdentity(databasePath);
}

function writeUpgradeReceipt(
  receiptPath: string,
  receipt: HostDatabaseV6UpgradeReceipt,
): void {
  const temporary = `${receiptPath}.${randomUUID()}.tmp`;
  const content = `${canonicalJson(receipt)}\n`;
  try {
    writeFileSync(temporary, content, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    flushFile(temporary);
    if (readFileSync(temporary, "utf8") !== content) {
      throw new HostDatabaseV6UpgradeError("verification_failed");
    }
    renameSync(temporary, receiptPath);
  } catch (error) {
    unlinkIfExists(temporary);
    if (error instanceof HostDatabaseV6UpgradeError) throw error;
    throw new HostDatabaseV6UpgradeError("verification_failed");
  }
}

function readUpgradeReceipt(
  receiptPath: string,
  databasePath: string,
  backupPath: string,
): HostDatabaseV6UpgradeReceipt {
  const identity = stableFileIdentity(receiptPath);
  if (identity.byteCount > 8 * 1024) {
    throw new HostDatabaseV6UpgradeError("rollback_invalid");
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch {
    throw new HostDatabaseV6UpgradeError("rollback_invalid");
  }
  const keys = [
    "backupBasename",
    "backupByteCount",
    "backupSha256",
    "completedAt",
    "databaseBasename",
    "migratedByteCount",
    "migratedSha256",
    "migrationChecksum",
    "schemaVersion",
    "sourceByteCount",
    "sourceSchemaVersion",
    "sourceSha256",
    "targetSchemaVersion",
  ].sort();
  if (
    !isRecord(value) ||
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys) ||
    value.schemaVersion !== 1 ||
    value.sourceSchemaVersion !== 5 ||
    value.targetSchemaVersion !== 6 ||
    value.databaseBasename !== path.basename(databasePath) ||
    value.backupBasename !== path.basename(backupPath) ||
    value.migrationChecksum !== TERMINAL_SCHEMA_V6_CHECKSUM ||
    !isSha256(value.sourceSha256) ||
    !isSha256(value.backupSha256) ||
    !isSha256(value.migratedSha256) ||
    !isPositiveInteger(value.sourceByteCount) ||
    !isPositiveInteger(value.backupByteCount) ||
    !isPositiveInteger(value.migratedByteCount) ||
    !isIsoTimestamp(value.completedAt)
  ) {
    throw new HostDatabaseV6UpgradeError("rollback_invalid");
  }
  return value as unknown as HostDatabaseV6UpgradeReceipt;
}

function restoreBackup(
  databasePath: string,
  backupPath: string,
  expected: FileIdentity,
  lock: OfflineMaintenanceLock,
): void {
  assertOfflineMaintenanceLockOwned(lock, databasePath);
  if (!sameIdentity(stableFileIdentity(backupPath), expected)) {
    throw new HostDatabaseV6UpgradeError("restore_failed");
  }
  removeEmptySidecars(databasePath);
  const restorePath = `${databasePath}.${randomUUID()}.restore`;
  const displacedPath = `${databasePath}.${randomUUID()}.failed`;
  let displaced = false;
  let claim: OfflineMaintenanceReplacementClaim | undefined;
  try {
    copyFileSync(backupPath, restorePath, constants.COPYFILE_EXCL);
    flushFile(restorePath);
    if (!sameIdentity(stableFileIdentity(restorePath), expected)) {
      throw new HostDatabaseV6UpgradeError("restore_failed");
    }
    claim = authorizeOfflineMaintenanceReplacement(
      lock,
      databasePath,
      restorePath,
    );
    renameSync(databasePath, displacedPath);
    displaced = true;
    renameSync(restorePath, databasePath);
    commitOfflineMaintenanceReplacement(claim, databasePath);
    claim = undefined;
    displaced = false;
    unlinkIfExists(displacedPath);
  } catch (error) {
    if (claim) {
      try {
        cancelOfflineMaintenanceReplacement(claim, databasePath);
      } catch {
        // Preserve both images for manual recovery.
      }
    }
    if (displaced && !existsSync(databasePath)) {
      try {
        renameSync(displacedPath, databasePath);
      } catch {
        // Preserve the displaced source for manual recovery.
      }
    }
    unlinkIfExists(restorePath);
    throw error;
  }
}

function removeEmptySidecars(databasePath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${databasePath}${suffix}`;
    if (!existsSync(sidecar)) continue;
    if (statSync(sidecar).size !== 0) {
      throw new HostDatabaseV6UpgradeError("restore_failed");
    }
    unlinkSync(sidecar);
  }
}

function stableFileIdentity(filePath: string): FileIdentity {
  const before = statSync(filePath, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
    throw new HostDatabaseV6UpgradeError("upgrade_invalid");
  }
  const descriptor = openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(FILE_HASH_BUFFER_BYTES);
  const hash = createHash("sha256");
  let byteCount = 0;
  try {
    for (;;) {
      const bytesRead = readSync(
        descriptor,
        buffer,
        0,
        buffer.byteLength,
        null,
      );
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      byteCount += bytesRead;
    }
  } finally {
    buffer.fill(0);
    closeSync(descriptor);
  }
  const after = statSync(filePath, { bigint: true });
  if (
    byteCount !== Number(before.size) ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.nlink !== after.nlink ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new HostDatabaseV6UpgradeError("upgrade_invalid");
  }
  return { byteCount, sha256: hash.digest("hex") };
}

function flushFile(filePath: string): void {
  const descriptor = openSync(filePath, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.byteCount === right.byteCount && left.sha256 === right.sha256
  );
}

function unlinkIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function failAt(
  actual: HostDatabaseV6UpgradeFailureStage | undefined,
  expected: HostDatabaseV6UpgradeFailureStage,
): void {
  if (actual === expected) {
    throw new HostDatabaseV6UpgradeError("migration_failed");
  }
}

function assertInput(input: { databasePath: string }): void {
  if (
    !input ||
    typeof input.databasePath !== "string" ||
    !path.isAbsolute(input.databasePath) ||
    input.databasePath.startsWith("\\\\") ||
    /[\0\r\n]/u.test(input.databasePath)
  ) {
    throw new HostDatabaseV6UpgradeError("upgrade_invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const milliseconds = Date.parse(value);
  return (
    Number.isFinite(milliseconds) &&
    new Date(milliseconds).toISOString() === value
  );
}

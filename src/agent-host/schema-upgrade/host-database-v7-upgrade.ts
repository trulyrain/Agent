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
import { canonicalJson } from "../canonical";
import { AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST } from "../database";
import { sqliteApplicationSchemaFingerprint } from "./sqlite-schema-fingerprint";
import {
  GIT_WORKSPACE_SCHEMA_V7_CHECKSUM,
  GIT_WORKSPACE_SCHEMA_V7_REQUIRED_OBJECTS,
  GIT_WORKSPACE_SCHEMA_V7_SQL,
} from "../workspace/git-schema-v7";

const HASH_BUFFER_BYTES = 64 * 1024;
const SOURCE_MANIFEST =
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(0, 6);

export type HostDatabaseV7FailureStage =
  | "after-backup"
  | "after-schema"
  | "after-commit";

export interface HostDatabaseV7UpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 6;
  targetSchemaVersion: 7;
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

export interface HostDatabaseV7RollbackReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 7;
  targetSchemaVersion: 6;
  databaseBasename: string;
  restoredSha256: string;
  restoredByteCount: number;
  completedAt: string;
}

export class HostDatabaseV7UpgradeError extends Error {
  constructor(
    readonly code:
      | "upgrade_invalid"
      | "backup_failed"
      | "migration_failed"
      | "verification_failed"
      | "restore_failed"
      | "rollback_invalid"
      | "post_migration_write_detected",
  ) {
    super("The Host database v7 upgrade did not complete safely.");
    this.name = "HostDatabaseV7UpgradeError";
  }
}

export async function coordinateHostDatabaseV7Upgrade(input: {
  databasePath: string;
  testFailureStage?: HostDatabaseV7FailureStage;
}): Promise<HostDatabaseV7UpgradeReceipt> {
  assertInput(input.databasePath);
  const databasePath = path.resolve(input.databasePath);
  const backupPath = `${databasePath}.pre-v6-to-v7.bak`;
  const receiptPath = `${databasePath}.v7-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  let source: FileIdentity | undefined;
  let backup: FileIdentity | undefined;
  let migrationMayHaveWritten = false;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertExactV6Image(databasePath);
    source = stableIdentity(databasePath);
    backup = ensureBackup(databasePath, backupPath, source);
    failAt(input.testFailureStage, "after-backup");
    assertOfflineMaintenanceLockOwned(lock, databasePath);
    migrationMayHaveWritten = true;
    applyMigration(databasePath, input.testFailureStage);
    const migrated = inspectV7Image(databasePath);
    const receipt = Object.freeze({
      schemaVersion: 1,
      sourceSchemaVersion: 6,
      targetSchemaVersion: 7,
      databaseBasename: path.basename(databasePath),
      backupBasename: path.basename(backupPath),
      sourceSha256: source.sha256,
      sourceByteCount: source.byteCount,
      backupSha256: backup.sha256,
      backupByteCount: backup.byteCount,
      migratedSha256: migrated.sha256,
      migratedByteCount: migrated.byteCount,
      migrationChecksum: GIT_WORKSPACE_SCHEMA_V7_CHECKSUM,
      completedAt: new Date().toISOString(),
    }) satisfies HostDatabaseV7UpgradeReceipt;
    writeReceipt(receiptPath, receipt);
    return receipt;
  } catch (error) {
    if (migrationMayHaveWritten && lock && backup) {
      try {
        restore(databasePath, backupPath, backup, lock);
        unlinkIfExists(receiptPath);
      } catch {
        throw new HostDatabaseV7UpgradeError("restore_failed");
      }
    }
    if (error instanceof HostDatabaseV7UpgradeError) throw error;
    throw new HostDatabaseV7UpgradeError(
      migrationMayHaveWritten ? "migration_failed" : "upgrade_invalid",
    );
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

export async function coordinateHostDatabaseV7Rollback(input: {
  databasePath: string;
}): Promise<HostDatabaseV7RollbackReceipt> {
  assertInput(input.databasePath);
  const databasePath = path.resolve(input.databasePath);
  const backupPath = `${databasePath}.pre-v6-to-v7.bak`;
  const receiptPath = `${databasePath}.v7-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    const receipt = readReceipt(
      receiptPath,
      databasePath,
      backupPath,
    );
    const current = inspectV7Image(databasePath);
    if (
      current.sha256 !== receipt.migratedSha256 ||
      current.byteCount !== receipt.migratedByteCount
    ) {
      throw new HostDatabaseV7UpgradeError(
        "post_migration_write_detected",
      );
    }
    const backup = stableIdentity(backupPath);
    if (
      backup.sha256 !== receipt.backupSha256 ||
      backup.byteCount !== receipt.backupByteCount ||
      backup.sha256 !== receipt.sourceSha256 ||
      backup.byteCount !== receipt.sourceByteCount
    ) {
      throw new HostDatabaseV7UpgradeError("rollback_invalid");
    }
    restore(databasePath, backupPath, backup, lock);
    assertExactV6Image(databasePath);
    renameSync(
      receiptPath,
      `${databasePath}.v7-upgrade-rolled-back.json`,
    );
    return {
      schemaVersion: 1,
      sourceSchemaVersion: 7,
      targetSchemaVersion: 6,
      databaseBasename: path.basename(databasePath),
      restoredSha256: backup.sha256,
      restoredByteCount: backup.byteCount,
      completedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof HostDatabaseV7UpgradeError) throw error;
    throw new HostDatabaseV7UpgradeError("rollback_invalid");
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

interface FileIdentity {
  sha256: string;
  byteCount: number;
}

function assertInput(databasePath: string): void {
  if (
    typeof databasePath !== "string" ||
    !path.isAbsolute(databasePath) ||
    !existsSync(databasePath)
  ) {
    throw new HostDatabaseV7UpgradeError("upgrade_invalid");
  }
}

function assertExactV6Image(databasePath: string): void {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = database
      .prepare(
        "SELECT version, checksum FROM schema_migrations ORDER BY version",
      )
      .all() as Array<{ version: number; checksum: string }>;
    if (
      rows.length !== SOURCE_MANIFEST.length ||
      rows.some(
        (row, index) =>
          row.version !== SOURCE_MANIFEST[index]?.id ||
          row.checksum !== SOURCE_MANIFEST[index]?.checksum,
      ) ||
      sqliteApplicationSchemaFingerprint(database) !==
        SOURCE_MANIFEST.at(-1)?.schemaChecksum ||
      database.pragma("quick_check", { simple: true }) !== "ok" ||
      (database.pragma("foreign_key_check") as unknown[]).length !== 0
    ) {
      throw new HostDatabaseV7UpgradeError("upgrade_invalid");
    }
  } finally {
    database.close();
  }
}

function applyMigration(
  databasePath: string,
  failureStage?: HostDatabaseV7FailureStage,
): void {
  const database = new Database(databasePath, {
    fileMustExist: true,
    timeout: 0,
  });
  try {
    database.pragma("busy_timeout = 0");
    database.pragma("synchronous = FULL");
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = DELETE");
    database.exec("BEGIN EXCLUSIVE");
    try {
      assertExactV6Manifest(database);
      database.exec(GIT_WORKSPACE_SCHEMA_V7_SQL);
      failAt(failureStage, "after-schema");
      database
        .prepare(
          "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (7, ?, ?)",
        )
        .run(
          GIT_WORKSPACE_SCHEMA_V7_CHECKSUM,
          new Date().toISOString(),
        );
      database.exec("COMMIT");
    } catch (error) {
      if (database.inTransaction) database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
  failAt(failureStage, "after-commit");
}

function assertExactV6Manifest(database: Database.Database): void {
  const rows = database
    .prepare(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    )
    .all() as Array<{ version: number; checksum: string }>;
  if (
    rows.length !== SOURCE_MANIFEST.length ||
    rows.some(
      (row, index) =>
        row.version !== SOURCE_MANIFEST[index]?.id ||
        row.checksum !== SOURCE_MANIFEST[index]?.checksum,
    )
  ) {
    throw new HostDatabaseV7UpgradeError("migration_failed");
  }
}

function inspectV7Image(databasePath: string): FileIdentity {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = database
      .prepare(
        "SELECT version, checksum FROM schema_migrations ORDER BY version",
      )
      .all() as Array<{ version: number; checksum: string }>;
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
      rows.length !== 7 ||
      rows.slice(0, 6).some(
        (row, index) =>
          row.version !== SOURCE_MANIFEST[index]?.id ||
          row.checksum !== SOURCE_MANIFEST[index]?.checksum,
      ) ||
      rows[6]?.version !== 7 ||
      rows[6]?.checksum !== GIT_WORKSPACE_SCHEMA_V7_CHECKSUM ||
      GIT_WORKSPACE_SCHEMA_V7_REQUIRED_OBJECTS.some(
        (name) => !objects.has(name),
      ) ||
      database.pragma("quick_check", { simple: true }) !== "ok" ||
      (database.pragma("foreign_key_check") as unknown[]).length !== 0
    ) {
      throw new HostDatabaseV7UpgradeError("verification_failed");
    }
  } finally {
    database.close();
  }
  return stableIdentity(databasePath);
}

function ensureBackup(
  databasePath: string,
  backupPath: string,
  source: FileIdentity,
): FileIdentity {
  if (existsSync(backupPath)) {
    const existing = stableIdentity(backupPath);
    if (!sameIdentity(existing, source)) {
      throw new HostDatabaseV7UpgradeError("backup_failed");
    }
    return existing;
  }
  const temporary = `${backupPath}.${randomUUID()}.tmp`;
  try {
    copyFileSync(databasePath, temporary, constants.COPYFILE_EXCL);
    flush(temporary);
    const copied = stableIdentity(temporary);
    if (!sameIdentity(copied, source)) {
      throw new HostDatabaseV7UpgradeError("backup_failed");
    }
    renameSync(temporary, backupPath);
    return stableIdentity(backupPath);
  } catch (error) {
    unlinkIfExists(temporary);
    if (error instanceof HostDatabaseV7UpgradeError) throw error;
    throw new HostDatabaseV7UpgradeError("backup_failed");
  }
}

function restore(
  databasePath: string,
  backupPath: string,
  expected: FileIdentity,
  lock: OfflineMaintenanceLock,
): void {
  assertOfflineMaintenanceLockOwned(lock, databasePath);
  if (!sameIdentity(stableIdentity(backupPath), expected)) {
    throw new HostDatabaseV7UpgradeError("restore_failed");
  }
  removeEmptySidecars(databasePath);
  const restorePath = `${databasePath}.${randomUUID()}.restore`;
  const displacedPath = `${databasePath}.${randomUUID()}.failed`;
  let displaced = false;
  let claim: OfflineMaintenanceReplacementClaim | undefined;
  try {
    copyFileSync(backupPath, restorePath, constants.COPYFILE_EXCL);
    flush(restorePath);
    if (!sameIdentity(stableIdentity(restorePath), expected)) {
      throw new HostDatabaseV7UpgradeError("restore_failed");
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
      throw new HostDatabaseV7UpgradeError("restore_failed");
    }
    unlinkSync(sidecar);
  }
}

function stableIdentity(filePath: string): FileIdentity {
  const before = statSync(filePath, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
    throw new HostDatabaseV7UpgradeError("upgrade_invalid");
  }
  const descriptor = openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  const hash = createHash("sha256");
  let byteCount = 0;
  try {
    for (;;) {
      const count = readSync(
        descriptor,
        buffer,
        0,
        buffer.byteLength,
        null,
      );
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      byteCount += count;
    }
  } finally {
    buffer.fill(0);
    closeSync(descriptor);
  }
  const after = statSync(filePath, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    BigInt(byteCount) !== after.size
  ) {
    throw new HostDatabaseV7UpgradeError("upgrade_invalid");
  }
  return { sha256: hash.digest("hex"), byteCount };
}

function writeReceipt(
  receiptPath: string,
  receipt: HostDatabaseV7UpgradeReceipt,
): void {
  if (existsSync(receiptPath)) {
    throw new HostDatabaseV7UpgradeError("upgrade_invalid");
  }
  const temporary = `${receiptPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${canonicalJson(receipt)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    flush(temporary);
    renameSync(temporary, receiptPath);
  } catch (error) {
    unlinkIfExists(temporary);
    throw error;
  }
}

function readReceipt(
  receiptPath: string,
  databasePath: string,
  backupPath: string,
): HostDatabaseV7UpgradeReceipt {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch {
    throw new HostDatabaseV7UpgradeError("rollback_invalid");
  }
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    value.sourceSchemaVersion !== 6 ||
    value.targetSchemaVersion !== 7 ||
    value.databaseBasename !== path.basename(databasePath) ||
    value.backupBasename !== path.basename(backupPath) ||
    value.migrationChecksum !== GIT_WORKSPACE_SCHEMA_V7_CHECKSUM ||
    !isSha256(value.sourceSha256) ||
    !isSha256(value.backupSha256) ||
    !isSha256(value.migratedSha256) ||
    !isPositiveInteger(value.sourceByteCount) ||
    !isPositiveInteger(value.backupByteCount) ||
    !isPositiveInteger(value.migratedByteCount) ||
    typeof value.completedAt !== "string" ||
    Number.isNaN(Date.parse(value.completedAt))
  ) {
    throw new HostDatabaseV7UpgradeError("rollback_invalid");
  }
  return value as unknown as HostDatabaseV7UpgradeReceipt;
}

function flush(filePath: string): void {
  const descriptor = openSync(filePath, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function failAt(
  configured: HostDatabaseV7FailureStage | undefined,
  stage: HostDatabaseV7FailureStage,
): void {
  if (configured === stage) {
    throw new HostDatabaseV7UpgradeError("migration_failed");
  }
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.sha256 === right.sha256 &&
    left.byteCount === right.byteCount
  );
}

function unlinkIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

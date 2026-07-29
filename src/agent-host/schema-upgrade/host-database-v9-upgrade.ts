import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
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
import {
  REMOTE_ACCESS_SCHEMA_V9_CHECKSUM,
  REMOTE_ACCESS_SCHEMA_V9_REQUIRED_OBJECTS,
  REMOTE_ACCESS_SCHEMA_V9_SQL,
} from "../remote/remote-access-schema-v9";
import { sqliteApplicationSchemaFingerprint } from "./sqlite-schema-fingerprint";

const SOURCE_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(0, 8);

export type HostDatabaseV9FailureStage =
  | "after-backup"
  | "after-schema"
  | "after-commit";

export interface HostDatabaseV9UpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 8;
  targetSchemaVersion: 9;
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

export interface HostDatabaseV9RollbackReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 9;
  targetSchemaVersion: 8;
  databaseBasename: string;
  restoredSha256: string;
  restoredByteCount: number;
  completedAt: string;
}

export class HostDatabaseV9UpgradeError extends Error {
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
    super("The Host database v9 upgrade did not complete safely.");
    this.name = "HostDatabaseV9UpgradeError";
  }
}

export async function coordinateHostDatabaseV9Upgrade(input: {
  databasePath: string;
  testFailureStage?: HostDatabaseV9FailureStage;
}): Promise<HostDatabaseV9UpgradeReceipt> {
  const databasePath = checkedPath(input.databasePath);
  const backupPath = `${databasePath}.pre-v8-to-v9.bak`;
  const receiptPath = `${databasePath}.v9-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  let backup: FileIdentity | undefined;
  let migrationStarted = false;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertExactV8Image(databasePath);
    const source = identity(databasePath);
    backup = backupExact(databasePath, backupPath, source);
    failAt(input.testFailureStage, "after-backup");
    assertOfflineMaintenanceLockOwned(lock, databasePath);
    migrationStarted = true;
    migrate(databasePath, input.testFailureStage);
    const migrated = inspectV9(databasePath);
    const receipt = {
      schemaVersion: 1,
      sourceSchemaVersion: 8,
      targetSchemaVersion: 9,
      databaseBasename: path.basename(databasePath),
      backupBasename: path.basename(backupPath),
      sourceSha256: source.sha256,
      sourceByteCount: source.byteCount,
      backupSha256: backup.sha256,
      backupByteCount: backup.byteCount,
      migratedSha256: migrated.sha256,
      migratedByteCount: migrated.byteCount,
      migrationChecksum: REMOTE_ACCESS_SCHEMA_V9_CHECKSUM,
      completedAt: new Date().toISOString(),
    } as const satisfies HostDatabaseV9UpgradeReceipt;
    writeReceipt(receiptPath, receipt);
    return receipt;
  } catch (error) {
    if (migrationStarted && lock && backup) {
      try {
        replaceWithBackup(databasePath, backupPath, backup, lock);
        remove(receiptPath);
      } catch {
        throw new HostDatabaseV9UpgradeError("restore_failed");
      }
    }
    if (error instanceof HostDatabaseV9UpgradeError) throw error;
    throw new HostDatabaseV9UpgradeError(
      migrationStarted ? "migration_failed" : "upgrade_invalid",
    );
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

export async function coordinateHostDatabaseV9Rollback(input: {
  databasePath: string;
}): Promise<HostDatabaseV9RollbackReceipt> {
  const databasePath = checkedPath(input.databasePath);
  const backupPath = `${databasePath}.pre-v8-to-v9.bak`;
  const receiptPath = `${databasePath}.v9-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    const receipt = parseReceipt(receiptPath, databasePath, backupPath);
    const current = inspectV9(databasePath);
    if (
      current.sha256 !== receipt.migratedSha256 ||
      current.byteCount !== receipt.migratedByteCount
    ) {
      throw new HostDatabaseV9UpgradeError(
        "post_migration_write_detected",
      );
    }
    const backup = identity(backupPath);
    if (
      backup.sha256 !== receipt.backupSha256 ||
      backup.byteCount !== receipt.backupByteCount ||
      backup.sha256 !== receipt.sourceSha256 ||
      backup.byteCount !== receipt.sourceByteCount
    ) {
      throw new HostDatabaseV9UpgradeError("rollback_invalid");
    }
    replaceWithBackup(databasePath, backupPath, backup, lock);
    assertExactV8Image(databasePath);
    renameSync(
      receiptPath,
      `${databasePath}.v9-upgrade-rolled-back.json`,
    );
    return {
      schemaVersion: 1,
      sourceSchemaVersion: 9,
      targetSchemaVersion: 8,
      databaseBasename: path.basename(databasePath),
      restoredSha256: backup.sha256,
      restoredByteCount: backup.byteCount,
      completedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof HostDatabaseV9UpgradeError) throw error;
    throw new HostDatabaseV9UpgradeError("rollback_invalid");
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

interface FileIdentity {
  sha256: string;
  byteCount: number;
}

function checkedPath(value: string): string {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    value.startsWith("\\\\") ||
    /[\0\r\n]/u.test(value) ||
    !existsSync(value)
  ) {
    throw new HostDatabaseV9UpgradeError("upgrade_invalid");
  }
  return path.resolve(value);
}

function assertExactV8Image(databasePath: string): void {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = manifest(database);
    if (
      rows.length !== 8 ||
      rows.some(
        (row, index) =>
          row.version !== SOURCE_MANIFEST[index]?.id ||
          row.checksum !== SOURCE_MANIFEST[index]?.checksum,
      ) ||
      sqliteApplicationSchemaFingerprint(database) !==
        SOURCE_MANIFEST[7]?.schemaChecksum ||
      database.pragma("quick_check", { simple: true }) !== "ok" ||
      (database.pragma("foreign_key_check") as unknown[]).length !== 0
    ) {
      throw new HostDatabaseV9UpgradeError("upgrade_invalid");
    }
  } finally {
    database.close();
  }
}

function migrate(
  databasePath: string,
  failureStage?: HostDatabaseV9FailureStage,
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
      if (manifest(database).length !== 8) {
        throw new HostDatabaseV9UpgradeError("migration_failed");
      }
      database.exec(REMOTE_ACCESS_SCHEMA_V9_SQL);
      failAt(failureStage, "after-schema");
      database
        .prepare(
          `INSERT INTO schema_migrations(version, checksum, applied_at)
           VALUES (9, ?, ?)`,
        )
        .run(REMOTE_ACCESS_SCHEMA_V9_CHECKSUM, new Date().toISOString());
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

function inspectV9(databasePath: string): FileIdentity {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = manifest(database);
    const objects = new Set(
      (
        database
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE name NOT LIKE 'sqlite_%'`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    if (
      rows.length !== 9 ||
      rows[8]?.version !== 9 ||
      rows[8]?.checksum !== REMOTE_ACCESS_SCHEMA_V9_CHECKSUM ||
      REMOTE_ACCESS_SCHEMA_V9_REQUIRED_OBJECTS.some(
        (name) => !objects.has(name),
      ) ||
      database.pragma("quick_check", { simple: true }) !== "ok" ||
      (database.pragma("foreign_key_check") as unknown[]).length !== 0
    ) {
      throw new HostDatabaseV9UpgradeError("verification_failed");
    }
  } finally {
    database.close();
  }
  return identity(databasePath);
}

function manifest(database: Database.Database) {
  return database
    .prepare(
      `SELECT version, checksum FROM schema_migrations ORDER BY version`,
    )
    .all() as Array<{ version: number; checksum: string }>;
}

function backupExact(
  sourcePath: string,
  backupPath: string,
  source: FileIdentity,
): FileIdentity {
  if (existsSync(backupPath)) {
    const existing = identity(backupPath);
    if (!same(existing, source)) {
      throw new HostDatabaseV9UpgradeError("backup_failed");
    }
    return existing;
  }
  const temporary = `${backupPath}.${randomUUID()}.tmp`;
  try {
    copyFileSync(sourcePath, temporary, constants.COPYFILE_EXCL);
    flush(temporary);
    if (!same(identity(temporary), source)) {
      throw new HostDatabaseV9UpgradeError("backup_failed");
    }
    renameSync(temporary, backupPath);
    return identity(backupPath);
  } catch (error) {
    remove(temporary);
    if (error instanceof HostDatabaseV9UpgradeError) throw error;
    throw new HostDatabaseV9UpgradeError("backup_failed");
  }
}

function replaceWithBackup(
  databasePath: string,
  backupPath: string,
  expected: FileIdentity,
  lock: OfflineMaintenanceLock,
): void {
  assertOfflineMaintenanceLockOwned(lock, databasePath);
  removeEmptySidecars(databasePath);
  if (!same(identity(backupPath), expected)) {
    throw new HostDatabaseV9UpgradeError("restore_failed");
  }
  const restorePath = `${databasePath}.${randomUUID()}.restore`;
  const displacedPath = `${databasePath}.${randomUUID()}.displaced`;
  let claim: OfflineMaintenanceReplacementClaim | undefined;
  let displaced = false;
  try {
    copyFileSync(backupPath, restorePath, constants.COPYFILE_EXCL);
    flush(restorePath);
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
    remove(displacedPath);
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
    remove(restorePath);
    throw error;
  }
}

function identity(filePath: string): FileIdentity {
  const data = readFileSync(filePath);
  const stat = statSync(filePath);
  if (!stat.isFile() || stat.nlink !== 1 || data.byteLength < 1) {
    data.fill(0);
    throw new HostDatabaseV9UpgradeError("upgrade_invalid");
  }
  const result = {
    sha256: createHash("sha256").update(data).digest("hex"),
    byteCount: data.byteLength,
  };
  data.fill(0);
  return result;
}

function writeReceipt(
  receiptPath: string,
  receipt: HostDatabaseV9UpgradeReceipt,
): void {
  if (existsSync(receiptPath)) {
    throw new HostDatabaseV9UpgradeError("upgrade_invalid");
  }
  const temporary = `${receiptPath}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${canonicalJson(receipt)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  flush(temporary);
  renameSync(temporary, receiptPath);
}

function parseReceipt(
  receiptPath: string,
  databasePath: string,
  backupPath: string,
): HostDatabaseV9UpgradeReceipt {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch {
    throw new HostDatabaseV9UpgradeError("rollback_invalid");
  }
  if (
    !value ||
    typeof value !== "object" ||
    (value as HostDatabaseV9UpgradeReceipt).sourceSchemaVersion !== 8 ||
    (value as HostDatabaseV9UpgradeReceipt).targetSchemaVersion !== 9 ||
    (value as HostDatabaseV9UpgradeReceipt).databaseBasename !==
      path.basename(databasePath) ||
    (value as HostDatabaseV9UpgradeReceipt).backupBasename !==
      path.basename(backupPath) ||
    (value as HostDatabaseV9UpgradeReceipt).migrationChecksum !==
      REMOTE_ACCESS_SCHEMA_V9_CHECKSUM
  ) {
    throw new HostDatabaseV9UpgradeError("rollback_invalid");
  }
  return value as HostDatabaseV9UpgradeReceipt;
}

function removeEmptySidecars(databasePath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${databasePath}${suffix}`;
    if (!existsSync(sidecar)) continue;
    if (statSync(sidecar).size !== 0) {
      throw new HostDatabaseV9UpgradeError("restore_failed");
    }
    unlinkSync(sidecar);
  }
}

function flush(filePath: string): void {
  const descriptor = openSync(filePath, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function same(left: FileIdentity, right: FileIdentity): boolean {
  return (
    left.sha256 === right.sha256 &&
    left.byteCount === right.byteCount
  );
}

function remove(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function failAt(
  configured: HostDatabaseV9FailureStage | undefined,
  current: HostDatabaseV9FailureStage,
): void {
  if (configured === current) {
    throw new HostDatabaseV9UpgradeError("migration_failed");
  }
}

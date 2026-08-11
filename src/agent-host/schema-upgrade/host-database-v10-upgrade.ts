import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  authorizeOfflineMaintenanceReplacement,
  cancelOfflineMaintenanceReplacement,
  commitOfflineMaintenanceReplacement,
  registerOfflineMaintenanceReplacementAlias,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
  type OfflineMaintenanceReplacementClaim,
} from "../../offline-maintenance-lock";
import { canonicalJson } from "../canonical";
import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  inspectAgentHostDatabaseImage,
} from "../database";
import {
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL,
} from "../schedules/assistant-schedule-history-schema-v10";

const SOURCE_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(0, 9);
const SHA256 = /^[a-f0-9]{64}$/u;

export type HostDatabaseV10FailureStage =
  | "after-backup"
  | "after-schema"
  | "after-commit";

export type HostDatabaseV10RollbackFailureStage =
  | "after-intent"
  | "after-restore"
  | "after-final-receipt";

export interface HostDatabaseV10TestHooks {
  beforeBackupPublish?: (destinationPath: string) => void;
  beforeUpgradeReceiptPublish?: (destinationPath: string) => void;
  beforeRollbackIntentPublish?: (destinationPath: string) => void;
  beforeRollbackReceiptPublish?: (destinationPath: string) => void;
  beforeDisplacedPublish?: (destinationPath: string) => void;
  afterDisplacedPublish?: (
    destinationPath: string,
    databasePath: string,
  ) => void;
  afterAtomicReplacement?: (
    displacedPath: string,
    databasePath: string,
  ) => void;
}

export interface HostDatabaseV10UpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 9;
  targetSchemaVersion: 10;
  databaseBasename: string;
  backupBasename: string;
  sourceSha256: string;
  sourceByteCount: number;
  backupSha256: string;
  backupByteCount: number;
  migratedSha256: string;
  migratedByteCount: number;
  migrationChecksum: string;
  sourceSchemaFingerprint: string;
  targetSchemaFingerprint: string;
  completedAt: string;
}

export interface HostDatabaseV10RollbackReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 10;
  targetSchemaVersion: 9;
  databaseBasename: string;
  backupBasename: string;
  upgradeReceiptSha256: string;
  upgradeReceiptByteCount: number;
  migratedSha256: string;
  migratedByteCount: number;
  restoredSha256: string;
  restoredByteCount: number;
  migrationChecksum: string;
  sourceSchemaFingerprint: string;
  targetSchemaFingerprint: string;
  preparedAt: string;
  completedAt: string;
}

interface HostDatabaseV10RollbackIntent extends
  Omit<HostDatabaseV10RollbackReceipt, "completedAt"> {
  operation: "host-database-v10-rollback";
}

export class HostDatabaseV10UpgradeError extends Error {
  constructor(
    readonly code:
      | "upgrade_invalid"
      | "artifact_collision"
      | "active_sidecar"
      | "backup_failed"
      | "migration_failed"
      | "verification_failed"
      | "restore_failed"
      | "rollback_invalid"
      | "post_migration_write_detected",
  ) {
    super("The Host database v10 upgrade did not complete safely.");
    this.name = "HostDatabaseV10UpgradeError";
  }
}

export async function coordinateHostDatabaseV10Upgrade(input: {
  databasePath: string;
  testFailureStage?: HostDatabaseV10FailureStage;
  /** Synchronous deterministic-race hooks; production callers must omit. */
  testHooks?: HostDatabaseV10TestHooks;
}): Promise<HostDatabaseV10UpgradeReceipt> {
  const databasePath = checkedPath(input.databasePath);
  const backupPath = derivedPath(databasePath, ".pre-v9-to-v10.bak");
  const receiptPath = derivedPath(databasePath, ".v10-upgrade-receipt.json");
  const intentPath = derivedPath(databasePath, ".v10-rollback-intent.json");
  const rolledBackPath = derivedPath(
    databasePath,
    ".v10-upgrade-rolled-back.json",
  );
  let lock: OfflineMaintenanceLock | undefined;
  let backup: FileIdentity | undefined;
  let migrationStarted = false;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertNoSidecars(databasePath, "active_sidecar");
    assertNoArtifactCollision(receiptPath, intentPath, rolledBackPath);
    const source = assertExactV9Image(databasePath);
    backup = backupExact(
      databasePath,
      backupPath,
      source,
      input.testHooks?.beforeBackupPublish,
    );
    failAt(input.testFailureStage, "after-backup");
    assertOfflineMaintenanceLockOwned(lock, databasePath);
    assertNoSidecars(databasePath, "active_sidecar");
    if (!same(assertExactV9Image(databasePath), source)) {
      throw new HostDatabaseV10UpgradeError("upgrade_invalid");
    }
    migrationStarted = true;
    migrate(databasePath, input.testFailureStage);
    const migrated = inspectV10(databasePath);
    const receipt = {
      schemaVersion: 1,
      sourceSchemaVersion: 9,
      targetSchemaVersion: 10,
      databaseBasename: path.basename(databasePath),
      backupBasename: path.basename(backupPath),
      sourceSha256: source.sha256,
      sourceByteCount: source.byteCount,
      backupSha256: backup.sha256,
      backupByteCount: backup.byteCount,
      migratedSha256: migrated.sha256,
      migratedByteCount: migrated.byteCount,
      migrationChecksum: ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
      sourceSchemaFingerprint: sourceFingerprint(),
      targetSchemaFingerprint:
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
      completedAt: new Date().toISOString(),
    } as const satisfies HostDatabaseV10UpgradeReceipt;
    writeArtifact(
      receiptPath,
      receipt,
      input.testHooks?.beforeUpgradeReceiptPublish,
    );
    return receipt;
  } catch (error) {
    if (migrationStarted && lock && backup) {
      try {
        replaceWithBackup(
          databasePath,
          backupPath,
          backup,
          lock,
          input.testHooks?.beforeDisplacedPublish,
          input.testHooks?.afterDisplacedPublish,
          input.testHooks?.afterAtomicReplacement,
        );
      } catch {
        throw new HostDatabaseV10UpgradeError("restore_failed");
      }
    }
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(
      migrationStarted ? "migration_failed" : "upgrade_invalid",
    );
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

export async function coordinateHostDatabaseV10Rollback(input: {
  databasePath: string;
  testFailureStage?: HostDatabaseV10RollbackFailureStage;
  /** Synchronous deterministic-race hooks; production callers must omit. */
  testHooks?: HostDatabaseV10TestHooks;
}): Promise<HostDatabaseV10RollbackReceipt> {
  const databasePath = checkedPath(input.databasePath);
  const backupPath = derivedPath(databasePath, ".pre-v9-to-v10.bak");
  const receiptPath = derivedPath(databasePath, ".v10-upgrade-receipt.json");
  const intentPath = derivedPath(databasePath, ".v10-rollback-intent.json");
  const rolledBackPath = derivedPath(
    databasePath,
    ".v10-upgrade-rolled-back.json",
  );
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertNoSidecars(databasePath, "active_sidecar");
    if (pathEntryExists(rolledBackPath, "rollback_invalid")) {
      return reconcileCompletedRollback({
        databasePath,
        backupPath,
        receiptPath,
        intentPath,
        rolledBackPath,
      });
    }
    const prepared = pathEntryExists(intentPath, "rollback_invalid")
      ? readPreparedRollback({
        databasePath,
        backupPath,
        receiptPath,
        intentPath,
      })
      : prepareRollback({
        databasePath,
        backupPath,
        receiptPath,
        intentPath,
        beforeIntentPublish: input.testHooks?.beforeRollbackIntentPublish,
      });
    failRollbackAt(input.testFailureStage, "after-intent");
    const state = inspectRollbackDatabaseState(
      databasePath,
      prepared.receipt,
      prepared.backup,
    );
    if (state === "migrated") {
      replaceWithBackup(
        databasePath,
        backupPath,
        prepared.backup,
        lock,
        input.testHooks?.beforeDisplacedPublish,
        input.testHooks?.afterDisplacedPublish,
        input.testHooks?.afterAtomicReplacement,
      );
    }
    const restored = assertExactV9Image(databasePath, "rollback_invalid");
    if (!same(restored, prepared.backup)) {
      throw new HostDatabaseV10UpgradeError("rollback_invalid");
    }
    failRollbackAt(input.testFailureStage, "after-restore");
    const completed = {
      schemaVersion: prepared.intent.schemaVersion,
      sourceSchemaVersion: prepared.intent.sourceSchemaVersion,
      targetSchemaVersion: prepared.intent.targetSchemaVersion,
      databaseBasename: prepared.intent.databaseBasename,
      backupBasename: prepared.intent.backupBasename,
      upgradeReceiptSha256: prepared.intent.upgradeReceiptSha256,
      upgradeReceiptByteCount: prepared.intent.upgradeReceiptByteCount,
      migratedSha256: prepared.intent.migratedSha256,
      migratedByteCount: prepared.intent.migratedByteCount,
      restoredSha256: prepared.intent.restoredSha256,
      restoredByteCount: prepared.intent.restoredByteCount,
      migrationChecksum: prepared.intent.migrationChecksum,
      sourceSchemaFingerprint: prepared.intent.sourceSchemaFingerprint,
      targetSchemaFingerprint: prepared.intent.targetSchemaFingerprint,
      preparedAt: prepared.intent.preparedAt,
      completedAt: new Date().toISOString(),
    } satisfies HostDatabaseV10RollbackReceipt;
    writeArtifact(
      rolledBackPath,
      completed,
      input.testHooks?.beforeRollbackReceiptPublish,
    );
    failRollbackAt(input.testFailureStage, "after-final-receipt");
    return completed;
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

interface FileIdentity {
  sha256: string;
  byteCount: number;
}

interface OwnedFileToken {
  dev: bigint;
  ino: bigint;
}

interface PreparedRollback {
  receipt: HostDatabaseV10UpgradeReceipt;
  receiptIdentity: FileIdentity;
  backup: FileIdentity;
  intent: HostDatabaseV10RollbackIntent;
}

function pathEntryExists(
  filePath: string,
  code: HostDatabaseV10UpgradeError["code"],
): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function prepareRollback(input: {
  databasePath: string;
  backupPath: string;
  receiptPath: string;
  intentPath: string;
  beforeIntentPublish?: (destinationPath: string) => void;
}): PreparedRollback {
  const receiptArtifact = parseUpgradeReceiptArtifact(
    input.receiptPath,
    input.databasePath,
    input.backupPath,
  );
  const current = inspectV10(input.databasePath);
  if (!same(current, migratedIdentity(receiptArtifact.value))) {
    throw new HostDatabaseV10UpgradeError(
      "post_migration_write_detected",
    );
  }
  const backup = assertReceiptBackup(
    input.backupPath,
    receiptArtifact.value,
  );
  const intent = {
    schemaVersion: 1,
    operation: "host-database-v10-rollback",
    sourceSchemaVersion: 10,
    targetSchemaVersion: 9,
    databaseBasename: path.basename(input.databasePath),
    backupBasename: path.basename(input.backupPath),
    upgradeReceiptSha256: receiptArtifact.identity.sha256,
    upgradeReceiptByteCount: receiptArtifact.identity.byteCount,
    migratedSha256: receiptArtifact.value.migratedSha256,
    migratedByteCount: receiptArtifact.value.migratedByteCount,
    restoredSha256: backup.sha256,
    restoredByteCount: backup.byteCount,
    migrationChecksum: ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
    sourceSchemaFingerprint:
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
    targetSchemaFingerprint: sourceFingerprint(),
    preparedAt: new Date().toISOString(),
  } as const satisfies HostDatabaseV10RollbackIntent;
  writeArtifact(input.intentPath, intent, input.beforeIntentPublish);
  return readPreparedRollback(input);
}

function readPreparedRollback(input: {
  databasePath: string;
  backupPath: string;
  receiptPath: string;
  intentPath: string;
}): PreparedRollback {
  const receiptArtifact = parseUpgradeReceiptArtifact(
    input.receiptPath,
    input.databasePath,
    input.backupPath,
  );
  const backup = assertReceiptBackup(
    input.backupPath,
    receiptArtifact.value,
  );
  const intent = parseRollbackIntent(
    input.intentPath,
    input.databasePath,
    input.backupPath,
    receiptArtifact,
    backup,
  );
  return {
    receipt: receiptArtifact.value,
    receiptIdentity: receiptArtifact.identity,
    backup,
    intent,
  };
}

function reconcileCompletedRollback(input: {
  databasePath: string;
  backupPath: string;
  receiptPath: string;
  intentPath: string;
  rolledBackPath: string;
}): HostDatabaseV10RollbackReceipt {
  const prepared = readPreparedRollback(input);
  const completed = parseRollbackReceipt(
    input.rolledBackPath,
    prepared.intent,
  );
  const current = assertExactV9Image(
    input.databasePath,
    "rollback_invalid",
  );
  if (!same(current, prepared.backup)) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  return completed;
}

function inspectRollbackDatabaseState(
  databasePath: string,
  receipt: HostDatabaseV10UpgradeReceipt,
  backup: FileIdentity,
): "migrated" | "restored" {
  let v10Error: unknown;
  try {
    const current = inspectV10(databasePath);
    if (!same(current, migratedIdentity(receipt))) {
      throw new HostDatabaseV10UpgradeError(
        "post_migration_write_detected",
      );
    }
    return "migrated";
  } catch (error) {
    if (
      error instanceof HostDatabaseV10UpgradeError &&
      error.code === "post_migration_write_detected"
    ) {
      throw error;
    }
    v10Error = error;
  }
  try {
    const current = assertExactV9Image(databasePath, "rollback_invalid");
    if (!same(current, backup)) {
      throw new HostDatabaseV10UpgradeError(
        "post_migration_write_detected",
      );
    }
    return "restored";
  } catch (error) {
    if (
      error instanceof HostDatabaseV10UpgradeError &&
      error.code === "post_migration_write_detected"
    ) {
      throw error;
    }
    if (v10Error instanceof HostDatabaseV10UpgradeError) throw v10Error;
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
}

function assertReceiptBackup(
  backupPath: string,
  receipt: HostDatabaseV10UpgradeReceipt,
): FileIdentity {
  const backup = assertExactV9Image(backupPath, "rollback_invalid");
  if (
    backup.sha256 !== receipt.backupSha256 ||
    backup.byteCount !== receipt.backupByteCount ||
    backup.sha256 !== receipt.sourceSha256 ||
    backup.byteCount !== receipt.sourceByteCount
  ) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  return backup;
}

function migratedIdentity(
  receipt: HostDatabaseV10UpgradeReceipt,
): FileIdentity {
  return {
    sha256: receipt.migratedSha256,
    byteCount: receipt.migratedByteCount,
  };
}

function checkedPath(value: string): string {
  const windowsPath = typeof value === "string"
    ? value.replaceAll("/", "\\")
    : "";
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    windowsPath.startsWith("\\\\") ||
    windowsPath.startsWith("\\?\\") ||
    windowsPath.startsWith("\\.\\") ||
    /[\0\r\n]/u.test(value) ||
    !pathEntryExists(value, "upgrade_invalid")
  ) {
    throw new HostDatabaseV10UpgradeError("upgrade_invalid");
  }
  const resolved = path.resolve(value);
  assertLexicalRegularSingleLink(resolved, "upgrade_invalid");
  return resolved;
}

function derivedPath(databasePath: string, suffix: string): string {
  const candidate = path.resolve(`${databasePath}${suffix}`);
  if (
    path.dirname(candidate) !== path.dirname(databasePath) ||
    !path.basename(candidate).startsWith(path.basename(databasePath))
  ) {
    throw new HostDatabaseV10UpgradeError("upgrade_invalid");
  }
  return candidate;
}

function assertNoArtifactCollision(...artifactPaths: readonly string[]): void {
  if (artifactPaths.some((artifactPath) =>
    pathEntryExists(artifactPath, "artifact_collision")
  )) {
    throw new HostDatabaseV10UpgradeError("artifact_collision");
  }
}

function assertNoSidecars(
  databasePath: string,
  code: HostDatabaseV10UpgradeError["code"],
): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (pathEntryExists(`${databasePath}${suffix}`, code)) {
      throw new HostDatabaseV10UpgradeError(code);
    }
  }
}

function assertExactV9Image(
  databasePath: string,
  code:
    | "upgrade_invalid"
    | "backup_failed"
    | "rollback_invalid"
    | "restore_failed" =
    "upgrade_invalid",
): FileIdentity {
  const inspection = inspectExactDatabaseImage(databasePath, code);
  if (inspection.schemaVersion !== 9) {
    throw new HostDatabaseV10UpgradeError(code);
  }
  return inspection.identity;
}

function migrate(
  databasePath: string,
  failureStage?: HostDatabaseV10FailureStage,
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
      if (!manifestMatches(manifest(database), SOURCE_MANIFEST)) {
        throw new HostDatabaseV10UpgradeError("migration_failed");
      }
      database.exec(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL);
      failAt(failureStage, "after-schema");
      database.prepare(
        `INSERT INTO schema_migrations(version, checksum, applied_at)
         VALUES (10, ?, ?)`,
      ).run(
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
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

function inspectV10(databasePath: string): FileIdentity {
  assertTargetManifestContract("verification_failed");
  const inspection = inspectExactDatabaseImage(
    databasePath,
    "verification_failed",
  );
  if (inspection.schemaVersion !== 10) {
    throw new HostDatabaseV10UpgradeError("verification_failed");
  }
  return inspection.identity;
}

function inspectExactDatabaseImage(
  databasePath: string,
  code: HostDatabaseV10UpgradeError["code"],
): { schemaVersion: number; identity: FileIdentity } {
  assertLexicalRegularSingleLink(databasePath, code);
  assertNoSidecars(databasePath, code);
  try {
    const inspection = inspectAgentHostDatabaseImage(databasePath);
    assertLexicalRegularSingleLink(databasePath, code);
    assertNoSidecars(databasePath, code);
    return {
      schemaVersion: inspection.schemaVersion,
      identity: inspection.identity,
    };
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function manifest(database: Database.Database) {
  return database.prepare(
    `SELECT version, checksum
     FROM schema_migrations
     ORDER BY version`,
  ).all() as Array<{ version: number; checksum: string }>;
}

function manifestMatches(
  rows: readonly { version: number; checksum: string }[],
  expected: readonly { id: number; checksum: string }[],
): boolean {
  return rows.length === expected.length && rows.every((row, index) =>
    row.version === expected[index]?.id &&
    row.checksum === expected[index]?.checksum
  );
}

function sourceFingerprint(): string {
  const fingerprint = SOURCE_MANIFEST[8]?.schemaChecksum;
  if (!fingerprint || !SHA256.test(fingerprint)) {
    throw new HostDatabaseV10UpgradeError("upgrade_invalid");
  }
  return fingerprint;
}

function assertTargetManifestContract(
  code: HostDatabaseV10UpgradeError["code"],
): void {
  const target = (
    AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST as ReadonlyArray<{
      id: number;
      checksum: string;
      schemaChecksum: string;
    }>
  )[9];
  if (
    SOURCE_MANIFEST.length !== 9 ||
    target?.id !== 10 ||
    target.checksum !== ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM ||
    target.schemaChecksum !==
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT
  ) {
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function backupExact(
  sourcePath: string,
  backupPath: string,
  source: FileIdentity,
  beforePublish?: (destinationPath: string) => void,
): FileIdentity {
  if (pathEntryExists(backupPath, "backup_failed")) {
    const existing = assertExactV9Image(backupPath, "backup_failed");
    if (!same(existing, source)) {
      throw new HostDatabaseV10UpgradeError("backup_failed");
    }
    return existing;
  }
  const temporary = `${backupPath}.${randomUUID()}.tmp`;
  let temporaryToken: OwnedFileToken | undefined;
  try {
    copyFileSync(sourcePath, temporary, constants.COPYFILE_EXCL);
    flush(temporary);
    const temporaryIdentity = assertExactV9Image(
      temporary,
      "backup_failed",
    );
    if (!same(temporaryIdentity, source)) {
      throw new HostDatabaseV10UpgradeError("backup_failed");
    }
    temporaryToken = captureOwnedFileToken(
      temporary,
      "backup_failed",
      1n,
    );
    publishTemporaryNoReplace(
      temporary,
      backupPath,
      "backup_failed",
      temporaryToken,
      temporaryIdentity,
      (destinationPath) =>
        assertExactV9Image(destinationPath, "backup_failed"),
      beforePublish,
    );
    return assertExactV9Image(backupPath, "backup_failed");
  } catch (error) {
    if (temporaryToken) {
      removeOwnedFileIfPresent(
        temporary,
        temporaryToken,
        "backup_failed",
      );
    }
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError("backup_failed");
  }
}

function replaceWithBackup(
  databasePath: string,
  backupPath: string,
  expected: FileIdentity,
  lock: OfflineMaintenanceLock,
  beforeDisplacedPublish?: (destinationPath: string) => void,
  afterDisplacedPublish?: (
    destinationPath: string,
    databasePath: string,
  ) => void,
  afterAtomicReplacement?: (
    displacedPath: string,
    databasePath: string,
  ) => void,
): void {
  assertOfflineMaintenanceLockOwned(lock, databasePath);
  assertNoSidecars(databasePath, "restore_failed");
  if (!same(assertExactV9Image(backupPath, "restore_failed"), expected)) {
    throw new HostDatabaseV10UpgradeError("restore_failed");
  }
  const restorePath = derivedPath(databasePath, `.${randomUUID()}.restore`);
  const displacedPath = derivedPath(
    databasePath,
    `.${randomUUID()}.displaced`,
  );
  let claim: OfflineMaintenanceReplacementClaim | undefined;
  let restoreToken: OwnedFileToken | undefined;
  let originalToken: OwnedFileToken | undefined;
  try {
    copyFileSync(backupPath, restorePath, constants.COPYFILE_EXCL);
    flush(restorePath);
    if (!same(assertExactV9Image(restorePath, "restore_failed"), expected)) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    restoreToken = captureOwnedFileToken(
      restorePath,
      "restore_failed",
      1n,
    );
    originalToken = captureOwnedFileToken(
      databasePath,
      "restore_failed",
      1n,
    );
    if (pathEntryExists(displacedPath, "restore_failed")) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    claim = authorizeOfflineMaintenanceReplacement(
      lock,
      databasePath,
      restorePath,
    );
    beforeDisplacedPublish?.(displacedPath);
    registerOfflineMaintenanceReplacementAlias(claim, displacedPath);
    linkSync(databasePath, displacedPath);
    assertOwnedFileToken(databasePath, originalToken, 2n, "restore_failed");
    assertOwnedFileToken(displacedPath, originalToken, 2n, "restore_failed");
    afterDisplacedPublish?.(displacedPath, databasePath);

    // The original remains reachable at both names until one atomic rename
    // replaces the database path. There is no unlink/link path gap.
    renameSync(restorePath, databasePath);
    if (pathEntryExists(restorePath, "restore_failed")) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    assertOwnedFileToken(databasePath, restoreToken, 1n, "restore_failed");
    assertOwnedFileToken(displacedPath, originalToken, 1n, "restore_failed");
    afterAtomicReplacement?.(displacedPath, databasePath);
    if (!same(assertExactV9Image(databasePath, "restore_failed"), expected)) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    commitOfflineMaintenanceReplacement(claim, databasePath);
    claim = undefined;
    removeOwnedFileIfPresent(
      displacedPath,
      originalToken,
      "restore_failed",
    );
  } catch (error) {
    if (claim) {
      try {
        if (originalToken && restoreToken) {
          restoreOriginalAfterFailedReplacement({
            databasePath,
            restorePath,
            displacedPath,
            originalToken,
            restoreToken,
          });
        }
      } catch {
        // Preserve every remaining owned/foreign image for manual recovery.
      }
      try {
        cancelOfflineMaintenanceReplacement(claim, databasePath);
      } catch {
        // A hard-link publication changes ctime. cancel consumes the claim
        // even when its strict pre-publication state comparison then fails.
      }
      claim = undefined;
    }
    throw error;
  }
}

function restoreOriginalAfterFailedReplacement(input: {
  databasePath: string;
  restorePath: string;
  displacedPath: string;
  originalToken: OwnedFileToken;
  restoreToken: OwnedFileToken;
}): void {
  if (pathEntryExists(input.databasePath, "restore_failed")) {
    if (pathHasOwnedToken(input.databasePath, input.restoreToken)) {
      if (!pathHasOwnedToken(input.displacedPath, input.originalToken)) {
        throw new HostDatabaseV10UpgradeError("restore_failed");
      }
      // Restore the original with one atomic replacement as well. A failed
      // recovery never deliberately leaves the canonical path absent.
      renameSync(input.displacedPath, input.databasePath);
    } else if (!pathHasOwnedToken(input.databasePath, input.originalToken)) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
  }
  if (!pathEntryExists(input.databasePath, "restore_failed")) {
    if (!pathHasOwnedToken(input.displacedPath, input.originalToken)) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    linkSync(input.displacedPath, input.databasePath);
  }
  if (!pathHasOwnedToken(input.databasePath, input.originalToken)) {
    throw new HostDatabaseV10UpgradeError("restore_failed");
  }
  removeOwnedFileIfPresent(
    input.displacedPath,
    input.originalToken,
    "restore_failed",
  );
  assertOwnedFileToken(
    input.databasePath,
    input.originalToken,
    1n,
    "restore_failed",
  );
  removeOwnedFileIfPresent(
    input.restorePath,
    input.restoreToken,
    "restore_failed",
  );
}

function writeArtifact(
  artifactPath: string,
  value: object,
  beforePublish?: (destinationPath: string) => void,
): void {
  if (pathEntryExists(artifactPath, "artifact_collision")) {
    throw new HostDatabaseV10UpgradeError("artifact_collision");
  }
  const temporary = `${artifactPath}.${randomUUID()}.tmp`;
  let temporaryToken: OwnedFileToken | undefined;
  try {
    writeFileSync(temporary, `${canonicalJson(value)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    flush(temporary);
    const temporaryArtifact = readBoundedArtifact(
      temporary,
      "artifact_collision",
    );
    temporaryToken = captureOwnedFileToken(
      temporary,
      "artifact_collision",
      1n,
    );
    publishTemporaryNoReplace(
      temporary,
      artifactPath,
      "artifact_collision",
      temporaryToken,
      temporaryArtifact.identity,
      (destinationPath) =>
        readBoundedArtifact(destinationPath, "artifact_collision").identity,
      beforePublish,
    );
  } catch (error) {
    if (temporaryToken) {
      removeOwnedFileIfPresent(
        temporary,
        temporaryToken,
        "artifact_collision",
      );
    }
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError("artifact_collision");
  }
}

function parseUpgradeReceiptArtifact(
  receiptPath: string,
  databasePath: string,
  backupPath: string,
): { value: HostDatabaseV10UpgradeReceipt; identity: FileIdentity } {
  const artifact = readBoundedArtifact(receiptPath, "rollback_invalid");
  let value: unknown;
  try {
    value = JSON.parse(artifact.text);
  } catch {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const receipt = value as Partial<HostDatabaseV10UpgradeReceipt>;
  if (
    !hasExactKeys(value, [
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
      "sourceSchemaFingerprint",
      "sourceSchemaVersion",
      "sourceSha256",
      "targetSchemaFingerprint",
      "targetSchemaVersion",
    ]) ||
    receipt.schemaVersion !== 1 ||
    receipt.sourceSchemaVersion !== 9 ||
    receipt.targetSchemaVersion !== 10 ||
    receipt.databaseBasename !== path.basename(databasePath) ||
    receipt.backupBasename !== path.basename(backupPath) ||
    receipt.migrationChecksum !==
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM ||
    receipt.sourceSchemaFingerprint !== sourceFingerprint() ||
    receipt.targetSchemaFingerprint !==
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT ||
    !validIdentityFields(receipt.sourceSha256, receipt.sourceByteCount) ||
    !validIdentityFields(receipt.backupSha256, receipt.backupByteCount) ||
    !validIdentityFields(receipt.migratedSha256, receipt.migratedByteCount) ||
    !isCanonicalIsoDate(receipt.completedAt)
  ) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const typed = receipt as HostDatabaseV10UpgradeReceipt;
  if (artifact.text !== `${canonicalJson(typed)}\n`) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  return { value: typed, identity: artifact.identity };
}

function parseRollbackIntent(
  intentPath: string,
  databasePath: string,
  backupPath: string,
  upgradeReceipt: {
    value: HostDatabaseV10UpgradeReceipt;
    identity: FileIdentity;
  },
  backup: FileIdentity,
): HostDatabaseV10RollbackIntent {
  const artifact = readBoundedArtifact(intentPath, "rollback_invalid");
  let value: unknown;
  try {
    value = JSON.parse(artifact.text);
  } catch {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const intent = value as Partial<HostDatabaseV10RollbackIntent>;
  if (
    !hasExactKeys(value, [
      "backupBasename",
      "databaseBasename",
      "migratedByteCount",
      "migratedSha256",
      "migrationChecksum",
      "operation",
      "preparedAt",
      "restoredByteCount",
      "restoredSha256",
      "schemaVersion",
      "sourceSchemaFingerprint",
      "sourceSchemaVersion",
      "targetSchemaFingerprint",
      "targetSchemaVersion",
      "upgradeReceiptByteCount",
      "upgradeReceiptSha256",
    ]) ||
    intent.schemaVersion !== 1 ||
    intent.operation !== "host-database-v10-rollback" ||
    intent.sourceSchemaVersion !== 10 ||
    intent.targetSchemaVersion !== 9 ||
    intent.databaseBasename !== path.basename(databasePath) ||
    intent.backupBasename !== path.basename(backupPath) ||
    intent.upgradeReceiptSha256 !== upgradeReceipt.identity.sha256 ||
    intent.upgradeReceiptByteCount !== upgradeReceipt.identity.byteCount ||
    intent.migratedSha256 !== upgradeReceipt.value.migratedSha256 ||
    intent.migratedByteCount !== upgradeReceipt.value.migratedByteCount ||
    intent.restoredSha256 !== backup.sha256 ||
    intent.restoredByteCount !== backup.byteCount ||
    intent.migrationChecksum !==
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM ||
    intent.sourceSchemaFingerprint !==
      ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT ||
    intent.targetSchemaFingerprint !== sourceFingerprint() ||
    !isCanonicalIsoDate(intent.preparedAt)
  ) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const typed = intent as HostDatabaseV10RollbackIntent;
  if (artifact.text !== `${canonicalJson(typed)}\n`) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  return typed;
}

function parseRollbackReceipt(
  receiptPath: string,
  intent: HostDatabaseV10RollbackIntent,
): HostDatabaseV10RollbackReceipt {
  const artifact = readBoundedArtifact(receiptPath, "rollback_invalid");
  let value: unknown;
  try {
    value = JSON.parse(artifact.text);
  } catch {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const receipt = value as Partial<HostDatabaseV10RollbackReceipt>;
  const { operation: _operation, ...expected } = intent;
  if (
    !hasExactKeys(value, [
      "backupBasename",
      "completedAt",
      "databaseBasename",
      "migratedByteCount",
      "migratedSha256",
      "migrationChecksum",
      "preparedAt",
      "restoredByteCount",
      "restoredSha256",
      "schemaVersion",
      "sourceSchemaFingerprint",
      "sourceSchemaVersion",
      "targetSchemaFingerprint",
      "targetSchemaVersion",
      "upgradeReceiptByteCount",
      "upgradeReceiptSha256",
    ]) ||
    !isCanonicalIsoDate(receipt.completedAt) ||
    Object.entries(expected).some(
      ([key, expectedValue]) =>
        (value as Record<string, unknown>)[key] !== expectedValue,
    )
  ) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  const typed = receipt as HostDatabaseV10RollbackReceipt;
  if (artifact.text !== `${canonicalJson(typed)}\n`) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
  return typed;
}

function readBoundedArtifact(
  artifactPath: string,
  code: HostDatabaseV10UpgradeError["code"],
): { text: string; identity: FileIdentity } {
  const maximumBytes = 64 * 1024;
  assertLexicalRegularSingleLink(artifactPath, code);
  let descriptor: number | undefined;
  let buffer: Buffer | undefined;
  try {
    descriptor = openSync(artifactPath, "r");
    const before = fstatSync(descriptor, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size < 1n ||
      before.size > BigInt(maximumBytes)
    ) {
      throw new HostDatabaseV10UpgradeError(code);
    }
    buffer = Buffer.alloc(Number(before.size) + 1);
    let byteCount = 0;
    while (byteCount < buffer.byteLength) {
      const count = readSync(
        descriptor,
        buffer,
        byteCount,
        buffer.byteLength - byteCount,
        byteCount,
      );
      if (count === 0) break;
      byteCount += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    const current = statSync(artifactPath, { bigint: true });
    if (
      byteCount !== Number(before.size) ||
      !sameArtifactState(before, after) ||
      !sameArtifactState(after, current)
    ) {
      throw new HostDatabaseV10UpgradeError(code);
    }
    const content = buffer.subarray(0, byteCount);
    const result = {
      text: content.toString("utf8"),
      identity: {
        sha256: createHash("sha256").update(content).digest("hex"),
        byteCount,
      },
    };
    assertLexicalRegularSingleLink(artifactPath, code);
    return result;
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(code);
  } finally {
    if (buffer) buffer.fill(0);
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function sameArtifactState(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.nlink === right.nlink &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function hasExactKeys(
  value: unknown,
  expected: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return actual.length === sortedExpected.length && actual.every(
    (key, index) => key === sortedExpected[index],
  );
}

function isCanonicalIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function assertLexicalRegularSingleLink(
  filePath: string,
  code: HostDatabaseV10UpgradeError["code"],
): void {
  captureOwnedFileToken(filePath, code, 1n);
}

function captureOwnedFileToken(
  filePath: string,
  code: HostDatabaseV10UpgradeError["code"],
  expectedLinkCount: bigint,
): OwnedFileToken {
  try {
    const lexical = lstatSync(filePath, { bigint: true });
    const resolved = path.resolve(filePath);
    const canonical = path.resolve(realpathSync.native(filePath));
    if (
      !lexical.isFile() ||
      lexical.isSymbolicLink() ||
      lexical.nlink !== expectedLinkCount ||
      !sameLexicalPath(resolved, canonical)
    ) {
      throw new HostDatabaseV10UpgradeError(code);
    }
    return { dev: lexical.dev, ino: lexical.ino };
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function assertOwnedFileToken(
  filePath: string,
  token: OwnedFileToken,
  expectedLinkCount: bigint,
  code: HostDatabaseV10UpgradeError["code"],
): void {
  const current = captureOwnedFileToken(
    filePath,
    code,
    expectedLinkCount,
  );
  if (current.dev !== token.dev || current.ino !== token.ino) {
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function unlinkOwnedFile(
  filePath: string,
  token: OwnedFileToken,
  expectedLinkCount: bigint,
  code: HostDatabaseV10UpgradeError["code"],
): void {
  assertOwnedFileToken(filePath, token, expectedLinkCount, code);
  unlinkSync(filePath);
}

function removeOwnedFileIfPresent(
  filePath: string,
  token: OwnedFileToken,
  code: HostDatabaseV10UpgradeError["code"],
): void {
  if (!pathEntryExists(filePath, code)) return;
  try {
    const current = lstatSync(filePath, { bigint: true });
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== token.dev ||
      current.ino !== token.ino
    ) {
      throw new HostDatabaseV10UpgradeError(code);
    }
    unlinkSync(filePath);
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function pathHasOwnedToken(
  filePath: string,
  token: OwnedFileToken,
): boolean {
  if (!pathEntryExists(filePath, "restore_failed")) return false;
  try {
    const current = lstatSync(filePath, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new HostDatabaseV10UpgradeError("restore_failed");
    }
    return current.dev === token.dev && current.ino === token.ino;
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError("restore_failed");
  }
}

function sameLexicalPath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function publishTemporaryNoReplace(
  temporaryPath: string,
  destinationPath: string,
  code: "backup_failed" | "artifact_collision",
  temporaryToken: OwnedFileToken,
  expectedIdentity: FileIdentity,
  inspectDestination: (destinationPath: string) => FileIdentity,
  beforePublish?: (destinationPath: string) => void,
): void {
  if (pathEntryExists(destinationPath, code)) {
    throw new HostDatabaseV10UpgradeError(code);
  }
  try {
    assertOwnedFileToken(temporaryPath, temporaryToken, 1n, code);
    beforePublish?.(destinationPath);
    linkSync(temporaryPath, destinationPath);
    assertOwnedFileToken(temporaryPath, temporaryToken, 2n, code);
    assertOwnedFileToken(destinationPath, temporaryToken, 2n, code);
    unlinkOwnedFile(temporaryPath, temporaryToken, 2n, code);
    assertOwnedFileToken(destinationPath, temporaryToken, 1n, code);
    if (!same(inspectDestination(destinationPath), expectedIdentity)) {
      throw new HostDatabaseV10UpgradeError(code);
    }
  } catch (error) {
    if (error instanceof HostDatabaseV10UpgradeError) throw error;
    throw new HostDatabaseV10UpgradeError(code);
  }
}

function validIdentityFields(hash: unknown, byteCount: unknown): boolean {
  return typeof hash === "string" && SHA256.test(hash) &&
    typeof byteCount === "number" && Number.isSafeInteger(byteCount) &&
    byteCount > 0;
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
  return left.sha256 === right.sha256 &&
    left.byteCount === right.byteCount;
}

function failAt(
  configured: HostDatabaseV10FailureStage | undefined,
  current: HostDatabaseV10FailureStage,
): void {
  if (configured === current) {
    throw new HostDatabaseV10UpgradeError("migration_failed");
  }
}

function failRollbackAt(
  configured: HostDatabaseV10RollbackFailureStage | undefined,
  current: HostDatabaseV10RollbackFailureStage,
): void {
  if (configured === current) {
    throw new HostDatabaseV10UpgradeError("rollback_invalid");
  }
}

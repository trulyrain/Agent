import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
} from "../../offline-maintenance-lock";
import { canonicalJson } from "../canonical";
import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  inspectAgentHostDatabaseImage,
} from "../database";
import {
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS,
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL,
} from "../schedules/assistant-notification-index-schema-v11";
import { sqliteApplicationSchemaFingerprint } from
  "./sqlite-schema-fingerprint";

const SOURCE_VERSION = 10 as const;
const TARGET_VERSION = 11 as const;
const SOURCE_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  SOURCE_VERSION,
);
const TARGET_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  TARGET_VERSION,
);

export interface HostDatabaseV11UpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 10;
  targetSchemaVersion: 11;
  databaseBasename: string;
  migrationChecksum: string;
  sourceSchemaFingerprint: string;
  targetSchemaFingerprint: string;
  targetSha256: string;
  targetByteCount: number;
  completedAt: string;
}

export interface HostDatabaseV11RollbackReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 11;
  targetSchemaVersion: 10;
  databaseBasename: string;
  migrationChecksum: string;
  sourceSchemaFingerprint: string;
  targetSchemaFingerprint: string;
  targetSha256: string;
  targetByteCount: number;
  completedAt: string;
}

export class HostDatabaseV11UpgradeError extends Error {
  constructor(
    readonly code:
      | "upgrade_invalid"
      | "active_sidecar"
      | "migration_failed"
      | "verification_failed"
      | "rollback_invalid"
      | "receipt_invalid",
  ) {
    super("The Host database schema v11 operation did not complete safely.");
    this.name = "HostDatabaseV11UpgradeError";
  }
}

export async function coordinateHostDatabaseV11Upgrade(input: {
  databasePath: string;
  failAfterSchema?: boolean;
}): Promise<HostDatabaseV11UpgradeReceipt> {
  const databasePath = checkedDatabasePath(input.databasePath);
  const receiptPath = `${databasePath}.v11-upgrade-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertNoSidecars(databasePath, "active_sidecar");
    const current = inspectAgentHostDatabaseImage(databasePath);
    if (current.schemaVersion === TARGET_VERSION) {
      assertExactSchema(databasePath, TARGET_VERSION, TARGET_MANIFEST);
      return existingOrPublishUpgradeReceipt(databasePath, receiptPath);
    }
    if (current.schemaVersion !== SOURCE_VERSION) {
      throw new HostDatabaseV11UpgradeError("upgrade_invalid");
    }
    assertExactSchema(databasePath, SOURCE_VERSION, SOURCE_MANIFEST);
    assertOfflineMaintenanceLockOwned(lock, databasePath);
    migrate(databasePath, "upgrade", input.failAfterSchema);
    assertNoSidecars(databasePath, "verification_failed");
    assertExactSchema(databasePath, TARGET_VERSION, TARGET_MANIFEST);
    return existingOrPublishUpgradeReceipt(databasePath, receiptPath);
  } catch (error) {
    if (error instanceof HostDatabaseV11UpgradeError) throw error;
    throw new HostDatabaseV11UpgradeError("migration_failed");
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

export async function coordinateHostDatabaseV11Rollback(input: {
  databasePath: string;
  failAfterSchema?: boolean;
}): Promise<HostDatabaseV11RollbackReceipt> {
  const databasePath = checkedDatabasePath(input.databasePath);
  const receiptPath = `${databasePath}.v11-rollback-receipt.json`;
  let lock: OfflineMaintenanceLock | undefined;
  try {
    lock = acquireOfflineMaintenanceLock(databasePath);
    assertNoSidecars(databasePath, "active_sidecar");
    const current = inspectAgentHostDatabaseImage(databasePath);
    if (current.schemaVersion === SOURCE_VERSION) {
      assertExactSchema(databasePath, SOURCE_VERSION, SOURCE_MANIFEST);
      return existingOrPublishRollbackReceipt(databasePath, receiptPath);
    }
    if (current.schemaVersion !== TARGET_VERSION) {
      throw new HostDatabaseV11UpgradeError("rollback_invalid");
    }
    assertExactSchema(databasePath, TARGET_VERSION, TARGET_MANIFEST);
    assertOfflineMaintenanceLockOwned(lock, databasePath);
    migrate(databasePath, "rollback", input.failAfterSchema);
    assertNoSidecars(databasePath, "rollback_invalid");
    assertExactSchema(databasePath, SOURCE_VERSION, SOURCE_MANIFEST);
    return existingOrPublishRollbackReceipt(databasePath, receiptPath);
  } catch (error) {
    if (error instanceof HostDatabaseV11UpgradeError) throw error;
    throw new HostDatabaseV11UpgradeError("rollback_invalid");
  } finally {
    if (lock) releaseOfflineMaintenanceLock(lock);
  }
}

function migrate(
  databasePath: string,
  mode: "upgrade" | "rollback",
  failAfterSchema = false,
) {
  const database = new Database(databasePath, {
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
      if (mode === "upgrade") {
        assertManifest(database, SOURCE_MANIFEST, "upgrade_invalid");
        database.exec(ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL);
        if (failAfterSchema) {
          throw new HostDatabaseV11UpgradeError("migration_failed");
        }
        database.prepare(
          `INSERT INTO schema_migrations(version, checksum, applied_at)
           VALUES (?, ?, ?)`,
        ).run(
          TARGET_VERSION,
          ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
          new Date().toISOString(),
        );
      } else {
        assertManifest(database, TARGET_MANIFEST, "rollback_invalid");
        for (const objectName of
          ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS) {
          database.exec(`DROP INDEX ${objectName}`);
        }
        if (failAfterSchema) {
          throw new HostDatabaseV11UpgradeError("rollback_invalid");
        }
        const removed = database.prepare(
          `DELETE FROM schema_migrations
           WHERE version = ? AND checksum = ?`,
        ).run(
          TARGET_VERSION,
          ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
        );
        if (removed.changes !== 1) {
          throw new HostDatabaseV11UpgradeError("rollback_invalid");
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      if (database.inTransaction) database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}

function assertExactSchema(
  databasePath: string,
  expectedVersion: 10 | 11,
  expectedManifest: readonly {
    id: number;
    checksum: string;
    schemaChecksum: string;
  }[],
) {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    assertManifest(
      database,
      expectedManifest,
      expectedVersion === TARGET_VERSION
        ? "verification_failed"
        : "upgrade_invalid",
    );
    const expectedFingerprint = expectedManifest.at(-1)?.schemaChecksum;
    if (
      inspectAgentHostDatabaseImage(databasePath).schemaVersion !==
        expectedVersion ||
      !expectedFingerprint ||
      sqliteApplicationSchemaFingerprint(database) !== expectedFingerprint
    ) {
      throw new HostDatabaseV11UpgradeError(
        expectedVersion === TARGET_VERSION
          ? "verification_failed"
          : "upgrade_invalid",
      );
    }
  } finally {
    database.close();
  }
}

function assertManifest(
  database: Database.Database,
  expected: readonly { id: number; checksum: string }[],
  code: HostDatabaseV11UpgradeError["code"],
) {
  const rows = database.prepare(
    `SELECT version, checksum FROM schema_migrations ORDER BY version`,
  ).all() as Array<{ version: number; checksum: string }>;
  if (
    rows.length !== expected.length ||
    rows.some((row, index) =>
      row.version !== expected[index]?.id ||
      row.checksum !== expected[index]?.checksum
    )
  ) {
    throw new HostDatabaseV11UpgradeError(code);
  }
}

function existingOrPublishUpgradeReceipt(
  databasePath: string,
  receiptPath: string,
) {
  const target = inspectAgentHostDatabaseImage(databasePath);
  const receipt = {
    schemaVersion: 1,
    sourceSchemaVersion: SOURCE_VERSION,
    targetSchemaVersion: TARGET_VERSION,
    databaseBasename: path.basename(databasePath),
    migrationChecksum: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
    sourceSchemaFingerprint: requiredFingerprint(SOURCE_MANIFEST),
    targetSchemaFingerprint: requiredFingerprint(TARGET_MANIFEST),
    targetSha256: target.identity.sha256,
    targetByteCount: target.identity.byteCount,
    completedAt: new Date().toISOString(),
  } as const satisfies HostDatabaseV11UpgradeReceipt;
  return existingOrPublishReceipt(receiptPath, receipt);
}

function existingOrPublishRollbackReceipt(
  databasePath: string,
  receiptPath: string,
) {
  const target = inspectAgentHostDatabaseImage(databasePath);
  const receipt = {
    schemaVersion: 1,
    sourceSchemaVersion: TARGET_VERSION,
    targetSchemaVersion: SOURCE_VERSION,
    databaseBasename: path.basename(databasePath),
    migrationChecksum: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM,
    sourceSchemaFingerprint: requiredFingerprint(TARGET_MANIFEST),
    targetSchemaFingerprint: requiredFingerprint(SOURCE_MANIFEST),
    targetSha256: target.identity.sha256,
    targetByteCount: target.identity.byteCount,
    completedAt: new Date().toISOString(),
  } as const satisfies HostDatabaseV11RollbackReceipt;
  return existingOrPublishReceipt(receiptPath, receipt);
}

function existingOrPublishReceipt<T extends {
  schemaVersion: number;
  sourceSchemaVersion: number;
  targetSchemaVersion: number;
  databaseBasename: string;
  migrationChecksum: string;
  sourceSchemaFingerprint: string;
  targetSchemaFingerprint: string;
  targetSha256: string;
}>(
  receiptPath: string,
  receipt: T,
): T {
  if (existsSync(receiptPath)) {
    try {
      const existing = JSON.parse(readFileSync(receiptPath, "utf8")) as T;
      if (
        existing.schemaVersion !== receipt.schemaVersion ||
        existing.sourceSchemaVersion !== receipt.sourceSchemaVersion ||
        existing.targetSchemaVersion !== receipt.targetSchemaVersion ||
        existing.databaseBasename !== receipt.databaseBasename ||
        existing.migrationChecksum !== receipt.migrationChecksum ||
        existing.sourceSchemaFingerprint !== receipt.sourceSchemaFingerprint ||
        existing.targetSchemaFingerprint !== receipt.targetSchemaFingerprint ||
        !/^[a-f0-9]{64}$/u.test(existing.targetSha256)
      ) {
        throw new Error("receipt mismatch");
      }
      return existing;
    } catch {
      throw new HostDatabaseV11UpgradeError("receipt_invalid");
    }
  }
  const temporaryPath = `${receiptPath}.tmp-${randomUUID()}`;
  let handle: number | undefined;
  try {
    handle = openSync(temporaryPath, "wx", 0o600);
    writeFileSync(handle, `${canonicalJson(receipt)}\n`, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    linkSync(temporaryPath, receiptPath);
    unlinkSync(temporaryPath);
    return receipt;
  } catch {
    if (handle !== undefined) closeSync(handle);
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw new HostDatabaseV11UpgradeError("receipt_invalid");
  }
}

function requiredFingerprint(
  manifest: readonly { schemaChecksum: string }[],
) {
  const fingerprint = manifest.at(-1)?.schemaChecksum;
  if (!fingerprint || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
    throw new HostDatabaseV11UpgradeError("verification_failed");
  }
  return fingerprint;
}

function checkedDatabasePath(value: string) {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    value.startsWith("\\\\") ||
    /[\0\r\n]/u.test(value)
  ) {
    throw new HostDatabaseV11UpgradeError("upgrade_invalid");
  }
  const resolved = path.resolve(value);
  let stats;
  try {
    stats = lstatSync(resolved, { bigint: true });
  } catch {
    throw new HostDatabaseV11UpgradeError("upgrade_invalid");
  }
  if (
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.nlink !== 1n ||
    stats.size < 1n ||
    stats.size > BigInt(512 * 1024 * 1024)
  ) {
    throw new HostDatabaseV11UpgradeError("upgrade_invalid");
  }
  return resolved;
}

function assertNoSidecars(
  databasePath: string,
  code: HostDatabaseV11UpgradeError["code"],
) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (existsSync(`${databasePath}${suffix}`)) {
      throw new HostDatabaseV11UpgradeError(code);
    }
  }
}

export function hostDatabaseV11ReceiptSha256(receipt: unknown) {
  return createHash("sha256").update(canonicalJson(receipt)).digest("hex");
}

import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
} from "../../offline-maintenance-lock";
import { inspectAgentHostDatabaseImage } from "../database";

const EXPECTED_SCHEMA_VERSION = 10 as const;
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export type HostDatabaseWalRecoveryErrorCode =
  | "source_invalid"
  | "sidecar_absent"
  | "sidecar_invalid"
  | "backup_failed"
  | "checkpoint_busy"
  | "checkpoint_failed"
  | "verification_failed";

export class HostDatabaseWalRecoveryError extends Error {
  constructor(readonly code: HostDatabaseWalRecoveryErrorCode) {
    super("The stopped Host database WAL recovery did not complete safely.");
    this.name = "HostDatabaseWalRecoveryError";
  }
}

export interface HostDatabaseWalRecoveryReceipt {
  schemaVersion: 1;
  recovered: true;
  databaseSchemaVersion: 10;
  backupBasename: string;
  recoveredSidecarCount: number;
  writesPerformed: true;
  secretsRead: false;
}

interface FileState {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

function regularSingleLinkState(filePath: string): FileState {
  let metadata;
  try {
    metadata = lstatSync(filePath, { bigint: true });
  } catch {
    throw new HostDatabaseWalRecoveryError("source_invalid");
  }
  if (!metadata.isFile() || metadata.nlink !== 1n) {
    throw new HostDatabaseWalRecoveryError("source_invalid");
  }
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
  };
}

function sameState(left: FileState, right: FileState): boolean {
  return left.dev === right.dev && left.ino === right.ino &&
    left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function inspectSidecars(databasePath: string): Array<{
  path: string;
  state: FileState;
}> {
  const sidecars: Array<{ path: string; state: FileState }> = [];
  for (const suffix of SIDECAR_SUFFIXES) {
    const sidecarPath = `${databasePath}${suffix}`;
    if (!existsSync(sidecarPath)) continue;
    let state: FileState;
    try {
      state = regularSingleLinkState(sidecarPath);
    } catch {
      throw new HostDatabaseWalRecoveryError("sidecar_invalid");
    }
    sidecars.push({ path: sidecarPath, state });
  }
  return sidecars;
}

function unlinkVerifiedEmptySidecar(sidecarPath: string): void {
  const expected = regularSingleLinkState(sidecarPath);
  if (expected.size !== 0n) {
    throw new HostDatabaseWalRecoveryError("verification_failed");
  }
  const descriptor = openSync(sidecarPath, "r");
  try {
    const descriptorMetadata = fstatSync(descriptor, { bigint: true });
    const descriptorState: FileState = {
      dev: descriptorMetadata.dev,
      ino: descriptorMetadata.ino,
      size: descriptorMetadata.size,
      mtimeNs: descriptorMetadata.mtimeNs,
    };
    const pathState = regularSingleLinkState(sidecarPath);
    if (!sameState(expected, descriptorState) || !sameState(expected, pathState)) {
      throw new HostDatabaseWalRecoveryError("verification_failed");
    }
  } finally {
    closeSync(descriptor);
  }
  unlinkSync(sidecarPath);
}

export async function recoverStoppedHostDatabaseWal(input: {
  databasePath: string;
}): Promise<HostDatabaseWalRecoveryReceipt> {
  const databasePath = path.resolve(input.databasePath);
  let maintenanceLock: OfflineMaintenanceLock | undefined;
  let database: Database.Database | undefined;
  const backupPath = `${databasePath}.pre-v10-wal-recovery-${randomUUID()}.bak`;
  try {
    regularSingleLinkState(databasePath);
    maintenanceLock = acquireOfflineMaintenanceLock(databasePath);
    const initialSidecars = inspectSidecars(databasePath);
    if (initialSidecars.length === 0) {
      throw new HostDatabaseWalRecoveryError("sidecar_absent");
    }
    if (inspectAgentHostDatabaseImage(databasePath).schemaVersion !==
      EXPECTED_SCHEMA_VERSION) {
      throw new HostDatabaseWalRecoveryError("source_invalid");
    }
    assertOfflineMaintenanceLockOwned(maintenanceLock, databasePath);
    database = new Database(databasePath, { fileMustExist: true, timeout: 0 });
    database.pragma("busy_timeout = 0");
    if (database.pragma("integrity_check", { simple: true }) !== "ok") {
      throw new HostDatabaseWalRecoveryError("source_invalid");
    }
    try {
      await database.backup(backupPath);
      if (inspectAgentHostDatabaseImage(backupPath).schemaVersion !==
        EXPECTED_SCHEMA_VERSION) {
        throw new HostDatabaseWalRecoveryError("backup_failed");
      }
    } catch (error) {
      if (error instanceof HostDatabaseWalRecoveryError) throw error;
      throw new HostDatabaseWalRecoveryError("backup_failed");
    }
    assertOfflineMaintenanceLockOwned(maintenanceLock, databasePath);
    const rows = database.pragma("wal_checkpoint(TRUNCATE)") as Array<{
      busy?: unknown;
    }>;
    if (rows.length !== 1 || rows[0]?.busy !== 0) {
      throw new HostDatabaseWalRecoveryError("checkpoint_busy");
    }
    const journalMode = database.pragma("journal_mode = DELETE", {
      simple: true,
    });
    if (String(journalMode).toLowerCase() !== "delete") {
      throw new HostDatabaseWalRecoveryError("checkpoint_failed");
    }
    database.close();
    database = undefined;
    assertOfflineMaintenanceLockOwned(maintenanceLock, databasePath);
    for (const sidecar of inspectSidecars(databasePath)) {
      unlinkVerifiedEmptySidecar(sidecar.path);
    }
    if (inspectSidecars(databasePath).length !== 0 ||
      inspectAgentHostDatabaseImage(databasePath).schemaVersion !==
        EXPECTED_SCHEMA_VERSION) {
      throw new HostDatabaseWalRecoveryError("verification_failed");
    }
    return {
      schemaVersion: 1,
      recovered: true,
      databaseSchemaVersion: EXPECTED_SCHEMA_VERSION,
      backupBasename: path.basename(backupPath),
      recoveredSidecarCount: initialSidecars.length,
      writesPerformed: true,
      secretsRead: false,
    };
  } catch (error) {
    if (error instanceof HostDatabaseWalRecoveryError) throw error;
    throw new HostDatabaseWalRecoveryError("checkpoint_failed");
  } finally {
    if (database?.open) database.close();
    if (maintenanceLock) releaseOfflineMaintenanceLock(maintenanceLock);
  }
}

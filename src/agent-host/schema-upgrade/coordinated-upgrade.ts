import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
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

import {
  acquireOfflineMaintenanceLock,
  assertOfflineMaintenanceLockOwned,
  authorizeOfflineMaintenanceReplacement,
  cancelOfflineMaintenanceReplacement,
  commitOfflineMaintenanceReplacement,
  OfflineMaintenanceLockError,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
  type OfflineMaintenanceReplacementClaim,
} from "../../offline-maintenance-lock";
import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  AgentHostDatabase,
  assertMigrationPathTopology,
  inspectAgentHostDatabaseImage,
  issueAgentHostMigrationPermit,
} from "../database";
import { AgentHostError } from "../errors";
import { canonicalJson } from "../canonical";
import {
  AriStorePreflightError,
  inspectAriStoreForV4Migration,
  preflightAriStoreForV4Migration,
} from "./ari-store-preflight";
import {
  HostDatabasePreflightError,
  inspectHostDatabaseForV4Migration,
  type HostDatabaseMigrationManifestEntry,
  preflightHostDatabaseForV4Migration,
} from "./host-database-preflight";

const TARGET_SCHEMA_VERSION = 4;
const FILE_HASH_BUFFER_BYTES = 1024 * 1024;

export type CoordinatedUpgradeFailureStage =
  | "after-initial-preflight"
  | "after-identity-recheck"
  | "after-backup"
  | "after-permit"
  | "after-migration-v2"
  | "after-migration-v3"
  | "after-migration-v4"
  | "after-migration"
  | "before-receipt";

export interface CoordinatedUpgradeOptions {
  ariStorePath: string;
  hostDatabasePath: string;
  receiptPath?: string;
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
  /** Internal caller mode; the standalone coordinator keeps file persistence. */
  receiptPersistence?: "file" | "memory-only";
  /** Test-only deterministic rollback injection. */
  testFailureStage?: CoordinatedUpgradeFailureStage;
  /** Test-only mutation hook for deterministic TOCTOU coverage. */
  testHooks?: {
    afterInitialPreflight?: () => void | Promise<void>;
    beforeRestore?: () => void | Promise<void>;
    beforeRestoreReplacementCommit?: (
      candidatePath: string,
    ) => void | Promise<void>;
    receiptFailureStage?: "write" | "rename";
  };
}

export interface CoordinatedUpgradeReceipt {
  schemaVersion: 1;
  sourceSchemaVersion: 1 | 2 | 3;
  targetSchemaVersion: 4;
  ariStore: {
    basename: string;
    byteCount: number;
    sha256: string;
  };
  hostDatabase: {
    basename: string;
    sourceByteCount: number;
    sourceSha256: string;
    postMigrationByteCount: number;
    postMigrationSha256: string;
  };
  backup: {
    basename: string;
    byteCount: number;
    sha256: string;
  };
  completedAt: string;
}

export interface CoordinatedUpgradeResult {
  receiptBasename: string;
  receipt: CoordinatedUpgradeReceipt;
}

export type CoordinatedUpgradeErrorCode =
  | "invalid_options"
  | "receipt_exists"
  | "source_changed"
  | "backup_failed"
  | "migration_failed"
  | "restore_failed"
  | "receipt_failed"
  | "maintenance_locked"
  | "maintenance_lock_changed"
  | "injected_failure";

const SAFE_MESSAGES: Record<CoordinatedUpgradeErrorCode, string> = {
  invalid_options: "The coordinated upgrade options are invalid.",
  receipt_exists: "A coordinated upgrade receipt already exists.",
  source_changed: "An upgrade source changed after preflight.",
  backup_failed: "The verified Host database backup could not be prepared.",
  migration_failed: "The coordinated Host database migration failed.",
  restore_failed: "The original Host database could not be fully restored.",
  receipt_failed: "The private coordinated upgrade receipt could not be written.",
  maintenance_locked:
    "The upgrade sources are in use by another writer or maintenance operation.",
  maintenance_lock_changed:
    "An offline maintenance lock changed before the upgrade completed.",
  injected_failure: "The coordinated upgrade stopped at an injected stage.",
};

export class CoordinatedUpgradeError extends Error {
  constructor(readonly code: CoordinatedUpgradeErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "CoordinatedUpgradeError";
  }
}

interface FileIdentity {
  byteCount: number;
  sha256: string;
}

interface VerifiedBackup {
  backupPath: string;
  identityPath: string;
  identity: FileIdentity;
}

interface StableSidecarFileState {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

type SidecarState =
  | { exists: false }
  | { exists: true; state: StableSidecarFileState };

interface SourceSidecars {
  wal: SidecarState;
  shm: SidecarState;
  journal: SidecarState;
}

export async function coordinateV4SchemaUpgrade(
  options: CoordinatedUpgradeOptions,
): Promise<CoordinatedUpgradeResult> {
  const normalized = normalizeOptions(options);
  assertMigrationPathTopology(normalized.hostDatabasePath);
  assertMigrationPathTopology(normalized.ariStorePath);
  const manifest = sourceManifest();
  let backup: VerifiedBackup | undefined;
  let migrationMayHaveWritten = false;
  let database: AgentHostDatabase | undefined;
  let sourceSidecars: SourceSidecars | undefined;
  let hostLock: OfflineMaintenanceLock | undefined;
  let ariLock: OfflineMaintenanceLock | undefined;

  try {
    hostLock = acquireOfflineMaintenanceLock(
      normalized.hostDatabasePath,
    );
    ariLock = acquireOfflineMaintenanceLock(normalized.ariStorePath);
    sourceSidecars = inspectSourceSidecars(
      normalized.hostDatabasePath,
    );
    if (hasAnySourceSidecar(sourceSidecars)) {
      throw new CoordinatedUpgradeError("source_changed");
    }
    if (
      normalized.receiptPersistence === "file" &&
      existsSync(normalized.receiptPath)
    ) {
      throw new CoordinatedUpgradeError("receipt_exists");
    }
    const [ariPreflight, hostPreflight] = await Promise.all([
      preflightAriStoreForV4Migration(normalized.ariStorePath),
      preflightHostDatabaseForV4Migration({
        databasePath: normalized.hostDatabasePath,
        migrationManifest: manifest,
        ...hostPreflightPolicy(normalized),
      }),
    ]);
    failAt(normalized.testFailureStage, "after-initial-preflight");
    await normalized.testHooks?.afterInitialPreflight?.();

    const [ariReverified, hostReverified] = await Promise.all([
      inspectAriStoreForV4Migration(normalized.ariStorePath),
      inspectHostDatabaseForV4Migration({
        databasePath: normalized.hostDatabasePath,
        migrationManifest: manifest,
        ...hostPreflightPolicy(normalized),
      }),
    ]);
    if (
      ariReverified.pendingRuntimeChatCount !== 0 ||
      !sameIdentity(ariPreflight.identity, ariReverified.identity) ||
      hostPreflight.sourceSchemaVersion !==
        hostReverified.sourceSchemaVersion ||
      !sameIdentity(hostPreflight.identity, hostReverified.identity)
    ) {
      throw new CoordinatedUpgradeError("source_changed");
    }
    failAt(normalized.testFailureStage, "after-identity-recheck");
    if (
      !sameSourceSidecars(
        sourceSidecars,
        inspectSourceSidecars(normalized.hostDatabasePath),
      )
    ) {
      throw new CoordinatedUpgradeError("source_changed");
    }

    backup = ensureVerifiedBackup(
      normalized.hostDatabasePath,
      hostReverified.sourceSchemaVersion,
      hostReverified.identity,
    );
    failAt(normalized.testFailureStage, "after-backup");

    const permit = await issueAgentHostMigrationPermit({
      databasePath: normalized.hostDatabasePath,
      ariStorePath: normalized.ariStorePath,
      maintenanceLock: hostLock,
      ariStoreMaintenanceLock: ariLock,
      ariStorePreflight: ariPreflight,
      hostDatabasePreflight: hostPreflight,
      ...hostPreflightPolicy(normalized),
    });
    failAt(normalized.testFailureStage, "after-permit");

    migrationMayHaveWritten = true;
    database = new AgentHostDatabase(normalized.hostDatabasePath, {
      migrationPermit: permit,
      ...(migrationFailureVersion(normalized.testFailureStage) !== undefined
        ? {
            testMigrationFailureAfterVersion: migrationFailureVersion(
              normalized.testFailureStage,
            ),
          }
        : {}),
    });
    database.close();
    database = undefined;
    failAt(normalized.testFailureStage, "after-migration");

    const postMigrationInspection = inspectAgentHostDatabaseImage(
      normalized.hostDatabasePath,
    );
    if (postMigrationInspection.schemaVersion !== TARGET_SCHEMA_VERSION) {
      throw new CoordinatedUpgradeError("migration_failed");
    }
    const postMigrationIdentity = postMigrationInspection.identity;
    const finalAri = await inspectAriStoreForV4Migration(
      normalized.ariStorePath,
    );
    if (
      finalAri.pendingRuntimeChatCount !== 0 ||
      !sameIdentity(ariPreflight.identity, finalAri.identity)
    ) {
      throw new CoordinatedUpgradeError("source_changed");
    }
    assertMigrationPathTopology(normalized.hostDatabasePath);
    assertMigrationPathTopology(normalized.ariStorePath);
    failAt(normalized.testFailureStage, "before-receipt");

    const receipt = Object.freeze({
      schemaVersion: 1,
      sourceSchemaVersion: hostPreflight.sourceSchemaVersion,
      targetSchemaVersion: 4,
      ariStore: Object.freeze({
        basename: path.basename(normalized.ariStorePath),
        byteCount: finalAri.identity.byteCount,
        sha256: finalAri.identity.sha256,
      }),
      hostDatabase: Object.freeze({
        basename: path.basename(normalized.hostDatabasePath),
        sourceByteCount: hostPreflight.identity.byteCount,
        sourceSha256: hostPreflight.identity.sha256,
        postMigrationByteCount: postMigrationIdentity.byteCount,
        postMigrationSha256: postMigrationIdentity.sha256,
      }),
      backup: Object.freeze({
        basename: path.basename(backup.backupPath),
        byteCount: backup.identity.byteCount,
        sha256: backup.identity.sha256,
      }),
      completedAt: new Date().toISOString(),
    }) satisfies CoordinatedUpgradeReceipt;
    if (normalized.receiptPersistence === "file") {
      writePrivateReceipt(
        normalized.receiptPath,
        receipt,
        normalized.testHooks?.receiptFailureStage,
      );
    }
    return Object.freeze({
      receiptBasename: path.basename(normalized.receiptPath),
      receipt,
    });
  } catch (error) {
    if (database) {
      try {
        database.close();
      } catch {
        // Restoration below remains the authoritative recovery path.
      }
    }
    if (
      backup &&
      migrationMayHaveWritten &&
      hostLock &&
      sourceSidecars
    ) {
      try {
        await normalized.testHooks?.beforeRestore?.();
        await restoreVerifiedBackup(
          normalized.hostDatabasePath,
          backup,
          hostLock,
          sourceSidecars,
          normalized,
        );
      } catch {
        throw new CoordinatedUpgradeError("restore_failed");
      }
    }
    if (migrationMayHaveWritten && error instanceof AgentHostError) {
      throw new CoordinatedUpgradeError("migration_failed");
    }
    throw normalizeUpgradeError(error);
  } finally {
    let cleanupFailed = false;
    if (ariLock) {
      try {
        releaseOfflineMaintenanceLock(ariLock);
      } catch {
        cleanupFailed = true;
      }
    }
    if (hostLock) {
      try {
        releaseOfflineMaintenanceLock(hostLock);
      } catch {
        cleanupFailed = true;
      }
    }
    if (cleanupFailed) {
      throw new CoordinatedUpgradeError("maintenance_lock_changed");
    }
  }
}

function normalizeOptions(options: CoordinatedUpgradeOptions): {
  ariStorePath: string;
  hostDatabasePath: string;
  receiptPath: string;
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
  receiptPersistence: "file" | "memory-only";
  testFailureStage?: CoordinatedUpgradeFailureStage;
  testHooks?: CoordinatedUpgradeOptions["testHooks"];
} {
  if (
    !options ||
    typeof options.ariStorePath !== "string" ||
    options.ariStorePath.trim().length === 0 ||
    typeof options.hostDatabasePath !== "string" ||
    options.hostDatabasePath.trim().length === 0 ||
    (options.receiptPersistence !== undefined &&
      options.receiptPersistence !== "file" &&
      options.receiptPersistence !== "memory-only")
  ) {
    throw new CoordinatedUpgradeError("invalid_options");
  }
  // Preserve and inspect the caller's lexical path before deriving any
  // normalized path. This makes a junction/reparse component impossible to
  // erase at the coordinator boundary before the first lock or artifact.
  assertMigrationPathTopology(options.hostDatabasePath);
  assertMigrationPathTopology(options.ariStorePath);
  const ariStorePath = path.resolve(options.ariStorePath);
  const hostDatabasePath = path.resolve(options.hostDatabasePath);
  const receiptPath = path.resolve(
    options.receiptPath ?? `${hostDatabasePath}.v4-upgrade-receipt.json`,
  );
  if (path.dirname(receiptPath) !== path.dirname(hostDatabasePath)) {
    throw new CoordinatedUpgradeError("invalid_options");
  }
  return {
    ariStorePath,
    hostDatabasePath,
    receiptPath,
    receiptPersistence: options.receiptPersistence ?? "file",
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.liveHeartbeatWindowMs !== undefined
      ? { liveHeartbeatWindowMs: options.liveHeartbeatWindowMs }
      : {}),
    ...(options.maxDatabaseBytes !== undefined
      ? { maxDatabaseBytes: options.maxDatabaseBytes }
      : {}),
    ...(options.testFailureStage !== undefined
      ? { testFailureStage: options.testFailureStage }
      : {}),
    ...(options.testHooks !== undefined
      ? { testHooks: options.testHooks }
      : {}),
  };
}

function sourceManifest(): readonly HostDatabaseMigrationManifestEntry[] {
  return AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
    0,
    3,
  ) as readonly HostDatabaseMigrationManifestEntry[];
}

function hostPreflightPolicy(options: {
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
}): {
  nowMs?: number;
  liveHeartbeatWindowMs?: number;
  maxDatabaseBytes?: number;
} {
  return {
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.liveHeartbeatWindowMs !== undefined
      ? { liveHeartbeatWindowMs: options.liveHeartbeatWindowMs }
      : {}),
    ...(options.maxDatabaseBytes !== undefined
      ? { maxDatabaseBytes: options.maxDatabaseBytes }
      : {}),
  };
}

function ensureVerifiedBackup(
  hostDatabasePath: string,
  sourceSchemaVersion: 1 | 2 | 3,
  sourceIdentity: FileIdentity,
): VerifiedBackup {
  const backupPath = `${hostDatabasePath}.pre-v${sourceSchemaVersion}-to-v${TARGET_SCHEMA_VERSION}.bak`;
  const identityPath = `${backupPath}.identity.json`;
  if (existsSync(backupPath)) {
    const identity = stableFileIdentity(backupPath);
    if (
      !sameIdentity(identity, sourceIdentity) ||
      !verifyBackupIdentityFile(
        identityPath,
        sourceSchemaVersion,
        sourceIdentity,
        identity,
      )
    ) {
      throw new CoordinatedUpgradeError("backup_failed");
    }
    return { backupPath, identityPath, identity };
  }
  if (existsSync(identityPath)) {
    throw new CoordinatedUpgradeError("backup_failed");
  }

  const temporaryBackup = `${backupPath}.${randomUUID()}.tmp`;
  try {
    copyFileSync(
      hostDatabasePath,
      temporaryBackup,
      fsConstants.COPYFILE_EXCL,
    );
    flushFile(temporaryBackup);
    const identity = stableFileIdentity(temporaryBackup);
    if (!sameIdentity(identity, sourceIdentity)) {
      throw new CoordinatedUpgradeError("backup_failed");
    }
    renameSync(temporaryBackup, backupPath);
    writeBackupIdentityFile(
      identityPath,
      sourceSchemaVersion,
      sourceIdentity,
      identity,
    );
    return { backupPath, identityPath, identity };
  } catch (error) {
    unlinkIfExists(temporaryBackup);
    if (error instanceof CoordinatedUpgradeError) throw error;
    throw new CoordinatedUpgradeError("backup_failed");
  }
}

function writeBackupIdentityFile(
  identityPath: string,
  sourceSchemaVersion: 1 | 2 | 3,
  sourceIdentity: FileIdentity,
  backupIdentity: FileIdentity,
): void {
  const value = {
    schemaVersion: 1,
    sourceVersion: sourceSchemaVersion,
    targetVersion: TARGET_SCHEMA_VERSION,
    sourceByteCount: sourceIdentity.byteCount,
    sourceSha256: sourceIdentity.sha256,
    backupByteCount: backupIdentity.byteCount,
    backupSha256: backupIdentity.sha256,
  };
  atomicPrivateWrite(identityPath, canonicalJson(value));
}

function verifyBackupIdentityFile(
  identityPath: string,
  sourceSchemaVersion: 1 | 2 | 3,
  sourceIdentity: FileIdentity,
  backupIdentity: FileIdentity,
): boolean {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(identityPath, "utf8"));
  } catch {
    return false;
  }
  if (!isRecord(value) || Object.keys(value).length !== 7) return false;
  return (
    value.schemaVersion === 1 &&
    value.sourceVersion === sourceSchemaVersion &&
    value.targetVersion === TARGET_SCHEMA_VERSION &&
    value.sourceByteCount === sourceIdentity.byteCount &&
    value.sourceSha256 === sourceIdentity.sha256 &&
    value.backupByteCount === backupIdentity.byteCount &&
    value.backupSha256 === backupIdentity.sha256
  );
}

async function restoreVerifiedBackup(
  hostDatabasePath: string,
  backup: VerifiedBackup,
  maintenanceLock: OfflineMaintenanceLock,
  sourceSidecars: SourceSidecars,
  options: {
    nowMs?: number;
    liveHeartbeatWindowMs?: number;
    maxDatabaseBytes?: number;
    testHooks?: CoordinatedUpgradeOptions["testHooks"];
  },
): Promise<void> {
  assertMigrationPathTopology(hostDatabasePath);
  try {
    assertOfflineMaintenanceLockOwned(maintenanceLock, hostDatabasePath);
  } catch {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  const backupIdentity = stableFileIdentity(backup.backupPath);
  if (!sameIdentity(backupIdentity, backup.identity)) {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  prepareSidecarsForRestore(hostDatabasePath, sourceSidecars);
  const current = stableFileIdentity(hostDatabasePath);
  if (!sameIdentity(current, backup.identity)) {
    const restorePath = `${hostDatabasePath}.${randomUUID()}.restore`;
    const displacedPath = `${hostDatabasePath}.${randomUUID()}.failed`;
    let displaced = false;
    let replacementClaim:
      | OfflineMaintenanceReplacementClaim
      | undefined;
    try {
      copyFileSync(
        backup.backupPath,
        restorePath,
        fsConstants.COPYFILE_EXCL,
      );
      flushFile(restorePath);
      if (!sameIdentity(stableFileIdentity(restorePath), backup.identity)) {
        throw new CoordinatedUpgradeError("restore_failed");
      }
      assertOfflineMaintenanceLockOwned(
        maintenanceLock,
        hostDatabasePath,
      );
      replacementClaim = authorizeOfflineMaintenanceReplacement(
        maintenanceLock,
        hostDatabasePath,
        restorePath,
      );
      await options.testHooks?.beforeRestoreReplacementCommit?.(
        restorePath,
      );
      renameSync(hostDatabasePath, displacedPath);
      displaced = true;
      renameSync(restorePath, hostDatabasePath);
      try {
        commitOfflineMaintenanceReplacement(
          replacementClaim,
          hostDatabasePath,
        );
        replacementClaim = undefined;
      } catch {
        // A failed commit consumed the claim but did not rebind the lock. Put
        // the inspected candidate back at its bound path, then restore the
        // original lock identity before reporting failure.
        replacementClaim = undefined;
        renameSync(hostDatabasePath, restorePath);
        renameSync(displacedPath, hostDatabasePath);
        displaced = false;
        throw new CoordinatedUpgradeError("restore_failed");
      }
      displaced = false;
      unlinkIfExists(displacedPath);
    } catch (error) {
      if (displaced && !existsSync(hostDatabasePath)) {
        try {
          renameSync(displacedPath, hostDatabasePath);
          displaced = false;
        } catch {
          // The verified backup and displaced source remain for manual recovery.
        }
      }
      if (replacementClaim) {
        try {
          cancelOfflineMaintenanceReplacement(
            replacementClaim,
            hostDatabasePath,
          );
          replacementClaim = undefined;
        } catch {
          throw new CoordinatedUpgradeError("restore_failed");
        }
      }
      unlinkIfExists(restorePath);
      if (error instanceof CoordinatedUpgradeError) throw error;
      throw new CoordinatedUpgradeError("restore_failed");
    }
  }
  if (!sameIdentity(stableFileIdentity(hostDatabasePath), backup.identity)) {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  assertSourceSidecars(hostDatabasePath, sourceSidecars);
  // The restored image must still satisfy the original stopped-host preflight.
  await inspectHostDatabaseForV4Migration({
    databasePath: hostDatabasePath,
    migrationManifest: sourceManifest(),
    ...hostPreflightPolicy(options),
  });
}

function inspectSourceSidecars(databasePath: string): SourceSidecars {
  return {
    wal: inspectSidecarState(`${databasePath}-wal`),
    shm: inspectSidecarState(`${databasePath}-shm`),
    journal: inspectSidecarState(`${databasePath}-journal`),
  };
}

function hasAnySourceSidecar(sidecars: SourceSidecars): boolean {
  return sidecars.wal.exists || sidecars.shm.exists || sidecars.journal.exists;
}

function sameSourceSidecars(
  left: SourceSidecars,
  right: SourceSidecars,
): boolean {
  return (
    sameSidecarState(left.wal, right.wal) &&
    sameSidecarState(left.shm, right.shm) &&
    sameSidecarState(left.journal, right.journal)
  );
}

function prepareSidecarsForRestore(
  databasePath: string,
  expected: SourceSidecars,
): void {
  for (const [suffix, initial] of [
    ["-wal", expected.wal],
    ["-shm", expected.shm],
    ["-journal", expected.journal],
  ] as const) {
    const sidecarPath = `${databasePath}${suffix}`;
    const current = inspectSidecarState(sidecarPath);
    if (initial.exists) {
      if (
        !current.exists ||
        !sameSidecarFileState(initial.state, current.state)
      ) {
        throw new CoordinatedUpgradeError("restore_failed");
      }
      continue;
    }
    if (!current.exists) continue;
    if (current.state.size !== 0n) {
      throw new CoordinatedUpgradeError("restore_failed");
    }
    unlinkVerifiedEmptySidecar(sidecarPath, current.state);
  }
}

function assertSourceSidecars(
  databasePath: string,
  expected: SourceSidecars,
): void {
  const actual = inspectSourceSidecars(databasePath);
  if (
    !sameSidecarState(expected.wal, actual.wal) ||
    !sameSidecarState(expected.shm, actual.shm) ||
    !sameSidecarState(expected.journal, actual.journal)
  ) {
    throw new CoordinatedUpgradeError("restore_failed");
  }
}

function inspectSidecarState(sidecarPath: string): SidecarState {
  let metadata;
  try {
    metadata = statSync(sidecarPath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return { exists: false };
    throw new CoordinatedUpgradeError("restore_failed");
  }
  if (!metadata.isFile()) {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  return {
    exists: true,
    state: stableSidecarFileState(metadata),
  };
}

function unlinkVerifiedEmptySidecar(
  sidecarPath: string,
  expected: StableSidecarFileState,
): void {
  let descriptor: number;
  try {
    descriptor = openSync(sidecarPath, "r");
  } catch {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  try {
    const descriptorState = stableSidecarFileState(
      statDescriptor(descriptor),
    );
    const pathState = stableSidecarFileState(
      statSync(sidecarPath, { bigint: true }),
    );
    if (
      descriptorState.size !== 0n ||
      !sameSidecarFileState(expected, descriptorState) ||
      !sameSidecarFileState(descriptorState, pathState)
    ) {
      throw new CoordinatedUpgradeError("restore_failed");
    }
  } finally {
    closeSync(descriptor);
  }
  const closedState = stableSidecarFileState(
    statSync(sidecarPath, { bigint: true }),
  );
  if (!sameSidecarFileState(expected, closedState)) {
    throw new CoordinatedUpgradeError("restore_failed");
  }
  try {
    unlinkSync(sidecarPath);
  } catch {
    throw new CoordinatedUpgradeError("restore_failed");
  }
}

function statDescriptor(descriptor: number): StableSidecarFileState {
  const metadata = fstatSync(descriptor, { bigint: true });
  return stableSidecarFileState(metadata);
}

function stableSidecarFileState(
  state: StableSidecarFileState,
): StableSidecarFileState {
  return {
    dev: state.dev,
    ino: state.ino,
    nlink: state.nlink,
    mode: state.mode,
    size: state.size,
    mtimeNs: state.mtimeNs,
    ctimeNs: state.ctimeNs,
  };
}

function sameSidecarState(left: SidecarState, right: SidecarState): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists || !right.exists) return true;
  return sameSidecarFileState(left.state, right.state);
}

function sameSidecarFileState(
  left: StableSidecarFileState,
  right: StableSidecarFileState,
): boolean {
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

function writePrivateReceipt(
  receiptPath: string,
  receipt: CoordinatedUpgradeReceipt,
  failureStage?: "write" | "rename",
): void {
  try {
    atomicPrivateWrite(receiptPath, canonicalJson(receipt), failureStage);
  } catch {
    throw new CoordinatedUpgradeError("receipt_failed");
  }
}

function atomicPrivateWrite(
  destination: string,
  content: string,
  failureStage?: "write" | "rename",
): void {
  const temporaryPath = `${destination}.${randomUUID()}.tmp`;
  try {
    if (failureStage === "write") {
      throw new CoordinatedUpgradeError("receipt_failed");
    }
    writeFileSync(temporaryPath, content, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    flushFile(temporaryPath);
    if (failureStage === "rename") {
      throw new CoordinatedUpgradeError("receipt_failed");
    }
    renameSync(temporaryPath, destination);
  } catch (error) {
    unlinkIfExists(temporaryPath);
    throw error;
  }
}

function flushFile(filePath: string): void {
  const descriptor = openSync(filePath, "r+");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function stableFileIdentity(filePath: string): FileIdentity {
  const before = statSync(filePath, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size < 1n) {
    throw new CoordinatedUpgradeError("source_changed");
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
    after.nlink !== 1n ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new CoordinatedUpgradeError("source_changed");
  }
  return { byteCount, sha256: hash.digest("hex") };
}

function migrationFailureVersion(
  stage: CoordinatedUpgradeFailureStage | undefined,
): 2 | 3 | 4 | undefined {
  if (stage === "after-migration-v2") return 2;
  if (stage === "after-migration-v3") return 3;
  if (stage === "after-migration-v4") return 4;
  return undefined;
}

function failAt(
  configured: CoordinatedUpgradeFailureStage | undefined,
  current: CoordinatedUpgradeFailureStage,
): void {
  if (configured === current) {
    throw new CoordinatedUpgradeError("injected_failure");
  }
}

function normalizeUpgradeError(error: unknown): Error {
  if (
    error instanceof CoordinatedUpgradeError ||
    error instanceof AriStorePreflightError ||
    error instanceof HostDatabasePreflightError ||
    error instanceof AgentHostError
  ) {
    return error;
  }
  if (error instanceof OfflineMaintenanceLockError) {
    return new CoordinatedUpgradeError(
      error.code === "offline_maintenance_locked"
        ? "maintenance_locked"
        : "maintenance_lock_changed",
    );
  }
  return new CoordinatedUpgradeError("migration_failed");
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.byteCount === right.byteCount && left.sha256 === right.sha256;
}

function unlinkIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    ) {
      throw error;
    }
  }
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

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST } from "../database";
import { assertMigrationPathTopology } from "../database";
import { inspectAriStoreForV4Migration } from "./ari-store-preflight";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  MaintenanceArtifactError,
  maintenanceArtifactPathBindingHash,
  writeMaintenanceArtifactExclusive,
  type ActivationMarkerV1,
  type BackupIdentityV2,
  type MaintenanceArtifactPublishFileSystem,
  type UpgradeReceiptV2,
} from "./maintenance-artifacts";
import {
  coordinateV4SchemaUpgrade,
  type CoordinatedUpgradeFailureStage,
  type CoordinatedUpgradeOptions,
} from "./coordinated-upgrade";
import {
  inspectHostDatabaseForV4Migration,
  type HostDatabaseMigrationManifestEntry,
} from "./host-database-preflight";

export type MaintenanceApplyErrorCode =
  | "apply_invalid_input"
  | "apply_capability_unavailable"
  | "apply_preflight_failed"
  | "apply_artifact_conflict"
  | "apply_migration_failed"
  | "apply_publish_failed"
  | "apply_interrupted";

const SAFE_ERRORS: Record<MaintenanceApplyErrorCode, string> = {
  apply_invalid_input: "Maintenance apply input is invalid.",
  apply_capability_unavailable:
    "Durable maintenance publication is unavailable.",
  apply_preflight_failed: "Maintenance apply preflight failed.",
  apply_artifact_conflict: "Maintenance apply artifacts already exist.",
  apply_migration_failed: "Maintenance migration failed.",
  apply_publish_failed: "Maintenance artifact publication failed.",
  apply_interrupted: "Maintenance apply stopped at an injected stage.",
};

export class MaintenanceApplyError extends Error {
  constructor(readonly code: MaintenanceApplyErrorCode) {
    super(SAFE_ERRORS[code]);
    this.name = "MaintenanceApplyError";
  }
}

export type MaintenanceApplyFailureStage =
  | "after-backup-identity"
  | "after-upgrade-receipt"
  | "before-activation";

export interface MaintenanceApplyInput {
  ariStorePath: string;
  hostDatabasePath: string;
  fileSystem?: MaintenanceArtifactPublishFileSystem;
  now?: () => Date;
  testFailureStage?: MaintenanceApplyFailureStage;
  testCoordinatorFailureStage?: CoordinatedUpgradeFailureStage;
  coordinatorOptions?: Pick<
    CoordinatedUpgradeOptions,
    "nowMs" | "liveHeartbeatWindowMs" | "maxDatabaseBytes"
  >;
}

export interface MaintenanceApplyResult {
  schemaVersion: 1;
  status: "active";
  code: "apply_complete";
}

const SOURCE_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  3,
) as readonly HostDatabaseMigrationManifestEntry[];

export async function applyMaintenanceUpgrade(
  input: MaintenanceApplyInput,
): Promise<MaintenanceApplyResult> {
  const normalized = normalizeInput(input);
  assertPublishCapability(normalized.fileSystem);
  assertMigrationPathTopology(normalized.hostDatabasePath);
  assertMigrationPathTopology(normalized.ariStorePath);
  const parentDirectory = path.dirname(normalized.hostDatabasePath);
  assertEmptyPublicArtifactPlan(
    parentDirectory,
    path.basename(normalized.hostDatabasePath),
  );

  let ariPreflight;
  let hostPreflight;
  let pathBindingSha256: string;
  try {
    [ariPreflight, hostPreflight] = await Promise.all([
      inspectAriStoreForV4Migration(normalized.ariStorePath),
      inspectHostDatabaseForV4Migration({
        databasePath: normalized.hostDatabasePath,
        migrationManifest: SOURCE_MANIFEST,
        ...normalized.coordinatorOptions,
      }),
    ]);
    if (ariPreflight.pendingRuntimeChatCount !== 0) {
      throw new MaintenanceApplyError("apply_preflight_failed");
    }
    pathBindingSha256 = maintenanceArtifactPathBindingHash(parentDirectory);
  } catch (error) {
    if (error instanceof MaintenanceApplyError) throw error;
    throw new MaintenanceApplyError("apply_preflight_failed");
  }

  const operationId = randomUUID();
  let coordinated;
  try {
    coordinated = await coordinateV4SchemaUpgrade({
      ariStorePath: normalized.ariStorePath,
      hostDatabasePath: normalized.hostDatabasePath,
      receiptPersistence: "memory-only",
      ...(normalized.testCoordinatorFailureStage
        ? { testFailureStage: normalized.testCoordinatorFailureStage }
        : {}),
      ...normalized.coordinatorOptions,
    });
  } catch {
    throw new MaintenanceApplyError("apply_migration_failed");
  }
  const receipt = coordinated.receipt;
  const expectedBackupBasename =
    `${path.basename(normalized.hostDatabasePath)}.pre-v` +
    `${hostPreflight.sourceSchemaVersion}-to-v4.bak`;
  if (
    receipt.sourceSchemaVersion !== hostPreflight.sourceSchemaVersion ||
    receipt.ariStore.basename !== path.basename(normalized.ariStorePath) ||
    receipt.hostDatabase.basename !==
      path.basename(normalized.hostDatabasePath) ||
    receipt.backup.basename !== expectedBackupBasename ||
    receipt.ariStore.byteCount !== ariPreflight.identity.byteCount ||
    receipt.ariStore.sha256 !== ariPreflight.identity.sha256 ||
    receipt.hostDatabase.sourceByteCount !==
      hostPreflight.identity.byteCount ||
    receipt.hostDatabase.sourceSha256 !== hostPreflight.identity.sha256 ||
    receipt.backup.byteCount !== hostPreflight.identity.byteCount ||
    receipt.backup.sha256 !== hostPreflight.identity.sha256
  ) {
    throw new MaintenanceApplyError("apply_migration_failed");
  }

  let backupInspection;
  try {
    backupInspection = await inspectHostDatabaseForV4Migration({
      databasePath: path.join(parentDirectory, expectedBackupBasename),
      migrationManifest: SOURCE_MANIFEST,
      ...normalized.coordinatorOptions,
    });
  } catch {
    throw new MaintenanceApplyError("apply_migration_failed");
  }
  if (
    backupInspection.sourceSchemaVersion !== hostPreflight.sourceSchemaVersion ||
    backupInspection.identity.byteCount !== hostPreflight.identity.byteCount ||
    backupInspection.identity.sha256 !== hostPreflight.identity.sha256
  ) {
    throw new MaintenanceApplyError("apply_migration_failed");
  }

  const backupIdentity: BackupIdentityV2 = {
    artifactType: "backup-identity",
    schemaVersion: 2,
    operationId,
    pathBindingSha256,
    sourceSchemaVersion: hostPreflight.sourceSchemaVersion,
    targetSchemaVersion: 4,
    sourceBasename: path.basename(normalized.hostDatabasePath),
    backupBasename: expectedBackupBasename,
    sourceByteCount: hostPreflight.identity.byteCount,
    sourceSha256: hostPreflight.identity.sha256,
    backupByteCount: backupInspection.identity.byteCount,
    backupSha256: backupInspection.identity.sha256,
    createdAt: normalized.now().toISOString(),
  };
  publishArtifact(
    path.join(
      parentDirectory,
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    ),
    backupIdentity,
    normalized.fileSystem,
  );
  failAt(normalized.testFailureStage, "after-backup-identity");

  const publicReceipt: UpgradeReceiptV2 = {
    artifactType: "upgrade-receipt",
    schemaVersion: 2,
    operationId,
    pathBindingSha256,
    sourceSchemaVersion: hostPreflight.sourceSchemaVersion,
    targetSchemaVersion: 4,
    ariStoreBasename: path.basename(normalized.ariStorePath),
    hostDatabaseBasename: path.basename(normalized.hostDatabasePath),
    backupBasename: expectedBackupBasename,
    backupIdentityBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    sourceAriSha256: ariPreflight.identity.sha256,
    sourceHostSha256: hostPreflight.identity.sha256,
    migratedHostSha256: receipt.hostDatabase.postMigrationSha256,
    completedAt: receipt.completedAt,
  };
  const publicReceiptWrite = publishArtifact(
    path.join(
      parentDirectory,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ),
    publicReceipt,
    normalized.fileSystem,
  );
  failAt(normalized.testFailureStage, "after-upgrade-receipt");
  failAt(normalized.testFailureStage, "before-activation");

  const activation: ActivationMarkerV1 = {
    artifactType: "activation-marker",
    schemaVersion: 1,
    operationId,
    pathBindingSha256,
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: publicReceiptWrite.sha256,
    activatedAt: normalized.now().toISOString(),
  };
  publishArtifact(
    path.join(
      parentDirectory,
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    ),
    activation,
    normalized.fileSystem,
  );
  return Object.freeze({
    schemaVersion: 1,
    status: "active",
    code: "apply_complete",
  });
}

function normalizeInput(input: MaintenanceApplyInput): {
  ariStorePath: string;
  hostDatabasePath: string;
  fileSystem: MaintenanceArtifactPublishFileSystem;
  now: () => Date;
  testFailureStage?: MaintenanceApplyFailureStage;
  testCoordinatorFailureStage?: CoordinatedUpgradeFailureStage;
  coordinatorOptions: NonNullable<MaintenanceApplyInput["coordinatorOptions"]>;
} {
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.ariStorePath !== "string" ||
    input.ariStorePath.trim().length === 0 ||
    typeof input.hostDatabasePath !== "string" ||
    input.hostDatabasePath.trim().length === 0 ||
    (input.testFailureStage !== undefined &&
      ![
        "after-backup-identity",
        "after-upgrade-receipt",
        "before-activation",
      ].includes(input.testFailureStage))
  ) {
    throw new MaintenanceApplyError("apply_invalid_input");
  }
  if (!input.fileSystem) {
    throw new MaintenanceApplyError("apply_capability_unavailable");
  }
  const now = input.now ?? (() => new Date());
  const current = now();
  if (!(current instanceof Date) || !Number.isFinite(current.getTime())) {
    throw new MaintenanceApplyError("apply_invalid_input");
  }
  return {
    ariStorePath: path.resolve(input.ariStorePath),
    hostDatabasePath: path.resolve(input.hostDatabasePath),
    fileSystem: input.fileSystem,
    now,
    ...(input.testFailureStage
      ? { testFailureStage: input.testFailureStage }
      : {}),
    ...(input.testCoordinatorFailureStage
      ? { testCoordinatorFailureStage: input.testCoordinatorFailureStage }
      : {}),
    coordinatorOptions: input.coordinatorOptions ?? {},
  };
}

function assertPublishCapability(
  fileSystem: MaintenanceArtifactPublishFileSystem,
): void {
  if (
    !fileSystem.capability.enabled ||
    fileSystem.capability.noReplaceStrategy !== "hard-link" ||
    fileSystem.capability.directoryDurability !== "runtime-fsync-required"
  ) {
    throw new MaintenanceApplyError("apply_capability_unavailable");
  }
}

function assertEmptyPublicArtifactPlan(
  parentDirectory: string,
  hostDatabaseBasename: string,
): void {
  let names: string[];
  try {
    names = readdirSync(parentDirectory);
  } catch {
    throw new MaintenanceApplyError("apply_preflight_failed");
  }
  if (
    names.includes(`${hostDatabaseBasename}.v4-upgrade-receipt.json`) ||
    names.some((name) => name.startsWith("ari-schema-upgrade.")) ||
    Object.values(MAINTENANCE_ARTIFACT_BASENAMES).some((name) =>
      existsSync(path.join(parentDirectory, name)),
    )
  ) {
    throw new MaintenanceApplyError("apply_artifact_conflict");
  }
}

function publishArtifact(
  destinationPath: string,
  artifact: BackupIdentityV2 | UpgradeReceiptV2 | ActivationMarkerV1,
  fileSystem: MaintenanceArtifactPublishFileSystem,
) {
  try {
    return writeMaintenanceArtifactExclusive(destinationPath, artifact, {
      fileSystem,
    });
  } catch (error) {
    if (
      error instanceof MaintenanceArtifactError &&
      error.code === "destination_exists"
    ) {
      throw new MaintenanceApplyError("apply_artifact_conflict");
    }
    if (
      error instanceof MaintenanceArtifactError &&
      error.code === "publish_capability_unavailable"
    ) {
      throw new MaintenanceApplyError("apply_capability_unavailable");
    }
    throw new MaintenanceApplyError("apply_publish_failed");
  }
}

function failAt(
  configured: MaintenanceApplyFailureStage | undefined,
  stage: MaintenanceApplyFailureStage,
): void {
  if (configured === stage) {
    throw new MaintenanceApplyError("apply_interrupted");
  }
}

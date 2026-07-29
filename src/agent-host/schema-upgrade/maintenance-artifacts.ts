import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { canonicalJson } from "../canonical";

export const MAINTENANCE_ARTIFACT_MAX_BYTES = 64 * 1024;

export const MAINTENANCE_ARTIFACT_BASENAMES = Object.freeze({
  upgradeReceipt: "ari-schema-upgrade.receipt.v2.json",
  backupIdentity: "ari-schema-upgrade.backup-identity.v2.json",
  activationMarker: "ari-schema-upgrade.activation.v1.json",
  restoreIntent: "ari-schema-upgrade.restore-intent.v1.json",
  restoredReceipt: "ari-schema-upgrade.restored.v1.json",
});

export type MaintenanceArtifactKind =
  | "upgrade-receipt"
  | "backup-identity"
  | "activation-marker"
  | "restore-intent"
  | "restored-receipt";

export type MaintenanceArtifactReadKind =
  | MaintenanceArtifactKind
  | "deactivated-marker";

type MaintenanceArtifactType = MaintenanceArtifactReadKind;

interface ArtifactHeader {
  artifactType: MaintenanceArtifactType;
  schemaVersion: number;
  operationId: string;
  pathBindingSha256: string;
}

export interface UpgradeReceiptV2 extends ArtifactHeader {
  artifactType: "upgrade-receipt";
  schemaVersion: 2;
  sourceSchemaVersion: 1 | 2 | 3;
  targetSchemaVersion: 4;
  ariStoreBasename: string;
  hostDatabaseBasename: string;
  backupBasename: string;
  backupIdentityBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity;
  activationMarkerBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.activationMarker;
  sourceAriSha256: string;
  sourceHostSha256: string;
  migratedHostSha256: string;
  completedAt: string;
}

export interface BackupIdentityV2 extends ArtifactHeader {
  artifactType: "backup-identity";
  schemaVersion: 2;
  sourceSchemaVersion: 1 | 2 | 3;
  targetSchemaVersion: 4;
  sourceBasename: string;
  backupBasename: string;
  sourceByteCount: number;
  sourceSha256: string;
  backupByteCount: number;
  backupSha256: string;
  createdAt: string;
}

export interface ActivationMarkerV1 extends ArtifactHeader {
  artifactType: "activation-marker";
  schemaVersion: 1;
  upgradeReceiptBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
  upgradeReceiptSha256: string;
  activatedAt: string;
}

export interface RestoreIntentV1 extends ArtifactHeader {
  artifactType: "restore-intent";
  schemaVersion: 1;
  restoreId: string;
  upgradeReceiptBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
  upgradeReceiptSha256: string;
  backupIdentityBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity;
  backupIdentitySha256: string;
  requestedAt: string;
}

export interface RestoreIntentV2 extends ArtifactHeader {
  artifactType: "restore-intent";
  schemaVersion: 2;
  restoreId: string;
  upgradeReceiptBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
  upgradeReceiptSha256: string;
  backupIdentityBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity;
  backupIdentitySha256: string;
  activationMarkerBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.activationMarker;
  activationMarkerSha256: string;
  deactivatedMarkerBasename: string;
  candidateBasename: string;
  quarantineBasename: string;
  preRestoreHostByteCount: number;
  preRestoreHostSha256: string;
  backupCandidateByteCount: number;
  backupCandidateSha256: string;
  requestedAt: string;
}

export interface DeactivatedMarkerV1 extends ArtifactHeader {
  artifactType: "deactivated-marker";
  schemaVersion: 1;
  restoreId: string;
  deactivatedMarkerBasename: string;
  restoreIntentBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent;
  restoreIntentSha256: string;
  upgradeReceiptBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
  upgradeReceiptSha256: string;
  activationMarkerBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.activationMarker;
  activationMarkerSha256: string;
  deactivatedAt: string;
}

export interface RestoredReceiptV1 extends ArtifactHeader {
  artifactType: "restored-receipt";
  schemaVersion: 1;
  restoreId: string;
  restoreIntentBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent;
  restoreIntentSha256: string;
  restoredHostBasename: string;
  restoredHostSha256: string;
  restoredAt: string;
}

export interface RestoredReceiptV2 extends ArtifactHeader {
  artifactType: "restored-receipt";
  schemaVersion: 2;
  restoreId: string;
  restoreIntentBasename: typeof MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent;
  restoreIntentSha256: string;
  deactivatedMarkerBasename: string;
  deactivatedMarkerSha256: string;
  restoredHostBasename: string;
  restoredHostByteCount: number;
  restoredHostSha256: string;
  quarantineBasename: string;
  quarantineByteCount: number;
  quarantineSha256: string;
  restoredAt: string;
}

export type MaintenanceArtifact =
  | UpgradeReceiptV2
  | BackupIdentityV2
  | ActivationMarkerV1
  | RestoreIntentV1
  | RestoreIntentV2
  | RestoredReceiptV1
  | RestoredReceiptV2;

export type MaintenanceArtifactDocument =
  | MaintenanceArtifact
  | DeactivatedMarkerV1;

export type MaintenanceArtifactErrorCode =
  | "source_unavailable"
  | "source_changed"
  | "artifact_empty"
  | "artifact_too_large"
  | "invalid_encoding"
  | "invalid_json"
  | "duplicate_key"
  | "noncanonical_json"
  | "invalid_schema"
  | "unsupported_version"
  | "path_binding_mismatch"
  | "publish_capability_unavailable"
  | "destination_exists"
  | "write_failed"
  | "publish_failed"
  | "directory_sync_failed";

const SAFE_ERRORS: Record<MaintenanceArtifactErrorCode, string> = {
  source_unavailable: "The maintenance artifact is unavailable.",
  source_changed: "The maintenance artifact changed while it was read.",
  artifact_empty: "The maintenance artifact is empty.",
  artifact_too_large: "The maintenance artifact is too large.",
  invalid_encoding: "The maintenance artifact encoding is invalid.",
  invalid_json: "The maintenance artifact JSON is invalid.",
  duplicate_key: "The maintenance artifact contains a duplicate JSON key.",
  noncanonical_json: "The maintenance artifact JSON is not canonical.",
  invalid_schema: "The maintenance artifact schema is invalid.",
  unsupported_version: "The maintenance artifact version is unsupported.",
  path_binding_mismatch: "The maintenance artifact path binding does not match.",
  publish_capability_unavailable:
    "Durable no-replace maintenance artifact publication is unavailable.",
  destination_exists: "The maintenance artifact destination already exists.",
  write_failed: "The maintenance artifact could not be written safely.",
  publish_failed: "The maintenance artifact could not be published safely.",
  directory_sync_failed:
    "The maintenance artifact directory could not be synchronized.",
};

export class MaintenanceArtifactError extends Error {
  constructor(readonly code: MaintenanceArtifactErrorCode) {
    super(SAFE_ERRORS[code]);
    this.name = "MaintenanceArtifactError";
  }
}

export interface MaintenanceArtifactPublishCapability {
  schemaVersion: 1;
  enabled: boolean;
  noReplaceStrategy: "hard-link";
  directoryDurability: "runtime-fsync-required" | "unavailable";
  reason: "runtime-verification-required" | "windows-directory-fsync-unproven";
}

export const NODE_MAINTENANCE_ARTIFACT_PUBLISH_CAPABILITY = Object.freeze({
  schemaVersion: 1,
  enabled: process.platform !== "win32",
  noReplaceStrategy: "hard-link",
  directoryDurability:
    process.platform === "win32"
      ? "unavailable"
      : "runtime-fsync-required",
  reason:
    process.platform === "win32"
      ? "windows-directory-fsync-unproven"
      : "runtime-verification-required",
} satisfies MaintenanceArtifactPublishCapability);

export interface MaintenanceArtifactPublishFileSystem {
  readonly capability: MaintenanceArtifactPublishCapability;
  randomUuid(): string;
  writeExclusiveDurableTemporaryFile(
    temporaryPath: string,
    bytes: Buffer,
  ): void;
  publishNoReplace(temporaryPath: string, destinationPath: string): void;
  removeTemporaryIfExists(temporaryPath: string): void;
  syncDirectory(directoryPath: string): void;
}

export const NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM: MaintenanceArtifactPublishFileSystem =
  Object.freeze({
    capability: NODE_MAINTENANCE_ARTIFACT_PUBLISH_CAPABILITY,
    randomUuid: randomUUID,
    writeExclusiveDurableTemporaryFile,
    publishNoReplace: (temporaryPath: string, destinationPath: string) => {
      linkSync(temporaryPath, destinationPath);
    },
    removeTemporaryIfExists,
    syncDirectory,
  });

export interface MaintenanceArtifactWriteResult {
  basename: string;
  byteCount: number;
  sha256: string;
}

export function maintenanceArtifactPathBindingHash(
  parentDirectory: string,
): string {
  let canonicalParent: string;
  try {
    canonicalParent = realpathSync(path.resolve(parentDirectory));
  } catch {
    throw new MaintenanceArtifactError("source_unavailable");
  }
  return lowercaseSha256(
    canonicalJson({
      domain: "ari-schema-upgrade-maintenance-path-binding-v1",
      parentDirectory: canonicalParent,
      basenames: Object.values(MAINTENANCE_ARTIFACT_BASENAMES).sort(),
    }),
  );
}

export function maintenanceDeactivatedMarkerBasename(
  restoreId: string,
): string {
  return `ari-schema-upgrade.deactivated.${uuid(restoreId)}.v1.json`;
}

export function restoreIdFromMaintenanceDeactivatedMarkerBasename(
  basename: string,
): string | undefined {
  if (typeof basename !== "string") return undefined;
  const match =
    /^ari-schema-upgrade\.deactivated\.([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.v1\.json$/.exec(
      basename,
    );
  return match?.[1];
}

export function serializeMaintenanceArtifact(
  artifact: MaintenanceArtifactDocument,
  expectedPathBindingSha256: string,
): string {
  return canonicalJson(
    validateMaintenanceArtifact(artifact, expectedPathBindingSha256),
  );
}

export function parseUpgradeReceiptV2(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): UpgradeReceiptV2 {
  return validateUpgradeReceiptV2(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseBackupIdentityV2(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): BackupIdentityV2 {
  return validateBackupIdentityV2(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseActivationMarkerV1(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): ActivationMarkerV1 {
  return validateActivationMarkerV1(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoreIntentV1(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoreIntentV1 {
  return validateRestoreIntentV1(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoreIntentV2(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoreIntentV2 {
  return validateRestoreIntentV2(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoreIntent(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoreIntentV1 | RestoreIntentV2 {
  return validateRestoreIntentByVersion(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseDeactivatedMarkerV1(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): DeactivatedMarkerV1 {
  return validateDeactivatedMarkerV1(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoredReceiptV1(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoredReceiptV1 {
  return validateRestoredReceiptV1(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoredReceiptV2(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoredReceiptV2 {
  return validateRestoredReceiptV2(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function parseRestoredReceipt(
  bytes: Uint8Array,
  expectedPathBindingSha256: string,
): RestoredReceiptV1 | RestoredReceiptV2 {
  return validateRestoredReceiptByVersion(
    parseCanonicalArtifact(bytes),
    expectedPathBindingSha256,
  );
}

export function readMaintenanceArtifactFile(
  filePath: string,
  kind: MaintenanceArtifactReadKind,
): MaintenanceArtifactDocument {
  const resolved = path.resolve(filePath);
  const sourceBasename = path.basename(resolved);
  const fixedBasename = fixedBasenameForKind(kind);
  if (
    (fixedBasename !== undefined && sourceBasename !== fixedBasename) ||
    (kind === "deactivated-marker" &&
      restoreIdFromMaintenanceDeactivatedMarkerBasename(sourceBasename) ===
        undefined)
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const bytes = readStableSingleLinkFile(resolved);
  try {
    const binding = maintenanceArtifactPathBindingHash(path.dirname(resolved));
    const artifact = parseMaintenanceArtifactByKind(bytes, kind, binding);
    if (
      artifact.artifactType === "deactivated-marker" &&
      artifact.deactivatedMarkerBasename !== sourceBasename
    ) {
      throw new MaintenanceArtifactError("invalid_schema");
    }
    return artifact;
  } finally {
    bytes.fill(0);
  }
}

export function writeMaintenanceArtifactExclusive(
  destinationPath: string,
  artifact: MaintenanceArtifactDocument,
  options: { fileSystem?: MaintenanceArtifactPublishFileSystem } = {},
): MaintenanceArtifactWriteResult {
  const fileSystem =
    options.fileSystem ?? NODE_MAINTENANCE_ARTIFACT_FILE_SYSTEM;
  if (
    !fileSystem.capability.enabled ||
    fileSystem.capability.noReplaceStrategy !== "hard-link" ||
    fileSystem.capability.directoryDurability !== "runtime-fsync-required"
  ) {
    throw new MaintenanceArtifactError("publish_capability_unavailable");
  }
  const temporaryId = fileSystem.randomUuid();
  if (
    typeof temporaryId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      temporaryId,
    )
  ) {
    throw new MaintenanceArtifactError("publish_capability_unavailable");
  }
  const resolved = path.resolve(destinationPath);
  const expectedBasename = basenameForArtifact(artifact);
  if (path.basename(resolved) !== expectedBasename) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const parentDirectory = path.dirname(resolved);
  const pathBinding = maintenanceArtifactPathBindingHash(parentDirectory);
  const content = serializeMaintenanceArtifact(artifact, pathBinding);
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength < 1 || bytes.byteLength > MAINTENANCE_ARTIFACT_MAX_BYTES) {
    bytes.fill(0);
    throw new MaintenanceArtifactError("artifact_too_large");
  }
  const temporaryPath = path.join(
    parentDirectory,
    `.${expectedBasename}.${temporaryId}.tmp`,
  );
  let stage: "write" | "publish" | "verify" | "directory" = "write";
  let temporaryOwned = false;
  try {
    fileSystem.writeExclusiveDurableTemporaryFile(temporaryPath, bytes);
    temporaryOwned = true;
    stage = "publish";
    fileSystem.publishNoReplace(temporaryPath, resolved);
    fileSystem.removeTemporaryIfExists(temporaryPath);
    temporaryOwned = false;
    stage = "verify";
    const published = readStableSingleLinkFile(resolved);
    try {
      if (!published.equals(bytes)) {
        throw new MaintenanceArtifactError("publish_failed");
      }
    } finally {
      published.fill(0);
    }
    stage = "directory";
    fileSystem.syncDirectory(parentDirectory);
    return Object.freeze({
      basename: expectedBasename,
      byteCount: bytes.byteLength,
      sha256: lowercaseSha256(bytes),
    });
  } catch (error) {
    if (temporaryOwned) {
      try {
        fileSystem.removeTemporaryIfExists(temporaryPath);
      } catch {
        // Never remove or replace an already-published destination during cleanup.
      }
    }
    if (error instanceof MaintenanceArtifactError) throw error;
    if (stage === "publish" && isAlreadyExistsError(error)) {
      throw new MaintenanceArtifactError("destination_exists");
    }
    if (stage === "write") {
      throw new MaintenanceArtifactError("write_failed");
    }
    if (stage === "directory") {
      throw new MaintenanceArtifactError("directory_sync_failed");
    }
    throw new MaintenanceArtifactError("publish_failed");
  } finally {
    bytes.fill(0);
  }
}

function parseMaintenanceArtifactByKind(
  bytes: Uint8Array,
  kind: MaintenanceArtifactReadKind,
  expectedPathBindingSha256: string,
): MaintenanceArtifactDocument {
  switch (kind) {
    case "upgrade-receipt":
      return parseUpgradeReceiptV2(bytes, expectedPathBindingSha256);
    case "backup-identity":
      return parseBackupIdentityV2(bytes, expectedPathBindingSha256);
    case "activation-marker":
      return parseActivationMarkerV1(bytes, expectedPathBindingSha256);
    case "restore-intent":
      return parseRestoreIntent(bytes, expectedPathBindingSha256);
    case "deactivated-marker":
      return parseDeactivatedMarkerV1(bytes, expectedPathBindingSha256);
    case "restored-receipt":
      return parseRestoredReceipt(bytes, expectedPathBindingSha256);
  }
}

function validateMaintenanceArtifact(
  value: unknown,
  expectedPathBindingSha256: string,
): MaintenanceArtifactDocument {
  if (!isRecord(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  switch (value.artifactType) {
    case "upgrade-receipt":
      return validateUpgradeReceiptV2(value, expectedPathBindingSha256);
    case "backup-identity":
      return validateBackupIdentityV2(value, expectedPathBindingSha256);
    case "activation-marker":
      return validateActivationMarkerV1(value, expectedPathBindingSha256);
    case "restore-intent":
      return validateRestoreIntentByVersion(value, expectedPathBindingSha256);
    case "deactivated-marker":
      return validateDeactivatedMarkerV1(value, expectedPathBindingSha256);
    case "restored-receipt":
      return validateRestoredReceiptByVersion(value, expectedPathBindingSha256);
    default:
      throw new MaintenanceArtifactError("invalid_schema");
  }
}

const UPGRADE_RECEIPT_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "sourceSchemaVersion",
  "targetSchemaVersion",
  "ariStoreBasename",
  "hostDatabaseBasename",
  "backupBasename",
  "backupIdentityBasename",
  "activationMarkerBasename",
  "sourceAriSha256",
  "sourceHostSha256",
  "migratedHostSha256",
  "completedAt",
]);

function validateUpgradeReceiptV2(
  value: unknown,
  expectedBinding: string,
): UpgradeReceiptV2 {
  const record = artifactRecord(
    value,
    "upgrade-receipt",
    2,
    UPGRADE_RECEIPT_KEYS,
    expectedBinding,
  );
  const sourceSchemaVersion = sourceVersion(record.sourceSchemaVersion);
  assertTargetVersion(record.targetSchemaVersion);
  return Object.freeze({
    artifactType: "upgrade-receipt",
    schemaVersion: 2,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    sourceSchemaVersion,
    targetSchemaVersion: 4,
    ariStoreBasename: basenameField(record.ariStoreBasename),
    hostDatabaseBasename: basenameField(record.hostDatabaseBasename),
    backupBasename: basenameField(record.backupBasename),
    backupIdentityBasename: fixedBasename(
      record.backupIdentityBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    ),
    activationMarkerBasename: fixedBasename(
      record.activationMarkerBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    ),
    sourceAriSha256: sha256Field(record.sourceAriSha256),
    sourceHostSha256: sha256Field(record.sourceHostSha256),
    migratedHostSha256: sha256Field(record.migratedHostSha256),
    completedAt: timestamp(record.completedAt),
  });
}

const BACKUP_IDENTITY_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "sourceSchemaVersion",
  "targetSchemaVersion",
  "sourceBasename",
  "backupBasename",
  "sourceByteCount",
  "sourceSha256",
  "backupByteCount",
  "backupSha256",
  "createdAt",
]);

function validateBackupIdentityV2(
  value: unknown,
  expectedBinding: string,
): BackupIdentityV2 {
  const record = artifactRecord(
    value,
    "backup-identity",
    2,
    BACKUP_IDENTITY_KEYS,
    expectedBinding,
  );
  const sourceSchemaVersion = sourceVersion(record.sourceSchemaVersion);
  assertTargetVersion(record.targetSchemaVersion);
  return Object.freeze({
    artifactType: "backup-identity",
    schemaVersion: 2,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    sourceSchemaVersion,
    targetSchemaVersion: 4,
    sourceBasename: basenameField(record.sourceBasename),
    backupBasename: basenameField(record.backupBasename),
    sourceByteCount: positiveInteger(record.sourceByteCount),
    sourceSha256: sha256Field(record.sourceSha256),
    backupByteCount: positiveInteger(record.backupByteCount),
    backupSha256: sha256Field(record.backupSha256),
    createdAt: timestamp(record.createdAt),
  });
}

const ACTIVATION_MARKER_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "upgradeReceiptBasename",
  "upgradeReceiptSha256",
  "activatedAt",
]);

function validateActivationMarkerV1(
  value: unknown,
  expectedBinding: string,
): ActivationMarkerV1 {
  const record = artifactRecord(
    value,
    "activation-marker",
    1,
    ACTIVATION_MARKER_KEYS,
    expectedBinding,
  );
  return Object.freeze({
    artifactType: "activation-marker",
    schemaVersion: 1,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    upgradeReceiptBasename: fixedBasename(
      record.upgradeReceiptBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ),
    upgradeReceiptSha256: sha256Field(record.upgradeReceiptSha256),
    activatedAt: timestamp(record.activatedAt),
  });
}

const RESTORE_INTENT_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "restoreId",
  "upgradeReceiptBasename",
  "upgradeReceiptSha256",
  "backupIdentityBasename",
  "backupIdentitySha256",
  "requestedAt",
]);

function validateRestoreIntentV1(
  value: unknown,
  expectedBinding: string,
): RestoreIntentV1 {
  const record = artifactRecord(
    value,
    "restore-intent",
    1,
    RESTORE_INTENT_KEYS,
    expectedBinding,
  );
  return Object.freeze({
    artifactType: "restore-intent",
    schemaVersion: 1,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    restoreId: uuid(record.restoreId),
    upgradeReceiptBasename: fixedBasename(
      record.upgradeReceiptBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ),
    upgradeReceiptSha256: sha256Field(record.upgradeReceiptSha256),
    backupIdentityBasename: fixedBasename(
      record.backupIdentityBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    ),
    backupIdentitySha256: sha256Field(record.backupIdentitySha256),
    requestedAt: timestamp(record.requestedAt),
  });
}

const RESTORE_INTENT_V2_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "restoreId",
  "upgradeReceiptBasename",
  "upgradeReceiptSha256",
  "backupIdentityBasename",
  "backupIdentitySha256",
  "activationMarkerBasename",
  "activationMarkerSha256",
  "deactivatedMarkerBasename",
  "candidateBasename",
  "quarantineBasename",
  "preRestoreHostByteCount",
  "preRestoreHostSha256",
  "backupCandidateByteCount",
  "backupCandidateSha256",
  "requestedAt",
]);

function validateRestoreIntentV2(
  value: unknown,
  expectedBinding: string,
): RestoreIntentV2 {
  const record = artifactRecord(
    value,
    "restore-intent",
    2,
    RESTORE_INTENT_V2_KEYS,
    expectedBinding,
  );
  const restoreId = uuid(record.restoreId);
  const restoreBasenames = deterministicRestoreBasenames(
    record.candidateBasename,
    record.quarantineBasename,
    restoreId,
  );
  return Object.freeze({
    artifactType: "restore-intent",
    schemaVersion: 2,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    restoreId,
    upgradeReceiptBasename: fixedBasename(
      record.upgradeReceiptBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ),
    upgradeReceiptSha256: sha256Field(record.upgradeReceiptSha256),
    backupIdentityBasename: fixedBasename(
      record.backupIdentityBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    ),
    backupIdentitySha256: sha256Field(record.backupIdentitySha256),
    activationMarkerBasename: fixedBasename(
      record.activationMarkerBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    ),
    activationMarkerSha256: sha256Field(record.activationMarkerSha256),
    deactivatedMarkerBasename: fixedBasename(
      record.deactivatedMarkerBasename,
      maintenanceDeactivatedMarkerBasename(restoreId),
    ),
    candidateBasename: restoreBasenames.candidate,
    quarantineBasename: restoreBasenames.quarantine,
    preRestoreHostByteCount: positiveInteger(record.preRestoreHostByteCount),
    preRestoreHostSha256: sha256Field(record.preRestoreHostSha256),
    backupCandidateByteCount: positiveInteger(
      record.backupCandidateByteCount,
    ),
    backupCandidateSha256: sha256Field(record.backupCandidateSha256),
    requestedAt: timestamp(record.requestedAt),
  });
}

function validateRestoreIntentByVersion(
  value: unknown,
  expectedBinding: string,
): RestoreIntentV1 | RestoreIntentV2 {
  if (!isRecord(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  if (value.schemaVersion === 1) {
    return validateRestoreIntentV1(value, expectedBinding);
  }
  return validateRestoreIntentV2(value, expectedBinding);
}

const DEACTIVATED_MARKER_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "restoreId",
  "deactivatedMarkerBasename",
  "restoreIntentBasename",
  "restoreIntentSha256",
  "upgradeReceiptBasename",
  "upgradeReceiptSha256",
  "activationMarkerBasename",
  "activationMarkerSha256",
  "deactivatedAt",
]);

function validateDeactivatedMarkerV1(
  value: unknown,
  expectedBinding: string,
): DeactivatedMarkerV1 {
  const record = artifactRecord(
    value,
    "deactivated-marker",
    1,
    DEACTIVATED_MARKER_KEYS,
    expectedBinding,
  );
  const restoreId = uuid(record.restoreId);
  return Object.freeze({
    artifactType: "deactivated-marker",
    schemaVersion: 1,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    restoreId,
    deactivatedMarkerBasename: fixedBasename(
      record.deactivatedMarkerBasename,
      maintenanceDeactivatedMarkerBasename(restoreId),
    ),
    restoreIntentBasename: fixedBasename(
      record.restoreIntentBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    ),
    restoreIntentSha256: sha256Field(record.restoreIntentSha256),
    upgradeReceiptBasename: fixedBasename(
      record.upgradeReceiptBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    ),
    upgradeReceiptSha256: sha256Field(record.upgradeReceiptSha256),
    activationMarkerBasename: fixedBasename(
      record.activationMarkerBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    ),
    activationMarkerSha256: sha256Field(record.activationMarkerSha256),
    deactivatedAt: timestamp(record.deactivatedAt),
  });
}

const RESTORED_RECEIPT_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "restoreId",
  "restoreIntentBasename",
  "restoreIntentSha256",
  "restoredHostBasename",
  "restoredHostSha256",
  "restoredAt",
]);

function validateRestoredReceiptV1(
  value: unknown,
  expectedBinding: string,
): RestoredReceiptV1 {
  const record = artifactRecord(
    value,
    "restored-receipt",
    1,
    RESTORED_RECEIPT_KEYS,
    expectedBinding,
  );
  return Object.freeze({
    artifactType: "restored-receipt",
    schemaVersion: 1,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    restoreId: uuid(record.restoreId),
    restoreIntentBasename: fixedBasename(
      record.restoreIntentBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    ),
    restoreIntentSha256: sha256Field(record.restoreIntentSha256),
    restoredHostBasename: basenameField(record.restoredHostBasename),
    restoredHostSha256: sha256Field(record.restoredHostSha256),
    restoredAt: timestamp(record.restoredAt),
  });
}

const RESTORED_RECEIPT_V2_KEYS = new Set([
  "artifactType",
  "schemaVersion",
  "operationId",
  "pathBindingSha256",
  "restoreId",
  "restoreIntentBasename",
  "restoreIntentSha256",
  "deactivatedMarkerBasename",
  "deactivatedMarkerSha256",
  "restoredHostBasename",
  "restoredHostByteCount",
  "restoredHostSha256",
  "quarantineBasename",
  "quarantineByteCount",
  "quarantineSha256",
  "restoredAt",
]);

function validateRestoredReceiptV2(
  value: unknown,
  expectedBinding: string,
): RestoredReceiptV2 {
  const record = artifactRecord(
    value,
    "restored-receipt",
    2,
    RESTORED_RECEIPT_V2_KEYS,
    expectedBinding,
  );
  const restoreId = uuid(record.restoreId);
  const restoredHostBasename = basenameField(record.restoredHostBasename);
  return Object.freeze({
    artifactType: "restored-receipt",
    schemaVersion: 2,
    operationId: uuid(record.operationId),
    pathBindingSha256: sha256Field(record.pathBindingSha256),
    restoreId,
    restoreIntentBasename: fixedBasename(
      record.restoreIntentBasename,
      MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    ),
    restoreIntentSha256: sha256Field(record.restoreIntentSha256),
    deactivatedMarkerBasename: fixedBasename(
      record.deactivatedMarkerBasename,
      maintenanceDeactivatedMarkerBasename(restoreId),
    ),
    deactivatedMarkerSha256: sha256Field(record.deactivatedMarkerSha256),
    restoredHostBasename,
    restoredHostByteCount: positiveInteger(record.restoredHostByteCount),
    restoredHostSha256: sha256Field(record.restoredHostSha256),
    quarantineBasename: fixedBasename(
      record.quarantineBasename,
      `${restoredHostBasename}.restore.${restoreId}.quarantine`,
    ),
    quarantineByteCount: positiveInteger(record.quarantineByteCount),
    quarantineSha256: sha256Field(record.quarantineSha256),
    restoredAt: timestamp(record.restoredAt),
  });
}

function validateRestoredReceiptByVersion(
  value: unknown,
  expectedBinding: string,
): RestoredReceiptV1 | RestoredReceiptV2 {
  if (!isRecord(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  if (value.schemaVersion === 1) {
    return validateRestoredReceiptV1(value, expectedBinding);
  }
  return validateRestoredReceiptV2(value, expectedBinding);
}

function artifactRecord(
  value: unknown,
  expectedType: MaintenanceArtifactType,
  expectedVersion: number,
  expectedKeys: ReadonlySet<string>,
  expectedBinding: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  if (value.artifactType !== expectedType) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  if (
    typeof value.schemaVersion === "number" &&
    Number.isSafeInteger(value.schemaVersion) &&
    value.schemaVersion > expectedVersion
  ) {
    throw new MaintenanceArtifactError("unsupported_version");
  }
  if (value.schemaVersion !== expectedVersion) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== expectedKeys.size ||
    keys.some((key) => !expectedKeys.has(key)) ||
    [...expectedKeys].some((key) => !Object.hasOwn(value, key))
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const binding = sha256Field(value.pathBindingSha256);
  if (!isLowercaseSha256(expectedBinding) || binding !== expectedBinding) {
    throw new MaintenanceArtifactError("path_binding_mismatch");
  }
  return value;
}

function uuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function timestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function basenameField(value: unknown): string {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value, "utf8") < 1 ||
    Buffer.byteLength(value, "utf8") > 255 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ||
    value === "." ||
    value === ".." ||
    value.endsWith(".") ||
    path.posix.basename(value) !== value ||
    path.win32.basename(value) !== value
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function deterministicRestoreBasenames(
  candidateValue: unknown,
  quarantineValue: unknown,
  restoreId: string,
): { candidate: string; quarantine: string } {
  const candidate = basenameField(candidateValue);
  const quarantine = basenameField(quarantineValue);
  const candidateSuffix = `.restore.${restoreId}.candidate`;
  if (!candidate.endsWith(candidateSuffix)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  const hostBasename = basenameField(
    candidate.slice(0, -candidateSuffix.length),
  );
  const expectedQuarantine =
    `${hostBasename}.restore.${restoreId}.quarantine`;
  if (quarantine !== expectedQuarantine) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return { candidate, quarantine };
}

function fixedBasename<T extends string>(value: unknown, expected: T): T {
  if (basenameField(value) !== expected) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return expected;
}

function sha256Field(value: unknown): string {
  if (typeof value !== "string" || !isLowercaseSha256(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function isLowercaseSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

function positiveInteger(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function sourceVersion(value: unknown): 1 | 2 | 3 {
  if (value !== 1 && value !== 2 && value !== 3) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

function assertTargetVersion(value: unknown): asserts value is 4 {
  if (value !== 4) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCanonicalArtifact(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) {
    throw new MaintenanceArtifactError("artifact_empty");
  }
  if (bytes.byteLength > MAINTENANCE_ARTIFACT_MAX_BYTES) {
    throw new MaintenanceArtifactError("artifact_too_large");
  }
  if (
    (bytes.byteLength >= 3 &&
      bytes[0] === 0xef &&
      bytes[1] === 0xbb &&
      bytes[2] === 0xbf) ||
    bytes.includes(0)
  ) {
    throw new MaintenanceArtifactError("invalid_encoding");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MaintenanceArtifactError("invalid_encoding");
  }
  let value: unknown;
  try {
    value = new DuplicateAwareJsonParser(text).parse();
  } catch (error) {
    if (error instanceof MaintenanceArtifactError) throw error;
    throw new MaintenanceArtifactError("invalid_json");
  }
  if (canonicalJson(value) !== text) {
    throw new MaintenanceArtifactError("noncanonical_json");
  }
  if (!isRecord(value)) {
    throw new MaintenanceArtifactError("invalid_schema");
  }
  return value;
}

class DuplicateAwareJsonParser {
  private index = 0;

  constructor(private readonly text: string) {}

  parse(): unknown {
    this.whitespace();
    const value = this.value();
    this.whitespace();
    if (this.index !== this.text.length) this.invalid();
    return value;
  }

  private value(): unknown {
    this.whitespace();
    const character = this.text[this.index];
    if (character === "{") return this.object();
    if (character === "[") return this.array();
    if (character === '"') return this.string();
    if (character === "t") return this.literal("true", true);
    if (character === "f") return this.literal("false", false);
    if (character === "n") return this.literal("null", null);
    return this.number();
  }

  private object(): Record<string, unknown> {
    this.index += 1;
    const result = Object.create(null) as Record<string, unknown>;
    const keys = new Set<string>();
    this.whitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.whitespace();
      if (this.text[this.index] !== '"') this.invalid();
      const key = this.string();
      if (keys.has(key)) {
        throw new MaintenanceArtifactError("duplicate_key");
      }
      keys.add(key);
      this.whitespace();
      if (this.text[this.index] !== ":") this.invalid();
      this.index += 1;
      const value = this.value();
      Object.defineProperty(result, key, {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      });
      this.whitespace();
      const separator = this.text[this.index];
      if (separator === "}") {
        this.index += 1;
        return result;
      }
      if (separator !== ",") this.invalid();
      this.index += 1;
    }
  }

  private array(): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    this.whitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return result;
    }
    for (;;) {
      result.push(this.value());
      this.whitespace();
      const separator = this.text[this.index];
      if (separator === "]") {
        this.index += 1;
        return result;
      }
      if (separator !== ",") this.invalid();
      this.index += 1;
    }
  }

  private string(): string {
    const start = this.index;
    this.index += 1;
    let escaped = false;
    while (this.index < this.text.length) {
      const code = this.text.charCodeAt(this.index);
      const character = this.text[this.index];
      if (!escaped && character === '"') {
        this.index += 1;
        try {
          return JSON.parse(this.text.slice(start, this.index)) as string;
        } catch {
          this.invalid();
        }
      }
      if (!escaped && code < 0x20) this.invalid();
      if (!escaped && character === "\\") {
        escaped = true;
      } else {
        escaped = false;
      }
      this.index += 1;
    }
    this.invalid();
  }

  private number(): number {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(
      this.text.slice(this.index),
    );
    if (!match) this.invalid();
    this.index += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.invalid();
    return value;
  }

  private literal<T>(source: string, value: T): T {
    if (this.text.slice(this.index, this.index + source.length) !== source) {
      this.invalid();
    }
    this.index += source.length;
    return value;
  }

  private whitespace(): void {
    while (/\s/.test(this.text[this.index] ?? "")) this.index += 1;
  }

  private invalid(): never {
    throw new MaintenanceArtifactError("invalid_json");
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

function readStableSingleLinkFile(filePath: string): Buffer {
  let descriptor: number;
  let canonicalPath: string;
  try {
    canonicalPath = realpathSync(filePath);
    descriptor = openSync(filePath, constants.O_RDONLY);
  } catch {
    throw new MaintenanceArtifactError("source_unavailable");
  }
  let bytes: Buffer | undefined;
  try {
    const before = stableFileState(fstatSync(descriptor, { bigint: true }));
    if (
      !fstatSync(descriptor, { bigint: true }).isFile() ||
      before.nlink !== 1n ||
      before.size < 1n
    ) {
      throw new MaintenanceArtifactError(
        before.size < 1n ? "artifact_empty" : "source_unavailable",
      );
    }
    if (before.size > BigInt(MAINTENANCE_ARTIFACT_MAX_BYTES)) {
      throw new MaintenanceArtifactError("artifact_too_large");
    }
    const expectedSize = Number(before.size);
    bytes = Buffer.allocUnsafe(expectedSize);
    let byteCount = 0;
    while (byteCount < expectedSize) {
      const count = readSync(
        descriptor,
        bytes,
        byteCount,
        expectedSize - byteCount,
        byteCount,
      );
      if (count === 0) break;
      byteCount += count;
    }
    let pathState: StableFileState;
    let canonicalAfter: string;
    try {
      pathState = stableFileState(statSync(filePath, { bigint: true }));
      canonicalAfter = realpathSync(filePath);
    } catch {
      throw new MaintenanceArtifactError("source_changed");
    }
    const after = stableFileState(fstatSync(descriptor, { bigint: true }));
    if (
      byteCount !== expectedSize ||
      canonicalAfter !== canonicalPath ||
      !sameFileState(before, after) ||
      !sameFileState(after, pathState) ||
      after.nlink !== 1n
    ) {
      throw new MaintenanceArtifactError("source_changed");
    }
    const owned = bytes;
    bytes = undefined;
    return owned;
  } catch (error) {
    if (error instanceof MaintenanceArtifactError) throw error;
    throw new MaintenanceArtifactError("source_unavailable");
  } finally {
    bytes?.fill(0);
    try {
      closeSync(descriptor);
    } catch {
      // A read failure has already failed closed; no path mutation follows.
    }
  }
}

function writeExclusiveDurableTemporaryFile(
  temporaryPath: string,
  bytes: Buffer,
): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      0o600,
    );
    try {
      fchmodSync(descriptor, 0o600);
    } catch {
      // Windows and some filesystems cannot express POSIX 0600 semantics.
    }
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(
        descriptor,
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      if (written < 1) throw new MaintenanceArtifactError("write_failed");
      offset += written;
    }
    fsyncSync(descriptor);
    const descriptorState = stableFileState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableFileState(
      statSync(temporaryPath, { bigint: true }),
    );
    if (
      !fstatSync(descriptor, { bigint: true }).isFile() ||
      descriptorState.nlink !== 1n ||
      descriptorState.size !== BigInt(bytes.byteLength) ||
      !sameFileState(descriptorState, pathState)
    ) {
      throw new MaintenanceArtifactError("write_failed");
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function syncDirectory(directoryPath: string): void {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(directoryPath, constants.O_RDONLY);
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function removeTemporaryIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
}

function stableFileState(state: StableFileState): StableFileState {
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

function fixedBasenameForKind(
  kind: MaintenanceArtifactReadKind,
): string | undefined {
  switch (kind) {
    case "upgrade-receipt":
      return MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt;
    case "backup-identity":
      return MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity;
    case "activation-marker":
      return MAINTENANCE_ARTIFACT_BASENAMES.activationMarker;
    case "restore-intent":
      return MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent;
    case "deactivated-marker":
      return undefined;
    case "restored-receipt":
      return MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt;
  }
}

function basenameForArtifact(artifact: MaintenanceArtifactDocument): string {
  if (artifact.artifactType === "deactivated-marker") {
    return maintenanceDeactivatedMarkerBasename(artifact.restoreId);
  }
  const basename = fixedBasenameForKind(artifact.artifactType);
  if (!basename) throw new MaintenanceArtifactError("invalid_schema");
  return basename;
}

function lowercaseSha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isAlreadyExistsError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EEXIST"
  );
}

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

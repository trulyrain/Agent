import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  inspectAgentHostDatabaseImage,
} from "../database";
import { inspectAriStoreForV4Migration } from "./ari-store-preflight";
import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  MAINTENANCE_ARTIFACT_MAX_BYTES,
  MaintenanceArtifactError,
  maintenanceArtifactPathBindingHash,
  parseDeactivatedMarkerV1,
  parseActivationMarkerV1,
  parseBackupIdentityV2,
  parseRestoreIntent,
  parseRestoredReceipt,
  parseUpgradeReceiptV2,
  restoreIdFromMaintenanceDeactivatedMarkerBasename,
  type MaintenanceArtifactDocument,
  type MaintenanceArtifactKind,
} from "./maintenance-artifacts";
import {
  inspectHostDatabaseForV4Migration,
  type HostDatabaseMigrationManifestEntry,
} from "./host-database-preflight";

export type MaintenanceInspectStatus =
  | "upgrade_required"
  | "recovery_required"
  | "migrated_inactive"
  | "active"
  | "restore_in_progress"
  | "restored";

export type MaintenanceInspectCode =
  | "upgrade_ready"
  | "legacy_receipt_present"
  | "source_not_quiescent"
  | "pending_runtime_chat"
  | "artifact_unknown"
  | "artifact_set_invalid"
  | "artifact_invalid"
  | "identity_mismatch"
  | "migration_inactive"
  | "migration_active"
  | "restore_pending"
  | "restore_complete";

export interface MaintenanceInspectProjection {
  schemaVersion: 1;
  status: MaintenanceInspectStatus;
  code: MaintenanceInspectCode;
}

export type MaintenanceInspectErrorCode =
  | "inspect_invalid_input"
  | "inspect_source_unavailable"
  | "inspect_source_invalid";

const SAFE_ERRORS: Record<MaintenanceInspectErrorCode, string> = {
  inspect_invalid_input: "Maintenance inspection input is invalid.",
  inspect_source_unavailable: "Maintenance inspection sources are unavailable.",
  inspect_source_invalid: "Maintenance inspection sources are invalid.",
};

export class MaintenanceInspectError extends Error {
  constructor(readonly code: MaintenanceInspectErrorCode) {
    super(SAFE_ERRORS[code]);
    this.name = "MaintenanceInspectError";
  }
}

export interface MaintenanceInspectInput {
  ariDataDirectory?: string;
  ariStorePath?: string;
  hostDatabasePath?: string;
  environment?: NodeJS.ProcessEnv;
}

interface ResolvedInspectPaths {
  ariStorePath: string;
  hostDatabasePath: string;
}

interface StableArtifact {
  artifact: MaintenanceArtifactDocument;
  basename: string;
  sha256: string;
}

type InspectableArtifactKind =
  | MaintenanceArtifactKind
  | "deactivated-marker";

const ARTIFACT_KIND_BY_BASENAME = new Map<string, MaintenanceArtifactKind>([
  [MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt, "upgrade-receipt"],
  [MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity, "backup-identity"],
  [MAINTENANCE_ARTIFACT_BASENAMES.activationMarker, "activation-marker"],
  [MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent, "restore-intent"],
  [MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt, "restored-receipt"],
]);

const SOURCE_MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  3,
) as readonly HostDatabaseMigrationManifestEntry[];

export async function inspectMaintenanceState(
  input: MaintenanceInspectInput = {},
): Promise<MaintenanceInspectProjection> {
  const paths = resolveInspectPaths(input);
  const hostDirectory = path.dirname(paths.hostDatabasePath);
  const hostEntries = await readDirectorySafely(hostDirectory);
  const ariDirectory = path.dirname(paths.ariStorePath);
  const ariEntries =
    ariDirectory === hostDirectory
      ? hostEntries
      : await readDirectorySafely(ariDirectory);

  if (
    hasSourceFence(hostEntries, path.basename(paths.hostDatabasePath)) ||
    hasSourceFence(ariEntries, path.basename(paths.ariStorePath))
  ) {
    return projection("recovery_required", "source_not_quiescent");
  }
  if (
    hostEntries.has(`${path.basename(paths.hostDatabasePath)}-wal`) ||
    hostEntries.has(`${path.basename(paths.hostDatabasePath)}-shm`) ||
    hostEntries.has(`${path.basename(paths.hostDatabasePath)}-journal`)
  ) {
    return projection("recovery_required", "source_not_quiescent");
  }
  if (
    hostEntries.has(
      `${path.basename(paths.hostDatabasePath)}.v4-upgrade-receipt.json`,
    )
  ) {
    return projection("recovery_required", "legacy_receipt_present");
  }
  let deactivatedMarkerBasename: string | undefined;
  for (const [name, entry] of hostEntries) {
    if (
      !name.startsWith("ari-schema-upgrade.") ||
      ARTIFACT_KIND_BY_BASENAME.has(name)
    ) {
      continue;
    }
    if (
      restoreIdFromMaintenanceDeactivatedMarkerBasename(name) === undefined ||
      deactivatedMarkerBasename !== undefined
    ) {
      return projection("recovery_required", "artifact_unknown");
    }
    if (entry !== "file") {
      return projection("recovery_required", "artifact_invalid");
    }
    deactivatedMarkerBasename = name;
  }

  const presentKinds = new Set<InspectableArtifactKind>();
  for (const [basename, kind] of ARTIFACT_KIND_BY_BASENAME) {
    const entry = hostEntries.get(basename);
    if (!entry) continue;
    if (entry !== "file") {
      return projection("recovery_required", "artifact_invalid");
    }
    presentKinds.add(kind);
  }
  if (deactivatedMarkerBasename) {
    presentKinds.add("deactivated-marker");
  }

  const ari = await inspectAri(paths.ariStorePath);
  if (ari.pendingRuntimeChatCount !== 0) {
    return projection("recovery_required", "pending_runtime_chat");
  }
  const host = await inspectHost(paths.hostDatabasePath);
  if (![1, 2, 3, 4].includes(host.schemaVersion)) {
    throw new MaintenanceInspectError("inspect_source_invalid");
  }
  if (host.schemaVersion <= 3) {
    const source = await inspectLegacyHost(paths.hostDatabasePath);
    if (
      source.sourceSchemaVersion !== host.schemaVersion ||
      !sameIdentity(source.identity, host.identity)
    ) {
      return projection("recovery_required", "identity_mismatch");
    }
    if (presentKinds.size === 0) {
      return projection("upgrade_required", "upgrade_ready");
    }
  }

  const combination = artifactCombination(presentKinds);
  const expectedStatus = expectedStatusForCombination(
    host.schemaVersion,
    combination,
  );
  if (!expectedStatus) {
    return projection("recovery_required", "artifact_set_invalid");
  }

  let artifacts: Map<InspectableArtifactKind, StableArtifact>;
  try {
    artifacts = await readArtifacts(
      hostDirectory,
      presentKinds,
      deactivatedMarkerBasename,
    );
  } catch (error) {
    if (error instanceof MaintenanceArtifactError) {
      return projection("recovery_required", "artifact_invalid");
    }
    throw new MaintenanceInspectError("inspect_source_unavailable");
  }
  const identitiesMatch = await validateArtifactGraph({
    artifacts,
    ariIdentity: ari.identity,
    hostIdentity: host.identity,
    hostSchemaVersion: host.schemaVersion,
    ariStoreBasename: path.basename(paths.ariStorePath),
    hostDatabaseBasename: path.basename(paths.hostDatabasePath),
    hostDirectory,
  });
  if (!identitiesMatch) {
    return projection("recovery_required", "identity_mismatch");
  }

  switch (expectedStatus) {
    case "migrated_inactive":
      return projection(expectedStatus, "migration_inactive");
    case "active":
      return projection(expectedStatus, "migration_active");
    case "restore_in_progress":
      return projection(expectedStatus, "restore_pending");
    case "restored":
      return projection(expectedStatus, "restore_complete");
  }
}

function resolveInspectPaths(input: MaintenanceInspectInput): ResolvedInspectPaths {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new MaintenanceInspectError("inspect_invalid_input");
  }
  const environment = input.environment ?? process.env;
  const dataDirectory = nonemptyPath(
    input.ariDataDirectory ?? environment.ARI_DATA_DIR,
  );
  const ariStorePath = nonemptyPath(input.ariStorePath) ??
    (dataDirectory ? path.join(dataDirectory, "ari.json") : undefined);
  const hostDatabasePath = nonemptyPath(
    input.hostDatabasePath ?? environment.ARI_AGENT_HOST_DB,
  );
  if (!ariStorePath || !hostDatabasePath) {
    throw new MaintenanceInspectError("inspect_invalid_input");
  }
  return {
    ariStorePath: path.resolve(ariStorePath),
    hostDatabasePath: path.resolve(hostDatabasePath),
  };
}

function nonemptyPath(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\0")
  ) {
    throw new MaintenanceInspectError("inspect_invalid_input");
  }
  return value.trim();
}

type DirectoryEntryKind = "file" | "directory" | "link" | "other";

async function readDirectorySafely(
  directoryPath: string,
): Promise<Map<string, DirectoryEntryKind>> {
  try {
    const entries = await readdir(directoryPath, { withFileTypes: true });
    return new Map(
      entries.map((entry) => [
        entry.name,
        entry.isFile()
          ? "file"
          : entry.isDirectory()
            ? "directory"
            : entry.isSymbolicLink()
              ? "link"
              : "other",
      ]),
    );
  } catch {
    throw new MaintenanceInspectError("inspect_source_unavailable");
  }
}

function hasSourceFence(
  entries: ReadonlyMap<string, DirectoryEntryKind>,
  sourceBasename: string,
): boolean {
  if (entries.has(`${sourceBasename}.offline-maintenance.lock`)) return true;
  const onlinePrefix = `${sourceBasename}.online-writer.`;
  return [...entries.keys()].some(
    (name) => name.startsWith(onlinePrefix) && name.endsWith(".lock"),
  );
}

async function inspectAri(filePath: string) {
  try {
    return await inspectAriStoreForV4Migration(filePath);
  } catch (error) {
    const code = errorCode(error);
    throw new MaintenanceInspectError(
      code === "source_unavailable"
        ? "inspect_source_unavailable"
        : "inspect_source_invalid",
    );
  }
}

async function inspectHost(filePath: string) {
  try {
    const source = await stat(filePath);
    if (!source.isFile() || source.nlink !== 1 || source.size < 1) {
      throw new MaintenanceInspectError("inspect_source_invalid");
    }
    return inspectAgentHostDatabaseImage(filePath);
  } catch (error) {
    if (error instanceof MaintenanceInspectError) throw error;
    if (["ENOENT", "EACCES", "EPERM"].includes(errorCode(error) ?? "")) {
      throw new MaintenanceInspectError("inspect_source_unavailable");
    }
    throw new MaintenanceInspectError("inspect_source_invalid");
  }
}

async function inspectLegacyHost(filePath: string) {
  try {
    return await inspectHostDatabaseForV4Migration({
      databasePath: filePath,
      migrationManifest: SOURCE_MANIFEST,
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === "source_unavailable") {
      throw new MaintenanceInspectError("inspect_source_unavailable");
    }
    if (
      code === "active_sidecar" ||
      code === "active_scheduler_lease" ||
      code === "live_host_heartbeat"
    ) {
      throw new MaintenanceInspectError("inspect_source_invalid");
    }
    throw new MaintenanceInspectError("inspect_source_invalid");
  }
}

function artifactCombination(kinds: ReadonlySet<InspectableArtifactKind>): string {
  return [...kinds].sort().join(",");
}

function expectedStatusForCombination(
  hostVersion: number,
  combination: string,
): Exclude<MaintenanceInspectStatus, "upgrade_required" | "recovery_required"> | undefined {
  if (hostVersion === 4) {
    if (combination === "backup-identity,upgrade-receipt") {
      return "migrated_inactive";
    }
    if (combination === "activation-marker,backup-identity,upgrade-receipt") {
      return "active";
    }
    if (
      combination ===
      "activation-marker,backup-identity,restore-intent,upgrade-receipt"
    ) {
      return "restore_in_progress";
    }
    if (
      combination ===
      "activation-marker,backup-identity,deactivated-marker,restore-intent,upgrade-receipt"
    ) {
      return "restore_in_progress";
    }
  }
  if (
    hostVersion >= 1 &&
    hostVersion <= 3 &&
    combination ===
      "activation-marker,backup-identity,deactivated-marker,restore-intent,restored-receipt,upgrade-receipt"
  ) {
    return "restored";
  }
  return undefined;
}

async function readArtifacts(
  directoryPath: string,
  kinds: ReadonlySet<InspectableArtifactKind>,
  deactivatedMarkerBasename: string | undefined,
): Promise<Map<InspectableArtifactKind, StableArtifact>> {
  const binding = maintenanceArtifactPathBindingHash(directoryPath);
  const result = new Map<InspectableArtifactKind, StableArtifact>();
  for (const kind of kinds) {
    const basename = basenameForKind(kind, deactivatedMarkerBasename);
    const bytes = await readStableArtifact(
      path.join(directoryPath, basename),
    );
    try {
      const artifact = parseArtifact(kind, bytes, binding);
      result.set(kind, {
        artifact,
        basename,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    } finally {
      bytes.fill(0);
    }
  }
  return result;
}

async function readStableArtifact(filePath: string): Promise<Buffer> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(filePath);
  } catch {
    throw new MaintenanceArtifactError("source_unavailable");
  }
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch {
    throw new MaintenanceArtifactError("source_unavailable");
  }
  let bytes: Buffer | undefined;
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size < 1n ||
      before.size > BigInt(MAINTENANCE_ARTIFACT_MAX_BYTES)
    ) {
      throw new MaintenanceArtifactError("source_unavailable");
    }
    bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.byteLength) {
      const read = await handle.read(
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    const [after, pathState, canonicalAfter] = await Promise.all([
      handle.stat({ bigint: true }),
      stat(filePath, { bigint: true }),
      realpath(filePath),
    ]);
    if (
      offset !== bytes.byteLength ||
      canonicalAfter !== canonicalPath ||
      !sameFileState(before, after) ||
      !sameFileState(after, pathState)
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
    await handle.close().catch(() => undefined);
  }
}

function parseArtifact(
  kind: InspectableArtifactKind,
  bytes: Uint8Array,
  binding: string,
): MaintenanceArtifactDocument {
  switch (kind) {
    case "upgrade-receipt":
      return parseUpgradeReceiptV2(bytes, binding);
    case "backup-identity":
      return parseBackupIdentityV2(bytes, binding);
    case "activation-marker":
      return parseActivationMarkerV1(bytes, binding);
    case "restore-intent":
      return parseRestoreIntent(bytes, binding);
    case "deactivated-marker":
      return parseDeactivatedMarkerV1(bytes, binding);
    case "restored-receipt":
      return parseRestoredReceipt(bytes, binding);
  }
}

async function validateArtifactGraph(input: {
  artifacts: ReadonlyMap<InspectableArtifactKind, StableArtifact>;
  ariIdentity: { byteCount: number; sha256: string };
  hostIdentity: { byteCount: number; sha256: string };
  hostSchemaVersion: number;
  ariStoreBasename: string;
  hostDatabaseBasename: string;
  hostDirectory: string;
}): Promise<boolean> {
  const receipt = input.artifacts.get("upgrade-receipt")?.artifact;
  const backup = input.artifacts.get("backup-identity")?.artifact;
  if (
    !receipt ||
    receipt.artifactType !== "upgrade-receipt" ||
    !backup ||
    backup.artifactType !== "backup-identity"
  ) {
    return false;
  }
  const operationId = receipt.operationId;
  if (
    [...input.artifacts.values()].some(
      ({ artifact }) => artifact.operationId !== operationId,
    ) ||
    receipt.ariStoreBasename !== input.ariStoreBasename ||
    receipt.hostDatabaseBasename !== input.hostDatabaseBasename ||
    receipt.backupBasename !== backup.backupBasename ||
    backup.sourceBasename !== input.hostDatabaseBasename ||
    receipt.sourceSchemaVersion !== backup.sourceSchemaVersion ||
    receipt.sourceAriSha256 !== input.ariIdentity.sha256 ||
    receipt.sourceHostSha256 !== backup.sourceSha256
  ) {
    return false;
  }
  let backupInspection;
  try {
    backupInspection = await inspectHostDatabaseForV4Migration({
      databasePath: path.join(input.hostDirectory, backup.backupBasename),
      migrationManifest: SOURCE_MANIFEST,
    });
  } catch {
    return false;
  }
  if (
    backupInspection.sourceSchemaVersion !== backup.sourceSchemaVersion ||
    backupInspection.identity.byteCount !== backup.backupByteCount ||
    backupInspection.identity.sha256 !== backup.backupSha256 ||
    backup.sourceByteCount !== backup.backupByteCount ||
    backup.sourceSha256 !== backup.backupSha256
  ) {
    return false;
  }

  const activation = input.artifacts.get("activation-marker");
  if (activation) {
    if (
      activation.artifact.artifactType !== "activation-marker" ||
      activation.artifact.upgradeReceiptSha256 !==
        input.artifacts.get("upgrade-receipt")?.sha256
    ) {
      return false;
    }
  }
  const intent = input.artifacts.get("restore-intent");
  if (intent) {
    if (
      intent.artifact.artifactType !== "restore-intent" ||
      intent.artifact.schemaVersion !== 2 ||
      intent.artifact.upgradeReceiptSha256 !==
        input.artifacts.get("upgrade-receipt")?.sha256 ||
      intent.artifact.backupIdentitySha256 !==
        input.artifacts.get("backup-identity")?.sha256 ||
      !activation ||
      activation.artifact.artifactType !== "activation-marker" ||
      intent.artifact.activationMarkerSha256 !== activation.sha256 ||
      intent.artifact.deactivatedMarkerBasename !==
        `ari-schema-upgrade.deactivated.${intent.artifact.restoreId}.v1.json` ||
      intent.artifact.candidateBasename !==
        `${input.hostDatabaseBasename}.restore.${intent.artifact.restoreId}.candidate` ||
      intent.artifact.quarantineBasename !==
        `${input.hostDatabaseBasename}.restore.${intent.artifact.restoreId}.quarantine` ||
      intent.artifact.preRestoreHostSha256 !== receipt.migratedHostSha256 ||
      (input.hostSchemaVersion === 4 &&
        (intent.artifact.preRestoreHostByteCount !== input.hostIdentity.byteCount ||
          intent.artifact.preRestoreHostSha256 !== input.hostIdentity.sha256)) ||
      intent.artifact.backupCandidateByteCount !== backup.backupByteCount ||
      intent.artifact.backupCandidateSha256 !== backup.backupSha256
    ) {
      return false;
    }
  }
  const deactivated = input.artifacts.get("deactivated-marker");
  if (deactivated) {
    if (
      deactivated.artifact.artifactType !== "deactivated-marker" ||
      !intent ||
      intent.artifact.artifactType !== "restore-intent" ||
      intent.artifact.schemaVersion !== 2 ||
      deactivated.artifact.restoreId !== intent.artifact.restoreId ||
      deactivated.basename !== intent.artifact.deactivatedMarkerBasename ||
      deactivated.artifact.deactivatedMarkerBasename !== deactivated.basename ||
      deactivated.artifact.restoreIntentSha256 !== intent.sha256 ||
      deactivated.artifact.upgradeReceiptSha256 !==
        input.artifacts.get("upgrade-receipt")?.sha256 ||
      !activation ||
      activation.artifact.artifactType !== "activation-marker" ||
      deactivated.artifact.activationMarkerSha256 !== activation.sha256
    ) {
      return false;
    }
  }
  const restored = input.artifacts.get("restored-receipt");
  if (restored) {
    if (
      restored.artifact.artifactType !== "restored-receipt" ||
      restored.artifact.schemaVersion !== 2 ||
      !intent ||
      intent.artifact.artifactType !== "restore-intent" ||
      intent.artifact.schemaVersion !== 2 ||
      !deactivated ||
      deactivated.artifact.artifactType !== "deactivated-marker" ||
      restored.artifact.restoreId !== intent.artifact.restoreId ||
      restored.artifact.restoreIntentSha256 !== intent.sha256 ||
      restored.artifact.deactivatedMarkerBasename !== deactivated.basename ||
      restored.artifact.deactivatedMarkerSha256 !== deactivated.sha256 ||
      restored.artifact.restoredHostBasename !== input.hostDatabaseBasename
    ) {
      return false;
    }
  }

  if (input.hostSchemaVersion === 4) {
    return receipt.migratedHostSha256 === input.hostIdentity.sha256;
  }
  return (
    restored?.artifact.artifactType === "restored-receipt" &&
    restored.artifact.schemaVersion === 2 &&
    restored.artifact.restoredHostSha256 === input.hostIdentity.sha256 &&
    restored.artifact.restoredHostByteCount === input.hostIdentity.byteCount &&
    intent?.artifact.artifactType === "restore-intent" &&
    intent.artifact.schemaVersion === 2 &&
    restored.artifact.quarantineBasename === intent.artifact.quarantineBasename &&
    restored.artifact.quarantineByteCount === intent.artifact.preRestoreHostByteCount &&
    restored.artifact.quarantineSha256 === intent.artifact.preRestoreHostSha256 &&
    receipt.sourceHostSha256 === input.hostIdentity.sha256
  );
}

function basenameForKind(
  kind: InspectableArtifactKind,
  deactivatedMarkerBasename: string | undefined,
): string {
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
      if (!deactivatedMarkerBasename) {
        throw new MaintenanceArtifactError("invalid_schema");
      }
      return deactivatedMarkerBasename;
    case "restored-receipt":
      return MAINTENANCE_ARTIFACT_BASENAMES.restoredReceipt;
  }
}

function projection(
  status: MaintenanceInspectStatus,
  code: MaintenanceInspectCode,
): MaintenanceInspectProjection {
  return Object.freeze({ schemaVersion: 1, status, code });
}

function sameIdentity(
  left: { byteCount: number; sha256: string },
  right: { byteCount: number; sha256: string },
): boolean {
  return left.byteCount === right.byteCount && left.sha256 === right.sha256;
}

function sameFileState(
  left: {
    dev: bigint;
    ino: bigint;
    nlink: bigint;
    mode: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  },
  right: {
    dev: bigint;
    ino: bigint;
    nlink: bigint;
    mode: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  },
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

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? String((error as Error & { code?: unknown }).code)
    : undefined;
}

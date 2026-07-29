import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

import {
  MAINTENANCE_ARTIFACT_BASENAMES,
  MaintenanceArtifactError,
  maintenanceDeactivatedMarkerBasename,
  readMaintenanceArtifactFile,
  serializeMaintenanceArtifact,
  writeMaintenanceArtifactExclusive,
  type ActivationMarkerV1,
  type BackupIdentityV2,
  type DeactivatedMarkerV1,
  type MaintenanceArtifactDocument,
  type MaintenanceArtifactPublishFileSystem,
  type RestoreIntentV2,
  type UpgradeReceiptV2,
} from "./maintenance-artifacts";
import { inspectMaintenanceState } from "./maintenance-inspect";

export type MaintenanceRestoreErrorCode =
  | "restore_invalid_input"
  | "restore_capability_unavailable"
  | "restore_invalid_state"
  | "restore_recovery_required"
  | "restore_artifact_invalid"
  | "restore_publish_failed"
  | "restore_interrupted";

const SAFE_ERRORS: Record<MaintenanceRestoreErrorCode, string> = {
  restore_invalid_input: "Maintenance restore input is invalid.",
  restore_capability_unavailable:
    "Durable restore intent publication is unavailable.",
  restore_invalid_state: "Maintenance restore is not valid in this state.",
  restore_recovery_required: "Maintenance restore requires manual recovery.",
  restore_artifact_invalid: "Maintenance restore artifacts are invalid.",
  restore_publish_failed: "Maintenance restore intent publication failed.",
  restore_interrupted: "Maintenance restore stopped at an injected stage.",
};

export class MaintenanceRestoreError extends Error {
  constructor(readonly code: MaintenanceRestoreErrorCode) {
    super(SAFE_ERRORS[code]);
    this.name = "MaintenanceRestoreError";
  }
}

export type MaintenanceRestoreFailureStage =
  | "before-intent"
  | "after-intent"
  | "before-deactivation-marker";

export interface MaintenanceRestoreInput {
  ariStorePath: string;
  hostDatabasePath: string;
  fileSystem?: MaintenanceArtifactPublishFileSystem;
  randomUuid?: () => string;
  now?: () => Date;
  testFailureStage?: MaintenanceRestoreFailureStage;
}

export interface MaintenanceRestorePlan {
  schemaVersion: 1;
  status: "restore_in_progress";
  code: "restore_plan_recorded";
  upgradeId: string;
  restoreId: string;
  pathBindingSha256: string;
  upgradeReceiptSha256: string;
  backupIdentitySha256: string;
  activationMarkerSha256: string;
  candidateBasename: string;
  quarantineBasename: string;
  deactivatedMarkerBasename: string;
  preRestoreHostByteCount: number;
  preRestoreHostSha256: string;
  backupCandidateByteCount: number;
  backupCandidateSha256: string;
}

export type MaintenanceDeactivationFailureStage =
  | "before-marker"
  | "after-marker";

export interface MaintenanceDeactivationInput
  extends Omit<MaintenanceRestoreInput, "testFailureStage"> {
  testFailureStage?: MaintenanceDeactivationFailureStage;
}

export interface MaintenanceDeactivationRecord {
  schemaVersion: 1;
  status: "restore_in_progress";
  code: "restore_deactivation_recorded";
  upgradeId: string;
  restoreId: string;
  deactivatedMarkerBasename: string;
  deactivatedMarkerSha256: string;
}

interface ActiveGraph {
  receipt: UpgradeReceiptV2;
  backup: BackupIdentityV2;
  activation: ActivationMarkerV1;
  upgradeReceiptSha256: string;
  backupIdentitySha256: string;
  activationMarkerSha256: string;
  hostIdentity: { byteCount: number; sha256: string };
}

export async function planMaintenanceRestore(
  input: MaintenanceRestoreInput,
): Promise<MaintenanceRestorePlan> {
  const normalized = normalizeInput(input);
  const inspection = await inspectState(normalized);
  if (inspection.status === "recovery_required") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  if (
    inspection.status !== "active" &&
    inspection.status !== "restore_in_progress"
  ) {
    throw new MaintenanceRestoreError("restore_invalid_state");
  }
  const graph = readActiveGraph(
    normalized.hostDatabasePath,
    inspection.status === "restore_in_progress",
  );
  if (inspection.status === "restore_in_progress") {
    const existingIntent = readIntent(
      path.dirname(normalized.hostDatabasePath),
    );
    assertIntentMatchesGraph(existingIntent, graph);
    const existingPlan = createPlan(
      normalized.hostDatabasePath,
      graph,
      existingIntent.restoreId,
    );
    assertFutureImagePathsUnused(
      path.dirname(normalized.hostDatabasePath),
      existingPlan,
    );
    return existingPlan;
  }

  assertPublishCapability(normalized.fileSystem);
  const restoreId = normalized.randomUuid();
  if (!isUuid(restoreId)) {
    throw new MaintenanceRestoreError("restore_capability_unavailable");
  }
  const plan = createPlan(normalized.hostDatabasePath, graph, restoreId);
  assertPlanPathsUnused(path.dirname(normalized.hostDatabasePath), plan);
  failAt(normalized.testFailureStage, "before-intent");

  const intent: RestoreIntentV2 = {
    artifactType: "restore-intent",
    schemaVersion: 2,
    operationId: graph.receipt.operationId,
    pathBindingSha256: graph.receipt.pathBindingSha256,
    restoreId,
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: graph.upgradeReceiptSha256,
    backupIdentityBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity,
    backupIdentitySha256: graph.backupIdentitySha256,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    activationMarkerSha256: graph.activationMarkerSha256,
    deactivatedMarkerBasename: plan.deactivatedMarkerBasename,
    candidateBasename: plan.candidateBasename,
    quarantineBasename: plan.quarantineBasename,
    preRestoreHostByteCount: plan.preRestoreHostByteCount,
    preRestoreHostSha256: plan.preRestoreHostSha256,
    backupCandidateByteCount: plan.backupCandidateByteCount,
    backupCandidateSha256: plan.backupCandidateSha256,
    requestedAt: normalized.now().toISOString(),
  };
  try {
    writeMaintenanceArtifactExclusive(
      path.join(
        path.dirname(normalized.hostDatabasePath),
        MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
      ),
      intent,
      { fileSystem: normalized.fileSystem },
    );
  } catch (error) {
    if (
      error instanceof MaintenanceArtifactError &&
      error.code === "destination_exists"
    ) {
      // A racing identical planner is resolved by the strict idempotent read.
      return readExistingPlanAfterRace(normalized, graph);
    }
    throw new MaintenanceRestoreError("restore_publish_failed");
  }
  failAt(normalized.testFailureStage, "after-intent");
  const afterIntent = await inspectState(normalized);
  if (afterIntent.status !== "restore_in_progress") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  failAt(normalized.testFailureStage, "before-deactivation-marker");
  // This subphase deliberately stops here. No candidate, quarantine, source
  // rename, activation removal, or deactivation marker is performed.
  return plan;
}

export async function recordMaintenanceDeactivation(
  input: MaintenanceDeactivationInput,
): Promise<MaintenanceDeactivationRecord> {
  const normalized = normalizeDeactivationInput(input);
  const inspection = await inspectState(normalized);
  if (inspection.status === "recovery_required") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  if (inspection.status !== "restore_in_progress") {
    throw new MaintenanceRestoreError("restore_invalid_state");
  }
  const directory = path.dirname(normalized.hostDatabasePath);
  const graph = readActiveGraph(normalized.hostDatabasePath, true);
  const intent = readIntent(directory);
  assertIntentMatchesGraph(intent, graph);
  const plan = createPlan(
    normalized.hostDatabasePath,
    graph,
    intent.restoreId,
  );
  assertFutureImagePathsUnused(directory, plan);
  const markerPath = path.join(directory, intent.deactivatedMarkerBasename);
  if (lexicalPathExists(markerPath)) {
    return readExistingDeactivation(directory, graph, intent);
  }

  assertPublishCapability(normalized.fileSystem);
  failDeactivationAt(normalized.testFailureStage, "before-marker");
  const marker: DeactivatedMarkerV1 = {
    artifactType: "deactivated-marker",
    schemaVersion: 1,
    operationId: graph.receipt.operationId,
    pathBindingSha256: graph.receipt.pathBindingSha256,
    restoreId: intent.restoreId,
    deactivatedMarkerBasename: intent.deactivatedMarkerBasename,
    restoreIntentBasename: MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
    restoreIntentSha256: artifactHash(intent),
    upgradeReceiptBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt,
    upgradeReceiptSha256: graph.upgradeReceiptSha256,
    activationMarkerBasename:
      MAINTENANCE_ARTIFACT_BASENAMES.activationMarker,
    activationMarkerSha256: graph.activationMarkerSha256,
    deactivatedAt: normalized.now().toISOString(),
  };
  try {
    writeMaintenanceArtifactExclusive(markerPath, marker, {
      fileSystem: normalized.fileSystem,
    });
  } catch (error) {
    if (
      error instanceof MaintenanceArtifactError &&
      error.code === "destination_exists"
    ) {
      return readExistingDeactivationAfterRace(normalized, graph, intent);
    }
    throw new MaintenanceRestoreError("restore_publish_failed");
  }
  failDeactivationAt(normalized.testFailureStage, "after-marker");
  const afterMarker = await inspectState(normalized);
  if (afterMarker.status !== "restore_in_progress") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  return deactivationRecord(marker);
}

async function readExistingDeactivationAfterRace(
  input: NormalizedDeactivationInput,
  graph: ActiveGraph,
  intent: RestoreIntentV2,
): Promise<MaintenanceDeactivationRecord> {
  const inspection = await inspectState(input);
  if (inspection.status !== "restore_in_progress") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  return readExistingDeactivation(
    path.dirname(input.hostDatabasePath),
    graph,
    intent,
  );
}

function readExistingDeactivation(
  directory: string,
  graph: ActiveGraph,
  intent: RestoreIntentV2,
): MaintenanceDeactivationRecord {
  try {
    const marker = readMaintenanceArtifactFile(
      path.join(directory, intent.deactivatedMarkerBasename),
      "deactivated-marker",
    );
    if (marker.artifactType !== "deactivated-marker") {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    assertDeactivationMatchesGraph(marker, intent, graph);
    return deactivationRecord(marker);
  } catch (error) {
    if (error instanceof MaintenanceRestoreError) throw error;
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
}

function assertDeactivationMatchesGraph(
  marker: DeactivatedMarkerV1,
  intent: RestoreIntentV2,
  graph: ActiveGraph,
): void {
  if (
    marker.operationId !== graph.receipt.operationId ||
    marker.pathBindingSha256 !== graph.receipt.pathBindingSha256 ||
    marker.restoreId !== intent.restoreId ||
    marker.deactivatedMarkerBasename !== intent.deactivatedMarkerBasename ||
    marker.restoreIntentSha256 !== artifactHash(intent) ||
    marker.upgradeReceiptSha256 !== graph.upgradeReceiptSha256 ||
    marker.activationMarkerSha256 !== graph.activationMarkerSha256
  ) {
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
}

function deactivationRecord(
  marker: DeactivatedMarkerV1,
): MaintenanceDeactivationRecord {
  return Object.freeze({
    schemaVersion: 1,
    status: "restore_in_progress",
    code: "restore_deactivation_recorded",
    upgradeId: marker.operationId,
    restoreId: marker.restoreId,
    deactivatedMarkerBasename: marker.deactivatedMarkerBasename,
    deactivatedMarkerSha256: artifactHash(marker),
  });
}

async function readExistingPlanAfterRace(
  input: NormalizedRestoreInput,
  graph: ActiveGraph,
): Promise<MaintenanceRestorePlan> {
  const inspection = await inspectState(input);
  if (inspection.status !== "restore_in_progress") {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
  const intent = readIntent(path.dirname(input.hostDatabasePath));
  assertIntentMatchesGraph(intent, graph);
  return createPlan(input.hostDatabasePath, graph, intent.restoreId);
}

interface NormalizedRestoreInput {
  ariStorePath: string;
  hostDatabasePath: string;
  fileSystem?: MaintenanceArtifactPublishFileSystem;
  randomUuid: () => string;
  now: () => Date;
  testFailureStage?: MaintenanceRestoreFailureStage;
}

interface NormalizedDeactivationInput
  extends Omit<NormalizedRestoreInput, "testFailureStage"> {
  testFailureStage?: MaintenanceDeactivationFailureStage;
}

function normalizeInput(input: MaintenanceRestoreInput): NormalizedRestoreInput {
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.ariStorePath !== "string" ||
    input.ariStorePath.trim().length === 0 ||
    typeof input.hostDatabasePath !== "string" ||
    input.hostDatabasePath.trim().length === 0 ||
    (input.testFailureStage !== undefined &&
      ![
        "before-intent",
        "after-intent",
        "before-deactivation-marker",
      ].includes(input.testFailureStage))
  ) {
    throw new MaintenanceRestoreError("restore_invalid_input");
  }
  const now = input.now ?? (() => new Date());
  const sampled = now();
  if (!(sampled instanceof Date) || !Number.isFinite(sampled.getTime())) {
    throw new MaintenanceRestoreError("restore_invalid_input");
  }
  return {
    ariStorePath: path.resolve(input.ariStorePath),
    hostDatabasePath: path.resolve(input.hostDatabasePath),
    ...(input.fileSystem ? { fileSystem: input.fileSystem } : {}),
    randomUuid: input.randomUuid ?? randomUUID,
    now,
    ...(input.testFailureStage
      ? { testFailureStage: input.testFailureStage }
      : {}),
  };
}

function normalizeDeactivationInput(
  input: MaintenanceDeactivationInput,
): NormalizedDeactivationInput {
  if (
    !input ||
    typeof input !== "object" ||
    (input.testFailureStage !== undefined &&
      !["before-marker", "after-marker"].includes(input.testFailureStage))
  ) {
    throw new MaintenanceRestoreError("restore_invalid_input");
  }
  const normalized = normalizeInput({
    ariStorePath: input.ariStorePath,
    hostDatabasePath: input.hostDatabasePath,
    ...(input.fileSystem ? { fileSystem: input.fileSystem } : {}),
    ...(input.randomUuid ? { randomUuid: input.randomUuid } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  const { testFailureStage: _unusedRestoreStage, ...common } = normalized;
  return {
    ...common,
    ...(input.testFailureStage
      ? { testFailureStage: input.testFailureStage }
      : {}),
  };
}

async function inspectState(input: {
  ariStorePath: string;
  hostDatabasePath: string;
}) {
  try {
    return await inspectMaintenanceState({
      ariStorePath: input.ariStorePath,
      hostDatabasePath: input.hostDatabasePath,
      environment: { NODE_ENV: "production" },
    });
  } catch {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
}

function readActiveGraph(
  hostDatabasePath: string,
  includeIntent: boolean,
): ActiveGraph {
  const directory = path.dirname(hostDatabasePath);
  try {
    const receipt = readMaintenanceArtifactFile(
      path.join(directory, MAINTENANCE_ARTIFACT_BASENAMES.upgradeReceipt),
      "upgrade-receipt",
    );
    const backup = readMaintenanceArtifactFile(
      path.join(directory, MAINTENANCE_ARTIFACT_BASENAMES.backupIdentity),
      "backup-identity",
    );
    const activation = readMaintenanceArtifactFile(
      path.join(directory, MAINTENANCE_ARTIFACT_BASENAMES.activationMarker),
      "activation-marker",
    );
    if (
      receipt.artifactType !== "upgrade-receipt" ||
      backup.artifactType !== "backup-identity" ||
      activation.artifactType !== "activation-marker" ||
      receipt.operationId !== backup.operationId ||
      receipt.operationId !== activation.operationId ||
      receipt.pathBindingSha256 !== backup.pathBindingSha256 ||
      receipt.pathBindingSha256 !== activation.pathBindingSha256
    ) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    if (!includeIntent) {
      const intentPath = path.join(
        directory,
        MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent,
      );
      if (lexicalPathExists(intentPath)) {
        throw new MaintenanceRestoreError("restore_artifact_invalid");
      }
    }
    const hostIdentity = stableFileIdentity(hostDatabasePath);
    if (hostIdentity.sha256 !== receipt.migratedHostSha256) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    return {
      receipt,
      backup,
      activation,
      upgradeReceiptSha256: artifactHash(receipt),
      backupIdentitySha256: artifactHash(backup),
      activationMarkerSha256: artifactHash(activation),
      hostIdentity,
    };
  } catch (error) {
    if (error instanceof MaintenanceRestoreError) throw error;
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
}

function readIntent(directory: string): RestoreIntentV2 {
  try {
    const intent = readMaintenanceArtifactFile(
      path.join(directory, MAINTENANCE_ARTIFACT_BASENAMES.restoreIntent),
      "restore-intent",
    );
    if (
      intent.artifactType !== "restore-intent" ||
      intent.schemaVersion !== 2
    ) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    return intent;
  } catch (error) {
    if (error instanceof MaintenanceRestoreError) throw error;
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
}

function assertIntentMatchesGraph(
  intent: RestoreIntentV2,
  graph: ActiveGraph,
): void {
  if (
    intent.operationId !== graph.receipt.operationId ||
    intent.pathBindingSha256 !== graph.receipt.pathBindingSha256 ||
    intent.upgradeReceiptSha256 !== graph.upgradeReceiptSha256 ||
    intent.backupIdentitySha256 !== graph.backupIdentitySha256 ||
    intent.activationMarkerSha256 !== graph.activationMarkerSha256 ||
    intent.deactivatedMarkerBasename !==
      maintenanceDeactivatedMarkerBasename(intent.restoreId) ||
    intent.candidateBasename !==
      `${graph.receipt.hostDatabaseBasename}.restore.${intent.restoreId}.candidate` ||
    intent.quarantineBasename !==
      `${graph.receipt.hostDatabaseBasename}.restore.${intent.restoreId}.quarantine` ||
    intent.preRestoreHostByteCount !== graph.hostIdentity.byteCount ||
    intent.preRestoreHostSha256 !== graph.hostIdentity.sha256 ||
    intent.backupCandidateByteCount !== graph.backup.backupByteCount ||
    intent.backupCandidateSha256 !== graph.backup.backupSha256
  ) {
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
}

function createPlan(
  hostDatabasePath: string,
  graph: ActiveGraph,
  restoreId: string,
): MaintenanceRestorePlan {
  if (!isUuid(restoreId)) {
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  }
  const hostBasename = path.basename(hostDatabasePath);
  return Object.freeze({
    schemaVersion: 1,
    status: "restore_in_progress",
    code: "restore_plan_recorded",
    upgradeId: graph.receipt.operationId,
    restoreId,
    pathBindingSha256: graph.receipt.pathBindingSha256,
    upgradeReceiptSha256: graph.upgradeReceiptSha256,
    backupIdentitySha256: graph.backupIdentitySha256,
    activationMarkerSha256: graph.activationMarkerSha256,
    candidateBasename: `${hostBasename}.restore.${restoreId}.candidate`,
    quarantineBasename: `${hostBasename}.restore.${restoreId}.quarantine`,
    deactivatedMarkerBasename:
      maintenanceDeactivatedMarkerBasename(restoreId),
    preRestoreHostByteCount: graph.hostIdentity.byteCount,
    preRestoreHostSha256: graph.hostIdentity.sha256,
    backupCandidateByteCount: graph.backup.backupByteCount,
    backupCandidateSha256: graph.backup.backupSha256,
  });
}

function assertPlanPathsUnused(
  directory: string,
  plan: MaintenanceRestorePlan,
): void {
  if (
    [
      plan.candidateBasename,
      plan.quarantineBasename,
      plan.deactivatedMarkerBasename,
    ].some((basename) => lexicalPathExists(path.join(directory, basename)))
  ) {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
}

function assertFutureImagePathsUnused(
  directory: string,
  plan: MaintenanceRestorePlan,
): void {
  if (
    [plan.candidateBasename, plan.quarantineBasename].some((basename) =>
      lexicalPathExists(path.join(directory, basename)),
    )
  ) {
    throw new MaintenanceRestoreError("restore_recovery_required");
  }
}

function assertPublishCapability(
  fileSystem: MaintenanceArtifactPublishFileSystem | undefined,
): asserts fileSystem is MaintenanceArtifactPublishFileSystem {
  if (
    !fileSystem ||
    !fileSystem.capability.enabled ||
    fileSystem.capability.noReplaceStrategy !== "hard-link" ||
    fileSystem.capability.directoryDurability !== "runtime-fsync-required"
  ) {
    throw new MaintenanceRestoreError("restore_capability_unavailable");
  }
}

function artifactHash(
  artifact: MaintenanceArtifactDocument,
): string {
  return createHash("sha256")
    .update(
      serializeMaintenanceArtifact(
        artifact,
        artifact.pathBindingSha256,
      ),
    )
    .digest("hex");
}

function lexicalPathExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    return !(
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    );
  }
}

function stableFileIdentity(filePath: string): {
  byteCount: number;
  sha256: string;
} {
  let descriptor: number | undefined;
  let bytes: Buffer | undefined;
  try {
    const lexicalBefore = lstatSync(filePath, { bigint: true });
    if (
      !lexicalBefore.isFile() ||
      lexicalBefore.isSymbolicLink() ||
      lexicalBefore.nlink !== 1n ||
      lexicalBefore.size < 1n ||
      lexicalBefore.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    const canonicalBefore = realpathSync(filePath);
    descriptor = openSync(filePath, constants.O_RDONLY);
    const before = fstatSync(descriptor, { bigint: true });
    if (!sameStableFileState(lexicalBefore, before)) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.byteLength) {
      const count = readSync(
        descriptor,
        bytes,
        offset,
        bytes.byteLength - offset,
        offset,
      );
      if (count < 1) break;
      offset += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    const lexicalAfter = lstatSync(filePath, { bigint: true });
    if (
      offset !== bytes.byteLength ||
      realpathSync(filePath) !== canonicalBefore ||
      !sameStableFileState(before, after) ||
      !sameStableFileState(after, lexicalAfter)
    ) {
      throw new MaintenanceRestoreError("restore_artifact_invalid");
    }
    return {
      byteCount: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch (error) {
    if (error instanceof MaintenanceRestoreError) throw error;
    throw new MaintenanceRestoreError("restore_artifact_invalid");
  } finally {
    bytes?.fill(0);
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The read has already failed closed; no path mutation follows.
      }
    }
  }
}

function sameStableFileState(
  left: ReturnType<typeof lstatSync> & {
    dev: bigint;
    ino: bigint;
    nlink: bigint;
    mode: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
  },
  right: ReturnType<typeof lstatSync> & {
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

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
    value,
  );
}

function failAt(
  configured: MaintenanceRestoreFailureStage | undefined,
  stage: MaintenanceRestoreFailureStage,
): void {
  if (configured === stage) {
    throw new MaintenanceRestoreError("restore_interrupted");
  }
}

function failDeactivationAt(
  configured: MaintenanceDeactivationFailureStage | undefined,
  stage: MaintenanceDeactivationFailureStage,
): void {
  if (configured === stage) {
    throw new MaintenanceRestoreError("restore_interrupted");
  }
}

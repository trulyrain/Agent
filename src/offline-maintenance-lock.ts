import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import {
  createInstalledWindowsProcessIdentityClient,
  type WindowsProcessIdentityClient,
} from "./windows-process-identity";

const LOCK_SUFFIX = ".offline-maintenance.lock";
const REPLACEMENT_SUFFIX = ".replacement";
const WRITER_MARKER = ".online-writer.";
// Windows can keep an unlinked name in delete-pending state briefly after
// unlinkSync returns. During that window O_CREAT | O_EXCL reports EPERM rather
// than EEXIST. Retry only that transient code; a real lock (EEXIST) and every
// other failure remain immediate, fail-closed outcomes.
const DELETE_PENDING_RETRY_DELAYS_MS = [1, 2, 4, 8, 16, 32, 64] as const;
const DELETE_PENDING_SETTLE_DELAYS_MS = [
  ...DELETE_PENDING_RETRY_DELAYS_MS,
  128,
  256,
] as const;
const deletePendingRetrySignal = new Int32Array(new SharedArrayBuffer(4));

declare const OFFLINE_MAINTENANCE_LOCK_BRAND: unique symbol;

export interface OfflineMaintenanceLock {
  readonly [OFFLINE_MAINTENANCE_LOCK_BRAND]: true;
}

declare const ONLINE_WRITER_LEASE_BRAND: unique symbol;

export interface OnlineWriterLease {
  readonly [ONLINE_WRITER_LEASE_BRAND]: true;
}

declare const OFFLINE_REPLACEMENT_CLAIM_BRAND: unique symbol;

export interface OfflineMaintenanceReplacementClaim {
  readonly [OFFLINE_REPLACEMENT_CLAIM_BRAND]: true;
}

export type OfflineMaintenanceLockErrorCode =
  | "offline_maintenance_locked"
  | "offline_maintenance_lock_changed";

const SAFE_MESSAGES: Record<OfflineMaintenanceLockErrorCode, string> = {
  offline_maintenance_locked:
    "The resource is locked by an active writer or offline maintenance operation.",
  offline_maintenance_lock_changed:
    "The offline maintenance lock changed while it was held.",
};

export class OfflineMaintenanceLockError extends Error {
  constructor(readonly code: OfflineMaintenanceLockErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "OfflineMaintenanceLockError";
  }
}

interface LockFileState {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface LockRecord {
  requestedPath: string;
  targetPath: string;
  lockPath: string;
  descriptor: number;
  state: LockFileState;
  resourceState?: LockFileState;
  ownerToken: string;
  ownerCreationFileTime?: string;
}

interface WriterRecord extends LockRecord {
  ownerToken: string;
}

interface RecoverableWriterMarker {
  descriptor: number;
  lockPath: string;
  pid: number;
  ownerCreationFileTime?: string;
  state: LockFileState;
}

interface RecoverableMaintenanceMarker {
  descriptor: number;
  lockPath: string;
  pid: number;
  ownerToken: string;
  ownerCreationFileTime?: string;
  state: LockFileState;
}

interface ReplacementIdentity {
  dev: string;
  ino: string;
  mode: string;
  size: string;
  mtimeNs: string;
}

interface RecoverableReplacementMarker {
  descriptor: number;
  path: string;
  state: LockFileState;
  pid: number;
  ownerToken: string;
  ownerCreationFileTime?: string;
  resourcePath: string;
  candidatePath: string;
  aliasPath: string;
  resource: ReplacementIdentity;
  candidate: ReplacementIdentity;
}

const records = new WeakMap<object, LockRecord>();
const processLocks = new Map<string, OfflineMaintenanceLock>();
const writerRecords = new WeakMap<object, WriterRecord>();
interface ReplacementClaimRecord {
  lock: OfflineMaintenanceLock;
  resourcePath: string;
  candidatePath: string;
  candidateState: LockFileState;
  recoveryMarker?: {
    path: string;
    state: LockFileState;
    aliasPath: string;
  };
}
const replacementClaims = new WeakMap<object, ReplacementClaimRecord>();
const activeReplacementClaims = new WeakMap<
  OfflineMaintenanceLock,
  OfflineMaintenanceReplacementClaim
>();

let windowsProcessIdentityClient: WindowsProcessIdentityClient | undefined;
let testProcessIdentityClient: WindowsProcessIdentityClient | undefined;

/**
 * Acquires the one cross-process writer/maintenance gate for a resource.
 * The returned opaque handle owns an open descriptor until release. A stale
 * lock is recovered only when its exact metadata/file identity is valid and
 * its recorded process is proven absent. Unknown or live locks fail closed.
 */
export function acquireOfflineMaintenanceLock(
  resourcePath: string,
): OfflineMaintenanceLock {
  return acquireGate(resourcePath, true);
}

function acquireGate(
  resourcePath: string,
  rejectOnlineWriters: boolean,
): OfflineMaintenanceLock {
  const requestedPath = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  const targetPath = canonicalTargetPath(resourcePath);
  if (processLocks.has(targetPath)) {
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
  const lockPath = `${targetPath}${LOCK_SUFFIX}`;
  recoverCrashLeftReplacementIfPresent(targetPath, lockPath);
  const resourceState = inspectSupportedResourceState(requestedPath);
  let descriptor: number | undefined;
  try {
    const ownerToken = randomUUID();
    const ownerCreationFileTime = currentOwnerCreationFileTime();
    try {
      descriptor = openExclusiveLockFile(lockPath);
    } catch (error) {
      if (!isErrorCode(error, "EEXIST")) throw error;
      recoverStaleOfflineMaintenanceLockInternal(
        requestedPath,
        targetPath,
        lockPath,
        resourceState,
      );
      descriptor = openExclusiveLockFile(lockPath);
    }
    writeSync(
      descriptor,
      lockMetadata(
        "offline-maintenance",
        ownerToken,
        ownerCreationFileTime,
      ),
      0,
      "utf8",
    );
    fsyncSync(descriptor);
    const descriptorState = stableState(fstatSync(descriptor, { bigint: true }));
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ lockPath,
      { bigint: true },
    ));
    if (!sameState(descriptorState, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const resourceStateAfter = inspectSupportedResourceState(
      requestedPath,
    );
    if (!sameOptionalState(resourceState, resourceStateAfter)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    if (rejectOnlineWriters && hasOnlineWriterMarker(targetPath)) {
      throw new OfflineMaintenanceLockError("offline_maintenance_locked");
    }
    const handle = Object.freeze({}) as OfflineMaintenanceLock;
    records.set(handle, {
      requestedPath,
      targetPath,
      lockPath,
      descriptor,
      state: descriptorState,
      ownerToken,
      ...(ownerCreationFileTime ? { ownerCreationFileTime } : {}),
      ...(resourceState ? { resourceState } : {}),
    });
    processLocks.set(targetPath, handle);
    descriptor = undefined;
    return handle;
  } catch (error) {
    if (descriptor !== undefined) {
      closeAndUnlinkOwnedDescriptor(descriptor, lockPath);
    }
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
}

function recoverCrashLeftReplacementIfPresent(
  targetPath: string,
  lockPath: string,
): void {
  const markerPath = `${lockPath}${REPLACEMENT_SUFFIX}`;
  if (!lexicalEntryExists(markerPath)) return;
  if (!lexicalEntryExists(lockPath)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }

  const lock = inspectRecoverableMaintenanceMarker(targetPath, lockPath);
  let marker: RecoverableReplacementMarker | undefined;
  try {
    marker = inspectRecoverableReplacementMarker(
      targetPath,
      markerPath,
      lock,
    );
    assertProcessAbsent(lock.pid, lock.ownerCreationFileTime);
    const resource = inspectReplacementPathState(marker.resourcePath);
    const candidate = inspectReplacementPathState(marker.candidatePath);
    const alias = inspectReplacementPathState(marker.aliasPath);
    const resourceIsOriginal = matchesReplacementIdentity(
      resource,
      marker.resource,
      alias ? 2n : 1n,
    );
    const resourceIsCandidate = matchesReplacementIdentity(
      resource,
      marker.candidate,
      1n,
    );
    const aliasIsOriginal = alias === undefined ||
      matchesReplacementIdentity(alias, marker.resource, resourceIsOriginal
        ? 2n
        : 1n);
    const candidateIsExpected = candidate === undefined ||
      matchesReplacementIdentity(candidate, marker.candidate, 1n);

    if (
      !resource ||
      !aliasIsOriginal ||
      !candidateIsExpected ||
      (!resourceIsOriginal && !resourceIsCandidate) ||
      (resourceIsCandidate && candidate !== undefined)
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    if (alias) {
      removeExactReplacementFile(
        marker.aliasPath,
        marker.resource,
        resourceIsOriginal ? 2n : 1n,
      );
    }
    if (candidate) {
      removeExactReplacementFile(
        marker.candidatePath,
        marker.candidate,
        1n,
      );
    }
    const recoveredResource = inspectReplacementPathState(
      marker.resourcePath,
    );
    if (
      !matchesReplacementIdentity(
        recoveredResource,
        resourceIsOriginal ? marker.resource : marker.candidate,
        1n,
      )
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    closeSync(marker.descriptor);
    marker.descriptor = -1;
    removeExactStateFile(marker.path, marker.state);
  } finally {
    if (marker && marker.descriptor >= 0) {
      try {
        closeSync(marker.descriptor);
      } catch {
        // Preserve fail-closed evidence.
      }
    }
    if (lock.descriptor >= 0) {
      try {
        closeSync(lock.descriptor);
      } catch {
        // Preserve fail-closed evidence.
      }
      lock.descriptor = -1;
    }
  }
}

/**
 * Recovers one abandoned offline-maintenance lock without weakening the
 * normal acquisition boundary. This is intentionally safe to call during
 * startup: an absent lock is a no-op, while malformed, replaced, live, or
 * permission-obscured evidence remains a fail-closed error.
 */
export function recoverStaleOfflineMaintenanceLock(
  resourcePath: string,
): { recovered: number } {
  const requestedPath = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  const resourceState = inspectSupportedResourceState(requestedPath);
  const targetPath = canonicalTargetPath(resourcePath);
  if (processLocks.has(targetPath)) {
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
  const lockPath = `${targetPath}${LOCK_SUFFIX}`;
  if (!existsSync(/* turbopackIgnore: true */ lockPath)) return { recovered: 0 };
  recoverStaleOfflineMaintenanceLockInternal(
    requestedPath,
    targetPath,
    lockPath,
    resourceState,
  );
  return { recovered: 1 };
}

function recoverStaleOfflineMaintenanceLockInternal(
  requestedPath: string,
  targetPath: string,
  lockPath: string,
  resourceState: LockFileState | undefined,
): void {
  const marker = inspectRecoverableMaintenanceMarker(targetPath, lockPath);
  try {
    // Recheck after parsing and before removal to minimize the PID-reuse
    // availability window. Observing a reused live PID blocks recovery; it
    // never authorizes deletion.
    assertProcessAbsent(marker.pid, marker.ownerCreationFileTime);
    const currentResourceState = inspectSupportedResourceState(requestedPath);
    if (!sameResourceIdentity(resourceState, currentResourceState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ marker.lockPath,
      { bigint: true },
    ));
    const descriptorState = stableState(
      fstatSync(marker.descriptor, { bigint: true }),
    );
    if (
      !sameState(marker.state, pathState) ||
      !sameState(marker.state, descriptorState)
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    closeSync(marker.descriptor);
    marker.descriptor = -1;
    const closedPathState = stableState(
      statSync(/* turbopackIgnore: true */ marker.lockPath, { bigint: true }),
    );
    if (!sameState(marker.state, closedPathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    unlinkSync(marker.lockPath);
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  } finally {
    if (marker.descriptor >= 0) {
      try {
        closeSync(marker.descriptor);
      } catch {
        // Preserve the fail-closed result and leave the marker in place.
      }
    }
  }
}

type ExclusiveLockOpenAttempt = (
  filePath: string,
  flags: number,
  mode: number,
) => number;

function openExclusiveLockFile(
  filePath: string,
  openAttempt: ExclusiveLockOpenAttempt = (candidate, flags, mode) =>
    openSync(/* turbopackIgnore: true */ candidate, flags, mode),
  waitForRetry: (delayMs: number) => void = waitForDeletePending,
): number {
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return openAttempt(filePath, flags, 0o600);
    } catch (error) {
      const delayMs = DELETE_PENDING_RETRY_DELAYS_MS[attempt];
      if (!isErrorCode(error, "EPERM") || delayMs === undefined) throw error;
      waitForRetry(delayMs);
    }
  }
}

function waitForDeletePending(delayMs: number): void {
  Atomics.wait(deletePendingRetrySignal, 0, 0, delayMs);
}

export function __testOnlyOpenExclusiveLockFile(
  filePath: string,
  openAttempt: ExclusiveLockOpenAttempt,
  waitForRetry: (delayMs: number) => void,
): number {
  if (process.env.NODE_ENV !== "test") {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return openExclusiveLockFile(filePath, openAttempt, waitForRetry);
}

export function __testOnlyAbandonOfflineMaintenanceReplacement(
  claim: OfflineMaintenanceReplacementClaim,
  ownerPid: number,
  ownerCreationFileTime?: string,
): void {
  if (
    process.env.NODE_ENV !== "test" ||
    !Number.isSafeInteger(ownerPid) ||
    ownerPid <= 0 ||
    (ownerCreationFileTime !== undefined &&
      !isCreationFileTime(ownerCreationFileTime))
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const claimRecord = peekReplacementClaim(claim);
  const lockRecord = records.get(claimRecord.lock);
  const marker = claimRecord.recoveryMarker;
  if (!lockRecord || !marker) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  closeSync(lockRecord.descriptor);
  rewriteTestMarkerOwner(
    lockRecord.lockPath,
    ownerPid,
    ownerCreationFileTime,
  );
  rewriteTestMarkerOwner(marker.path, ownerPid, ownerCreationFileTime);
  replacementClaims.delete(claim);
  activeReplacementClaims.delete(claimRecord.lock);
  records.delete(claimRecord.lock);
  processLocks.delete(lockRecord.targetPath);
}

function rewriteTestMarkerOwner(
  markerPath: string,
  ownerPid: number,
  ownerCreationFileTime?: string,
): void {
  const value = JSON.parse(readFileSync(
    /* turbopackIgnore: true */ markerPath,
    "utf8",
  )) as Record<
    string,
    unknown
  >;
  value.pid = ownerPid;
  if (ownerCreationFileTime !== undefined) {
    value.schemaVersion = 2;
    value.ownerCreationFileTime = ownerCreationFileTime;
  }
  const descriptor = openSync(
    /* turbopackIgnore: true */ markerPath,
    constants.O_RDWR,
  );
  try {
    const content = `${JSON.stringify(value)}\n`;
    ftruncateSync(descriptor, 0);
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Registers one live Host writer without excluding other fenced Host
 * connections. Creation is serialized through the same gate as maintenance,
 * so maintenance and a new writer cannot pass each other between checks.
 */
export function acquireOnlineWriterLease(
  resourcePath: string,
): OnlineWriterLease {
  return acquireOnlineWriterLeaseInternal(resourcePath);
}

function acquireOnlineWriterLeaseInternal(
  resourcePath: string,
  afterGateRelease?: () => void,
): OnlineWriterLease {
  const requestedPath = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  const targetPath = canonicalTargetPath(resourcePath);
  const gate = acquireGate(resourcePath, false);
  const gateRecord = records.get(gate);
  if (!gateRecord) {
    releaseOfflineMaintenanceLock(gate);
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const ownerToken = randomUUID();
  const writerPath = onlineWriterPath(targetPath, ownerToken);
  let descriptor: number | undefined;
  let lease: OnlineWriterLease | undefined;
  let creationError: OfflineMaintenanceLockError | undefined;
  try {
    descriptor = openSync(
      /* turbopackIgnore: true */ writerPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
      0o600,
    );
    writeSync(
      descriptor,
      lockMetadata(
        "online-writer",
        ownerToken,
        gateRecord.ownerCreationFileTime,
      ),
      0,
      "utf8",
    );
    fsyncSync(descriptor);
    const descriptorState = stableState(fstatSync(descriptor, { bigint: true }));
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ writerPath,
      { bigint: true },
    ));
    if (!sameState(descriptorState, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    lease = Object.freeze({}) as OnlineWriterLease;
    writerRecords.set(lease, {
      requestedPath,
      targetPath,
      lockPath: writerPath,
      descriptor,
      state: descriptorState,
      ownerToken,
      ...(gateRecord.ownerCreationFileTime
        ? { ownerCreationFileTime: gateRecord.ownerCreationFileTime }
        : {}),
      ...(gateRecord.resourceState
        ? { resourceState: gateRecord.resourceState }
        : {}),
    });
    descriptor = undefined;
  } catch (error) {
    if (descriptor !== undefined) {
      closeAndUnlinkOwnedDescriptor(descriptor, writerPath);
    }
    creationError =
      error instanceof OfflineMaintenanceLockError
        ? error
        : new OfflineMaintenanceLockError(
            "offline_maintenance_lock_changed",
          );
  }
  try {
    releaseOfflineMaintenanceLock(gate);
    if (!creationError) afterGateRelease?.();
  } catch (error) {
    if (lease) cleanupOnlineWriterAfterFailedGateRelease(lease);
    throw error;
  }
  if (creationError) throw creationError;
  if (!lease) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return lease;
}

export function __testOnlyAcquireOnlineWriterLeaseWithGateReleaseFailure(
  resourcePath: string,
): OnlineWriterLease {
  if (process.env.NODE_ENV !== "test") {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return acquireOnlineWriterLeaseInternal(resourcePath, () => {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  });
}

export function releaseOnlineWriterLease(lease: OnlineWriterLease): void {
  const record = writerRecords.get(lease);
  if (!record) return;
  assertOnlineResourceSupported(record);
  let descriptorState: LockFileState;
  let pathState: LockFileState;
  try {
    descriptorState = stableState(
      fstatSync(record.descriptor, { bigint: true }),
    );
    pathState = stableState(statSync(
      /* turbopackIgnore: true */ record.lockPath,
      { bigint: true },
    ));
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (
    !sameState(record.state, descriptorState) ||
    !sameState(descriptorState, pathState)
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  assertOnlineResourceSupported(record);
  try {
    closeSync(record.descriptor);
    const closedPathState = stableState(
      statSync(/* turbopackIgnore: true */ record.lockPath, { bigint: true }),
    );
    if (!sameState(record.state, closedPathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    unlinkSync(record.lockPath);
    writerRecords.delete(lease);
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

/**
 * Recovers only writer markers whose exact metadata and file identity can be
 * verified and whose recorded process is proven absent. The shared gate
 * prevents a new online writer from racing the inspection/removal window.
 * Unknown, malformed, live, or permission-obscured markers fail closed.
 */
export function recoverStaleOnlineWriterMarkers(
  resourcePath: string,
): { recovered: number } {
  const gate = acquireGate(resourcePath, false);
  const gateRecord = records.get(gate);
  if (!gateRecord) {
    releaseOfflineMaintenanceLock(gate);
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }

  const markers: RecoverableWriterMarker[] = [];
  try {
    assertOfflineResourceSupported(gateRecord);
    const markerPaths = onlineWriterMarkerPaths(gateRecord.targetPath);
    for (const markerPath of markerPaths) {
      markers.push(
        inspectRecoverableWriterMarker(gateRecord.targetPath, markerPath),
      );
    }

    // Recheck every recorded PID after the complete set has been inspected.
    // The gate excludes new writers, while the second liveness check closes
    // the longest part of the PID-reuse window before removal.
    for (const marker of markers) {
      assertProcessAbsent(marker.pid, marker.ownerCreationFileTime);
    }
    assertOfflineResourceSupported(gateRecord);

    for (const marker of markers) {
      const current = stableState(statSync(
        /* turbopackIgnore: true */ marker.lockPath,
        { bigint: true },
      ));
      const descriptorState = stableState(
        fstatSync(marker.descriptor, { bigint: true }),
      );
      if (
        !sameState(marker.state, current) ||
        !sameState(marker.state, descriptorState)
      ) {
        throw new OfflineMaintenanceLockError(
          "offline_maintenance_lock_changed",
        );
      }
    }

    for (const marker of markers) {
      closeSync(marker.descriptor);
      marker.descriptor = -1;
      const current = stableState(statSync(
        /* turbopackIgnore: true */ marker.lockPath,
        { bigint: true },
      ));
      if (!sameState(marker.state, current)) {
        throw new OfflineMaintenanceLockError(
          "offline_maintenance_lock_changed",
        );
      }
      unlinkSync(marker.lockPath);
    }
    return { recovered: markers.length };
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  } finally {
    for (const marker of markers) {
      if (marker.descriptor < 0) continue;
      try {
        closeSync(marker.descriptor);
      } catch {
        // The marker remains in place on any unknown close state.
      }
    }
    releaseOfflineMaintenanceLock(gate);
  }
}

export function assertOfflineMaintenanceLockOwned(
  handle: OfflineMaintenanceLock,
  resourcePath: string,
): void {
  const record = assertOfflineMaintenanceLockMarkerOwned(
    handle,
    resourcePath,
  );
  assertOfflineResourceSupported(record);
}

/**
 * Issues a one-shot, candidate-bound capability for the only supported
 * offline resource replacement. Merely holding the maintenance lock is not
 * sufficient to replace the resource path.
 */
export function authorizeOfflineMaintenanceReplacement(
  handle: OfflineMaintenanceLock,
  resourcePath: string,
  candidatePath: string,
): OfflineMaintenanceReplacementClaim {
  const record = assertOfflineMaintenanceLockMarkerOwned(
    handle,
    resourcePath,
  );
  assertOfflineResourceSupported(record);
  if (activeReplacementClaims.has(handle)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (lexicalEntryExists(`${record.lockPath}${REPLACEMENT_SUFFIX}`)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const resolvedCandidatePath = path.resolve(
    /* turbopackIgnore: true */ candidatePath,
  );
  if (
    resolvedCandidatePath === record.requestedPath ||
    path.dirname(resolvedCandidatePath) !== path.dirname(record.requestedPath)
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const candidateState = inspectSupportedResourceState(
    resolvedCandidatePath,
  );
  if (!candidateState) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  // Close the inspection window before publishing the capability.
  assertOfflineResourceSupported(record);
  if (
    !sameOptionalState(
      candidateState,
      inspectSupportedResourceState(resolvedCandidatePath),
    )
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const claim = Object.freeze({}) as OfflineMaintenanceReplacementClaim;
  replacementClaims.set(claim, {
    lock: handle,
    resourcePath: record.requestedPath,
    candidatePath: resolvedCandidatePath,
    candidateState,
  });
  activeReplacementClaims.set(handle, claim);
  return claim;
}

/**
 * Publishes durable, owner-bound evidence before a replacement creates its
 * displaced hard-link. A stale owner may later remove only this exact alias.
 */
export function registerOfflineMaintenanceReplacementAlias(
  claim: OfflineMaintenanceReplacementClaim,
  aliasPath: string,
): void {
  const claimRecord = peekReplacementClaim(claim);
  if (claimRecord.recoveryMarker) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const lockRecord = assertOfflineMaintenanceLockMarkerOwned(
    claimRecord.lock,
    claimRecord.resourcePath,
  );
  assertOfflineResourceSupported(lockRecord);
  const resolvedAliasPath = path.resolve(
    /* turbopackIgnore: true */ aliasPath,
  );
  if (
    path.dirname(resolvedAliasPath) !== path.dirname(lockRecord.requestedPath) ||
    resolvedAliasPath === lockRecord.requestedPath ||
    resolvedAliasPath === claimRecord.candidatePath ||
    lexicalEntryExists(resolvedAliasPath)
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const markerPath = `${lockRecord.lockPath}${REPLACEMENT_SUFFIX}`;
  if (lexicalEntryExists(markerPath)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      /* turbopackIgnore: true */ markerPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
      0o600,
    );
    writeSync(
      descriptor,
      `${JSON.stringify({
        schemaVersion: lockRecord.ownerCreationFileTime ? 2 : 1,
        kind: "offline-maintenance-replacement",
        pid: process.pid,
        ownerToken: lockRecord.ownerToken,
        createdAt: new Date().toISOString(),
        ...(lockRecord.ownerCreationFileTime
          ? { ownerCreationFileTime: lockRecord.ownerCreationFileTime }
          : {}),
        resourceBasename: path.basename(lockRecord.requestedPath),
        candidateBasename: path.basename(claimRecord.candidatePath),
        aliasBasename: path.basename(resolvedAliasPath),
        resource: replacementIdentity(lockRecord.resourceState),
        candidate: replacementIdentity(claimRecord.candidateState),
      })}\n`,
      0,
      "utf8",
    );
    fsyncSync(descriptor);
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ markerPath,
      { bigint: true },
    ));
    if (!sameState(descriptorState, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    claimRecord.recoveryMarker = {
      path: markerPath,
      state: descriptorState,
      aliasPath: resolvedAliasPath,
    };
    closeSync(descriptor);
    descriptor = undefined;
    assertOfflineResourceSupported(lockRecord);
    if (!sameOptionalState(
      claimRecord.candidateState,
      inspectSupportedResourceState(claimRecord.candidatePath),
    )) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
  } catch (error) {
    if (descriptor !== undefined) {
      closeAndUnlinkOwnedDescriptor(descriptor, markerPath);
    }
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

/**
 * Consumes a replacement capability after the candidate has been atomically
 * renamed over the resource and rebinds the lock to the new file identity.
 */
export function commitOfflineMaintenanceReplacement(
  claim: OfflineMaintenanceReplacementClaim,
  resourcePath: string,
): void {
  const claimRecord = consumeReplacementClaim(claim);
  const resolvedResourcePath = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  if (claimRecord.resourcePath !== resolvedResourcePath) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const lockRecord = assertOfflineMaintenanceLockMarkerOwned(
    claimRecord.lock,
    resolvedResourcePath,
  );
  if (inspectSupportedResourceState(claimRecord.candidatePath)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const replacementState = inspectSupportedResourceState(
    resolvedResourcePath,
  );
  if (
    !replacementState ||
    !sameReplacementCandidateState(
      claimRecord.candidateState,
      replacementState,
    )
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  lockRecord.resourceState = replacementState;
  removeReplacementRecoveryMarker(claimRecord);
}

/**
 * Consumes an unused capability while both the original resource and the
 * candidate still have their inspected identities.
 */
export function cancelOfflineMaintenanceReplacement(
  claim: OfflineMaintenanceReplacementClaim,
  resourcePath: string,
): void {
  const claimRecord = consumeReplacementClaim(claim);
  const resolvedResourcePath = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  if (claimRecord.resourcePath !== resolvedResourcePath) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const lockRecord = assertOfflineMaintenanceLockMarkerOwned(
    claimRecord.lock,
    resolvedResourcePath,
  );
  if (claimRecord.recoveryMarker) {
    const resource = inspectReplacementPathState(resolvedResourcePath);
    const alias = recoveryAliasState(claimRecord);
    const candidate = inspectReplacementPathState(
      claimRecord.candidatePath,
    );
    if (
      !matchesReplacementIdentity(
        resource,
        replacementIdentity(lockRecord.resourceState),
        1n,
      ) ||
      alias !== undefined ||
      (candidate !== undefined &&
        !sameState(candidate, claimRecord.candidateState))
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    removeReplacementRecoveryMarker(claimRecord);
    return;
  }
  assertOfflineResourceSupported(lockRecord);
  if (
    !sameOptionalState(
      claimRecord.candidateState,
      inspectSupportedResourceState(claimRecord.candidatePath),
    )
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  removeReplacementRecoveryMarker(claimRecord);
}

function peekReplacementClaim(
  claim: OfflineMaintenanceReplacementClaim,
): ReplacementClaimRecord {
  const claimRecord = replacementClaims.get(claim);
  if (
    !claimRecord ||
    activeReplacementClaims.get(claimRecord.lock) !== claim
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return claimRecord;
}

function consumeReplacementClaim(
  claim: OfflineMaintenanceReplacementClaim,
): ReplacementClaimRecord {
  const claimRecord = replacementClaims.get(claim);
  if (!claimRecord) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  replacementClaims.delete(claim);
  if (activeReplacementClaims.get(claimRecord.lock) !== claim) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  activeReplacementClaims.delete(claimRecord.lock);
  return claimRecord;
}

function assertOfflineMaintenanceLockMarkerOwned(
  handle: OfflineMaintenanceLock,
  resourcePath: string,
): LockRecord {
  const record = records.get(handle);
  if (
    !record ||
    record.requestedPath !== path.resolve(
      /* turbopackIgnore: true */ resourcePath,
    ) ||
    processLocks.get(record.targetPath) !== handle
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  let descriptorState: LockFileState;
  let pathState: LockFileState;
  try {
    descriptorState = stableState(
      fstatSync(record.descriptor, { bigint: true }),
    );
    pathState = stableState(statSync(
      /* turbopackIgnore: true */ record.lockPath,
      { bigint: true },
    ));
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (
    !sameState(record.state, descriptorState) ||
    !sameState(descriptorState, pathState)
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return record;
}

export function releaseOfflineMaintenanceLock(
  handle: OfflineMaintenanceLock,
): void {
  const record = records.get(handle);
  if (!record) return;
  if (activeReplacementClaims.has(handle)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (lexicalEntryExists(`${record.lockPath}${REPLACEMENT_SUFFIX}`)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  assertOfflineMaintenanceLockOwned(handle, record.requestedPath);
  try {
    closeSync(record.descriptor);
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  try {
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ record.lockPath,
      { bigint: true },
    ));
    if (!sameState(record.state, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    unlinkSync(record.lockPath);
    records.delete(handle);
    processLocks.delete(record.targetPath);
    settleDeletedLockName(record.lockPath);
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function settleDeletedLockName(lockPath: string): void {
  if (process.platform !== "win32") return;
  for (const delayMs of DELETE_PENDING_SETTLE_DELAYS_MS) {
    try {
      lstatSync(/* turbopackIgnore: true */ lockPath);
      // A new entry now owns the name. Never inspect or remove it here.
      return;
    } catch (error) {
      if (isMissingFileError(error)) return;
      if (!isErrorCode(error, "EPERM")) return;
    }
    waitForDeletePending(delayMs);
  }
}

export function offlineMaintenanceLockPath(resourcePath: string): string {
  return `${canonicalTargetPath(resourcePath)}${LOCK_SUFFIX}`;
}

export function isOfflineMaintenanceLocked(resourcePath: string): boolean {
  const targetPath = canonicalTargetPath(resourcePath);
  return processLocks.has(targetPath) || existsSync(
    /* turbopackIgnore: true */ `${targetPath}${LOCK_SUFFIX}`,
  );
}

function canonicalTargetPath(resourcePath: string): string {
  const resolved = path.resolve(
    /* turbopackIgnore: true */ resourcePath,
  );
  try {
    return realpathSync(/* turbopackIgnore: true */ resolved);
  } catch {
    // A not-yet-created resource and restricted Windows parent traversal both
    // fall back to the absolute path. The resource's own file identity is
    // verified independently by the migration preflight/permit boundary.
  }
  const parent = path.dirname(resolved);
  mkdirSync(/* turbopackIgnore: true */ parent, { recursive: true });
  try {
    return path.join(
      /* turbopackIgnore: true */ realpathSync(
        /* turbopackIgnore: true */ parent,
      ),
      path.basename(resolved),
    );
  } catch {
    return resolved;
  }
}

function lockMetadata(
  kind: "offline-maintenance" | "online-writer",
  ownerToken: string,
  ownerCreationFileTime: string | undefined,
): string {
  const common = {
    kind,
    pid: process.pid,
    ownerToken,
    createdAt: new Date().toISOString(),
  };
  return `${JSON.stringify(ownerCreationFileTime
    ? {
        schemaVersion: 2,
        ...common,
        ownerCreationFileTime,
      }
    : { schemaVersion: 1, ...common })}\n`;
}

function onlineWriterPath(targetPath: string, ownerToken: string): string {
  return `${targetPath}${WRITER_MARKER}${process.pid}.${ownerToken}.lock`;
}

function hasOnlineWriterMarker(targetPath: string): boolean {
  const directory = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}${WRITER_MARKER}`;
  try {
    return readdirSync(
      /* turbopackIgnore: true */ directory,
      { withFileTypes: true },
    ).some(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith(prefix) &&
        entry.name.endsWith(".lock"),
    );
  } catch {
    return true;
  }
}

function onlineWriterMarkerPaths(targetPath: string): string[] {
  const directory = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}${WRITER_MARKER}`;
  let entries;
  try {
    entries = readdirSync(
      /* turbopackIgnore: true */ directory,
      { withFileTypes: true },
    ).filter(
      (entry) =>
        entry.name.startsWith(prefix) && entry.name.endsWith(".lock"),
    );
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (entries.length > 32 || entries.some((entry) => !entry.isFile())) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return entries
    .map((entry) => path.join(
      /* turbopackIgnore: true */ directory,
      entry.name,
    ))
    .sort((left, right) => left.localeCompare(right));
}

function inspectRecoverableMaintenanceMarker(
  targetPath: string,
  lockPath: string,
): RecoverableMaintenanceMarker {
  let descriptor: number | undefined;
  try {
    if (lockPath !== `${targetPath}${LOCK_SUFFIX}`) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const pathMetadata = lstatSync(
      /* turbopackIgnore: true */ lockPath,
      { bigint: true },
    );
    if (
      pathMetadata.isSymbolicLink() ||
      !pathMetadata.isFile() ||
      pathMetadata.nlink !== 1n ||
      pathMetadata.size < 2n ||
      pathMetadata.size > 1_024n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    descriptor = openSync(
      /* turbopackIgnore: true */ lockPath,
      constants.O_RDONLY,
    );
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ lockPath,
      { bigint: true },
    ));
    if (
      !sameState(descriptorState, pathState) ||
      descriptorState.nlink !== 1n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const record = parseLockMarker(
      readFileSync(descriptor, "utf8"),
      "offline-maintenance",
    );
    assertProcessAbsent(record.pid, record.ownerCreationFileTime);
    const result = {
      descriptor,
      lockPath,
      pid: record.pid,
      ownerToken: record.ownerToken,
      ...(record.ownerCreationFileTime
        ? { ownerCreationFileTime: record.ownerCreationFileTime }
        : {}),
      state: descriptorState,
    };
    descriptor = undefined;
    return result;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original fail-closed error.
      }
    }
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function inspectRecoverableReplacementMarker(
  targetPath: string,
  markerPath: string,
  lock: RecoverableMaintenanceMarker,
): RecoverableReplacementMarker {
  let descriptor: number | undefined;
  try {
    if (markerPath !== `${lock.lockPath}${REPLACEMENT_SUFFIX}`) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const lexical = lstatSync(
      /* turbopackIgnore: true */ markerPath,
      { bigint: true },
    );
    if (
      lexical.isSymbolicLink() ||
      !lexical.isFile() ||
      lexical.nlink !== 1n ||
      lexical.size < 2n ||
      lexical.size > 4_096n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    descriptor = openSync(
      /* turbopackIgnore: true */ markerPath,
      constants.O_RDONLY,
    );
    const state = stableState(fstatSync(descriptor, { bigint: true }));
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ markerPath,
      { bigint: true },
    ));
    if (!sameState(state, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const value = parseReplacementMarker(readFileSync(descriptor, "utf8"));
    if (
      value.pid !== lock.pid ||
      value.ownerToken !== lock.ownerToken ||
      value.ownerCreationFileTime !== lock.ownerCreationFileTime
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const directory = path.dirname(targetPath);
    if (value.resourceBasename !== path.basename(targetPath)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    for (const basename of [
      value.resourceBasename,
      value.candidateBasename,
      value.aliasBasename,
    ]) {
      if (
        basename !== path.basename(basename) ||
        basename === "." ||
        basename === ".."
      ) {
        throw new OfflineMaintenanceLockError(
          "offline_maintenance_lock_changed",
        );
      }
    }
    const result = {
      descriptor,
      path: markerPath,
      state,
      pid: value.pid,
      ownerToken: value.ownerToken,
      ...(value.ownerCreationFileTime
        ? { ownerCreationFileTime: value.ownerCreationFileTime }
        : {}),
      resourcePath: targetPath,
      candidatePath: path.join(
        /* turbopackIgnore: true */ directory,
        value.candidateBasename,
      ),
      aliasPath: path.join(
        /* turbopackIgnore: true */ directory,
        value.aliasBasename,
      ),
      resource: value.resource,
      candidate: value.candidate,
    };
    if (
      result.candidatePath === result.resourcePath ||
      result.aliasPath === result.resourcePath ||
      result.aliasPath === result.candidatePath
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    descriptor = undefined;
    return result;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve fail-closed evidence.
      }
    }
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function inspectRecoverableWriterMarker(
  targetPath: string,
  markerPath: string,
): RecoverableWriterMarker {
  let descriptor: number | undefined;
  try {
    const pathMetadata = lstatSync(
      /* turbopackIgnore: true */ markerPath,
      { bigint: true },
    );
    if (
      pathMetadata.isSymbolicLink() ||
      !pathMetadata.isFile() ||
      pathMetadata.nlink !== 1n ||
      pathMetadata.size < 2n ||
      pathMetadata.size > 1_024n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    descriptor = openSync(
      /* turbopackIgnore: true */ markerPath,
      constants.O_RDONLY,
    );
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ markerPath,
      { bigint: true },
    ));
    if (
      !sameState(descriptorState, pathState) ||
      descriptorState.nlink !== 1n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const text = readFileSync(descriptor, "utf8");
    const record = parseLockMarker(text, "online-writer");
    const expectedPath =
      `${targetPath}${WRITER_MARKER}${record.pid}.` +
      `${record.ownerToken}.lock`;
    if (markerPath !== expectedPath) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    assertProcessAbsent(record.pid, record.ownerCreationFileTime);
    const result = {
      descriptor,
      lockPath: markerPath,
      pid: record.pid,
      ...(record.ownerCreationFileTime
        ? { ownerCreationFileTime: record.ownerCreationFileTime }
        : {}),
      state: descriptorState,
    };
    descriptor = undefined;
    return result;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original fail-closed error.
      }
    }
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function parseLockMarker(
  text: string,
  expectedKind: "offline-maintenance" | "online-writer",
): {
  pid: number;
  ownerToken: string;
  ownerCreationFileTime?: string;
} {
  if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text.slice(0, -1));
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (!isPlainObject(value)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const keys = Object.keys(value).sort();
  const schemaVersion = value.schemaVersion;
  const expectedKeys = [
    "createdAt",
    "kind",
    ...(schemaVersion === 2 ? ["ownerCreationFileTime"] : []),
    "ownerToken",
    "pid",
    "schemaVersion",
  ];
  const pid = value.pid;
  const ownerToken = value.ownerToken;
  const createdAt = value.createdAt;
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index]) ||
    (schemaVersion !== 1 && schemaVersion !== 2) ||
    value.kind !== expectedKind ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof ownerToken !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      ownerToken,
    ) ||
    typeof createdAt !== "string" ||
    !isCanonicalIsoDate(createdAt) ||
    (schemaVersion === 2 &&
      !isCreationFileTime(value.ownerCreationFileTime))
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return {
    pid,
    ownerToken,
    ...(schemaVersion === 2
      ? { ownerCreationFileTime: value.ownerCreationFileTime as string }
      : {}),
  };
}

function assertProcessAbsent(
  pid: number,
  ownerCreationFileTime?: string,
): void {
  if (ownerCreationFileTime) {
    try {
      const alive = exactProcessIdentityClient().isAlive({
        processId: pid,
        creationFileTime: ownerCreationFileTime,
      });
      if (!alive) return;
    } catch {
      throw new OfflineMaintenanceLockError("offline_maintenance_locked");
    }
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ESRCH"
    ) {
      return;
    }
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
  throw new OfflineMaintenanceLockError("offline_maintenance_locked");
}

function currentOwnerCreationFileTime(): string | undefined {
  if (process.env.NODE_ENV === "test" && !testProcessIdentityClient) {
    return undefined;
  }
  if (process.platform !== "win32" && !testProcessIdentityClient) {
    return undefined;
  }
  try {
    const identity = exactProcessIdentityClient().current();
    if (identity.processId !== process.pid || !isCreationFileTime(
      identity.creationFileTime,
    )) {
      throw new Error("invalid process identity");
    }
    return identity.creationFileTime;
  } catch {
    // Next.js bundles this shared lock module but cannot load an absolute
    // native addon from its instrumentation chunk. New owners retain the
    // conservative schema-v1 PID semantics in that process. Recovery of an
    // existing schema-v2 marker never falls back: assertProcessAbsent keeps
    // the exact native identity check fail closed.
    return undefined;
  }
}

function exactProcessIdentityClient(): WindowsProcessIdentityClient {
  if (testProcessIdentityClient) return testProcessIdentityClient;
  windowsProcessIdentityClient ??=
    createInstalledWindowsProcessIdentityClient();
  return windowsProcessIdentityClient;
}

function isCreationFileTime(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/u.test(value);
}

export function __testOnlySetWindowsProcessIdentityClient(
  client: WindowsProcessIdentityClient | undefined,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  testProcessIdentityClient = client;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isCanonicalIsoDate(value: string): boolean {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function parseReplacementMarker(text: string): {
  pid: number;
  ownerToken: string;
  ownerCreationFileTime?: string;
  resourceBasename: string;
  candidateBasename: string;
  aliasBasename: string;
  resource: ReplacementIdentity;
  candidate: ReplacementIdentity;
} {
  if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text.slice(0, -1));
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (!isPlainObject(value)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const keys = Object.keys(value).sort();
  const schemaVersion = value.schemaVersion;
  const expected = [
    "aliasBasename",
    "candidate",
    "candidateBasename",
    "createdAt",
    "kind",
    ...(schemaVersion === 2 ? ["ownerCreationFileTime"] : []),
    "ownerToken",
    "pid",
    "resource",
    "resourceBasename",
    "schemaVersion",
  ];
  const lockFields = parseReplacementOwnerFields(value);
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index]) ||
    (schemaVersion !== 1 && schemaVersion !== 2) ||
    value.kind !== "offline-maintenance-replacement" ||
    !lockFields ||
    typeof value.resourceBasename !== "string" ||
    typeof value.candidateBasename !== "string" ||
    typeof value.aliasBasename !== "string"
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return {
    ...lockFields,
    resourceBasename: value.resourceBasename,
    candidateBasename: value.candidateBasename,
    aliasBasename: value.aliasBasename,
    resource: parseReplacementIdentity(value.resource),
    candidate: parseReplacementIdentity(value.candidate),
  };
}

function parseReplacementOwnerFields(value: Record<string, unknown>) {
  const pid = value.pid;
  const ownerToken = value.ownerToken;
  const createdAt = value.createdAt;
  const schemaVersion = value.schemaVersion;
  return typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof ownerToken === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
        .test(ownerToken) &&
      typeof createdAt === "string" &&
      isCanonicalIsoDate(createdAt) &&
      (schemaVersion === 1 ||
        (schemaVersion === 2 &&
          isCreationFileTime(value.ownerCreationFileTime)))
    ? {
        pid,
        ownerToken,
        ...(schemaVersion === 2
          ? { ownerCreationFileTime: value.ownerCreationFileTime as string }
          : {}),
      }
    : undefined;
}

function parseReplacementIdentity(value: unknown): ReplacementIdentity {
  if (!isPlainObject(value)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const keys = Object.keys(value).sort();
  const expected = ["dev", "ino", "mode", "mtimeNs", "size"];
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index]) ||
    expected.some((key) =>
      typeof value[key] !== "string" ||
      !/^(?:0|[1-9][0-9]*)$/u.test(value[key] as string)
    )
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return value as unknown as ReplacementIdentity;
}

function replacementIdentity(
  state: LockFileState | undefined,
): ReplacementIdentity {
  if (!state || state.nlink !== 1n) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return {
    dev: state.dev.toString(),
    ino: state.ino.toString(),
    mode: state.mode.toString(),
    size: state.size.toString(),
    mtimeNs: state.mtimeNs.toString(),
  };
}

function matchesReplacementIdentity(
  state: LockFileState | undefined,
  identity: ReplacementIdentity,
  nlink: bigint,
): boolean {
  return !!state &&
    state.dev.toString() === identity.dev &&
    state.ino.toString() === identity.ino &&
    state.mode.toString() === identity.mode &&
    state.size.toString() === identity.size &&
    state.mtimeNs.toString() === identity.mtimeNs &&
    state.nlink === nlink;
}

function inspectReplacementPathState(
  filePath: string,
): LockFileState | undefined {
  try {
    const lexical = lstatSync(
      /* turbopackIgnore: true */ filePath,
      { bigint: true },
    );
    if (lexical.isSymbolicLink() || !lexical.isFile()) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    return stableState(statSync(
      /* turbopackIgnore: true */ filePath,
      { bigint: true },
    ));
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function removeExactReplacementFile(
  filePath: string,
  identity: ReplacementIdentity,
  nlink: bigint,
): void {
  const descriptor = openSync(
    /* turbopackIgnore: true */ filePath,
    constants.O_RDONLY,
  );
  try {
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = inspectReplacementPathState(filePath);
    if (
      !sameState(descriptorState, pathState!) ||
      !matchesReplacementIdentity(descriptorState, identity, nlink)
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
  } finally {
    closeSync(descriptor);
  }
  const closedState = inspectReplacementPathState(filePath);
  if (!matchesReplacementIdentity(closedState, identity, nlink)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  unlinkSync(filePath);
}

function removeExactStateFile(filePath: string, expected: LockFileState): void {
  const current = inspectReplacementPathState(filePath);
  if (!current || !sameState(current, expected)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  unlinkSync(filePath);
}

function removeReplacementRecoveryMarker(
  claimRecord: ReplacementClaimRecord,
): void {
  const marker = claimRecord.recoveryMarker;
  if (!marker) return;
  removeExactStateFile(marker.path, marker.state);
  claimRecord.recoveryMarker = undefined;
}

function recoveryAliasState(
  claimRecord: ReplacementClaimRecord,
): LockFileState | undefined {
  const marker = claimRecord.recoveryMarker;
  if (!marker) return undefined;
  return inspectReplacementPathState(marker.aliasPath);
}

function lexicalEntryExists(filePath: string): boolean {
  try {
    lstatSync(/* turbopackIgnore: true */ filePath);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function stableState(metadata: LockFileState): LockFileState {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    nlink: metadata.nlink,
    mode: metadata.mode,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
  };
}

function sameState(left: LockFileState, right: LockFileState): boolean {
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

function inspectSupportedResourceState(
  resourcePath: string,
): LockFileState | undefined {
  let metadata;
  try {
    metadata = statSync(
      /* turbopackIgnore: true */ resourcePath,
      { bigint: true },
    );
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (
    lstatSync(
      /* turbopackIgnore: true */ resourcePath,
      { bigint: true },
    ).isSymbolicLink() ||
    !metadata.isFile() ||
    metadata.nlink !== 1n
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return stableState(metadata);
}

function sameOptionalState(
  left: LockFileState | undefined,
  right: LockFileState | undefined,
): boolean {
  if (!left || !right) return left === right;
  return sameState(left, right);
}

function assertOfflineResourceSupported(record: LockRecord): void {
  const current = inspectSupportedResourceState(record.requestedPath);
  if (!sameResourceIdentity(record.resourceState, current)) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function assertOnlineResourceSupported(record: LockRecord): void {
  const current = inspectSupportedResourceState(record.requestedPath);
  if (
    record.resourceState &&
    (!current ||
      !sameResourceIdentity(record.resourceState, current))
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

function sameResourceIdentity(
  left: LockFileState | undefined,
  right: LockFileState | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink
  );
}

function sameReplacementCandidateState(
  left: LockFileState,
  right: LockFileState,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.nlink === right.nlink &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function cleanupOnlineWriterAfterFailedGateRelease(
  lease: OnlineWriterLease,
): void {
  const record = writerRecords.get(lease);
  if (!record) return;
  closeAndUnlinkOwnedDescriptor(record.descriptor, record.lockPath);
  writerRecords.delete(lease);
}

function closeAndUnlinkOwnedDescriptor(
  descriptor: number,
  filePath: string,
  afterClose?: () => void,
): void {
  let ownedState: LockFileState | undefined;
  try {
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableState(statSync(
      /* turbopackIgnore: true */ filePath,
      { bigint: true },
    ));
    if (sameState(descriptorState, pathState)) {
      ownedState = descriptorState;
    }
  } catch {
    // A missing or replaced path must not be deleted by cleanup.
  }
  try {
    closeSync(descriptor);
  } catch {
    return;
  }
  afterClose?.();
  if (!ownedState) return;
  try {
    const closedPathState = stableState(statSync(
      /* turbopackIgnore: true */ filePath,
      { bigint: true },
    ));
    if (sameState(ownedState, closedPathState)) unlinkSync(filePath);
  } catch {
    // Fail closed and leave an unknown/replaced path untouched.
  }
}

export function __testOnlyCloseAndUnlinkOwnedDescriptor(
  descriptor: number,
  filePath: string,
  afterClose?: () => void,
): void {
  if (process.env.NODE_ENV !== "test") {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  closeAndUnlinkOwnedDescriptor(descriptor, filePath, afterClose);
}

function isMissingFileError(error: unknown): boolean {
  return isErrorCode(error, "ENOENT");
}

function isErrorCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

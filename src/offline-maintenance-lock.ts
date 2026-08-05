import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const LOCK_SUFFIX = ".offline-maintenance.lock";
const WRITER_MARKER = ".online-writer.";
// Windows can keep an unlinked name in delete-pending state briefly after
// unlinkSync returns. During that window O_CREAT | O_EXCL reports EPERM rather
// than EEXIST. Retry only that transient code; a real lock (EEXIST) and every
// other failure remain immediate, fail-closed outcomes.
const DELETE_PENDING_RETRY_DELAYS_MS = [1, 2, 4, 8, 16, 32, 64] as const;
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
}

interface WriterRecord extends LockRecord {
  ownerToken: string;
}

interface RecoverableWriterMarker {
  descriptor: number;
  lockPath: string;
  pid: number;
  state: LockFileState;
}

const records = new WeakMap<object, LockRecord>();
const processLocks = new Map<string, OfflineMaintenanceLock>();
const writerRecords = new WeakMap<object, WriterRecord>();
interface ReplacementClaimRecord {
  lock: OfflineMaintenanceLock;
  resourcePath: string;
  candidatePath: string;
  candidateState: LockFileState;
}
const replacementClaims = new WeakMap<object, ReplacementClaimRecord>();
const activeReplacementClaims = new WeakMap<
  OfflineMaintenanceLock,
  OfflineMaintenanceReplacementClaim
>();

/**
 * Acquires the one cross-process writer/maintenance gate for a resource.
 * The returned opaque handle owns an open descriptor until release. Stale
 * lock files are deliberately not broken automatically.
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
  const requestedPath = path.resolve(resourcePath);
  const resourceState = inspectSupportedResourceState(requestedPath);
  const targetPath = canonicalTargetPath(resourcePath);
  if (processLocks.has(targetPath)) {
    throw new OfflineMaintenanceLockError("offline_maintenance_locked");
  }
  const lockPath = `${targetPath}${LOCK_SUFFIX}`;
  let descriptor: number | undefined;
  try {
    const ownerToken = randomUUID();
    descriptor = openExclusiveLockFile(lockPath);
    writeSync(
      descriptor,
      lockMetadata("offline-maintenance", ownerToken),
      0,
      "utf8",
    );
    fsyncSync(descriptor);
    const descriptorState = stableState(fstatSync(descriptor, { bigint: true }));
    const pathState = stableState(statSync(lockPath, { bigint: true }));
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

type ExclusiveLockOpenAttempt = (
  filePath: string,
  flags: number,
  mode: number,
) => number;

function openExclusiveLockFile(
  filePath: string,
  openAttempt: ExclusiveLockOpenAttempt = (candidate, flags, mode) =>
    openSync(candidate, flags, mode),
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
  const requestedPath = path.resolve(resourcePath);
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
      writerPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
      0o600,
    );
    writeSync(
      descriptor,
      lockMetadata("online-writer", ownerToken),
      0,
      "utf8",
    );
    fsyncSync(descriptor);
    const descriptorState = stableState(fstatSync(descriptor, { bigint: true }));
    const pathState = stableState(statSync(writerPath, { bigint: true }));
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
    pathState = stableState(statSync(record.lockPath, { bigint: true }));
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
      statSync(record.lockPath, { bigint: true }),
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
    for (const marker of markers) assertProcessAbsent(marker.pid);
    assertOfflineResourceSupported(gateRecord);

    for (const marker of markers) {
      const current = stableState(statSync(marker.lockPath, { bigint: true }));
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
      const current = stableState(statSync(marker.lockPath, { bigint: true }));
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
  const resolvedCandidatePath = path.resolve(candidatePath);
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
 * Consumes a replacement capability after the candidate has been atomically
 * renamed over the resource and rebinds the lock to the new file identity.
 */
export function commitOfflineMaintenanceReplacement(
  claim: OfflineMaintenanceReplacementClaim,
  resourcePath: string,
): void {
  const claimRecord = consumeReplacementClaim(claim);
  const resolvedResourcePath = path.resolve(resourcePath);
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
  const resolvedResourcePath = path.resolve(resourcePath);
  if (claimRecord.resourcePath !== resolvedResourcePath) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  const lockRecord = assertOfflineMaintenanceLockMarkerOwned(
    claimRecord.lock,
    resolvedResourcePath,
  );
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
    record.requestedPath !== path.resolve(resourcePath) ||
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
    pathState = stableState(statSync(record.lockPath, { bigint: true }));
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
  assertOfflineMaintenanceLockOwned(handle, record.requestedPath);
  try {
    closeSync(record.descriptor);
  } catch {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  try {
    const pathState = stableState(statSync(record.lockPath, { bigint: true }));
    if (!sameState(record.state, pathState)) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    unlinkSync(record.lockPath);
    records.delete(handle);
    processLocks.delete(record.targetPath);
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) throw error;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
}

export function offlineMaintenanceLockPath(resourcePath: string): string {
  return `${canonicalTargetPath(resourcePath)}${LOCK_SUFFIX}`;
}

export function isOfflineMaintenanceLocked(resourcePath: string): boolean {
  const targetPath = canonicalTargetPath(resourcePath);
  return processLocks.has(targetPath) || existsSync(`${targetPath}${LOCK_SUFFIX}`);
}

function canonicalTargetPath(resourcePath: string): string {
  const resolved = path.resolve(resourcePath);
  try {
    return realpathSync(resolved);
  } catch {
    // A not-yet-created resource and restricted Windows parent traversal both
    // fall back to the absolute path. The resource's own file identity is
    // verified independently by the migration preflight/permit boundary.
  }
  const parent = path.dirname(resolved);
  mkdirSync(parent, { recursive: true });
  try {
    return path.join(realpathSync(parent), path.basename(resolved));
  } catch {
    return resolved;
  }
}

function lockMetadata(
  kind: "offline-maintenance" | "online-writer",
  ownerToken: string,
): string {
  return `${JSON.stringify({
    schemaVersion: 1,
    kind,
    pid: process.pid,
    ownerToken,
    createdAt: new Date().toISOString(),
  })}\n`;
}

function onlineWriterPath(targetPath: string, ownerToken: string): string {
  return `${targetPath}${WRITER_MARKER}${process.pid}.${ownerToken}.lock`;
}

function hasOnlineWriterMarker(targetPath: string): boolean {
  const directory = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}${WRITER_MARKER}`;
  try {
    return readdirSync(directory, { withFileTypes: true }).some(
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
    entries = readdirSync(directory, { withFileTypes: true }).filter(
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
    .map((entry) => path.join(directory, entry.name))
    .sort((left, right) => left.localeCompare(right));
}

function inspectRecoverableWriterMarker(
  targetPath: string,
  markerPath: string,
): RecoverableWriterMarker {
  let descriptor: number | undefined;
  try {
    const pathMetadata = lstatSync(markerPath, { bigint: true });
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
    descriptor = openSync(markerPath, constants.O_RDONLY);
    const descriptorState = stableState(
      fstatSync(descriptor, { bigint: true }),
    );
    const pathState = stableState(statSync(markerPath, { bigint: true }));
    if (
      !sameState(descriptorState, pathState) ||
      descriptorState.nlink !== 1n
    ) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    const text = readFileSync(descriptor, "utf8");
    const record = parseOnlineWriterMarker(text);
    const expectedPath =
      `${targetPath}${WRITER_MARKER}${record.pid}.` +
      `${record.ownerToken}.lock`;
    if (markerPath !== expectedPath) {
      throw new OfflineMaintenanceLockError(
        "offline_maintenance_lock_changed",
      );
    }
    assertProcessAbsent(record.pid);
    const result = {
      descriptor,
      lockPath: markerPath,
      pid: record.pid,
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

function parseOnlineWriterMarker(text: string): {
  pid: number;
  ownerToken: string;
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
  const expectedKeys = [
    "createdAt",
    "kind",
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
    value.schemaVersion !== 1 ||
    value.kind !== "online-writer" ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof ownerToken !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      ownerToken,
    ) ||
    typeof createdAt !== "string" ||
    !isCanonicalIsoDate(createdAt)
  ) {
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  return { pid, ownerToken };
}

function assertProcessAbsent(pid: number): void {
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
    metadata = statSync(resourcePath, { bigint: true });
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw new OfflineMaintenanceLockError(
      "offline_maintenance_lock_changed",
    );
  }
  if (
    lstatSync(resourcePath, { bigint: true }).isSymbolicLink() ||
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
    const pathState = stableState(statSync(filePath, { bigint: true }));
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
    const closedPathState = stableState(statSync(filePath, { bigint: true }));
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

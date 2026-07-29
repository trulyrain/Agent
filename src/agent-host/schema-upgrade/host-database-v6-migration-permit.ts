import path from "node:path";

import {
  consumeHostDatabaseV6MigrationPreflightProof,
  type HostDatabaseV6PreflightSnapshot,
} from "./host-database-preflight";

const permits = new WeakSet<object>();
const permitMetadata = new WeakMap<object, PermitMetadata>();

export interface HostDatabaseV6MigrationPermit {
  schemaVersion: 1;
  sourceSchemaVersion: 5;
  targetSchemaVersion: 6;
  sourceIdentity: { byteCount: number; sha256: string };
  backupIdentity: { byteCount: number; sha256: string };
}

export interface HostDatabaseV6ProofPair {
  proof: HostDatabaseV6PreflightSnapshot;
  reverified: HostDatabaseV6PreflightSnapshot;
  databasePath: string;
}

export class HostDatabaseV6MigrationPermitError extends Error {
  constructor(readonly code: "invalid_evidence" | "identity_mismatch") {
    super(
      code === "invalid_evidence"
        ? "The v6 migration evidence is invalid."
        : "The v6 migration source and backup identities do not match.",
    );
    this.name = "HostDatabaseV6MigrationPermitError";
  }
}

interface PermitMetadata {
  sourcePath: string;
  backupPath: string;
  byteCount: number;
  sha256: string;
}

/**
 * Issues an in-memory, single-use permit only after independent exact-v5
 * preflight and reverification of the source and its separate backup.
 */
export async function issueHostDatabaseV6MigrationPermit(input: {
  source: HostDatabaseV6ProofPair;
  backup: HostDatabaseV6ProofPair;
}): Promise<HostDatabaseV6MigrationPermit> {
  assertDistinctPaths(input.source.databasePath, input.backup.databasePath);
  assertSnapshotPair(input.source);
  assertSnapshotPair(input.backup);
  const [sourceAccepted, backupAccepted] = await Promise.all([
    consumeHostDatabaseV6MigrationPreflightProof(
      input.source.proof,
      input.source.reverified,
      input.source.databasePath,
    ),
    consumeHostDatabaseV6MigrationPreflightProof(
      input.backup.proof,
      input.backup.reverified,
      input.backup.databasePath,
    ),
  ]);
  if (!sourceAccepted || !backupAccepted) {
    throw new HostDatabaseV6MigrationPermitError("invalid_evidence");
  }
  if (!sameIdentity(input.source.reverified, input.backup.reverified)) {
    throw new HostDatabaseV6MigrationPermitError("identity_mismatch");
  }

  const identity = input.source.reverified.identity;
  const permit = Object.freeze({
    schemaVersion: 1,
    sourceSchemaVersion: 5,
    targetSchemaVersion: 6,
    sourceIdentity: Object.freeze({ ...identity }),
    backupIdentity: Object.freeze({ ...identity }),
  }) satisfies HostDatabaseV6MigrationPermit;
  permits.add(permit);
  permitMetadata.set(permit, {
    sourcePath: path.resolve(input.source.databasePath),
    backupPath: path.resolve(input.backup.databasePath),
    byteCount: identity.byteCount,
    sha256: identity.sha256,
  });
  return permit;
}

/**
 * Burns the permit on every consume attempt. Fresh evidence must still bind
 * to the exact source/backup paths and bytes used when it was issued.
 */
export async function consumeHostDatabaseV6MigrationPermit(input: {
  permit: HostDatabaseV6MigrationPermit;
  source: HostDatabaseV6ProofPair;
  backup: HostDatabaseV6ProofPair;
}): Promise<boolean> {
  const metadata = permitMetadata.get(input.permit);
  if (!permits.has(input.permit) || !metadata) return false;
  permits.delete(input.permit);
  permitMetadata.delete(input.permit);

  assertSnapshotPair(input.source);
  assertSnapshotPair(input.backup);
  const pathsMatch =
    path.resolve(input.source.databasePath) === metadata.sourcePath &&
    path.resolve(input.backup.databasePath) === metadata.backupPath;
  const identitiesMatch =
    sameIdentity(input.source.reverified, input.backup.reverified) &&
    input.source.reverified.identity.byteCount === metadata.byteCount &&
    input.source.reverified.identity.sha256 === metadata.sha256;
  const [sourceAccepted, backupAccepted] = await Promise.all([
    consumeHostDatabaseV6MigrationPreflightProof(
      input.source.proof,
      input.source.reverified,
      input.source.databasePath,
    ),
    consumeHostDatabaseV6MigrationPreflightProof(
      input.backup.proof,
      input.backup.reverified,
      input.backup.databasePath,
    ),
  ]);
  return pathsMatch && identitiesMatch && sourceAccepted && backupAccepted;
}

function assertSnapshotPair(pair: HostDatabaseV6ProofPair): void {
  if (!sameIdentity(pair.proof, pair.reverified)) {
    throw new HostDatabaseV6MigrationPermitError("identity_mismatch");
  }
}

function assertDistinctPaths(sourcePath: string, backupPath: string): void {
  if (
    typeof sourcePath !== "string" ||
    typeof backupPath !== "string" ||
    sourcePath.trim().length === 0 ||
    backupPath.trim().length === 0 ||
    path.resolve(sourcePath) === path.resolve(backupPath)
  ) {
    throw new HostDatabaseV6MigrationPermitError("invalid_evidence");
  }
}

function sameIdentity(
  left: HostDatabaseV6PreflightSnapshot,
  right: HostDatabaseV6PreflightSnapshot,
): boolean {
  return (
    left.sourceSchemaVersion === 5 &&
    right.sourceSchemaVersion === 5 &&
    left.migrationCount === 5 &&
    right.migrationCount === 5 &&
    left.identity.byteCount === right.identity.byteCount &&
    left.identity.sha256 === right.identity.sha256
  );
}

import path from "node:path";

import {
  consumeHostDatabaseV5MigrationPreflightProof,
  type HostDatabaseV5PreflightSnapshot,
} from "./host-database-preflight";

const permits = new WeakSet<object>();
const permitMetadata = new WeakMap<object, PermitMetadata>();

export interface HostDatabaseV5MigrationPermit {
  schemaVersion: 1;
  sourceSchemaVersion: 4;
  targetSchemaVersion: 5;
  sourceIdentity: { byteCount: number; sha256: string };
  backupIdentity: { byteCount: number; sha256: string };
}

export interface HostDatabaseV5ProofPair {
  proof: HostDatabaseV5PreflightSnapshot;
  reverified: HostDatabaseV5PreflightSnapshot;
  databasePath: string;
}

export class HostDatabaseV5MigrationPermitError extends Error {
  constructor(readonly code: "invalid_evidence" | "identity_mismatch") {
    super(
      code === "invalid_evidence"
        ? "The v5 migration evidence is invalid."
        : "The v5 migration source and backup identities do not match.",
    );
    this.name = "HostDatabaseV5MigrationPermitError";
  }
}

interface PermitMetadata {
  sourcePath: string;
  backupPath: string;
  byteCount: number;
  sha256: string;
}

/**
 * Issues an in-memory, unforgeable candidate permit only after both the source
 * and its separately stored backup pass independent, single-use v5 preflights.
 * The permit is not wired to AgentHostDatabase and cannot migrate anything.
 */
export async function issueHostDatabaseV5MigrationPermit(input: {
  source: HostDatabaseV5ProofPair;
  backup: HostDatabaseV5ProofPair;
}): Promise<HostDatabaseV5MigrationPermit> {
  assertDistinctPaths(input.source.databasePath, input.backup.databasePath);
  assertSnapshotPair(input.source);
  assertSnapshotPair(input.backup);
  const [sourceAccepted, backupAccepted] = await Promise.all([
    consumeHostDatabaseV5MigrationPreflightProof(
      input.source.proof,
      input.source.reverified,
      input.source.databasePath,
    ),
    consumeHostDatabaseV5MigrationPreflightProof(
      input.backup.proof,
      input.backup.reverified,
      input.backup.databasePath,
    ),
  ]);
  if (!sourceAccepted || !backupAccepted) {
    throw new HostDatabaseV5MigrationPermitError("invalid_evidence");
  }
  if (!sameIdentity(input.source.reverified, input.backup.reverified)) {
    throw new HostDatabaseV5MigrationPermitError("identity_mismatch");
  }

  const identity = input.source.reverified.identity;
  const permit = Object.freeze({
    schemaVersion: 1,
    sourceSchemaVersion: 4,
    targetSchemaVersion: 5,
    sourceIdentity: Object.freeze({ ...identity }),
    backupIdentity: Object.freeze({ ...identity }),
  }) satisfies HostDatabaseV5MigrationPermit;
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
 * Consumes a permit exactly once after fresh source and backup preflights.
 * A false result burns the permit and fails closed.
 */
export async function consumeHostDatabaseV5MigrationPermit(input: {
  permit: HostDatabaseV5MigrationPermit;
  source: HostDatabaseV5ProofPair;
  backup: HostDatabaseV5ProofPair;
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
    consumeHostDatabaseV5MigrationPreflightProof(
      input.source.proof,
      input.source.reverified,
      input.source.databasePath,
    ),
    consumeHostDatabaseV5MigrationPreflightProof(
      input.backup.proof,
      input.backup.reverified,
      input.backup.databasePath,
    ),
  ]);
  return pathsMatch && identitiesMatch && sourceAccepted && backupAccepted;
}

function assertSnapshotPair(pair: HostDatabaseV5ProofPair): void {
  if (!sameIdentity(pair.proof, pair.reverified)) {
    throw new HostDatabaseV5MigrationPermitError("identity_mismatch");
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
    throw new HostDatabaseV5MigrationPermitError("invalid_evidence");
  }
}

function sameIdentity(
  left: HostDatabaseV5PreflightSnapshot,
  right: HostDatabaseV5PreflightSnapshot,
): boolean {
  return (
    left.sourceSchemaVersion === 4 &&
    right.sourceSchemaVersion === 4 &&
    left.migrationCount === 4 &&
    right.migrationCount === 4 &&
    left.identity.byteCount === right.identity.byteCount &&
    left.identity.sha256 === right.identity.sha256
  );
}

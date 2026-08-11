import path from "node:path";

import {
  acquireOfflineMaintenanceLock,
  OfflineMaintenanceLockError,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
} from "../offline-maintenance-lock";
import { AgentHostError } from "./errors";

const DATABASE_LINEAGE_NAMESPACE = /^[a-f0-9]{64}$/u;

declare const DATABASE_LINEAGE_LEASE_BRAND: unique symbol;

export interface DatabaseLineageLease {
  readonly [DATABASE_LINEAGE_LEASE_BRAND]: true;
}

const records = new WeakMap<DatabaseLineageLease, OfflineMaintenanceLock>();

/**
 * Holds one machine-local, process-bound execution lease for a durable DB
 * lineage. The resource name is derived from the DB-internal lineage UUID,
 * never from the current database path, so moving or copying the database
 * cannot create a second live scheduler/runtime owner on this machine.
 */
export function acquireDatabaseLineageLease(
  leaseDirectory: string,
  namespaceId: string,
): DatabaseLineageLease {
  if (!path.isAbsolute(leaseDirectory)) {
    throw invalidConfiguration(
      "The database lineage lease directory must be absolute.",
    );
  }
  if (!DATABASE_LINEAGE_NAMESPACE.test(namespaceId)) {
    throw invalidConfiguration("The database lineage namespace is invalid.");
  }
  const resourcePath = path.join(
    path.resolve(leaseDirectory),
    `${namespaceId}.lineage`,
  );
  try {
    const lock = acquireOfflineMaintenanceLock(resourcePath);
    const lease = Object.freeze({}) as DatabaseLineageLease;
    records.set(lease, lock);
    return lease;
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) {
      throw new AgentHostError(
        "database_lineage_in_use",
        "This database lineage is already active or its execution lease cannot be verified.",
        503,
        { cause: error },
      );
    }
    throw error;
  }
}

export function releaseDatabaseLineageLease(
  lease: DatabaseLineageLease,
): void {
  const lock = records.get(lease);
  if (!lock) return;
  try {
    releaseOfflineMaintenanceLock(lock);
    records.delete(lease);
  } catch (error) {
    if (error instanceof OfflineMaintenanceLockError) {
      throw new AgentHostError(
        "database_lineage_lease_changed",
        "The database lineage execution lease changed while it was held.",
        503,
        { cause: error },
      );
    }
    throw error;
  }
}

function invalidConfiguration(message: string): AgentHostError {
  return new AgentHostError("invalid_configuration", message, 500);
}

import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  inspectMaintenanceState,
  type MaintenanceInspectInput,
  type MaintenanceInspectProjection,
} from "./maintenance-inspect";

export type MaintenanceStartupGateCode =
  | "maintenance_not_present"
  | "migration_active";

export interface MaintenanceStartupGateResult {
  schemaVersion: 1;
  status: "allowed";
  code: MaintenanceStartupGateCode;
}

export class MaintenanceStartupGateError extends Error {
  readonly code = "maintenance_startup_blocked";

  constructor() {
    super(
      "Agent Host startup is blocked until offline maintenance reaches an exact active state.",
    );
    this.name = "MaintenanceStartupGateError";
  }
}

export interface MaintenanceStartupGateInput {
  ariStorePath: string;
  hostDatabasePath: string;
  environment?: NodeJS.ProcessEnv;
}

export interface MaintenanceStartupGateDependencies {
  inspect?: (
    input: MaintenanceInspectInput,
  ) => Promise<MaintenanceInspectProjection>;
  readDirectoryNames?: (directoryPath: string) => Promise<readonly string[]>;
}

/**
 * Preserves first-run and pre-maintenance v4 compatibility, but once any
 * migration/restore evidence exists only the inspector's exact active graph
 * may start the Host. The subsequent online-writer lease serializes startup
 * against every cooperative offline maintenance operation.
 */
export async function assertMaintenanceStartupAllowed(
  input: MaintenanceStartupGateInput,
  dependencies: MaintenanceStartupGateDependencies = {},
): Promise<MaintenanceStartupGateResult> {
  const paths = normalizeInput(input);
  const readDirectoryNames =
    dependencies.readDirectoryNames ?? defaultReadDirectoryNames;
  let names: readonly string[];
  try {
    names = await readDirectoryNames(path.dirname(paths.hostDatabasePath));
  } catch {
    throw new MaintenanceStartupGateError();
  }
  if (!hasMaintenanceEvidence(names, path.basename(paths.hostDatabasePath))) {
    return allowed("maintenance_not_present");
  }

  const inspect = dependencies.inspect ?? inspectMaintenanceState;
  let inspection: MaintenanceInspectProjection;
  try {
    inspection = await inspect({
      ariStorePath: paths.ariStorePath,
      hostDatabasePath: paths.hostDatabasePath,
      environment: input.environment ?? process.env,
    });
  } catch {
    throw new MaintenanceStartupGateError();
  }
  if (
    inspection.schemaVersion !== 1 ||
    inspection.status !== "active" ||
    inspection.code !== "migration_active"
  ) {
    throw new MaintenanceStartupGateError();
  }
  return allowed("migration_active");
}

function normalizeInput(input: MaintenanceStartupGateInput): {
  ariStorePath: string;
  hostDatabasePath: string;
} {
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.ariStorePath !== "string" ||
    input.ariStorePath.trim().length === 0 ||
    input.ariStorePath.includes("\0") ||
    typeof input.hostDatabasePath !== "string" ||
    input.hostDatabasePath.trim().length === 0 ||
    input.hostDatabasePath.includes("\0")
  ) {
    throw new MaintenanceStartupGateError();
  }
  return {
    ariStorePath: path.resolve(input.ariStorePath),
    hostDatabasePath: path.resolve(input.hostDatabasePath),
  };
}

async function defaultReadDirectoryNames(
  directoryPath: string,
): Promise<readonly string[]> {
  try {
    return await readdir(directoryPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
}

function hasMaintenanceEvidence(
  names: readonly string[],
  hostDatabaseBasename: string,
): boolean {
  const host = hostDatabaseBasename.toLowerCase();
  const legacyReceipt = `${host}.v4-upgrade-receipt.json`;
  const backupPrefix = `${host}.pre-v`;
  const restorePrefix = `${host}.restore.`;
  const temporaryRestorePrefix = `.${restorePrefix}`;
  return names.some((name) => {
    const normalized = name.toLowerCase();
    return (
      normalized.startsWith("ari-schema-upgrade.") ||
      normalized.startsWith(".ari-schema-upgrade.") ||
      normalized === legacyReceipt ||
      (normalized.startsWith(backupPrefix) &&
        normalized.endsWith("-to-v4.bak")) ||
      normalized.startsWith(restorePrefix) ||
      normalized.startsWith(temporaryRestorePrefix)
    );
  });
}

function allowed(
  code: MaintenanceStartupGateCode,
): MaintenanceStartupGateResult {
  return Object.freeze({ schemaVersion: 1, status: "allowed", code });
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? String((error as Error & { code?: unknown }).code)
    : undefined;
}

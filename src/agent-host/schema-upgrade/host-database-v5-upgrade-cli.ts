import path from "node:path";

import { canonicalJson } from "../canonical";
import {
  coordinateHostDatabaseV5Rollback,
  coordinateHostDatabaseV5Upgrade,
  HostDatabaseV5UpgradeError,
  type HostDatabaseV5RollbackReceipt,
  type HostDatabaseV5UpgradeReceipt,
} from "./host-database-v5-upgrade";

export interface HostDatabaseV5UpgradeCliResult {
  exitCode: 0 | 2 | 3;
  stdout: string;
}

export interface HostDatabaseV5UpgradeCliOptions {
  environment?: NodeJS.ProcessEnv;
  upgrade?: (input: {
    databasePath: string;
  }) => Promise<HostDatabaseV5UpgradeReceipt>;
}

export interface HostDatabaseV5RollbackCliOptions {
  environment?: NodeJS.ProcessEnv;
  rollback?: (input: {
    databasePath: string;
  }) => Promise<HostDatabaseV5RollbackReceipt>;
}

/**
 * Safe, non-interactive dispatcher for an explicitly requested offline
 * v4 -> v5 upgrade. The database path is accepted only from the private
 * process environment and is never returned to stdout.
 */
export async function runHostDatabaseV5UpgradeCli(
  argv: readonly string[],
  options: HostDatabaseV5UpgradeCliOptions = {},
): Promise<HostDatabaseV5UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "upgrade_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "upgrade_configuration_invalid");
  }
  try {
    const receipt = await (
      options.upgrade ?? coordinateHostDatabaseV5Upgrade
    )({ databasePath });
    return Object.freeze({
      exitCode: 0,
      stdout: `${canonicalJson({
        schemaVersion: 1,
        ok: true,
        receipt,
      })}\n`,
    });
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV5UpgradeError
        ? error.code
        : "upgrade_failed",
    );
  }
}

export async function runHostDatabaseV5RollbackCli(
  argv: readonly string[],
  options: HostDatabaseV5RollbackCliOptions = {},
): Promise<HostDatabaseV5UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "rollback_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "rollback_configuration_invalid");
  }
  try {
    const receipt = await (
      options.rollback ?? coordinateHostDatabaseV5Rollback
    )({ databasePath });
    return Object.freeze({
      exitCode: 0,
      stdout: `${canonicalJson({
        schemaVersion: 1,
        ok: true,
        receipt,
      })}\n`,
    });
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV5UpgradeError
        ? error.code
        : "rollback_failed",
    );
  }
}

function validDatabasePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    !value.startsWith("\\\\") &&
    !/[\0\r\n]/u.test(value)
  );
}

function failure(exitCode: 2 | 3, code: string): HostDatabaseV5UpgradeCliResult {
  return Object.freeze({
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ok: false, code })}\n`,
  });
}

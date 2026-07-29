import path from "node:path";

import { canonicalJson } from "../canonical";
import {
  coordinateHostDatabaseV7Rollback,
  coordinateHostDatabaseV7Upgrade,
  HostDatabaseV7UpgradeError,
  type HostDatabaseV7RollbackReceipt,
  type HostDatabaseV7UpgradeReceipt,
} from "./host-database-v7-upgrade";

export interface HostDatabaseV7UpgradeCliResult {
  exitCode: 0 | 2 | 3;
  stdout: string;
}

export async function runHostDatabaseV7UpgradeCli(
  argv: readonly string[],
  options: {
    environment?: NodeJS.ProcessEnv;
    upgrade?: (input: {
      databasePath: string;
    }) => Promise<HostDatabaseV7UpgradeReceipt>;
  } = {},
): Promise<HostDatabaseV7UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "upgrade_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "upgrade_configuration_invalid");
  }
  try {
    const receipt = await (
      options.upgrade ?? coordinateHostDatabaseV7Upgrade
    )({ databasePath });
    return success(receipt);
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV7UpgradeError
        ? error.code
        : "upgrade_failed",
    );
  }
}

export async function runHostDatabaseV7RollbackCli(
  argv: readonly string[],
  options: {
    environment?: NodeJS.ProcessEnv;
    rollback?: (input: {
      databasePath: string;
    }) => Promise<HostDatabaseV7RollbackReceipt>;
  } = {},
): Promise<HostDatabaseV7UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "rollback_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "rollback_configuration_invalid");
  }
  try {
    const receipt = await (
      options.rollback ?? coordinateHostDatabaseV7Rollback
    )({ databasePath });
    return success(receipt);
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV7UpgradeError
        ? error.code
        : "rollback_failed",
    );
  }
}

function success(
  receipt: HostDatabaseV7UpgradeReceipt | HostDatabaseV7RollbackReceipt,
): HostDatabaseV7UpgradeCliResult {
  return {
    exitCode: 0,
    stdout: `${canonicalJson({
      schemaVersion: 1,
      ok: true,
      receipt,
    })}\n`,
  };
}

function failure(
  exitCode: 2 | 3,
  code: string,
): HostDatabaseV7UpgradeCliResult {
  return {
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ok: false, code })}\n`,
  };
}

function validDatabasePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    !value.startsWith("\\\\") &&
    !/[\0\r\n]/u.test(value)
  );
}

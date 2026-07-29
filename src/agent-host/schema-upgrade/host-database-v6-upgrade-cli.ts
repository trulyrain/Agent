import path from "node:path";

import { canonicalJson } from "../canonical";
import {
  coordinateHostDatabaseV6Rollback,
  coordinateHostDatabaseV6Upgrade,
  HostDatabaseV6UpgradeError,
  type HostDatabaseV6RollbackReceipt,
  type HostDatabaseV6UpgradeReceipt,
} from "./host-database-v6-upgrade";

export interface HostDatabaseV6UpgradeCliResult {
  exitCode: 0 | 2 | 3;
  stdout: string;
}

export async function runHostDatabaseV6UpgradeCli(
  argv: readonly string[],
  options: {
    environment?: NodeJS.ProcessEnv;
    upgrade?: (input: {
      databasePath: string;
    }) => Promise<HostDatabaseV6UpgradeReceipt>;
  } = {},
): Promise<HostDatabaseV6UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "upgrade_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "upgrade_configuration_invalid");
  }
  try {
    const receipt = await (
      options.upgrade ?? coordinateHostDatabaseV6Upgrade
    )({ databasePath });
    return success(receipt);
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV6UpgradeError
        ? error.code
        : "upgrade_failed",
    );
  }
}

export async function runHostDatabaseV6RollbackCli(
  argv: readonly string[],
  options: {
    environment?: NodeJS.ProcessEnv;
    rollback?: (input: {
      databasePath: string;
    }) => Promise<HostDatabaseV6RollbackReceipt>;
  } = {},
): Promise<HostDatabaseV6UpgradeCliResult> {
  if (argv.length !== 0) return failure(2, "rollback_command_invalid");
  const databasePath = options.environment?.ARI_AGENT_HOST_DB;
  if (!validDatabasePath(databasePath)) {
    return failure(2, "rollback_configuration_invalid");
  }
  try {
    const receipt = await (
      options.rollback ?? coordinateHostDatabaseV6Rollback
    )({ databasePath });
    return success(receipt);
  } catch (error) {
    return failure(
      3,
      error instanceof HostDatabaseV6UpgradeError
        ? error.code
        : "rollback_failed",
    );
  }
}

function success(
  receipt: HostDatabaseV6UpgradeReceipt | HostDatabaseV6RollbackReceipt,
): HostDatabaseV6UpgradeCliResult {
  return Object.freeze({
    exitCode: 0,
    stdout: `${canonicalJson({
      schemaVersion: 1,
      ok: true,
      receipt,
    })}\n`,
  });
}

function failure(
  exitCode: 2 | 3,
  code: string,
): HostDatabaseV6UpgradeCliResult {
  return Object.freeze({
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ok: false, code })}\n`,
  });
}

function validDatabasePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    path.isAbsolute(value) &&
    !value.startsWith("\\\\") &&
    !/[\0\r\n]/u.test(value)
  );
}

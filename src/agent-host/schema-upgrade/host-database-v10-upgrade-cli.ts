import path from "node:path";

import { canonicalJson } from "../canonical";
import {
  coordinateHostDatabaseV10Rollback,
  coordinateHostDatabaseV10Upgrade,
  HostDatabaseV10UpgradeError,
} from "./host-database-v10-upgrade";

export async function runHostDatabaseV10UpgradeCli(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
) {
  return run("upgrade", argv, environment);
}

export async function runHostDatabaseV10RollbackCli(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
) {
  return run("rollback", argv, environment);
}

async function run(
  mode: "upgrade" | "rollback",
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<{ exitCode: 0 | 2 | 3; stdout: string }> {
  const databasePath = environment.ARI_AGENT_HOST_DB;
  if (
    argv.length !== 0 ||
    typeof databasePath !== "string" ||
    !path.isAbsolute(databasePath) ||
    databasePath.startsWith("\\\\") ||
    /[\0\r\n]/u.test(databasePath)
  ) {
    return result(2, {
      ok: false,
      code: `${mode}_configuration_invalid`,
    });
  }
  try {
    const receipt = mode === "upgrade"
      ? await coordinateHostDatabaseV10Upgrade({ databasePath })
      : await coordinateHostDatabaseV10Rollback({ databasePath });
    return result(0, { ok: true, receipt });
  } catch (error) {
    return result(3, {
      ok: false,
      code: error instanceof HostDatabaseV10UpgradeError
        ? error.code
        : `${mode}_failed`,
    });
  }
}

function result(
  exitCode: 0 | 2 | 3,
  value: Record<string, unknown>,
) {
  return {
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ...value })}\n`,
  };
}

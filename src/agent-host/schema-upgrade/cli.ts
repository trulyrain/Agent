import { canonicalJson } from "../canonical";
import {
  MaintenanceInspectError,
  inspectMaintenanceState,
  type MaintenanceInspectInput,
  type MaintenanceInspectProjection,
} from "./maintenance-inspect";

export type MaintenanceCliErrorCode =
  | "maintenance_command_invalid"
  | "maintenance_command_disabled"
  | "inspect_failed";

export interface MaintenanceCliResult {
  exitCode: 0 | 2 | 3;
  stdout: string;
}

export interface MaintenanceCliOptions {
  environment?: NodeJS.ProcessEnv;
  inspectInput?: Omit<MaintenanceInspectInput, "environment">;
  inspect?: (
    input: MaintenanceInspectInput,
  ) => Promise<MaintenanceInspectProjection>;
}

/**
 * Pure command dispatcher for the maintenance CLI. It never writes stdout
 * itself and has no apply/restore implementation. A future launcher can emit
 * the returned single safe JSON line without receiving internal errors.
 */
export async function runMaintenanceCli(
  argv: readonly string[],
  options: MaintenanceCliOptions = {},
): Promise<MaintenanceCliResult> {
  const command = argv[0];
  if (command === "apply" || command === "restore") {
    return cliError(3, "maintenance_command_disabled");
  }
  if (command !== "inspect" || argv.length !== 1) {
    return cliError(2, "maintenance_command_invalid");
  }
  const inspect = options.inspect ?? inspectMaintenanceState;
  try {
    const result = await inspect({
      ...options.inspectInput,
      environment: options.environment ?? process.env,
    });
    return Object.freeze({
      exitCode: 0,
      stdout: `${canonicalJson({
        schemaVersion: 1,
        ok: true,
        status: result.status,
        code: result.code,
      })}\n`,
    });
  } catch (error) {
    return cliError(
      2,
      error instanceof MaintenanceInspectError
        ? error.code
        : "inspect_failed",
    );
  }
}

function cliError(
  exitCode: 2 | 3,
  code: MaintenanceCliErrorCode | MaintenanceInspectError["code"],
): MaintenanceCliResult {
  return Object.freeze({
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ok: false, code })}\n`,
  });
}

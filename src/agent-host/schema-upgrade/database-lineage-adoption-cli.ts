import path from "node:path";

import { canonicalJson } from "../canonical";
import {
  coordinateDatabaseLineageAdoption,
  coordinateDatabaseLineageQuarantine,
  DatabaseLineageAdoptionError,
  preflightDatabaseLineageAdoption,
  preflightDatabaseLineageQuarantine,
} from "./database-lineage-adoption";

export function runDatabaseLineageAdoptionCli(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): { exitCode: 0 | 2 | 3; stdout: string } {
  const mode = argv.length === 1 ? argv[0] : undefined;
  if (
    mode !== "preflight" &&
    mode !== "apply" &&
    mode !== "quarantine-preflight" &&
    mode !== "quarantine-apply"
  ) {
    return result(2, { ok: false, code: "invalid_configuration" });
  }
  const canonicalDatabasePath = checkedPath(
    environment.ARI_LINEAGE_CANONICAL_DB,
  );
  const candidateDatabasePath = checkedPath(
    environment.ARI_LINEAGE_CANDIDATE_DB,
  );
  const candidateRequestDirectory = checkedPath(
    environment.ARI_LINEAGE_CANDIDATE_REQUEST_DIR,
  );
  if (
    !canonicalDatabasePath ||
    !candidateDatabasePath ||
    !candidateRequestDirectory
  ) return result(2, { ok: false, code: "invalid_configuration" });
  try {
    const common = {
      canonicalDatabasePath,
      candidateDatabasePath,
      candidateRequestDirectory,
    };
    if (mode === "preflight" || mode === "quarantine-preflight") {
      return result(0, {
        ok: true,
        preflight: mode === "preflight"
          ? preflightDatabaseLineageAdoption(common)
          : preflightDatabaseLineageQuarantine(common),
      });
    }
    const confirmationToken = mode === "apply"
      ? environment.ARI_LINEAGE_ADOPTION_CONFIRMATION
      : environment.ARI_LINEAGE_QUARANTINE_CONFIRMATION;
    if (!/^[a-f0-9]{64}$/u.test(confirmationToken ?? "")) {
      return result(2, { ok: false, code: "confirmation_required" });
    }
    return result(0, {
      ok: true,
      receipt: mode === "apply"
        ? coordinateDatabaseLineageAdoption({
            ...common,
            confirmationToken: confirmationToken as string,
          })
        : coordinateDatabaseLineageQuarantine({
            ...common,
            confirmationToken: confirmationToken as string,
          }),
    });
  } catch (error) {
    return result(3, {
      ok: false,
      code: error instanceof DatabaseLineageAdoptionError
        ? error.code
        : "adoption_failed",
    });
  }
}

function checkedPath(value: string | undefined): string | undefined {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    value.startsWith("\\\\") ||
    /[\0\r\n]/u.test(value)
  ) return undefined;
  return path.resolve(value);
}

function result(
  exitCode: 0 | 2 | 3,
  value: Record<string, unknown>,
): { exitCode: 0 | 2 | 3; stdout: string } {
  return {
    exitCode,
    stdout: `${canonicalJson({ schemaVersion: 1, ...value })}\n`,
  };
}

import path from "node:path";
import process from "node:process";

import { recoverStaleOnlineWriterMarkers } from "../.ari-build/offline-maintenance-lock.js";

const databasePath = path.resolve(
  process.argv[2] ||
    process.env.ARI_AGENT_HOST_DB ||
    path.join(
      process.env.LOCALAPPDATA || "",
      "Ari",
      "agent-host",
      "ari-agent-host.db",
    ),
);

try {
  const result = recoverStaleOnlineWriterMarkers(databasePath);
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      recovered: result.recovered,
    })}\n`,
  );
} catch (error) {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "offline_maintenance_lock_changed";
  process.stderr.write(
    `${JSON.stringify({
      schemaVersion: 1,
      recovered: 0,
      error: code,
    })}\n`,
  );
  process.exitCode = 1;
}

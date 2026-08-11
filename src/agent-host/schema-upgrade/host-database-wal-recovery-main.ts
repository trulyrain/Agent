import os from "node:os";
import path from "node:path";

import {
  HostDatabaseWalRecoveryError,
  recoverStoppedHostDatabaseWal,
} from "./host-database-wal-recovery";

const databasePath = process.env.ARI_AGENT_HOST_DB?.trim() || path.join(
  process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local"),
  "Ari",
  "agent-host",
  "ari-agent-host.db",
);

void recoverStoppedHostDatabaseWal({ databasePath }).then((receipt) => {
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}).catch((error) => {
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    recovered: false,
    code: error instanceof HostDatabaseWalRecoveryError
      ? error.code
      : "checkpoint_failed",
    writesPerformed: false,
    secretsRead: false,
  })}\n`);
  process.exitCode = 2;
});

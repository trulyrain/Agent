import path from "node:path";
import process from "node:process";

import Database from "better-sqlite3";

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
const database = new Database(databasePath, {
  readonly: true,
  fileMustExist: true,
});

try {
  const activeSessions = database.prepare(
    `SELECT session_id AS sessionId,
            state,
            generation,
            owner_id AS ownerId,
            scheduler_epoch AS schedulerEpoch,
            version,
            last_output_sequence AS lastOutputSequence,
            failure_code AS failureCode,
            created_at AS createdAt,
            updated_at AS updatedAt
       FROM runtime_sessions
      WHERE state IN ('queued', 'starting', 'running', 'cancelling')
      ORDER BY created_at, session_id`,
  ).all();
  const sessionControllers = database.prepare(
    `SELECT session_id AS sessionId,
            generation,
            state,
            controller_version AS controllerVersion,
            owner_host_id AS ownerId,
            scheduler_epoch AS schedulerEpoch,
            root_pid AS rootPid,
            proof_kind AS emptyProofKind
       FROM runtime_controllers
      WHERE session_id IN (
        SELECT session_id
          FROM runtime_sessions
         WHERE state IN ('queued', 'starting', 'running', 'cancelling')
      )
      ORDER BY session_id, generation`,
  ).all();
  const nonEmptyControllerCount = database.prepare(
    `SELECT COUNT(*) AS count
       FROM runtime_controllers
      WHERE state <> 'empty'`,
  ).get().count;
  console.log(JSON.stringify({
    schemaVersion: 1,
    activeSessions,
    sessionControllers,
    nonEmptyControllerCount,
  }));
} finally {
  database.close();
}

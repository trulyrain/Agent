import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { canonicalJson, payloadHash, sha256 } from "../canonical";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import {
  RuntimeControllerJournalV5,
  type ArmRuntimeControllerInput,
  type RuntimeControllerFence,
} from "./controller-journal-v5";
import { RUNTIME_CONTROLLER_SCHEMA_V5_SQL } from "./controller-schema-v5";

const T0 = "2026-07-22T00:00:00.000Z";
const T1 = "2026-07-22T00:00:01.000Z";
const T2 = "2026-07-22T00:00:02.000Z";
const T3 = "2026-07-22T00:00:03.000Z";
const NOW_MS = Date.parse(T0);

describe("detached durable runtime controller journal v5", () => {
  it("atomically arms, resumes, terminates, empties, and emits bounded outbox state", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);

    expect(journal.arm(armInput())).toMatchObject({
      state: "armed-suspended",
      controllerVersion: 1,
      armNonceHash: sha256("arm-nonce"),
    });
    expect(journal.resume(transition(1, T1))).toMatchObject({
      state: "running",
      controllerVersion: 2,
      resumedAt: T1,
    });
    expect(journal.beginTermination(transition(2, T2))).toMatchObject({
      state: "terminating",
      controllerVersion: 3,
      terminatingAt: T2,
    });
    expect(journal.finalizeRuntimeAfterEmptyProof(emptyInput(3, T3))).toMatchObject({
      terminalState: "interrupted",
      controllerVersion: 4,
    });

    const events = database.prepare(
      `SELECT aggregate_type, aggregate_id, aggregate_version,
              event_type, payload_json
       FROM outbox_events ORDER BY sequence`,
    ).all() as Array<Record<string, unknown>>;
    expect(events).toHaveLength(5);
    expect(events.map(({ event_type }) => event_type)).toEqual([
      "runtime.controller.armed-suspended",
      "runtime.controller.running",
      "runtime.controller.terminating",
      "runtime.controller.empty",
      "runtime.session.interrupted",
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("arm-nonce");
    expect(serialized).not.toContain("broker-proof");
    expect(serialized).not.toContain(sha256("arm-nonce"));
    expect(serialized).not.toContain("controller_capability");
    database.close();
  });

  it("rolls back arm and outbox together when the session is not active", () => {
    const database = fixture({ sessionState: "failed" });
    const journal = new RuntimeControllerJournalV5(database);

    expect(() => journal.arm(armInput())).toThrow(AgentHostIntegrityError);
    expect(count(database, "runtime_controllers")).toBe(0);
    expect(count(database, "outbox_events")).toBe(0);
    database.close();
  });

  it("accepts only canonical nonzero Windows FILETIME process identities", () => {
    for (const rootCreationTime of [
      T0,
      "0",
      "01",
      "18446744073709551616",
      "not-a-filetime",
    ]) {
      const database = fixture();
      const journal = new RuntimeControllerJournalV5(database);
      expect(() =>
        journal.arm({
          ...armInput(),
          rootCreationTime,
        }),
      ).toThrow(TypeError);
      expect(count(database, "runtime_controllers")).toBe(0);
      expect(count(database, "outbox_events")).toBe(0);
      database.close();
    }
  });

  it("rejects stale CAS and expired or PID-reused Host fences without mutation", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    const before = journal.get("runtime-session-1", 1);
    const eventCount = count(database, "outbox_events");

    expect(() => journal.resume(transition(2, T1))).toThrow(AgentHostConflictError);
    expect(() => journal.resume({
      ...transition(1, T1),
      hostCreationTime: "2026-07-21T00:00:00.000Z",
    })).toThrow(AgentHostConflictError);
    database.prepare(
      "UPDATE scheduler_leases SET expires_at_ms = ? WHERE lease_name = 'scheduler'",
    ).run(NOW_MS);
    expect(() => journal.resume(transition(1, T1))).toThrow(AgentHostConflictError);

    expect(journal.get("runtime-session-1", 1)).toEqual(before);
    expect(count(database, "outbox_events")).toBe(eventCount);
    database.close();
  });

  it("claims recovery only with a newer current fence and transfers transition authority", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    installRecoveryFence(database);

    const recoveryFence = fence({
      hostId: "host-recovery",
      hostCreationTime: T1,
      schedulerEpoch: 2,
    });
    expect(journal.claimRecovery({
      ...recoveryFence,
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 1,
      timestamp: T1,
      recoveryNonceHash: sha256("recovery-nonce"),
      recoveryClaimHash: sha256("recovery-claim"),
    })).toMatchObject({
      recoveryOwnerId: "host-recovery",
      recoveryEpoch: 2,
      controllerVersion: 2,
    });

    expect(() => journal.beginTermination(transition(2, T2))).toThrow(
      AgentHostConflictError,
    );
    expect(journal.beginTermination({
      ...recoveryFence,
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 2,
      timestamp: T2,
    })).toMatchObject({ state: "terminating", controllerVersion: 3 });
    database.close();
  });

  it("rejects a same-epoch recovery claim replay", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    installRecoveryFence(database);
    const recovery = {
      ...fence({ hostId: "host-recovery", hostCreationTime: T1, schedulerEpoch: 2 }),
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 1,
      timestamp: T1,
      recoveryNonceHash: sha256("recovery-nonce"),
      recoveryClaimHash: sha256("recovery-claim"),
    };
    journal.claimRecovery(recovery);

    expect(() => journal.claimRecovery({
      ...recovery,
      expectedVersion: 2,
      timestamp: T2,
    })).toThrow(AgentHostConflictError);
    expect(count(database, "outbox_events")).toBe(2);
    database.close();
  });

  it("allows a later Host to recover a controller after the first recovery Host crashes", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    installRecoveryFence(database);
    journal.claimRecovery({
      ...fence({ hostId: "host-recovery", hostCreationTime: T1, schedulerEpoch: 2 }),
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 1,
      timestamp: T1,
      recoveryNonceHash: sha256("recovery-nonce"),
      recoveryClaimHash: sha256("recovery-claim"),
    });
    installSecondRecoveryFence(database);

    expect(journal.claimRecovery({
      ...fence({ hostId: "host-recovery-2", hostCreationTime: T2, schedulerEpoch: 3 }),
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 2,
      timestamp: T2,
      recoveryNonceHash: sha256("recovery-nonce-2"),
      recoveryClaimHash: sha256("recovery-claim-2"),
    })).toMatchObject({
      recoveryOwnerId: "host-recovery-2",
      recoveryEpoch: 3,
      controllerVersion: 3,
    });
    expect(database.prepare(
      "SELECT recovery_epoch FROM runtime_controller_recovery_claims ORDER BY recovery_epoch",
    ).all()).toEqual([{ recovery_epoch: 2 }, { recovery_epoch: 3 }]);
    database.close();
  });

  it("lists only bounded non-empty controllers whose original lease is stale", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    expect(journal.listRecoveryCandidates(NOW_MS)).toEqual([]);

    database.prepare(
      "UPDATE scheduler_leases SET expires_at_ms = ? WHERE lease_name = 'scheduler'",
    ).run(NOW_MS);
    expect(journal.listRecoveryCandidates(NOW_MS)).toHaveLength(1);
    expect(() => journal.listRecoveryCandidates(NOW_MS, 101)).toThrow(TypeError);
    database.close();
  });

  it("fails closed and rolls back when the durable outbox contract is unavailable", () => {
    const database = fixture();
    database.exec("DROP TABLE outbox_events");
    const journal = new RuntimeControllerJournalV5(database);

    expect(() => journal.arm(armInput())).toThrow(AgentHostIntegrityError);
    expect(count(database, "runtime_controllers")).toBe(0);
    database.close();
  });

  it("atomically commits an exact sealed terminal result after storing empty proof", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    database.prepare(
      "UPDATE runtime_sessions SET result_consumer = 'ari-runtime-chat-v1' WHERE session_id = ?",
    ).run("runtime-session-1");
    insertTerminalCommit(database);
    const input = emptyInput(1, T1);

    expect(journal.finalizeRuntimeAfterEmptyProof(input)).toMatchObject({
      controllerVersion: 2,
      sessionVersion: 2,
      terminalState: "completed",
      terminalEvidence: "sealed-commit",
      replayed: false,
    });
    expect(database.prepare(
      `SELECT state, version, exit_code, final_response_json,
              reported_usage_json, completed_at
       FROM runtime_sessions WHERE session_id = ?`,
    ).get("runtime-session-1")).toEqual({
      state: "completed",
      version: 2,
      exit_code: 0,
      final_response_json: '{"text":"safe-result"}',
      reported_usage_json: '{"inputTokens":10,"outputTokens":5}',
      completed_at: T1,
    });
    expect(database.prepare(
      "SELECT state, lease_owner_id, lease_epoch FROM queue_jobs",
    ).get()).toEqual({ state: "completed", lease_owner_id: null, lease_epoch: null });
    expect(database.prepare(
      `SELECT commit_state, committed_session_version, outbox_sequence
       FROM runtime_terminal_commits`,
    ).get()).toMatchObject({ commit_state: "committed", committed_session_version: 2 });
    expect(count(database, "runtime_terminal_deliveries")).toBe(1);
    expect(count(database, "outbox_events")).toBe(3);
    expect(
      JSON.parse(
        (
          database
            .prepare(
              `SELECT payload_json FROM outbox_events
               WHERE event_type = 'runtime.session.completed'`,
            )
            .get() as { payload_json: string }
        ).payload_json,
      ),
    ).toEqual({
      sessionId: "runtime-session-1",
      state: "completed",
      generation: 1,
      exitCode: 0,
    });

    expect(journal.finalizeRuntimeAfterEmptyProof(input)).toMatchObject({
      terminalState: "completed",
      replayed: true,
    });
    expect(count(database, "outbox_events")).toBe(3);
    database.close();
  });

  it("converges to interrupted instead of inferring success when no terminal commit exists", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());

    expect(journal.finalizeRuntimeAfterEmptyProof(emptyInput(1, T1))).toMatchObject({
      terminalState: "interrupted",
      terminalEvidence: "missing-terminal-commit",
    });
    expect(database.prepare(
      `SELECT state, failure_code, final_response_json,
              reported_usage_json, interrupted_at
       FROM runtime_sessions WHERE session_id = ?`,
    ).get("runtime-session-1")).toEqual({
      state: "interrupted",
      failure_code: "runtime_terminal_commit_unavailable",
      final_response_json: null,
      reported_usage_json: "{}",
      interrupted_at: T1,
    });
    expect(database.prepare("SELECT state FROM queue_jobs").get()).toEqual({ state: "failed" });
    expect(count(database, "runtime_terminal_commits")).toBe(0);
    database.close();
  });

  it("rejects a mismatched sealed commit without falling back to interrupted", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    insertTerminalCommit(database, { ownerId: "different-owner" });

    expect(() => journal.finalizeRuntimeAfterEmptyProof(emptyInput(1, T1))).toThrow(
      AgentHostIntegrityError,
    );
    expect(journal.get("runtime-session-1", 1)).toMatchObject({ state: "armed-suspended" });
    expect(database.prepare(
      "SELECT state, version FROM runtime_sessions WHERE session_id = ?",
    ).get("runtime-session-1")).toEqual({ state: "starting", version: 1 });
    expect(database.prepare("SELECT state FROM queue_jobs").get()).toEqual({ state: "running" });
    expect(count(database, "outbox_events")).toBe(1);
    database.close();
  });

  it("rejects a sealed terminal payload whose sanitized result changed after sealing", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    insertTerminalCommit(database);
    database.prepare(
      "UPDATE runtime_terminal_commits SET final_response_json = ? WHERE session_id = ?",
    ).run('{"text":"changed-after-seal"}', "runtime-session-1");

    expect(() => journal.finalizeRuntimeAfterEmptyProof(emptyInput(1, T1))).toThrow(
      /failed its integrity check/iu,
    );
    expect(journal.get("runtime-session-1", 1)).toMatchObject({ state: "armed-suspended" });
    expect(count(database, "outbox_events")).toBe(1);
    database.close();
  });

  it("rejects replay when a committed terminal payload no longer matches its seal", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    insertTerminalCommit(database);
    const input = emptyInput(1, T1);
    journal.finalizeRuntimeAfterEmptyProof(input);
    database.prepare(
      "UPDATE runtime_terminal_commits SET reported_usage_json = ? WHERE session_id = ?",
    ).run('{"inputTokens":999}', "runtime-session-1");

    expect(() => journal.finalizeRuntimeAfterEmptyProof(input)).toThrow(
      /failed its integrity check/iu,
    );
    expect(count(database, "outbox_events")).toBe(3);
    database.close();
  });

  it("rolls back empty, session, job, and outbox when terminal delivery cannot be inserted", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    database.prepare(
      "UPDATE runtime_sessions SET result_consumer = 'ari-runtime-chat-v1' WHERE session_id = ?",
    ).run("runtime-session-1");
    database.prepare("DELETE FROM runtime_terminal_consumers").run();
    insertTerminalCommit(database);

    expect(() => journal.finalizeRuntimeAfterEmptyProof(emptyInput(1, T1))).toThrow(
      AgentHostIntegrityError,
    );
    expect(journal.get("runtime-session-1", 1)).toMatchObject({
      state: "armed-suspended",
      controllerVersion: 1,
    });
    expect(database.prepare(
      "SELECT state, version FROM runtime_sessions WHERE session_id = ?",
    ).get("runtime-session-1")).toEqual({ state: "starting", version: 1 });
    expect(database.prepare("SELECT state FROM queue_jobs").get()).toEqual({ state: "running" });
    expect(database.prepare(
      "SELECT commit_state FROM runtime_terminal_commits",
    ).get()).toEqual({ commit_state: "pending" });
    expect(count(database, "outbox_events")).toBe(1);
    database.close();
  });

  it("uses the recovery Host fence while committing terminal evidence sealed by the old owner", () => {
    const database = fixture();
    const journal = new RuntimeControllerJournalV5(database);
    journal.arm(armInput());
    insertTerminalCommit(database);
    installRecoveryFence(database);
    const recoveryFence = fence({
      hostId: "host-recovery",
      hostCreationTime: T1,
      schedulerEpoch: 2,
    });
    journal.claimRecovery({
      ...recoveryFence,
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 1,
      timestamp: T1,
      recoveryNonceHash: sha256("recovery-nonce"),
      recoveryClaimHash: sha256("recovery-claim"),
    });

    expect(journal.finalizeRuntimeAfterEmptyProof({
      ...recoveryFence,
      sessionId: "runtime-session-1",
      generation: 1,
      expectedVersion: 2,
      timestamp: T2,
      proofKind: "fake-controller-empty-v1",
      proofPayloadHash: sha256("empty-payload"),
      brokerProofHash: sha256("broker-proof"),
    })).toMatchObject({
      controllerVersion: 3,
      terminalState: "completed",
      terminalEvidence: "sealed-commit",
    });
    database.close();
  });
});

function fixture(options: { sessionState?: string } = {}): Database.Database {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE host_instances (
      host_id TEXT PRIMARY KEY,
      process_id INTEGER NOT NULL,
      started_at TEXT NOT NULL,
      heartbeat_at TEXT NOT NULL
    );
    CREATE TABLE scheduler_leases (
      lease_name TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE outbox_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_type TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      aggregate_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      published_at TEXT
    );
    CREATE TABLE runtime_sessions (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      owner_id TEXT NOT NULL DEFAULT 'host-owner',
      scheduler_epoch INTEGER NOT NULL DEFAULT 1,
      result_consumer TEXT NOT NULL DEFAULT 'none',
      exit_code INTEGER,
      failure_code TEXT,
      failure_detail TEXT,
      last_output_sequence INTEGER NOT NULL DEFAULT 0,
      output_checkpoint_sequence INTEGER NOT NULL DEFAULT 0,
      output_checkpoint_hash TEXT,
      final_response_json TEXT,
      reported_usage_json TEXT,
      updated_at TEXT NOT NULL DEFAULT '${T0}',
      cancelled_at TEXT,
      interrupted_at TEXT,
      completed_at TEXT
    );
    ${RUNTIME_CONTROLLER_SCHEMA_V5_SQL}
    CREATE TABLE queue_jobs (
      job_id TEXT PRIMARY KEY,
      job_type TEXT NOT NULL,
      recovery_policy TEXT NOT NULL,
      state TEXT NOT NULL,
      lease_owner_id TEXT,
      lease_epoch INTEGER,
      lease_expires_at_ms INTEGER,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE runtime_terminal_commits (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      scheduler_lease_name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      scheduler_epoch INTEGER NOT NULL,
      expected_session_version INTEGER NOT NULL,
      expected_state TEXT NOT NULL,
      next_state TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      failure_code TEXT,
      failure_detail TEXT,
      last_output_sequence INTEGER NOT NULL,
      output_checkpoint_sequence INTEGER NOT NULL,
      output_checkpoint_hash TEXT,
      terminal_frame_sequence INTEGER,
      terminal_frame_hash TEXT,
      final_response_json TEXT,
      reported_usage_json TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      commit_state TEXT NOT NULL DEFAULT 'pending',
      committed_session_version INTEGER,
      outbox_sequence INTEGER,
      committed_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE runtime_terminal_consumers (
      consumer_id TEXT PRIMARY KEY
    );
    CREATE TABLE runtime_terminal_deliveries (
      consumer_id TEXT NOT NULL REFERENCES runtime_terminal_consumers(consumer_id),
      outbox_sequence INTEGER NOT NULL REFERENCES outbox_events(sequence),
      event_id TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      aggregate_version INTEGER NOT NULL,
      state TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      next_attempt_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      version INTEGER NOT NULL,
      PRIMARY KEY (consumer_id, outbox_sequence)
    );
  `);
  database.prepare(
    `INSERT INTO host_instances(host_id, process_id, started_at, heartbeat_at)
     VALUES ('host-owner', 100, ?, ?)`,
  ).run(T0, T0);
  database.prepare(
    `INSERT INTO scheduler_leases(
       lease_name, owner_id, epoch, expires_at_ms, updated_at
     ) VALUES ('scheduler', 'host-owner', 1, ?, ?)`,
  ).run(NOW_MS + 60_000, T0);
  database.prepare(
    "INSERT INTO runtime_sessions(session_id, generation, state) VALUES (?, 1, ?)",
  ).run("runtime-session-1", options.sessionState ?? "starting");
  database.prepare(
    `INSERT INTO queue_jobs(
       job_id, job_type, recovery_policy, state,
       lease_owner_id, lease_epoch, lease_expires_at_ms, updated_at
     ) VALUES (
       'runtime:runtime-session-1', 'runtime.session.start', 'interrupt',
       'running', 'host-owner', 1, ?, ?
     )`,
  ).run(NOW_MS + 60_000, T0);
  database.prepare(
    "INSERT INTO runtime_terminal_consumers(consumer_id) VALUES ('ari-runtime-chat-v1')",
  ).run();
  return database;
}

function armInput(): ArmRuntimeControllerInput {
  return {
    ...fence(),
    sessionId: "runtime-session-1",
    generation: 1,
    controllerId: "controller_capability_123456789012345678901234",
    brokerInstanceId: "broker_instance_1234567890123456789012345",
    brokerProtocolVersion: 1,
    brokerAbi: "ari.windows-runtime-broker.v1",
    brokerBuildHash: sha256("broker-build"),
    channelBindingHash: sha256("channel-binding"),
    brokerAttestationHash: sha256("broker-attestation"),
    entrypointBundleId: "codex-bundle-1",
    entrypointBundleHash: sha256("entrypoint-bundle"),
    launchIdentityHash: sha256("launch-identity"),
    rootPid: 4321,
    rootCreationTime: "133987654321000000",
    armNonceHash: sha256("arm-nonce"),
    durableArmProofHash: sha256("durable-arm-proof"),
    timestamp: T0,
  };
}

function transition(expectedVersion: number, timestamp: string) {
  return {
    ...fence(),
    sessionId: "runtime-session-1",
    generation: 1,
    expectedVersion,
    timestamp,
  };
}

function emptyInput(expectedVersion: number, timestamp: string) {
  return {
    ...transition(expectedVersion, timestamp),
    proofKind: "fake-controller-empty-v1" as const,
    proofPayloadHash: sha256("empty-payload"),
    brokerProofHash: sha256("broker-proof"),
  };
}

function insertTerminalCommit(
  database: Database.Database,
  overrides: { ownerId?: string } = {},
): void {
  const ownerId = overrides.ownerId ?? "host-owner";
  const checkpointHash = sha256("checkpoint");
  const finalResponse = { text: "safe-result" };
  const reportedUsage = { inputTokens: 10, outputTokens: 5 };
  const sealedPayloadHash = payloadHash({
    sessionId: "runtime-session-1",
    generation: 1,
    schedulerLeaseName: "scheduler",
    ownerId,
    schedulerEpoch: 1,
    expectedVersion: 1,
    expectedState: "starting",
    nextState: "completed",
    exitCode: 0,
    lastOutputSequence: 4,
    outputCheckpoint: { sequence: 4, hash: checkpointHash },
    sanitizedFinalResponse: finalResponse,
    sanitizedReportedUsage: reportedUsage,
  });
  database.prepare(
    `INSERT INTO runtime_terminal_commits(
       session_id, generation, scheduler_lease_name, owner_id,
       scheduler_epoch, expected_session_version, expected_state,
       next_state, exit_code, failure_code, failure_detail,
       last_output_sequence, output_checkpoint_sequence,
       output_checkpoint_hash, final_response_json, reported_usage_json,
       payload_hash, commit_state, updated_at
     ) VALUES (
       'runtime-session-1', 1, 'scheduler', ?, 1, 1, 'starting',
       'completed', 0, NULL, NULL, 4, 4, ?, ?, ?, ?, 'pending', ?
     )`,
  ).run(
    ownerId,
    checkpointHash,
    canonicalJson(finalResponse),
    canonicalJson(reportedUsage),
    sealedPayloadHash,
    T0,
  );
}

function fence(overrides: Partial<RuntimeControllerFence> = {}): RuntimeControllerFence {
  return {
    hostId: "host-owner",
    hostCreationTime: T0,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 1,
    nowMs: NOW_MS,
    ...overrides,
  };
}

function installRecoveryFence(database: Database.Database): void {
  database.prepare(
    `INSERT INTO host_instances(host_id, process_id, started_at, heartbeat_at)
     VALUES ('host-recovery', 200, ?, ?)`,
  ).run(T1, T1);
  database.prepare(
    `UPDATE scheduler_leases
     SET owner_id = 'host-recovery', epoch = 2,
         expires_at_ms = ?, updated_at = ?
     WHERE lease_name = 'scheduler'`,
  ).run(NOW_MS + 60_000, T1);
}

function installSecondRecoveryFence(database: Database.Database): void {
  database.prepare(
    `INSERT INTO host_instances(host_id, process_id, started_at, heartbeat_at)
     VALUES ('host-recovery-2', 300, ?, ?)`,
  ).run(T2, T2);
  database.prepare(
    `UPDATE scheduler_leases
     SET owner_id = 'host-recovery-2', epoch = 3,
         expires_at_ms = ?, updated_at = ?
     WHERE lease_name = 'scheduler'`,
  ).run(NOW_MS + 60_000, T2);
}

function count(database: Database.Database, table: string): number {
  return (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

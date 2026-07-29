import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import {
  RUNTIME_CONTROLLER_RECORD_SCHEMA_VERSION,
  RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM,
  RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS,
  RUNTIME_CONTROLLER_SCHEMA_V5_SQL,
} from "./controller-schema-v5";

const NOW = "2026-07-22T00:00:00.000Z";
const LATER = "2026-07-22T00:00:01.000Z";

describe("candidate Agent Host schema v5 controller journal", () => {
  it("creates the exact bounded journal objects without raw capabilities", () => {
    const database = fixture();
    const objects = database
      .prepare(
        `SELECT name
         FROM sqlite_schema
         WHERE name NOT LIKE 'sqlite_%'
         ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    const names = new Set(objects.map(({ name }) => name));
    for (const required of RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS) {
      expect(names.has(required)).toBe(true);
    }
    expect(RUNTIME_CONTROLLER_RECORD_SCHEMA_VERSION).toBe(1);
    expect(RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM).toBe(
      sha256(RUNTIME_CONTROLLER_SCHEMA_V5_SQL),
    );

    const columns = database
      .prepare("PRAGMA table_info(runtime_controllers)")
      .all() as Array<{ name: string }>;
    const columnNames = columns.map(({ name }) => name);
    expect(columnNames).toContain("arm_nonce_hash");
    expect(columnNames).toContain("recovery_nonce_hash");
    expect(columnNames).toContain("broker_proof_hash");
    expect(columnNames).not.toContain("arm_nonce");
    expect(columnNames).not.toContain("recovery_nonce");
    expect(columnNames).not.toContain("broker_proof");
    expect(columnNames).not.toContain("prompt");
    expect(columnNames).not.toContain("workspace_path");
    database.close();
  });

  it("binds one immutable controller to an active session generation", () => {
    const database = fixture();
    insertSession(database, "starting");
    insertController(database);

    const record = database
      .prepare("SELECT * FROM runtime_controllers")
      .get() as Record<string, unknown>;
    expect(record).toMatchObject({
      session_id: "runtime-session-1",
      generation: 1,
      state: "armed-suspended",
      controller_version: 1,
      recovery_nonce_hash: null,
      proof_payload_hash: null,
    });
    expect(() =>
      database
        .prepare(
          `UPDATE runtime_controllers
           SET broker_build_hash = ?, updated_at = ?,
               controller_version = controller_version + 1
           WHERE session_id = ? AND generation = ?`,
        )
        .run(
          sha256("replacement-build"),
          LATER,
          "runtime-session-1",
          1,
        ),
    ).toThrow(/binding is immutable/iu);
    expect(() =>
      database
        .prepare(
          "DELETE FROM runtime_controllers WHERE session_id = ?",
        )
        .run("runtime-session-1"),
    ).toThrow(/append-only/iu);
    database.close();
  });

  it("rejects terminal session state until an exact empty proof is stored", () => {
    const database = fixture();
    insertSession(database, "starting");
    insertController(database);

    expect(() =>
      database
        .prepare(
          "UPDATE runtime_sessions SET state = 'interrupted' WHERE session_id = ?",
        )
        .run("runtime-session-1"),
    ).toThrow(/terminal requires an empty controller/iu);

    database
      .prepare(
        `UPDATE runtime_controllers
         SET state = 'empty',
             proof_kind = 'fake-controller-empty-v1',
             proof_payload_hash = ?,
             broker_proof_hash = ?,
             emptied_at = ?,
             updated_at = ?,
             controller_version = controller_version + 1
         WHERE session_id = ? AND generation = ?`,
      )
      .run(
        sha256("empty-payload"),
        sha256("broker-proof"),
        LATER,
        LATER,
        "runtime-session-1",
        1,
      );
    expect(
      database
        .prepare(
          "UPDATE runtime_sessions SET state = 'interrupted' WHERE session_id = ?",
        )
        .run("runtime-session-1").changes,
    ).toBe(1);
    expect(() =>
      database
        .prepare(
          "UPDATE runtime_controllers SET updated_at = ? WHERE session_id = ?",
        )
        .run(NOW, "runtime-session-1"),
    ).toThrow(/empty runtime controller is immutable/iu);
    database.close();
  });

  it("requires CAS and journals only complete, monotonically increasing recovery claims", () => {
    const database = fixture();
    insertSession(database, "running");
    insertController(database);
    expect(() =>
      database
        .prepare(
          `UPDATE runtime_controllers
           SET state = 'running', resumed_at = ?, updated_at = ?
           WHERE session_id = ?`,
        )
        .run(LATER, LATER, "runtime-session-1"),
    ).toThrow(/new CAS version/iu);

    database
      .prepare(
        `UPDATE runtime_controllers
         SET recovery_owner_id = ?, recovery_owner_creation_time = ?,
             recovery_epoch = ?, recovery_nonce_hash = ?,
             recovery_claim_hash = ?, recovery_claimed_at = ?,
             updated_at = ?, controller_version = controller_version + 1
         WHERE session_id = ?`,
      )
      .run(
        "recovery-host",
        LATER,
        2,
        sha256("recovery-nonce"),
        sha256("recovery-claim"),
        LATER,
        LATER,
        "runtime-session-1",
      );
    expect(() =>
      database
        .prepare(
          `UPDATE runtime_controllers
           SET recovery_nonce_hash = ?, updated_at = ?,
               controller_version = controller_version + 1
           WHERE session_id = ?`,
        )
        .run(
          sha256("replacement-recovery-nonce"),
          "2026-07-22T00:00:02.000Z",
          "runtime-session-1",
        ),
    ).toThrow(/recovery claim is not monotonic/iu);

    database
      .prepare(
        `UPDATE runtime_controllers
         SET recovery_owner_id = ?, recovery_owner_creation_time = ?,
             recovery_epoch = ?, recovery_nonce_hash = ?,
             recovery_claim_hash = ?, recovery_claimed_at = ?,
             updated_at = ?, controller_version = controller_version + 1
         WHERE session_id = ?`,
      )
      .run(
        "second-recovery-host",
        "2026-07-22T00:00:03.000Z",
        3,
        sha256("second-recovery-nonce"),
        sha256("second-recovery-claim"),
        "2026-07-22T00:00:03.000Z",
        "2026-07-22T00:00:03.000Z",
        "runtime-session-1",
      );
    const claims = database
      .prepare(
        `SELECT recovery_owner_id, recovery_epoch
         FROM runtime_controller_recovery_claims
         ORDER BY recovery_epoch`,
      )
      .all();
    expect(claims).toEqual([
      { recovery_owner_id: "recovery-host", recovery_epoch: 2 },
      { recovery_owner_id: "second-recovery-host", recovery_epoch: 3 },
    ]);
    expect(() =>
      database.prepare("DELETE FROM runtime_controller_recovery_claims").run(),
    ).toThrow(/journal is append-only/iu);
    database.close();
  });

  it("fails closed on terminal sessions, generation drift, partial recovery, and state reversal", () => {
    const terminal = fixture();
    insertSession(terminal, "failed");
    expect(() => insertController(terminal)).toThrow(/active session/iu);
    terminal.close();

    const generation = fixture();
    insertSession(generation, "starting", 2);
    expect(() => insertController(generation)).toThrow(/active session|foreign key/iu);
    generation.close();

    const recovery = fixture();
    insertSession(recovery, "starting");
    expect(() =>
      insertController(recovery, {
        recovery_owner_id: "recovery-host",
      }),
    ).toThrow(/check constraint/iu);
    recovery.close();

    const reversal = fixture();
    insertSession(reversal, "starting");
    insertController(reversal);
    reversal
      .prepare(
        `UPDATE runtime_controllers
         SET state = 'running', resumed_at = ?, updated_at = ?,
             controller_version = controller_version + 1
         WHERE session_id = ?`,
      )
      .run(LATER, LATER, "runtime-session-1");
    expect(() =>
      reversal
        .prepare(
          `UPDATE runtime_controllers
           SET state = 'armed-suspended', resumed_at = NULL,
               updated_at = ?, controller_version = controller_version + 1
           WHERE session_id = ?`,
        )
        .run("2026-07-22T00:00:02.000Z", "runtime-session-1"),
    ).toThrow(/state transition is invalid/iu);
    reversal.close();
  });
});

function fixture(): Database.Database {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  database.exec(`
    CREATE TABLE runtime_sessions (
      session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      state TEXT NOT NULL
    );
    ${RUNTIME_CONTROLLER_SCHEMA_V5_SQL}
  `);
  return database;
}

function insertSession(
  database: Database.Database,
  state: string,
  generation = 1,
): void {
  database
    .prepare(
      "INSERT INTO runtime_sessions(session_id, generation, state) VALUES (?, ?, ?)",
    )
    .run("runtime-session-1", generation, state);
}

function insertController(
  database: Database.Database,
  overrides: Record<string, unknown> = {},
): void {
  const record = {
    record_schema_version: 1,
    session_id: "runtime-session-1",
    generation: 1,
    controller_id: "controller_capability_123456789012345678901234",
    broker_instance_id: "broker_instance_1234567890123456789012345",
    broker_protocol_version: 1,
    broker_abi: "ari.windows-runtime-broker.v1",
    broker_build_hash: sha256("broker-build"),
    channel_binding_hash: sha256("channel-binding"),
    broker_attestation_hash: sha256("broker-attestation"),
    entrypoint_bundle_id: "codex-bundle-1",
    entrypoint_bundle_hash: sha256("entrypoint-bundle"),
    launch_identity_hash: sha256("launch-identity"),
    owner_host_id: "host-a",
    owner_host_creation_time: NOW,
    scheduler_lease_name: "scheduler",
    scheduler_epoch: 1,
    root_pid: 4321,
    root_creation_time: "133987654321000000",
    state: "armed-suspended",
    arm_nonce_hash: sha256("arm-nonce"),
    durable_arm_proof_hash: sha256("durable-arm-proof"),
    recovery_owner_id: null,
    recovery_owner_creation_time: null,
    recovery_epoch: null,
    recovery_nonce_hash: null,
    recovery_claim_hash: null,
    recovery_claimed_at: null,
    proof_kind: null,
    proof_payload_hash: null,
    broker_proof_hash: null,
    controller_version: 1,
    created_at: NOW,
    updated_at: NOW,
    armed_at: NOW,
    resumed_at: null,
    terminating_at: null,
    emptied_at: null,
    ...overrides,
  };
  const columns = Object.keys(record);
  database
    .prepare(
      `INSERT INTO runtime_controllers(${columns.join(",")})
       VALUES (${columns.map((column) => `@${column}`).join(",")})`,
    )
    .run(record);
}

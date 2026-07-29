import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  REMOTE_ACCESS_SCHEMA_V9_CHECKSUM,
  REMOTE_ACCESS_SCHEMA_V9_REQUIRED_OBJECTS,
  REMOTE_ACCESS_SCHEMA_V9_SQL,
} from "./remote-access-schema-v9";

const databases: Database.Database[] = [];
const NOW = "2026-07-29T08:00:00.000Z";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe("detached AC-07 remote access schema v9", () => {
  it("creates the exact required tables, indexes and triggers", () => {
    const database = fixture();
    const objects = database
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type IN ('table', 'index', 'trigger')`,
      )
      .all()
      .map((row) => (row as { name: string }).name);
    for (const required of REMOTE_ACCESS_SCHEMA_V9_REQUIRED_OBJECTS) {
      expect(objects).toContain(required);
    }
    expect(REMOTE_ACCESS_SCHEMA_V9_CHECKSUM).toMatch(/^[a-f0-9]{64}$/);
  });

  it("enforces one-shot pairing and immutable hashed bindings", () => {
    const database = fixture();
    insertPairing(database);
    database
      .prepare(
        `UPDATE remote_pairing_challenges_v9
         SET consumed_at = ? WHERE challenge_id = ?`,
      )
      .run(NOW, "30000000-0000-4000-8000-000000000001");
    expect(() =>
      database
        .prepare(
          `UPDATE remote_pairing_challenges_v9
           SET consumed_at = ? WHERE challenge_id = ?`,
        )
        .run(
          "2026-07-29T08:01:00.000Z",
          "30000000-0000-4000-8000-000000000001",
        ),
    ).toThrow(/one-shot/);
    expect(() =>
      database
        .prepare(
          `UPDATE remote_pairing_challenges_v9
           SET pairing_secret_hash = ? WHERE challenge_id = ?`,
        )
        .run(
          "f".repeat(64),
          "30000000-0000-4000-8000-000000000001",
        ),
    ).toThrow(/immutable/);
  });

  it("allows only monotonic device revoke and session terminal transitions", () => {
    const database = fixture();
    insertDevice(database);
    insertSession(database);
    database
      .prepare(
        `UPDATE remote_devices_v9
         SET status = 'revoked', auth_epoch = 2, revoked_at = ?,
             updated_at = ?, device_version = device_version + 1
         WHERE device_id = ?`,
      )
      .run(NOW, NOW, "10000000-0000-4000-8000-000000000001");
    expect(() =>
      database
        .prepare(
          `UPDATE remote_devices_v9
           SET status = 'active', auth_epoch = 2, revoked_at = NULL
           WHERE device_id = ?`,
        )
        .run("10000000-0000-4000-8000-000000000001"),
    ).toThrow(/regression/);
    database
      .prepare(
        `UPDATE remote_sessions_v9
         SET status = 'revoked', revoked_at = ?,
             session_version = session_version + 1
         WHERE session_id = ?`,
      )
      .run(NOW, "20000000-0000-4000-8000-000000000001");
    expect(() =>
      database
        .prepare(
          `UPDATE remote_sessions_v9
           SET status = 'active', revoked_at = NULL
           WHERE session_id = ?`,
        )
        .run("20000000-0000-4000-8000-000000000001"),
    ).toThrow(/regression/);
  });

  it("prevents update/delete of the security audit", () => {
    const database = fixture();
    database
      .prepare(
        `INSERT INTO remote_security_audit_v9(
           event_id, operation, decision, reason_code,
           correlation_hash, occurred_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "40000000-0000-4000-8000-000000000001",
        "session.issue",
        "recorded",
        "issued",
        "f".repeat(64),
        NOW,
      );
    expect(() =>
      database
        .prepare(
          `UPDATE remote_security_audit_v9
           SET reason_code = 'changed' WHERE event_id = ?`,
        )
        .run("40000000-0000-4000-8000-000000000001"),
    ).toThrow(/immutable/);
    expect(() =>
      database
        .prepare("DELETE FROM remote_security_audit_v9 WHERE event_id = ?")
        .run("40000000-0000-4000-8000-000000000001"),
    ).toThrow(/append-only/);
  });
});

function fixture() {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  database.exec(REMOTE_ACCESS_SCHEMA_V9_SQL);
  databases.push(database);
  return database;
}

function insertPairing(database: Database.Database) {
  database
    .prepare(
      `INSERT INTO remote_pairing_challenges_v9(
         challenge_id, pairing_secret_hash, webauthn_challenge_hash,
         requested_display_name, requested_platform, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "30000000-0000-4000-8000-000000000001",
      "d".repeat(64),
      "e".repeat(64),
      "Jinu phone",
      "android",
      NOW,
      "2026-07-29T08:05:00.000Z",
    );
}

function insertDevice(database: Database.Database) {
  database
    .prepare(
      `INSERT INTO remote_devices_v9(
         device_id, display_name, platform, status, auth_epoch,
         capabilities_json, credential_id_hash, public_key_cose,
         credential_algorithm, credential_sign_count,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .run(
      "10000000-0000-4000-8000-000000000001",
      "Jinu phone",
      "android",
      '["inbox:read"]',
      "a".repeat(64),
      "AQIDBA",
      -7,
      NOW,
      NOW,
    );
}

function insertSession(database: Database.Database) {
  database
    .prepare(
      `INSERT INTO remote_sessions_v9(
         session_id, device_id, auth_epoch, token_hash, csrf_secret_hash,
         status, capabilities_json, issued_at, last_seen_at,
         idle_expires_at, absolute_expires_at
       ) VALUES (?, ?, 1, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    )
    .run(
      "20000000-0000-4000-8000-000000000001",
      "10000000-0000-4000-8000-000000000001",
      "b".repeat(64),
      "c".repeat(64),
      '["inbox:read"]',
      NOW,
      NOW,
      "2026-07-29T08:15:00.000Z",
      "2026-07-29T16:00:00.000Z",
    );
}

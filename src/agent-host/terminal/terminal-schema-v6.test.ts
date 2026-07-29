import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { sqliteApplicationSchemaFingerprint } from "../schema-upgrade/sqlite-schema-fingerprint";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS,
  TERMINAL_SCHEMA_V6_SQL,
} from "./terminal-schema-v6";

const NOW = "2026-07-23T14:00:00.000Z";
const NEXT = "2026-07-23T14:00:01.000Z";
const HASH = "a".repeat(64);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("detached Agent Host schema v6 terminal candidate", () => {
  it("applies to a v5 image with strict terminal objects and no raw input column", async () => {
    const fixture = await createV5Fixture();
    const database = new RawDatabase(fixture.databasePath);
    try {
      applyV6(database);
      expect(
        database
          .prepare(
            "SELECT checksum FROM schema_migrations WHERE version = 6",
          )
          .get(),
      ).toEqual({ checksum: TERMINAL_SCHEMA_V6_CHECKSUM });
      const objects = new Set(
        (
          database
            .prepare(
              "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      for (const objectName of TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS) {
        expect(objects.has(objectName)).toBe(true);
      }
      const commandColumns = (
        database.pragma("table_info(terminal_commands)") as Array<{
          name: string;
        }>
      ).map(({ name }) => name);
      for (const forbidden of [
        "data",
        "content",
        "input_text",
        "payload",
        "raw_input",
      ]) {
        expect(commandColumns).not.toContain(forbidden);
      }
      expect(database.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("rolls back the complete candidate transaction after an injected failure", async () => {
    const fixture = await createV5Fixture();
    const database = new RawDatabase(fixture.databasePath);
    try {
      const before = sqliteApplicationSchemaFingerprint(database);
      expect(() =>
        database.transaction(() => {
          database.exec(TERMINAL_SCHEMA_V6_SQL);
          throw new Error("injected-after-schema");
        })(),
      ).toThrow("injected-after-schema");
      expect(sqliteApplicationSchemaFingerprint(database)).toBe(before);
      expect(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 6",
          )
          .get(),
      ).toEqual({ count: 0 });
      expect(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'terminal_sessions'",
          )
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it("enforces state, CAS, immutable binding and output cursor constraints", async () => {
    const fixture = await createV5Fixture();
    const database = new RawDatabase(fixture.databasePath);
    try {
      applyV6(database);
      insertStartingSession(database);
      expect(() =>
        database
          .prepare(
            `UPDATE terminal_sessions
             SET state = 'history-only', session_version = 2, updated_at = ?
             WHERE terminal_session_id = 'terminal:one'`,
          )
          .run(NEXT),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            `UPDATE terminal_sessions
             SET relative_cwd = 'other', session_version = 2, updated_at = ?
             WHERE terminal_session_id = 'terminal:one'`,
          )
          .run(NEXT),
      ).toThrow("terminal session binding is immutable");
      expect(() =>
        database
          .prepare(
            `UPDATE terminal_sessions
             SET workspace_binding_revision = 4,
                 session_version = 2, updated_at = ?
             WHERE terminal_session_id = 'terminal:one'`,
          )
          .run(NEXT),
      ).toThrow("terminal session binding is immutable");
      expect(() =>
        database
          .prepare(
            `UPDATE terminal_sessions
             SET last_checkpoint_sequence = 1, session_version = 2,
                 updated_at = ?
             WHERE terminal_session_id = 'terminal:one'`,
          )
          .run(NEXT),
      ).toThrow();

      database
        .prepare(
          `UPDATE terminal_sessions
           SET state = 'running', controller_id = ?, root_pid = 42,
               root_creation_time = '134100000000000000',
               started_at = ?, session_version = 2, updated_at = ?
           WHERE terminal_session_id = 'terminal:one'`,
        )
        .run("c".repeat(32), NEXT, NEXT);
      expect(
        database
          .prepare(
            "SELECT state, session_version FROM terminal_sessions WHERE terminal_session_id = 'terminal:one'",
          )
          .get(),
      ).toEqual({ state: "running", session_version: 2 });
      expect(() =>
        database
          .prepare(
            `UPDATE terminal_sessions
             SET state = 'starting', session_version = 3, updated_at = ?
             WHERE terminal_session_id = 'terminal:one'`,
          )
          .run("2026-07-23T14:00:02.000Z"),
      ).toThrow("terminal session state transition is invalid");
    } finally {
      database.close();
    }
  });

  it("persists only an input hash and bounded byte count in the command ledger", async () => {
    const fixture = await createV5Fixture();
    const database = new RawDatabase(fixture.databasePath);
    try {
      applyV6(database);
      insertStartingSession(database);
      database
        .prepare(
          `INSERT INTO terminal_commands(
             command_id, terminal_session_id, generation, command_type,
             idempotency_key_hash, request_hash, transient_input_hash,
             transient_input_byte_count, state, command_version,
             created_at, updated_at
           ) VALUES (?, ?, 1, 'input', ?, ?, ?, 12, 'reserved', 1, ?, ?)`,
        )
        .run(
          "command:one",
          "terminal:one",
          HASH,
          HASH,
          HASH,
          NOW,
          NOW,
        );
      expect(
        database
          .prepare(
            `SELECT command_type, transient_input_hash,
                    transient_input_byte_count, state
             FROM terminal_commands WHERE command_id = 'command:one'`,
          )
          .get(),
      ).toEqual({
        command_type: "input",
        transient_input_hash: HASH,
        transient_input_byte_count: 12,
        state: "reserved",
      });
      expect(() =>
        database
          .prepare(
            `INSERT INTO terminal_commands(
               command_id, terminal_session_id, generation, command_type,
               idempotency_key_hash, request_hash, transient_input_hash,
               transient_input_byte_count, state, command_version,
               created_at, updated_at
             ) VALUES (?, ?, 1, 'resize', ?, ?, ?, 12, 'reserved', 1, ?, ?)`,
          )
          .run(
            "command:two",
            "terminal:one",
            "b".repeat(64),
            HASH,
            HASH,
            NOW,
            NOW,
          ),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

async function createV5Fixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-schema-v6-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 5,
  });
  host.close();
  const database = new RawDatabase(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    expect(
      database
        .prepare("SELECT MAX(version) AS version FROM schema_migrations")
        .get(),
    ).toEqual({ version: 5 });
  } finally {
    database.close();
  }
  return { databasePath };
}

function applyV6(database: RawDatabase.Database) {
  database.pragma("foreign_keys = ON");
  database.transaction(() => {
    database.exec(TERMINAL_SCHEMA_V6_SQL);
    database
      .prepare(
        "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (6, ?, ?)",
      )
      .run(TERMINAL_SCHEMA_V6_CHECKSUM, NOW);
  })();
}

function insertStartingSession(database: RawDatabase.Database) {
  database
    .prepare(
      `INSERT INTO terminal_sessions(
         terminal_session_id, project_id, workspace_binding_id,
         workspace_binding_revision,
         agent_session_id, shell_profile_id, relative_cwd,
         columns_count, rows_count, generation, state, session_version,
         next_output_sequence, last_checkpoint_sequence,
         create_idempotency_key_hash, create_request_hash,
         owner_host_id, owner_host_creation_time, scheduler_epoch,
         created_at, updated_at
       ) VALUES (
         'terminal:one', 'project:one', 'workspace:one', 3,
         'agent-session:one', 'shell:powershell', '.',
         120, 30, 1, 'starting', 1, 1, 0, ?, ?,
         'host:one', ?, 1, ?, ?
       )`,
    )
    .run(HASH, HASH, NOW, NOW, NOW);
}

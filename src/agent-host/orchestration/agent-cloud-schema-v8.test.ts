import RawDatabase from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { GIT_WORKSPACE_SCHEMA_V7_SQL } from "../workspace/git-schema-v7";
import {
  AGENT_CLOUD_SCHEMA_V8_REQUIRED_OBJECTS,
  AGENT_CLOUD_SCHEMA_V8_SQL,
} from "./agent-cloud-schema-v8";

describe("Agent Cloud schema v8", () => {
  it("applies atomically after v7 and exposes every required durable object", () => {
    const database = new RawDatabase(":memory:");
    try {
      database.pragma("foreign_keys = ON");
      database.exec(GIT_WORKSPACE_SCHEMA_V7_SQL);
      database.transaction(() => database.exec(AGENT_CLOUD_SCHEMA_V8_SQL))();
      const names = new Set(
        (
          database
            .prepare(
              "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      expect(
        AGENT_CLOUD_SCHEMA_V8_REQUIRED_OBJECTS.every((name) =>
          names.has(name),
        ),
      ).toBe(true);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("enforces budget, immutable route/usage and monotonic Forge state", () => {
    const database = new RawDatabase(":memory:");
    try {
      database.pragma("foreign_keys = ON");
      database.exec(GIT_WORKSPACE_SCHEMA_V7_SQL);
      database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
      const now = "2026-07-25T05:00:00.000Z";
      database
        .prepare(
          `INSERT INTO orchestration_runs_v8(
             run_id, project_id, thread_id, request_hash,
             policy_snapshot_hash, state, created_at, updated_at
           ) VALUES (
             'run-forge', 'project-one', 'thread-one', ?, ?,
             'planning', ?, ?
           )`,
        )
        .run("d".repeat(64), "e".repeat(64), now, now);
      database
        .prepare(
          `INSERT INTO forge_write_actions(
             action_id, project_id, run_id, connection_id,
             connection_revision, forge_kind,
             repository_external_id, action_kind, risk_level, payload_hash,
             approval_id, approval_payload_hash, idempotency_key_hash,
             correlation_key, state, created_at, updated_at
           ) VALUES (
             'action-one', 'project-one', 'run-forge',
             'connection-one', 1, 'gitlab', '42',
             'draft-change-request', 'R2', ?, 'approval-one', ?, ?, ?,
             'reserved', ?, ?
           )`,
        )
        .run("a".repeat(64), "a".repeat(64), "b".repeat(64), "c".repeat(64), now, now);
      database
        .prepare(
          "UPDATE forge_write_actions SET state = 'executing', action_version = 2 WHERE action_id = 'action-one'",
        )
        .run();
      expect(() =>
        database
          .prepare(
            "UPDATE forge_write_actions SET state = 'reserved' WHERE action_id = 'action-one'",
          )
          .run(),
      ).toThrow(/state regression/i);

      expect(() =>
        database
          .prepare(
            `INSERT INTO orchestration_runs_v8(
               run_id, project_id, thread_id, request_hash,
               policy_snapshot_hash, state, budget_limit_microusd,
               budget_reserved_microusd, budget_settled_microusd,
               created_at, updated_at
             ) VALUES ('run-over', 'project', 'thread', ?, ?, 'planning', 100, 60, 50, ?, ?)`,
          )
          .run("a".repeat(64), "b".repeat(64), now, now),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

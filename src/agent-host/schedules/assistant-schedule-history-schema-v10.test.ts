import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { sqliteApplicationSchemaFingerprint } from
  "../schema-upgrade/sqlite-schema-fingerprint";
import {
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_REQUIRED_OBJECTS,
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL,
} from "./assistant-schedule-history-schema-v10";

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    rmSync(directories.pop()!, { recursive: true, force: true });
  }
});

describe("AC-10G-3 assistant Schedule history schema v10", () => {
  it("pins the immutable partial index and cumulative target fingerprint", () => {
    const database = v9Fixture();
    try {
      database.exec(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL);

      const object = database.prepare(
        `SELECT type, name, tbl_name, sql
         FROM sqlite_master
         WHERE name = ?`,
      ).get(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_REQUIRED_OBJECTS[0]) as {
        type: string;
        name: string;
        tbl_name: string;
        sql: string;
      };
      expect(object).toMatchObject({
        type: "index",
        name: "outbox_events_assistant_schedule_history_v10",
        tbl_name: "outbox_events",
      });
      expect(object.sql).toContain(
        "ON outbox_events(aggregate_id, aggregate_version, sequence)",
      );
      expect(object.sql).toContain(
        "WHERE aggregate_type = 'assistant-schedule'",
      );

      const index = (database.pragma("index_list(outbox_events)") as Array<{
        name: string;
        unique: number;
        partial: number;
      }>).find((entry) => entry.name === object.name);
      expect(index).toMatchObject({ unique: 0, partial: 1 });
      const columns = (database.pragma(
        "index_xinfo(outbox_events_assistant_schedule_history_v10)",
      ) as Array<{
        name: string | null;
        desc: number;
        key: number;
      }>).filter((entry) => entry.key === 1).map((entry) => ({
        name: entry.name,
        desc: entry.desc,
        key: entry.key,
      }));
      expect(columns).toEqual([
        { name: "aggregate_id", desc: 0, key: 1 },
        { name: "aggregate_version", desc: 0, key: 1 },
        { name: "sequence", desc: 0, key: 1 },
      ]);
      expect(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM)
        .toMatch(/^[a-f0-9]{64}$/u);
      expect(sqliteApplicationSchemaFingerprint(database)).toBe(
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT,
      );
      expect(Object.isFrozen(
        ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_REQUIRED_OBJECTS,
      )).toBe(true);
    } finally {
      database.close();
    }
  });

  it("removes the global outbox scan from both Schedule history reads", () => {
    const database = v9Fixture();
    try {
      database.exec(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL);

      const headPlan = database.prepare(
        `EXPLAIN QUERY PLAN
         SELECT sequence, aggregate_version, event_type, payload_json, created_at
         FROM outbox_events
         WHERE aggregate_type = 'assistant-schedule'
           AND aggregate_id = ?
         ORDER BY aggregate_version DESC, sequence DESC
         LIMIT ?`,
      ).all("schedule:test", 2) as Array<{ detail: string }>;
      const cursorPlan = database.prepare(
        `EXPLAIN QUERY PLAN
         SELECT sequence, aggregate_version, event_type, payload_json, created_at
         FROM outbox_events
         WHERE aggregate_type = 'assistant-schedule'
           AND aggregate_id = ?
           AND aggregate_version < ?
         ORDER BY aggregate_version DESC, sequence DESC
         LIMIT ?`,
      ).all("schedule:test", 5, 2) as Array<{ detail: string }>;
      const provenancePlan = database.prepare(
        `EXPLAIN QUERY PLAN
         SELECT sequence, aggregate_version, event_type, payload_json, created_at
         FROM outbox_events
         WHERE aggregate_type = 'assistant-schedule'
           AND aggregate_id = ?`,
      ).all("schedule:test") as Array<{ detail: string }>;

      for (const plan of [headPlan, cursorPlan, provenancePlan]) {
        expect(plan.some((entry) =>
          entry.detail.includes(
            "USING INDEX outbox_events_assistant_schedule_history_v10",
          )
        )).toBe(true);
        expect(plan.some((entry) =>
          /^SCAN outbox_events$/u.test(entry.detail)
        )).toBe(false);
      }
    } finally {
      database.close();
    }
  });
});

function v9Fixture(): Database.Database {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), "ari-schedule-schema-v10-"),
  );
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 9,
  });
  host.close();
  return new Database(databasePath, { fileMustExist: true });
}

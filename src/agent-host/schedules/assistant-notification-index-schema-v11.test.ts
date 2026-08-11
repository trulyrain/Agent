import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS,
} from "./assistant-notification-index-schema-v11";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("AC-10G-4 assistant notification list indexes", () => {
  it("keeps all filter shapes on their partial indexes with 100,000 unrelated aggregates", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "ari-v11-notify-index-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    new AgentHostDatabase(databasePath).close();

    const sqlite = new Database(databasePath);
    const insert = sqlite.prepare(
      `INSERT INTO aggregate_states(
         aggregate_type, aggregate_id, state, version, payload_json, updated_at
       ) VALUES ('unrelated', ?, 'active', 1, '{}', ?)`,
    );
    sqlite.transaction(() => {
      for (let index = 0; index < 100_000; index += 1) {
        insert.run(`unrelated:${index}`, "2026-08-09T00:00:00.000Z");
      }
    })();

    const cases = [
      {
        index: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS[0],
        where: "aggregate_type = 'assistant-notification'",
        parameters: [] as unknown[],
      },
      {
        index: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS[1],
        where: "aggregate_type = 'assistant-notification' AND state = ?",
        parameters: ["unread"],
      },
      {
        index: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS[2],
        where:
          "aggregate_type = 'assistant-notification' AND json_extract(payload_json, '$.source.projectId') = ?",
        parameters: ["11111111-1111-4111-8111-111111111111"],
      },
      {
        index: ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS[3],
        where:
          "aggregate_type = 'assistant-notification' AND json_extract(payload_json, '$.source.projectId') = ? AND state = ?",
        parameters: ["11111111-1111-4111-8111-111111111111", "unread"],
      },
    ];
    for (const item of cases) {
      const plan = sqlite.prepare(
        `EXPLAIN QUERY PLAN
         SELECT aggregate_id
         FROM aggregate_states INDEXED BY ${item.index}
         WHERE ${item.where}
         ORDER BY json_extract(payload_json, '$.createdAt') DESC,
                  aggregate_id DESC
         LIMIT 51`,
      ).all(...item.parameters).map((row) =>
        String((row as { detail: string }).detail)
      ).join(" ");
      expect(plan).toContain(item.index);
      expect(plan).not.toContain("USE TEMP B-TREE");
    }
    sqlite.close();
  });
});

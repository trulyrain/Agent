import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  coordinateHostDatabaseV8Rollback,
  coordinateHostDatabaseV8Upgrade,
} from "./host-database-v8-upgrade";

const roots: string[] = [];

afterEach(() => {
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Host database v7 to v8 offline upgrade", () => {
  it("backs up, migrates, verifies, and rolls back an unchanged image", async () => {
    const databasePath = fixtureV7();
    const receipt = await coordinateHostDatabaseV8Upgrade({
      databasePath,
    });
    expect(receipt).toMatchObject({
      sourceSchemaVersion: 7,
      targetSchemaVersion: 8,
    });
    expect(schemaVersion(databasePath)).toBe(8);
    const rollback = await coordinateHostDatabaseV8Rollback({
      databasePath,
    });
    expect(rollback).toMatchObject({
      sourceSchemaVersion: 8,
      targetSchemaVersion: 7,
    });
    expect(schemaVersion(databasePath)).toBe(7);
  });

  it.each(["after-schema", "after-commit"] as const)(
    "restores the exact source after a %s failure",
    async (testFailureStage) => {
      const databasePath = fixtureV7();
      const before = readFileSync(databasePath);
      await expect(
        coordinateHostDatabaseV8Upgrade({
          databasePath,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "migration_failed" });
      expect(readFileSync(databasePath)).toEqual(before);
      expect(schemaVersion(databasePath)).toBe(7);
    },
  );

  it("refuses rollback after post-migration application writes", async () => {
    const databasePath = fixtureV7();
    await coordinateHostDatabaseV8Upgrade({ databasePath });
    const database = new Database(databasePath);
    database
      .prepare(
        `INSERT INTO orchestration_runs_v8(
           run_id, project_id, thread_id, request_hash,
           policy_snapshot_hash, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'planning', ?, ?)`,
      )
      .run(
        "run-one",
        "project-one",
        "thread-one",
        "a".repeat(64),
        "b".repeat(64),
        "2026-07-25T08:00:00.000Z",
        "2026-07-25T08:00:00.000Z",
      );
    database.close();
    await expect(
      coordinateHostDatabaseV8Rollback({ databasePath }),
    ).rejects.toMatchObject({ code: "post_migration_write_detected" });
    expect(schemaVersion(databasePath)).toBe(8);
  });
});

function fixtureV7(): string {
  const root = mkdtempSync(path.join(tmpdir(), "ari-v8-upgrade-"));
  roots.push(root);
  const databasePath = path.join(root, "host.db");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 7,
  });
  database.close();
  return databasePath;
}

function schemaVersion(databasePath: string): number {
  const database = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const row = database
      .prepare(`SELECT MAX(version) AS version FROM schema_migrations`)
      .get() as { version: number };
    return row.version;
  } finally {
    database.close();
  }
}

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  coordinateHostDatabaseV9Rollback,
  coordinateHostDatabaseV9Upgrade,
} from "./host-database-v9-upgrade";

const roots: string[] = [];

afterEach(() => {
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("Host database v8 to v9 offline upgrade", () => {
  it("backs up, migrates, verifies, and rolls back an unchanged image", async () => {
    const databasePath = fixtureV8();
    const receipt = await coordinateHostDatabaseV9Upgrade({
      databasePath,
    });
    expect(receipt).toMatchObject({
      sourceSchemaVersion: 8,
      targetSchemaVersion: 9,
    });
    expect(schemaVersion(databasePath)).toBe(9);
    const migrated = new AgentHostDatabase(databasePath, {
      testTargetSchemaVersion: 9,
    });
    expect(migrated.remoteAccessJournalV9().listDevices()).toEqual([]);
    migrated.close();
    await expect(
      coordinateHostDatabaseV9Rollback({ databasePath }),
    ).rejects.toMatchObject({ code: "post_migration_write_detected" });
  });

  it("rolls back when the migrated image remains byte-for-byte unchanged", async () => {
    const databasePath = fixtureV8();
    await coordinateHostDatabaseV9Upgrade({ databasePath });
    const rollback = await coordinateHostDatabaseV9Rollback({
      databasePath,
    });
    expect(rollback).toMatchObject({
      sourceSchemaVersion: 9,
      targetSchemaVersion: 8,
    });
    expect(schemaVersion(databasePath)).toBe(8);
  });

  it.each(["after-schema", "after-commit"] as const)(
    "restores the exact source after a %s failure",
    async (testFailureStage) => {
      const databasePath = fixtureV8();
      const before = readFileSync(databasePath);
      await expect(
        coordinateHostDatabaseV9Upgrade({
          databasePath,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "migration_failed" });
      expect(readFileSync(databasePath)).toEqual(before);
      expect(schemaVersion(databasePath)).toBe(8);
    },
  );

  it("refuses rollback after a durable remote access write", async () => {
    const databasePath = fixtureV8();
    await coordinateHostDatabaseV9Upgrade({ databasePath });
    const database = new Database(databasePath);
    database
      .prepare(
        `INSERT INTO remote_pairing_challenges_v9(
           challenge_id, pairing_secret_hash, webauthn_challenge_hash,
           requested_display_name, requested_platform, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "30000000-0000-4000-8000-000000000001",
        "a".repeat(64),
        "b".repeat(64),
        "Jinu phone",
        "android",
        "2026-07-29T08:00:00.000Z",
        "2026-07-29T08:05:00.000Z",
      );
    database.close();
    await expect(
      coordinateHostDatabaseV9Rollback({ databasePath }),
    ).rejects.toMatchObject({ code: "post_migration_write_detected" });
    expect(schemaVersion(databasePath)).toBe(9);
  });
});

function fixtureV8(): string {
  const root = mkdtempSync(path.join(tmpdir(), "ari-v9-upgrade-"));
  roots.push(root);
  const databasePath = path.join(root, "host.db");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 8,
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

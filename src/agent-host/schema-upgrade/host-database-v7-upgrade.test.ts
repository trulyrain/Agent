import { readFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  coordinateHostDatabaseV7Rollback,
  coordinateHostDatabaseV7Upgrade,
} from "./host-database-v7-upgrade";
import { GIT_WORKSPACE_SCHEMA_V7_CHECKSUM } from "../workspace/git-schema-v7";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("Host database v7 offline upgrade", () => {
  it("backs up an exact v6 source and commits a verified v7 image", async () => {
    const fixture = await createFixture();
    const source = await readFile(fixture.databasePath);
    const receipt = await coordinateHostDatabaseV7Upgrade({
      databasePath: fixture.databasePath,
    });
    expect(receipt).toMatchObject({
      sourceSchemaVersion: 6,
      targetSchemaVersion: 7,
      migrationChecksum: GIT_WORKSPACE_SCHEMA_V7_CHECKSUM,
    });
    expect(
      await readFile(`${fixture.databasePath}.pre-v6-to-v7.bak`),
    ).toEqual(source);
    const database = new RawDatabase(fixture.databasePath, {
      readonly: true,
    });
    try {
      expect(
        database
          .prepare(
            "SELECT checksum FROM schema_migrations WHERE version = 7",
          )
          .get(),
      ).toEqual({ checksum: GIT_WORKSPACE_SCHEMA_V7_CHECKSUM });
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("rolls back only an unchanged successful v7 image", async () => {
    const fixture = await createFixture();
    const source = await readFile(fixture.databasePath);
    await coordinateHostDatabaseV7Upgrade({
      databasePath: fixture.databasePath,
    });
    const rollback = await coordinateHostDatabaseV7Rollback({
      databasePath: fixture.databasePath,
    });
    expect(rollback).toMatchObject({
      sourceSchemaVersion: 7,
      targetSchemaVersion: 6,
    });
    expect(await readFile(fixture.databasePath)).toEqual(source);
  });

  it.each(["after-schema", "after-commit"] as const)(
    "restores the exact source after injected %s failure",
    async (testFailureStage) => {
      const fixture = await createFixture();
      const source = await readFile(fixture.databasePath);
      await expect(
        coordinateHostDatabaseV7Upgrade({
          databasePath: fixture.databasePath,
          testFailureStage,
        }),
      ).rejects.toMatchObject({ code: "migration_failed" });
      expect(await readFile(fixture.databasePath)).toEqual(source);
      const database = new RawDatabase(fixture.databasePath, {
        readonly: true,
      });
      try {
        expect(
          database
            .prepare(
              "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 7",
            )
            .get(),
        ).toEqual({ count: 0 });
      } finally {
        database.close();
      }
    },
  );
});

async function createFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-host-v7-upgrade-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 6,
  });
  database.close();
  return { databasePath };
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  TERMINAL_SCHEMA_V6_CHECKSUM,
  TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS,
} from "../terminal/terminal-schema-v6";
import {
  coordinateHostDatabaseV6Rollback,
  coordinateHostDatabaseV6Upgrade,
} from "./host-database-v6-upgrade";

const NOW_MS = 1_800_000_000_000;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("detached Host database v6 upgrade", () => {
  it("creates an exact v5 backup and commits a verified v6 image", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);

    const receipt = await coordinateHostDatabaseV6Upgrade({
      databasePath: fixture.databasePath,
      nowMs: NOW_MS,
    });

    const backupPath = `${fixture.databasePath}.pre-v5-to-v6.bak`;
    const backup = await readFile(backupPath);
    expect(backup.equals(sourceBefore)).toBe(true);
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 5,
      targetSchemaVersion: 6,
      databaseBasename: "host.sqlite",
      backupBasename: "host.sqlite.pre-v5-to-v6.bak",
      sourceSha256: sha256(sourceBefore),
      backupSha256: sha256(sourceBefore),
      migrationChecksum: TERMINAL_SCHEMA_V6_CHECKSUM,
    });

    const database = new RawDatabase(fixture.databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(
        database
          .prepare(
            "SELECT version, checksum FROM schema_migrations WHERE version = 6",
          )
          .get(),
      ).toEqual({
        version: 6,
        checksum: TERMINAL_SCHEMA_V6_CHECKSUM,
      });
      const objects = new Set(
        (
          database
            .prepare(
              "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      for (const name of TERMINAL_SCHEMA_V6_REQUIRED_OBJECTS) {
        expect(objects.has(name)).toBe(true);
      }
      expect(database.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
    expect(
      existsSync(`${fixture.databasePath}.v6-upgrade-receipt.json`),
    ).toBe(true);
  });

  it("restores v5 only while the successful v6 image is unchanged", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);
    await coordinateHostDatabaseV6Upgrade({
      databasePath: fixture.databasePath,
      nowMs: NOW_MS,
    });

    const receipt = await coordinateHostDatabaseV6Rollback({
      databasePath: fixture.databasePath,
    });

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 6,
      targetSchemaVersion: 5,
      restoredSha256: sha256(sourceBefore),
      restoredByteCount: sourceBefore.byteLength,
    });
    expect((await readFile(fixture.databasePath)).equals(sourceBefore)).toBe(
      true,
    );
    expect(
      existsSync(`${fixture.databasePath}.v6-upgrade-receipt.json`),
    ).toBe(false);
    expect(
      existsSync(`${fixture.databasePath}.v6-upgrade-rolled-back.json`),
    ).toBe(true);
  });

  it("denies rollback after any post-migration write", async () => {
    const fixture = await createFixture();
    await coordinateHostDatabaseV6Upgrade({
      databasePath: fixture.databasePath,
      nowMs: NOW_MS,
    });
    const database = new RawDatabase(fixture.databasePath);
    try {
      database.pragma("user_version = 1");
    } finally {
      database.close();
    }
    const changed = await readFile(fixture.databasePath);

    await expect(
      coordinateHostDatabaseV6Rollback({
        databasePath: fixture.databasePath,
      }),
    ).rejects.toMatchObject({
      code: "post_migration_write_detected",
    });
    expect((await readFile(fixture.databasePath)).equals(changed)).toBe(true);
    expect(
      existsSync(`${fixture.databasePath}.v6-upgrade-receipt.json`),
    ).toBe(true);
  });

  for (const failureStage of ["after-schema", "after-commit"] as const) {
    it(`restores the exact v5 source after injected ${failureStage} failure`, async () => {
      const fixture = await createFixture();
      const sourceBefore = await readFile(fixture.databasePath);

      await expect(
        coordinateHostDatabaseV6Upgrade({
          databasePath: fixture.databasePath,
          nowMs: NOW_MS,
          testFailureStage: failureStage,
        }),
      ).rejects.toMatchObject({ code: "migration_failed" });

      expect(
        (await readFile(fixture.databasePath)).equals(sourceBefore),
      ).toBe(true);
      expect(
        (
          await readFile(
            `${fixture.databasePath}.pre-v5-to-v6.bak`,
          )
        ).equals(sourceBefore),
      ).toBe(true);
      expectV6ObjectsAbsent(fixture.databasePath);
    });
  }

  it("fails closed without changing a source whose existing backup differs", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);
    const backupPath = `${fixture.databasePath}.pre-v5-to-v6.bak`;
    const other = await createFixture();
    await rm(backupPath, { force: true });
    const otherBytes = await readFile(other.databasePath);
    const otherDatabase = new RawDatabase(other.databasePath);
    try {
      otherDatabase.pragma("user_version = 7");
    } finally {
      otherDatabase.close();
    }
    await import("node:fs/promises").then(({ copyFile }) =>
      copyFile(other.databasePath, backupPath),
    );
    expect((await readFile(backupPath)).equals(otherBytes)).toBe(false);

    await expect(
      coordinateHostDatabaseV6Upgrade({
        databasePath: fixture.databasePath,
        nowMs: NOW_MS,
      }),
    ).rejects.toMatchObject({ code: "backup_failed" });
    expect((await readFile(fixture.databasePath)).equals(sourceBefore)).toBe(
      true,
    );
    expectV6ObjectsAbsent(fixture.databasePath);
  });
});

async function createFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-host-v6-upgrade-"),
  );
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const host = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: 5,
  });
  host.close();
  return { databasePath };
}

function expectV6ObjectsAbsent(databasePath: string) {
  const database = new RawDatabase(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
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
    expect(database.pragma("integrity_check")).toEqual([
      { integrity_check: "ok" },
    ]);
  } finally {
    database.close();
  }
}

function sha256(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

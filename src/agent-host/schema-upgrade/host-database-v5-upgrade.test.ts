import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  AgentHostDatabase,
} from "../database";
import {
  RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM,
  RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS,
} from "../runtime/controller-schema-v5";
import {
  type HostDatabaseV5MigrationManifestEntry,
  preflightHostDatabaseForV5Migration,
} from "./host-database-preflight";
import {
  coordinateHostDatabaseV5Rollback,
  coordinateHostDatabaseV5Upgrade,
} from "./host-database-v5-upgrade";

const NOW_MS = 1_800_000_000_000;
const MANIFEST =
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
    0,
    4,
  ) as readonly HostDatabaseV5MigrationManifestEntry[];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("detached Host database v5 upgrade", () => {
  it("creates an exact v4 backup and commits a verified v5 image", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);

    const receipt = await coordinateHostDatabaseV5Upgrade({
      databasePath: fixture.databasePath,
      nowMs: NOW_MS,
    });

    const backupPath = `${fixture.databasePath}.pre-v4-to-v5.bak`;
    const backup = await readFile(backupPath);
    expect(backup.equals(sourceBefore)).toBe(true);
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 4,
      targetSchemaVersion: 5,
      databaseBasename: "host.sqlite",
      backupBasename: "host.sqlite.pre-v4-to-v5.bak",
      sourceSha256: sha256(sourceBefore),
      backupSha256: sha256(sourceBefore),
      migrationChecksum: RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM,
    });

    const database = new RawDatabase(fixture.databasePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const migrations = database
        .prepare("SELECT version, checksum FROM schema_migrations ORDER BY version")
        .all() as Array<{ version: number; checksum: string }>;
      expect(migrations).toHaveLength(5);
      expect(migrations[4]).toEqual({
        version: 5,
        checksum: RUNTIME_CONTROLLER_SCHEMA_V5_CHECKSUM,
      });
      const objects = new Set(
        (
          database
            .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name: string }>
        ).map(({ name }) => name),
      );
      for (const required of RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS) {
        expect(objects.has(required)).toBe(true);
      }
      expect(database.pragma("integrity_check")).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }

    await expectV4Preflight(backupPath);
    expect(
      existsSync(`${fixture.databasePath}.v5-upgrade-receipt.json`),
    ).toBe(true);
  });

  it("restores v4 manually only while the successful v5 image is unchanged", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);
    await coordinateHostDatabaseV5Upgrade({
      databasePath: fixture.databasePath,
      nowMs: NOW_MS,
    });

    const receipt = await coordinateHostDatabaseV5Rollback({
      databasePath: fixture.databasePath,
    });

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 5,
      targetSchemaVersion: 4,
      restoredSha256: sha256(sourceBefore),
      restoredByteCount: sourceBefore.byteLength,
    });
    expect((await readFile(fixture.databasePath)).equals(sourceBefore)).toBe(
      true,
    );
    expect(
      existsSync(`${fixture.databasePath}.v5-upgrade-receipt.json`),
    ).toBe(false);
    expect(
      existsSync(`${fixture.databasePath}.v5-upgrade-rolled-back.json`),
    ).toBe(true);
    await expectV4Preflight(fixture.databasePath);
  });

  it("denies manual rollback after any post-migration database write", async () => {
    const fixture = await createFixture();
    await coordinateHostDatabaseV5Upgrade({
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
      coordinateHostDatabaseV5Rollback({
        databasePath: fixture.databasePath,
      }),
    ).rejects.toMatchObject({ code: "post_migration_write_detected" });
    expect((await readFile(fixture.databasePath)).equals(changed)).toBe(true);
    expect(
      existsSync(`${fixture.databasePath}.v5-upgrade-receipt.json`),
    ).toBe(true);
  });

  for (const failureStage of ["after-schema", "after-commit"] as const) {
    it(`restores the exact v4 source after injected ${failureStage} failure`, async () => {
      const fixture = await createFixture();
      const sourceBefore = await readFile(fixture.databasePath);

      await expect(
        coordinateHostDatabaseV5Upgrade({
          databasePath: fixture.databasePath,
          nowMs: NOW_MS,
          testFailureStage: failureStage,
        }),
      ).rejects.toMatchObject({
        code: "migration_failed",
      });

      const restored = await readFile(fixture.databasePath);
      const backup = await readFile(
        `${fixture.databasePath}.pre-v4-to-v5.bak`,
      );
      expect(restored.equals(sourceBefore)).toBe(true);
      expect(backup.equals(sourceBefore)).toBe(true);
      expectSidecarsAbsent(fixture.databasePath);
      await expectV4Preflight(fixture.databasePath);
      expectV5ObjectsAbsent(fixture.databasePath);
    });
  }

  it("fails closed without changing the source when an existing backup differs", async () => {
    const fixture = await createFixture();
    const sourceBefore = await readFile(fixture.databasePath);
    const backupPath = `${fixture.databasePath}.pre-v4-to-v5.bak`;
    try {
      new AgentHostDatabase(backupPath, {
        testMigrationFailureAfterVersion: 4,
      });
    } catch {
      // Preserve a valid but non-identical v4 backup image.
    }
    const rawBackup = new RawDatabase(backupPath);
    try {
      rawBackup
        .prepare(
          `INSERT INTO migration_runs(
             run_id, source_version, source_hash, imported_hash,
             source_size_bytes, record_count, collection_counts_json,
             snapshot_json, state, created_at, updated_at
           ) VALUES ('different-backup', 1, 'source', 'imported', 1, 0,
                     '{}', '{}', 'committed', ?, ?)`,
        )
        .run("2027-01-15T08:00:00.000Z", "2027-01-15T08:00:00.000Z");
    } finally {
      rawBackup.close();
    }

    await expect(
      coordinateHostDatabaseV5Upgrade({
        databasePath: fixture.databasePath,
        nowMs: NOW_MS,
      }),
    ).rejects.toMatchObject({
      code: "backup_failed",
    });

    expect((await readFile(fixture.databasePath)).equals(sourceBefore)).toBe(
      true,
    );
    await expectV4Preflight(fixture.databasePath);
  });
});

async function createFixture(): Promise<{ databasePath: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-v5-upgrade-"));
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  try {
    new AgentHostDatabase(databasePath, {
      testMigrationFailureAfterVersion: 4,
    });
  } catch {
    // The injected stop preserves an exact closed v4 image.
  }
  return { databasePath };
}

async function expectV4Preflight(databasePath: string): Promise<void> {
  await expect(
    preflightHostDatabaseForV5Migration({
      databasePath,
      migrationManifest: MANIFEST,
      nowMs: NOW_MS,
    }),
  ).resolves.toMatchObject({ schemaVersion: 1, sourceSchemaVersion: 4 });
}

function expectV5ObjectsAbsent(databasePath: string): void {
  const database = new RawDatabase(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const objects = new Set(
      (
        database
          .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
          .all() as Array<{ name: string }>
      ).map(({ name }) => name),
    );
    for (const required of RUNTIME_CONTROLLER_SCHEMA_V5_REQUIRED_OBJECTS) {
      expect(objects.has(required)).toBe(false);
    }
  } finally {
    database.close();
  }
}

function expectSidecarsAbsent(databasePath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    expect(existsSync(`${databasePath}${suffix}`)).toBe(false);
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

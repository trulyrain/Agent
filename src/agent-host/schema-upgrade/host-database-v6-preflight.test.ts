import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  AgentHostDatabase,
} from "../database";
import {
  type HostDatabaseV5MigrationManifestEntry,
  HostDatabasePreflightError,
  inspectHostDatabaseForV6Migration,
  preflightHostDatabaseForV6Migration,
} from "./host-database-preflight";
import {
  consumeHostDatabaseV6MigrationPermit,
  HostDatabaseV6MigrationPermitError,
  issueHostDatabaseV6MigrationPermit,
} from "./host-database-v6-migration-permit";

const NOW_MS = 1_800_000_000_000;
const MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  5,
) as readonly HostDatabaseV5MigrationManifestEntry[];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("Host database v6 preflight and permit", () => {
  it("accepts and reverifies a stopped exact-v5 image", async () => {
    const fixture = await createFixture();
    const proof = await preflight(fixture.sourcePath);
    const reverified = await inspect(fixture.sourcePath);
    expect(proof).toEqual(reverified);
    expect(proof).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 5,
      migrationCount: 5,
    });
  });

  it("rejects schema drift even when the migration rows still look valid", async () => {
    const fixture = await createFixture();
    const database = new RawDatabase(fixture.sourcePath);
    try {
      database.exec("CREATE TABLE unapproved_terminal_shadow(value TEXT)");
    } finally {
      database.close();
    }
    await expect(preflight(fixture.sourcePath)).rejects.toMatchObject({
      code: "migration_manifest_mismatch",
    } satisfies Partial<HostDatabasePreflightError>);
  });

  it("issues a source/backup-bound permit and consumes it exactly once", async () => {
    const fixture = await createFixture();
    const permit = await issueHostDatabaseV6MigrationPermit({
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    });
    expect(permit).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 5,
      targetSchemaVersion: 6,
    });
    const fresh = {
      permit,
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    };
    await expect(consumeHostDatabaseV6MigrationPermit(fresh)).resolves.toBe(
      true,
    );
    await expect(consumeHostDatabaseV6MigrationPermit(fresh)).resolves.toBe(
      false,
    );
  });

  it("rejects a valid but non-identical v5 backup", async () => {
    const fixture = await createFixture();
    const database = new RawDatabase(fixture.backupPath);
    try {
      database
        .prepare(
          `INSERT INTO migration_runs(
             run_id, source_version, source_hash, imported_hash,
             source_size_bytes, record_count, collection_counts_json,
             snapshot_json, state, created_at, updated_at
           ) VALUES (
             'different-backup', 1, 'source', 'imported', 1, 0, '{}', '{}',
             'committed', '2027-01-15T08:00:00.000Z',
             '2027-01-15T08:00:00.000Z'
           )`,
        )
        .run();
    } finally {
      database.close();
    }
    await expect(
      issueHostDatabaseV6MigrationPermit({
        source: await proofPair(fixture.sourcePath),
        backup: await proofPair(fixture.backupPath),
      }),
    ).rejects.toBeInstanceOf(HostDatabaseV6MigrationPermitError);
  });
});

async function createFixture() {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-host-v6-preflight-"),
  );
  temporaryDirectories.push(directory);
  const sourcePath = path.join(directory, "host.sqlite");
  const backupPath = `${sourcePath}.pre-v5-to-v6.bak`;
  const host = new AgentHostDatabase(sourcePath, {
    testTargetSchemaVersion: 5,
  });
  host.close();
  await copyFile(sourcePath, backupPath);
  return { sourcePath, backupPath };
}

function options(databasePath: string) {
  return {
    databasePath,
    migrationManifest: MANIFEST,
    nowMs: NOW_MS,
  };
}

function preflight(databasePath: string) {
  return preflightHostDatabaseForV6Migration(options(databasePath));
}

function inspect(databasePath: string) {
  return inspectHostDatabaseForV6Migration(options(databasePath));
}

async function proofPair(databasePath: string) {
  return {
    proof: await preflight(databasePath),
    reverified: await inspect(databasePath),
    databasePath,
  };
}

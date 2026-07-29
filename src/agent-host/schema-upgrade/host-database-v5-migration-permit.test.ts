import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST, AgentHostDatabase } from "../database";
import {
  type HostDatabaseV5MigrationManifestEntry,
  inspectHostDatabaseForV5Migration,
  preflightHostDatabaseForV5Migration,
} from "./host-database-preflight";
import {
  consumeHostDatabaseV5MigrationPermit,
  HostDatabaseV5MigrationPermitError,
  issueHostDatabaseV5MigrationPermit,
} from "./host-database-v5-migration-permit";

const NOW_MS = 1_800_000_000_000;
const MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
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

describe("Host database v5 migration permit", () => {
  it("issues and consumes once after independent source and backup reverification", async () => {
    const fixture = await createFixture();
    const permit = await issueHostDatabaseV5MigrationPermit({
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    });

    expect(permit).toMatchObject({
      schemaVersion: 1,
      sourceSchemaVersion: 4,
      targetSchemaVersion: 5,
    });
    const fresh = {
      permit,
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    };
    await expect(consumeHostDatabaseV5MigrationPermit(fresh)).resolves.toBe(true);
    await expect(consumeHostDatabaseV5MigrationPermit(fresh)).resolves.toBe(false);
  });

  it("rejects a valid but non-identical v4 backup", async () => {
    const fixture = await createFixture();
    const database = new RawDatabase(fixture.backupPath);
    try {
      database.prepare(
        `INSERT INTO migration_runs(
           run_id, source_version, source_hash, imported_hash,
           source_size_bytes, record_count, collection_counts_json,
           snapshot_json, state, created_at, updated_at
         ) VALUES ('private-run', 1, 'source', 'imported', 1, 0, '{}', '{}',
                   'committed', '2027-01-15T08:00:00.000Z', '2027-01-15T08:00:00.000Z')`,
      ).run();
    } finally {
      database.close();
    }

    await expect(issueHostDatabaseV5MigrationPermit({
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    })).rejects.toBeInstanceOf(HostDatabaseV5MigrationPermitError);
  });

  it("burns the permit when fresh evidence is bound to different paths", async () => {
    const fixture = await createFixture();
    const other = await createFixture();
    const permit = await issueHostDatabaseV5MigrationPermit({
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    });

    await expect(consumeHostDatabaseV5MigrationPermit({
      permit,
      source: await proofPair(other.sourcePath),
      backup: await proofPair(other.backupPath),
    })).resolves.toBe(false);
    await expect(consumeHostDatabaseV5MigrationPermit({
      permit,
      source: await proofPair(fixture.sourcePath),
      backup: await proofPair(fixture.backupPath),
    })).resolves.toBe(false);
  });
});

async function createFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-v5-permit-"));
  temporaryDirectories.push(directory);
  const sourcePath = path.join(directory, "host.sqlite");
  const backupPath = path.join(directory, "host.sqlite.pre-v4-to-v5.bak");
  try {
    new AgentHostDatabase(sourcePath, {
      testMigrationFailureAfterVersion: 4,
    });
  } catch {
    // The injected stop preserves an exact closed v4 image.
  }
  await copyFile(sourcePath, backupPath);
  return { sourcePath, backupPath };
}

async function proofPair(databasePath: string) {
  const options = {
    databasePath,
    migrationManifest: MANIFEST,
    nowMs: NOW_MS,
  };
  return {
    proof: await preflightHostDatabaseForV5Migration(options),
    reverified: await inspectHostDatabaseForV5Migration(options),
    databasePath,
  };
}

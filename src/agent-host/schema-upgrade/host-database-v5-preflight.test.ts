import { createHash } from "node:crypto";
import { link, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  AgentHostDatabase,
} from "../database";
import {
  consumeHostDatabaseV5MigrationPreflightProof,
  HostDatabasePreflightError,
  type HostDatabaseV5MigrationManifestEntry,
  inspectHostDatabaseForV5Migration,
  preflightHostDatabaseForV5Migration,
} from "./host-database-preflight";

const NOW_MS = 1_800_000_000_000;
const LIVE_WINDOW_MS = 30_000;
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

describe("Host database v5 migration preflight", () => {
  it("accepts only a stopped, exact v4 database without writing", async () => {
    const fixture = await createV4Fixture();
    const before = await directorySnapshot(fixture.directory);
    const source = await readFile(fixture.databasePath);

    await expect(runPreflight(fixture.databasePath)).resolves.toEqual({
      schemaVersion: 1,
      sourceSchemaVersion: 4,
      migrationCount: 4,
      identity: {
        byteCount: source.byteLength,
        sha256: digest(source),
      },
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects a v3 database even when its first three migrations are exact", async () => {
    const fixture = await createV3Fixture();
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).rejects.toMatchObject({
      code: "unsupported_schema",
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it.each([
    ["active_scheduler_lease", "lease"],
    ["live_host_heartbeat", "heartbeat"],
  ] as const)("rejects stopped-state violation %s without writing", async (code, kind) => {
    const fixture = await createV4Fixture();
    mutateDatabase(fixture.databasePath, (database) => {
      if (kind === "lease") {
        database.prepare(
          `INSERT INTO scheduler_leases(
             lease_name, owner_id, epoch, expires_at_ms, updated_at
           ) VALUES ('scheduler', 'private-owner', 1, ?, ?)`,
        ).run(NOW_MS + 1, new Date(NOW_MS).toISOString());
      } else {
        database.prepare(
          `INSERT INTO host_instances(
             host_id, process_id, started_at, heartbeat_at
           ) VALUES ('private-host', 1, ?, ?)`,
        ).run(
          new Date(NOW_MS - 60_000).toISOString(),
          new Date(NOW_MS - LIVE_WINDOW_MS).toISOString(),
        );
      }
    });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code });
    expect(error.message).not.toContain(fixture.databasePath);
    expect(error.message).not.toContain("private-");
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects a v4 schema object change even when migration rows are untouched", async () => {
    const fixture = await createV4Fixture();
    mutateDatabase(fixture.databasePath, (database) => {
      database.exec("CREATE INDEX private_extra_index ON host_instances(host_id)");
    });
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).rejects.toMatchObject({
      code: "migration_manifest_mismatch",
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects nonempty SQLite sidecars and hard links before inspection", async () => {
    const sidecarFixture = await createV4Fixture();
    await writeFile(`${sidecarFixture.databasePath}-wal`, "private-sidecar");
    const sidecarBefore = await directorySnapshot(sidecarFixture.directory);
    await expect(runPreflight(sidecarFixture.databasePath)).rejects.toMatchObject({
      code: "active_sidecar",
    });
    expect(await directorySnapshot(sidecarFixture.directory)).toEqual(sidecarBefore);

    const linkFixture = await createV4Fixture();
    const alias = path.join(linkFixture.directory, "alias.sqlite");
    await link(linkFixture.databasePath, alias);
    const linkBefore = await directorySnapshot(linkFixture.directory);
    await expect(runPreflight(linkFixture.databasePath)).rejects.toMatchObject({
      code: "source_unavailable",
    });
    expect(await directorySnapshot(linkFixture.directory)).toEqual(linkBefore);
  });

  it("rejects a selective manifest before reading the database path", async () => {
    const directory = await temporaryDirectory();
    const databasePath = path.join(directory, "missing.sqlite");
    const before = await directorySnapshot(directory);

    const error = await capturedError(preflightHostDatabaseForV5Migration({
      databasePath,
      migrationManifest: MANIFEST.slice(0, 3),
    }));
    expect(error).toBeInstanceOf(HostDatabasePreflightError);
    expect(error).toMatchObject({ code: "invalid_manifest" });
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("binds a single-use proof to the exact unchanged database identity", async () => {
    const fixture = await createV4Fixture();
    const proof = await runPreflight(fixture.databasePath);
    const reverified = await inspectHostDatabaseForV5Migration(options(fixture.databasePath));

    await expect(consumeHostDatabaseV5MigrationPreflightProof(
      proof,
      reverified,
      fixture.databasePath,
    )).resolves.toBe(true);
    await expect(consumeHostDatabaseV5MigrationPreflightProof(
      proof,
      reverified,
      fixture.databasePath,
    )).resolves.toBe(false);
  });

  it("consumes and rejects a proof presented for a different database path", async () => {
    const first = await createV4Fixture();
    const second = await createV4Fixture();
    const proof = await runPreflight(first.databasePath);
    const reverified = await inspectHostDatabaseForV5Migration(options(first.databasePath));

    await expect(consumeHostDatabaseV5MigrationPreflightProof(
      proof,
      reverified,
      second.databasePath,
    )).resolves.toBe(false);
    await expect(consumeHostDatabaseV5MigrationPreflightProof(
      proof,
      reverified,
      first.databasePath,
    )).resolves.toBe(false);
  });
});

async function createV4Fixture() {
  const directory = await temporaryDirectory();
  const databasePath = path.join(directory, "host.sqlite");
  try {
    new AgentHostDatabase(databasePath, {
      testMigrationFailureAfterVersion: 4,
    });
  } catch {
    // The injected stop preserves an exact closed v4 image.
  }
  return { directory, databasePath };
}

async function createV3Fixture() {
  const directory = await temporaryDirectory();
  const databasePath = path.join(directory, "host.sqlite");
  try {
    new AgentHostDatabase(databasePath, { testMigrationFailureAfterVersion: 3 });
  } catch {
    return { directory, databasePath };
  }
  throw new Error("The v3 fixture did not stop before migration four.");
}

function mutateDatabase(databasePath: string, mutation: (database: RawDatabase.Database) => void) {
  const database = new RawDatabase(databasePath);
  try {
    database.pragma("journal_mode = DELETE");
    mutation(database);
  } finally {
    database.close();
  }
}

function options(databasePath: string) {
  return {
    databasePath,
    migrationManifest: MANIFEST,
    nowMs: NOW_MS,
    liveHeartbeatWindowMs: LIVE_WINDOW_MS,
  };
}

function runPreflight(databasePath: string) {
  return preflightHostDatabaseForV5Migration(options(databasePath));
}

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-db-v5-preflight-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function directorySnapshot(directory: string) {
  const names = (await readdir(directory)).sort();
  return Promise.all(names.map(async (name) => {
    const filePath = path.join(directory, name);
    const metadata = await stat(filePath, { bigint: true });
    const content = metadata.isFile() ? await readFile(filePath) : undefined;
    return {
      name,
      size: metadata.size.toString(),
      mtimeNs: metadata.mtimeNs.toString(),
      contentHash: content ? digest(content) : undefined,
    };
  }));
}

async function capturedError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("Expected Host database preflight to reject.");
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

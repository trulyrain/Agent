import { createHash } from "node:crypto";
import {
  link,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST,
  AgentHostDatabase,
} from "../database";
import {
  HOST_DATABASE_PREFLIGHT_MAX_BYTES,
  HostDatabasePreflightError,
  type HostDatabaseMigrationManifestEntry,
  preflightHostDatabaseForV4Migration,
} from "./host-database-preflight";

const NOW_MS = 1_800_000_000_000;
const LIVE_WINDOW_MS = 30_000;
const PATH_CANARY = "host-database-private-path-canary";
const ROW_CANARY = "private-host-row-canary";
const CHECKSUM_CANARY = digest("private-checksum-canary");
const MANIFEST = AGENT_HOST_MIGRATION_CHECKSUM_MANIFEST.slice(
  0,
  3,
) as readonly HostDatabaseMigrationManifestEntry[];
const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("Host database v4 migration preflight", () => {
  it("rejects a hard-linked Host database without writing through either alias", async () => {
    const fixture = await createFixture(3);
    const aliasPath = path.join(fixture.directory, "host-alias.sqlite");
    await link(fixture.databasePath, aliasPath);
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).rejects.toMatchObject({
      code: "source_unavailable",
    });
    await expect(runPreflight(aliasPath)).rejects.toMatchObject({
      code: "source_unavailable",
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it.each([1, 2, 3] as const)(
    "accepts a stopped, exact schema v%s database without writing",
    async (version) => {
      const fixture = await createFixture(version);
      const before = await directorySnapshot(fixture.directory);
      const source = await readFile(fixture.databasePath);

      await expect(runPreflight(fixture.databasePath)).resolves.toEqual({
        schemaVersion: 1,
        sourceSchemaVersion: version,
        migrationCount: version,
        identity: {
          byteCount: source.byteLength,
          sha256: digest(source),
        },
      });
      expect(await directorySnapshot(fixture.directory)).toEqual(before);
    },
  );

  it("allows only expired leases and stale Host heartbeats", async () => {
    const fixture = await createFixture(3, {
      leaseExpiresAtMs: NOW_MS,
      heartbeatAt: new Date(NOW_MS - LIVE_WINDOW_MS - 1).toISOString(),
    });
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).resolves.toMatchObject({
      sourceSchemaVersion: 3,
      migrationCount: 3,
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("checks a clean WAL database without creating WAL/SHM sidecars", async () => {
    const fixture = await createFixture(3, { journalModeWal: true });
    const before = await directorySnapshot(fixture.directory);
    expect(before.map((entry) => entry.name)).toEqual([
      `${PATH_CANARY}.sqlite`,
    ]);

    await expect(runPreflight(fixture.databasePath)).resolves.toMatchObject({
      sourceSchemaVersion: 3,
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("preserves pre-existing empty WAL/SHM sidecars byte-for-byte", async () => {
    const fixture = await createFixture(3);
    await writeFile(`${fixture.databasePath}-wal`, Buffer.alloc(0));
    await writeFile(`${fixture.databasePath}-shm`, Buffer.alloc(0));
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).resolves.toMatchObject({
      sourceSchemaVersion: 3,
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it.each(["-wal", "-shm", "-journal"])(
    "blocks a nonempty %s sidecar before opening SQLite",
    async (suffix) => {
      const fixture = await createFixture(3);
      await writeFile(`${fixture.databasePath}${suffix}`, ROW_CANARY, "utf8");
      const before = await directorySnapshot(fixture.directory);

      const error = await capturedError(runPreflight(fixture.databasePath));
      expect(error).toMatchObject({
        name: "HostDatabasePreflightError",
        code: "active_sidecar",
        message: "The Host database has an active SQLite sidecar.",
      });
      expectSafeError(error, fixture.databasePath);
      expect(await directorySnapshot(fixture.directory)).toEqual(before);
    },
  );

  it("rejects an unexpired scheduler lease without exposing its owner", async () => {
    const fixture = await createFixture(3, {
      leaseExpiresAtMs: NOW_MS + 1,
    });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "active_scheduler_lease" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects a heartbeat exactly inside the configured live window", async () => {
    const fixture = await createFixture(3, {
      heartbeatAt: new Date(NOW_MS - LIVE_WINDOW_MS).toISOString(),
    });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "live_host_heartbeat" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("fails closed on a future schema", async () => {
    const fixture = await createFixture(3, { futureMigration: true });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "unsupported_schema" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it.each(["wrong checksum", "migration gap"])(
    "rejects an exact migration manifest mismatch: %s",
    async (failure) => {
      const fixture = await createFixture(3, {
        wrongChecksum: failure === "wrong checksum",
        migrationGap: failure === "migration gap",
      });
      const before = await directorySnapshot(fixture.directory);

      const error = await capturedError(runPreflight(fixture.databasePath));
      expect(error).toMatchObject({ code: "migration_manifest_mismatch" });
      expectSafeError(error, fixture.databasePath);
      expect(await directorySnapshot(fixture.directory)).toEqual(before);
    },
  );

  it("rejects a changed index definition with identical object and table-column names", async () => {
    const fixture = await createFixture(3);
    const database = new RawDatabase(fixture.databasePath);
    database.exec(`
      DROP INDEX queue_jobs_ready_idx;
      CREATE INDEX queue_jobs_ready_idx
        ON queue_jobs(state, lease_expires_at_ms, available_at_ms);
    `);
    database.close();
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).rejects.toMatchObject({
      code: "migration_manifest_mismatch",
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects a schema literal case change that preserves every object and column name", async () => {
    const fixture = await createFixture(3);
    const database = new RawDatabase(fixture.databasePath);
    const schemaVersion = Number(
      database.pragma("schema_version", { simple: true }),
    );
    database.unsafeMode(true);
    try {
      database.pragma("writable_schema = ON");
      database
        .prepare(
          `UPDATE sqlite_master
           SET sql = replace(sql, '''queued''', '''QUEUED''')
           WHERE type = 'table' AND name = 'queue_jobs'`,
        )
        .run();
      database.pragma(`schema_version = ${schemaVersion + 1}`);
      database.pragma("writable_schema = OFF");
    } finally {
      database.close();
    }
    const before = await directorySnapshot(fixture.directory);

    await expect(runPreflight(fixture.databasePath)).rejects.toMatchObject({
      code: "migration_manifest_mismatch",
    });
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects a foreign-key violation without exposing check rows", async () => {
    const fixture = await createFixture(3, { brokenForeignKey: true });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "foreign_key_failure" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("runs integrity checks and rejects orphaned SQLite pages", async () => {
    const fixture = await createFixture(3, { orphanedPages: true });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "integrity_failure" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("fails closed when required Host control tables are absent", async () => {
    const fixture = await createFixture(3, { omitHostInstances: true });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "migration_manifest_mismatch" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("rejects malformed heartbeat state with a static error", async () => {
    const fixture = await createFixture(3, {
      heartbeatAt: "not-a-private-heartbeat-timestamp",
    });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(runPreflight(fixture.databasePath));
    expect(error).toMatchObject({ code: "database_unreadable" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("uses fileMustExist semantics and never creates a missing database", async () => {
    const directory = await temporaryDirectory();
    const databasePath = path.join(directory, `${PATH_CANARY}.sqlite`);
    const before = await directorySnapshot(directory);

    const error = await capturedError(runPreflight(databasePath));
    expect(error).toMatchObject({ code: "source_unavailable" });
    expectSafeError(error, databasePath);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("rejects an oversized source from metadata before allocating or opening SQLite", async () => {
    const fixture = await createFixture(3);
    const metadata = await stat(fixture.databasePath, { bigint: true });
    const before = await directorySnapshot(fixture.directory);

    const error = await capturedError(
      preflightHostDatabaseForV4Migration({
        databasePath: fixture.databasePath,
        migrationManifest: MANIFEST,
        nowMs: NOW_MS,
        liveHeartbeatWindowMs: LIVE_WINDOW_MS,
        maxDatabaseBytes: Number(metadata.size) - 1,
      }),
    );
    expect(error).toMatchObject({ code: "source_too_large" });
    expectSafeError(error, fixture.databasePath);
    expect(await directorySnapshot(fixture.directory)).toEqual(before);
  });

  it("does not permit callers to raise the exported 512 MiB hard cap", async () => {
    const directory = await temporaryDirectory();
    const databasePath = path.join(directory, `${PATH_CANARY}.sqlite`);
    const before = await directorySnapshot(directory);
    expect(HOST_DATABASE_PREFLIGHT_MAX_BYTES).toBe(512 * 1024 * 1024);

    const error = await capturedError(
      preflightHostDatabaseForV4Migration({
        databasePath,
        migrationManifest: MANIFEST,
        maxDatabaseBytes: HOST_DATABASE_PREFLIGHT_MAX_BYTES + 1,
      }),
    );
    expect(error).toMatchObject({ code: "invalid_options" });
    expectSafeError(error, databasePath);
    expect(await directorySnapshot(directory)).toEqual(before);
  });

  it("rejects a selective or malformed injected manifest before reading a path", async () => {
    const directory = await temporaryDirectory();
    const databasePath = path.join(directory, `${PATH_CANARY}.sqlite`);
    const before = await directorySnapshot(directory);
    const selectiveManifest = MANIFEST.slice(0, 2);

    const error = await capturedError(
      preflightHostDatabaseForV4Migration({
        databasePath,
        migrationManifest: selectiveManifest,
        nowMs: NOW_MS,
        liveHeartbeatWindowMs: LIVE_WINDOW_MS,
      }),
    );
    expect(error).toMatchObject({ code: "invalid_manifest" });
    expectSafeError(error, databasePath);
    expect(await directorySnapshot(directory)).toEqual(before);
  });
});

interface FixtureOptions {
  leaseExpiresAtMs?: number;
  heartbeatAt?: string;
  futureMigration?: boolean;
  wrongChecksum?: boolean;
  migrationGap?: boolean;
  brokenForeignKey?: boolean;
  orphanedPages?: boolean;
  omitHostInstances?: boolean;
  journalModeWal?: boolean;
}

async function createFixture(
  version: 1 | 2 | 3,
  options: FixtureOptions = {},
): Promise<{ directory: string; databasePath: string }> {
  const directory = await temporaryDirectory();
  const databasePath = path.join(directory, `${PATH_CANARY}.sqlite`);
  let stoppedAtRequestedVersion = false;
  try {
    new AgentHostDatabase(databasePath, {
      testMigrationFailureAfterVersion: version,
    });
  } catch {
    stoppedAtRequestedVersion = true;
  }
  if (!stoppedAtRequestedVersion) {
    throw new Error("The schema fixture did not stop at its source version.");
  }
  const database = new RawDatabase(databasePath);
  try {
    database.pragma("foreign_keys = OFF");
    if (options.migrationGap) {
      database.prepare("DELETE FROM schema_migrations WHERE version = 2").run();
    }
    if (options.wrongChecksum) {
      database
        .prepare("UPDATE schema_migrations SET checksum = ? WHERE version = ?")
        .run(CHECKSUM_CANARY, version);
    }
    if (options.futureMigration) {
      database
        .prepare(
          "INSERT INTO schema_migrations(version, checksum, applied_at) VALUES (?, ?, ?)",
        )
        .run(
          4,
          digest("future-migration"),
          new Date(NOW_MS - 60_000).toISOString(),
        );
    }
    if (options.leaseExpiresAtMs !== undefined) {
      database
        .prepare(
          `INSERT INTO scheduler_leases(
             lease_name, owner_id, epoch, expires_at_ms, updated_at
           ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          "scheduler",
          ROW_CANARY,
          1,
          options.leaseExpiresAtMs,
          new Date(NOW_MS - 60_000).toISOString(),
        );
    }
    if (options.heartbeatAt !== undefined && !options.omitHostInstances) {
      database
        .prepare(
          `INSERT INTO host_instances(
             host_id, process_id, started_at, heartbeat_at
           ) VALUES (?, ?, ?, ?)`,
        )
        .run(
          ROW_CANARY,
          1234,
          new Date(NOW_MS - 120_000).toISOString(),
          options.heartbeatAt,
        );
    }
    if (options.omitHostInstances) {
      database.prepare("DROP TABLE host_instances").run();
    }
    if (options.brokenForeignKey) {
      database.exec(`
        CREATE TABLE preflight_parent (id INTEGER PRIMARY KEY);
        CREATE TABLE preflight_child (
          private_value TEXT,
          parent_id INTEGER REFERENCES preflight_parent(id)
        );
      `);
      database
        .prepare(
          "INSERT INTO preflight_child(private_value, parent_id) VALUES (?, ?)",
        )
        .run(ROW_CANARY, 999);
    }
    if (options.orphanedPages) {
      database.exec(`
        CREATE TABLE preflight_orphan (private_value TEXT NOT NULL);
        INSERT INTO preflight_orphan(private_value)
        VALUES ('${ROW_CANARY}'), ('${ROW_CANARY}'), ('${ROW_CANARY}');
      `);
      database.unsafeMode(true);
      database.pragma("writable_schema = ON");
      database
        .prepare("DELETE FROM sqlite_schema WHERE name = ?")
        .run("preflight_orphan");
      database.pragma("writable_schema = OFF");
      database.unsafeMode(false);
    }
    if (options.journalModeWal) {
      database.pragma("wal_checkpoint(TRUNCATE)");
    } else {
      database.pragma("journal_mode = DELETE");
    }
  } finally {
    database.close();
  }
  return { directory, databasePath };
}

function runPreflight(databasePath: string) {
  return preflightHostDatabaseForV4Migration({
    databasePath,
    migrationManifest: MANIFEST,
    nowMs: NOW_MS,
    liveHeartbeatWindowMs: LIVE_WINDOW_MS,
  });
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-host-db-v4-preflight-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function directorySnapshot(directory: string) {
  const names = (await readdir(directory)).sort();
  return Promise.all(
    names.map(async (name) => {
      const filePath = path.join(directory, name);
      const metadata = await stat(filePath, { bigint: true });
      const content = metadata.isFile() ? await readFile(filePath) : undefined;
      return {
        name,
        size: metadata.size.toString(),
        mtimeNs: metadata.mtimeNs.toString(),
        contentHash: content ? digest(content) : undefined,
      };
    }),
  );
}

function expectSafeError(error: Error, databasePath: string): void {
  expect(error).toBeInstanceOf(HostDatabasePreflightError);
  expect(error.message).not.toContain(databasePath);
  expect(error.message).not.toContain(PATH_CANARY);
  expect(error.message).not.toContain(ROW_CANARY);
  expect(error.message).not.toContain(CHECKSUM_CANARY);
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

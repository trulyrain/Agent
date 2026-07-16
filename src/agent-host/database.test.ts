import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { canonicalJson } from "./canonical";
import { AgentHostDatabase } from "./database";
import { AgentHostConflictError, AgentHostIntegrityError } from "./errors";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("AgentHostDatabase", () => {
  it("opens a versioned SQLite database in WAL mode and creates a valid backup", async () => {
    const { database, directory } = await temporaryDatabase();
    expect(database.schemaVersion).toBe(1);
    expect(database.journalMode().toLowerCase()).toBe("wal");
    expect(() => database.assertIntegrity()).not.toThrow();

    database.transitionState(transition("probe-transaction"));
    const backupPath = path.join(directory, "backups", "host.db");
    await database.backup(backupPath);
    const backup = new AgentHostDatabase(backupPath);
    expect(backup.aggregateState("run", "run-1")).toMatchObject({ state: "running", version: 1 });
    backup.close();
    database.close();
  });

  it("allows exactly one scheduler owner and fences an expired epoch", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "host.db");
    const first = new AgentHostDatabase(filePath);
    const second = new AgentHostDatabase(filePath);

    const firstLease = first.acquireLease("scheduler", "host-a", 5_000, 1_000);
    const competingLease = second.acquireLease("scheduler", "host-b", 5_000, 1_000);
    expect(firstLease).toMatchObject({ acquired: true, ownerId: "host-a", epoch: 1 });
    expect(competingLease).toMatchObject({ acquired: false, ownerId: "host-a", epoch: 1 });

    const takeover = second.acquireLease("scheduler", "host-b", 5_000, 6_001);
    expect(takeover).toMatchObject({ acquired: true, ownerId: "host-b", epoch: 2 });
    expect(first.renewLease("scheduler", "host-a", 1, 5_000, 6_001).acquired).toBe(false);
    expect(second.renewLease("scheduler", "host-b", 2, 5_000, 6_001).acquired).toBe(true);

    second.close();
    first.close();
  });

  it("rolls state, outbox and command back together at either injected failure point", async () => {
    const { database } = await temporaryDatabase();
    for (const failPoint of ["after-state", "after-outbox"] as const) {
      expect(() =>
        database.transitionState({
          ...transition(`failure-${failPoint}`),
          idempotencyKey: `failure-${failPoint}`,
          failPoint,
        }),
      ).toThrow(/Injected failure/);
      expect(database.aggregateState("run", "run-1")).toBeUndefined();
      expect(database.listOutbox()).toHaveLength(0);
    }
    database.close();
  });

  it("lets SQLite roll an uncommitted state transition back after a real process crash", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "crash.db");
    const database = new AgentHostDatabase(filePath);
    database.close();

    const script = `
      const Database = require('better-sqlite3');
      const db = new Database(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      db.prepare(\`INSERT INTO aggregate_states(
        aggregate_type, aggregate_id, state, version, payload_json, updated_at
      ) VALUES ('run', 'crash-run', 'running', 1, '{}', '2026-01-01T00:00:00.000Z')\`).run();
      process.exit(97);
    `;
    const child = spawnSync(process.execPath, ["-e", script, filePath], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status).toBe(97);

    const recovered = new AgentHostDatabase(filePath);
    expect(recovered.aggregateState("run", "crash-run")).toBeUndefined();
    expect(recovered.listOutbox()).toHaveLength(0);
    recovered.close();
  });

  it("replays one idempotent command ten times without a second transition or event", async () => {
    const { database } = await temporaryDatabase();
    const input = transition("same-command");
    const first = database.transitionState(input);
    const replays = Array.from({ length: 9 }, () => database.transitionState(input));

    expect(first.replayed).toBe(false);
    expect(replays.every((item) => item.replayed)).toBe(true);
    expect(new Set([first.eventId, ...replays.map((item) => item.eventId)])).toHaveLength(1);
    expect(database.aggregateState("run", "run-1")).toMatchObject({ state: "running", version: 1 });
    expect(database.listOutbox()).toHaveLength(1);

    expect(() =>
      database.transitionState({
        ...input,
        commandPayload: { changed: true },
      }),
    ).toThrow(AgentHostConflictError);
    database.close();
  });

  it("keeps queued work durable and fences claim, retry, timeout recovery and completion", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "queue.db");
    let database = new AgentHostDatabase(filePath);
    database.enqueueJob({ jobId: "job-1", jobType: "probe", payload: { value: 1 }, availableAtMs: 1_000 });
    database.close();

    database = new AgentHostDatabase(filePath);
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    expect(() =>
      database.claimJobs({ schedulerLeaseName: "scheduler", ownerId: "host-b", epoch: 1, nowMs: 1_000 }),
    ).toThrow(AgentHostConflictError);
    const firstClaim = database.claimJobs({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: lease.epoch!,
      nowMs: 1_000,
      jobLeaseMs: 2_000,
    });
    expect(firstClaim).toHaveLength(1);
    expect(firstClaim[0]).toMatchObject({ state: "running", attemptCount: 1, leaseEpoch: 1 });
    expect(database.failJob({
      jobId: "job-1",
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: 1,
      retryDelayMs: 500,
      nowMs: 1_500,
    })).toBe(true);

    const retry = database.claimJobs({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: 1,
      nowMs: 2_000,
      jobLeaseMs: 2_000,
    });
    expect(retry[0]).toMatchObject({ state: "running", attemptCount: 2 });
    expect(database.recoverExpiredJobs(4_001)).toBe(1);
    const recovered = database.claimJobs({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: 1,
      nowMs: 4_001,
      jobLeaseMs: 2_000,
    });
    expect(recovered[0]).toMatchObject({ state: "running", attemptCount: 3 });
    expect(database.completeJob({
      jobId: "job-1",
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: 1,
      nowMs: 4_500,
    })).toBe(true);
    expect(database.getJob("job-1")).toMatchObject({ state: "completed", attemptCount: 3 });
    database.close();
  });

  it("dry-runs, commits, replays and rolls back a lossless JSON v3 migration", async () => {
    const { database, directory } = await temporaryDatabase();
    const source = JSON.stringify(fixture(), null, 2);
    const sourcePath = path.join(directory, "ari.json");
    await writeFile(sourcePath, source, "utf8");

    const dryRun = database.migrateJson(source, "dry-run");
    expect(dryRun).toMatchObject({ mode: "dry-run", sourceVersion: 3 });
    expect(dryRun.sourceHash).toBe(dryRun.importedHash);
    expect(dryRun.collectionCounts).toMatchObject({ projects: 1, threads: 1, settings: 1 });

    const committed = database.migrateJson(source, "commit", "migration-key-0001");
    const replay = database.migrateJson(source, "commit", "migration-key-0001");
    expect(committed.runId).toBe(replay.runId);
    expect(database.migrationSnapshot(committed.runId!)).toBe(canonicalJson(fixture()));
    expect(database.migrationRecordCount(committed.runId!)).toBe(committed.recordCount);
    expect(() =>
      database.migrateJson(JSON.stringify({ ...fixture(), projects: [] }), "commit", "migration-key-0001"),
    ).toThrow(AgentHostConflictError);

    expect(database.rollbackMigration(committed.runId!)).toBe(true);
    expect(database.migrationSnapshot(committed.runId!)).toBeUndefined();
    expect(database.migrationRecordCount(committed.runId!)).toBe(0);
    expect(await readFile(sourcePath, "utf8")).toBe(source);
    database.close();
  });

  it("fails closed when the database declares a future schema version", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "future.db");
    const raw = new RawDatabase(filePath);
    raw.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations(version, checksum, applied_at)
      VALUES (99, 'future', '2026-01-01T00:00:00.000Z');
    `);
    raw.close();
    expect(() => new AgentHostDatabase(filePath)).toThrow(AgentHostIntegrityError);
  });
});

function transition(idempotencyKey: string) {
  return {
    aggregateType: "run",
    aggregateId: "run-1",
    expectedVersion: 0,
    nextState: "running",
    statePayload: { objective: "test" },
    eventType: "run.started",
    eventPayload: { source: "test" },
    idempotencyKey,
    commandPayload: { aggregateId: "run-1", nextState: "running" },
  };
}

function fixture() {
  return {
    version: 3,
    projects: [{ id: "project-1", name: "Migration fixture" }],
    threads: [{ id: "thread-1", projectId: "project-1", mode: "chat" }],
    messages: [],
    runs: [],
    runTasks: [],
    runEvents: [],
    usageEntries: [],
    providerStatuses: [],
    providerConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [],
    agentSessions: [],
    workspaceBindings: [],
    registryEvents: [],
    settings: { theme: "system", language: "ko-KR" },
  };
}

async function temporaryDatabase() {
  const directory = await temporaryDirectory();
  return { directory, database: new AgentHostDatabase(path.join(directory, "host.db")) };
}

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-agent-host-"));
  temporaryDirectories.push(directory);
  return directory;
}

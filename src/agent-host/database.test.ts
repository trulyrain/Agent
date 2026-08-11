import {
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { canonicalJson, payloadHash, sha256 } from "./canonical";
import {
  AgentHostDatabase,
  type RuntimeSessionStartInput,
  type RuntimeSessionTransitionInput,
} from "./database";
import { AgentHostConflictError, AgentHostIntegrityError } from "./errors";
import { RuntimeTerminationReceiptAuthority } from "./runtime/termination-receipt";
import { coordinateV4SchemaUpgrade } from "./schema-upgrade/coordinated-upgrade";
import { coordinateHostDatabaseV5Upgrade } from "./schema-upgrade/host-database-v5-upgrade";
import { AriJsonStore } from "../server/store";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("AgentHostDatabase", () => {
  it("keeps the request namespace across a DB move and isolates same-path replacement", async () => {
    const directory = await temporaryDirectory();
    const firstPath = path.join(directory, "host.db");
    const movedPath = path.join(directory, "moved.db");
    const first = new AgentHostDatabase(firstPath);
    const initial = first.assistantScheduleRequestNamespaceBinding();
    first.close();
    await rename(firstPath, movedPath);

    const moved = new AgentHostDatabase(movedPath);
    const afterMove = moved.assistantScheduleRequestNamespaceBinding();
    expect(afterMove.namespaceId).toBe(initial.namespaceId);
    expect(afterMove.databaseId).toBe(initial.databaseId);
    expect(afterMove.legacyPathNamespaceId).not.toBe(
      initial.legacyPathNamespaceId,
    );
    moved.close();

    const replacement = new AgentHostDatabase(firstPath);
    const replaced = replacement.assistantScheduleRequestNamespaceBinding();
    expect(replaced.namespaceId).not.toBe(initial.namespaceId);
    expect(replaced.databaseId).not.toBe(initial.databaseId);
    replacement.close();
  });

  it("opens a versioned SQLite database in WAL mode and creates a valid backup", async () => {
    const { database, directory } = await temporaryDatabase();
    expect(database.schemaVersion).toBe(11);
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

  it("migrates schema v1 to v4 and preserves a runtime session across restart", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "schema-upgrade.db");
    try {
      new AgentHostDatabase(filePath, {
        testMigrationFailureAfterVersion: 1,
      });
    } catch {
      // The source is the committed migration-one prefix.
    }
    const schemaOne = new RawDatabase(filePath);
    schemaOne
      .prepare(
        `INSERT INTO queue_jobs(
           job_id, job_type, payload_json, state, available_at_ms,
           attempt_count, created_at, updated_at
         ) VALUES (?, ?, ?, 'queued', ?, 0, ?, ?)`,
      )
      .run(
        "legacy-job",
        "legacy",
        canonicalJson({ value: 1 }),
        500,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
    schemaOne.pragma("journal_mode = DELETE");
    schemaOne.close();

    await coordinatedUpgrade(filePath, directory);
    let database = new AgentHostDatabase(filePath, {
      testTargetSchemaVersion: 5,
    });
    expect(database.schemaVersion).toBe(5);
    const preMigrationBackup = new RawDatabase(
      `${filePath}.pre-v1-to-v4.bak`,
      { readonly: true, fileMustExist: true },
    );
    expect(
      preMigrationBackup.pragma("quick_check", { simple: true }),
    ).toBe("ok");
    expect(
      preMigrationBackup
        .prepare(
          "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
        )
        .get(),
    ).toEqual({ version: 1 });
    expect(
      preMigrationBackup
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'runtime_sessions'",
        )
        .get(),
    ).toEqual({ count: 0 });
    preMigrationBackup.close();
    expect(database.getJob("legacy-job")).toMatchObject({
      recoveryPolicy: "retry",
      state: "queued",
    });
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    const created = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    expect(created.session).toMatchObject({
      sessionId: "runtime-session-1",
      state: "queued",
      version: 1,
      runtimeProfileId: "runtime-profile-1",
      runtimeProfileRevision: 3,
      modelProfileId: "model-profile-1",
      modelProfileRevision: 7,
      requestedModel: "gpt-5.6-sol",
      resolvedModel: "gpt-5.6-sol",
      requestedReasoning: "low",
      resolvedReasoning: "low",
      workspaceBindingId: "workspace-binding-1",
      permissionPolicyId: "permission-policy-1",
      effectiveSandbox: "read-only",
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
    });
    database.close();

    database = new AgentHostDatabase(filePath, {
      testTargetSchemaVersion: 5,
    });
    expect(database.getRuntimeSession("runtime-session-1")).toEqual(
      created.session,
    );
    database.close();
  });

  it("migrates schema v2 to v4 with a verified backup and durable terminal journal", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "schema-v2-upgrade.db");
    try {
      new AgentHostDatabase(filePath, {
        testMigrationFailureAfterVersion: 2,
      });
    } catch {
      // The source is the committed migration-two prefix.
    }
    const schemaTwo = new RawDatabase(filePath);
    schemaTwo.pragma("journal_mode = DELETE");
    schemaTwo.close();

    await coordinatedUpgrade(filePath, directory);
    const database = new AgentHostDatabase(filePath, {
      testTargetSchemaVersion: 5,
    });
    expect(database.schemaVersion).toBe(5);
    const backupPath = `${filePath}.pre-v2-to-v4.bak`;
    const backup = new RawDatabase(backupPath, {
      readonly: true,
      fileMustExist: true,
    });
    expect(backup.pragma("quick_check", { simple: true })).toBe("ok");
    expect(
      backup
        .prepare(
          "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
        )
        .get(),
    ).toEqual({ version: 2 });
    expect(
      backup
        .prepare(
          "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'runtime_terminal_commits'",
        )
        .get(),
    ).toEqual({ count: 0 });
    backup.close();

    const upgraded = new RawDatabase(filePath, {
      readonly: true,
      fileMustExist: true,
    });
    const columns = (
      upgraded.pragma("table_info(runtime_terminal_commits)") as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    upgraded.close();
    expect(columns).toEqual(
      expect.arrayContaining([
        "scheduler_lease_name",
        "expected_session_version",
        "terminal_frame_sequence",
        "terminal_frame_hash",
        "payload_hash",
        "commit_state",
      ]),
    );
    database.close();
  });

  it("migrates v3 sessions as legacy-unscoped and normalizes durable transition replay", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(
      directory,
      "schema-v3-upgrade.db",
    );
    const seedPath = path.join(directory, "schema-v3-seed-v4.db");
    let database = new AgentHostDatabase(seedPath);
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    database.createRuntimeSession(
      runtimeSessionStart({
        schedulerEpoch: lease.epoch!,
        resultConsumer: "none",
      }),
    );
    const transitionInput = runtimeTransition({
      expectedState: "queued",
      nextState: "starting",
      idempotencyKey: "runtime-v3-transition-replay",
      schedulerEpoch: lease.epoch!,
      expectedVersion: 1,
      nowMs: 2_000,
    });
    database.transitionRuntimeSession(transitionInput);
    database.close();

    try {
      new AgentHostDatabase(filePath, {
        testMigrationFailureAfterVersion: 3,
      });
    } catch {
      // The target is the committed migration-three prefix.
    }
    const schemaThree = new RawDatabase(filePath);
    schemaThree.prepare("ATTACH DATABASE ? AS seed").run(seedPath);
    const runtimeColumns = (
      schemaThree.pragma("table_info(runtime_sessions)") as Array<{
        name: string;
      }>
    ).map((column) => column.name);
    const runtimeColumnSql = runtimeColumns
      .map((column) => `"${column}"`)
      .join(", ");
    schemaThree.exec(`
      INSERT INTO scheduler_leases
      SELECT * FROM seed.scheduler_leases;
      INSERT INTO runtime_sessions(${runtimeColumnSql})
      SELECT ${runtimeColumnSql} FROM seed.runtime_sessions;
      INSERT INTO durable_commands(
        idempotency_key, method, payload_hash, state,
        result_json, error_code, created_at, updated_at
      )
      SELECT
        idempotency_key, method, payload_hash, state,
        json_remove(result_json, '$.session.resultConsumer'),
        error_code, created_at, updated_at
      FROM seed.durable_commands;
    `);
    schemaThree.exec("DETACH DATABASE seed");
    schemaThree.pragma("journal_mode = DELETE");
    schemaThree.close();

    await coordinatedUpgrade(filePath, directory);
    database = new AgentHostDatabase(filePath, {
      testTargetSchemaVersion: 5,
    });
    expect(database.schemaVersion).toBe(5);
    expect(
      database.getRuntimeSession("runtime-session-1")
        ?.resultConsumer,
    ).toBe("legacy-unscoped");
    expect(
      database.transitionRuntimeSession(transitionInput),
    ).toMatchObject({
      replayed: true,
      session: {
        resultConsumer: "legacy-unscoped",
        state: "starting",
      },
    });
    const backupPath = `${filePath}.pre-v3-to-v4.bak`;
    const backup = new RawDatabase(backupPath, {
      readonly: true,
      fileMustExist: true,
    });
    expect(
      backup.pragma("quick_check", { simple: true }),
    ).toBe("ok");
    expect(
      backup.pragma("foreign_key_check"),
    ).toEqual([]);
    expect(
      backup
        .prepare(
          "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
        )
        .get(),
    ).toEqual({ version: 3 });
    backup.close();
    const identity = JSON.parse(
      await readFile(`${backupPath}.identity.json`, "utf8"),
    ) as Record<string, unknown>;
    expect(identity).toMatchObject({
      schemaVersion: 1,
      sourceVersion: 3,
      targetVersion: 4,
    });
    expect(identity.backupSha256).toMatch(/^[a-f0-9]{64}$/);
    database.close();

    database = new AgentHostDatabase(filePath, {
      testTargetSchemaVersion: 5,
    });
    expect(
      database.getRuntimeSession("runtime-session-1")
        ?.resultConsumer,
    ).toBe("legacy-unscoped");
    database.close();
  });

  it("rejects a stale migration backup when the same v3 database path is replaced", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(
      directory,
      "schema-v3-stale-backup.db",
    );
    try {
      new AgentHostDatabase(filePath, {
        testMigrationFailureAfterVersion: 3,
      });
    } catch {
      // The source is the committed migration-three prefix.
    }
    const schemaThree = new RawDatabase(filePath);
    schemaThree.pragma("journal_mode = DELETE");
    schemaThree.close();
    const originalV3 = path.join(directory, "source-v3.db");
    await copyFile(filePath, originalV3);

    await coordinatedUpgrade(filePath, directory);
    await copyFile(originalV3, filePath);
    const replaced = new RawDatabase(filePath);
    replaced
      .prepare(
        `INSERT INTO host_instances(
           host_id, process_id, started_at, heartbeat_at
         ) VALUES (?, ?, ?, ?)`,
      )
      .run(
        "stale-backup-source-change",
        42,
        "2026-07-19T00:00:00.000Z",
        "2026-07-19T00:00:00.000Z",
      );
    replaced.close();
    await rm(`${filePath}.v4-upgrade-receipt.json`, { force: true });

    await expect(coordinatedUpgrade(filePath, directory)).rejects.toMatchObject({
      code: "backup_failed",
    });
  });

  it("fails startup when the v4 consumer singleton or a required ledger trigger is missing", async () => {
    const singletonDirectory = await temporaryDirectory();
    const singletonPath = path.join(
      singletonDirectory,
      "missing-consumer.db",
    );
    let database = new AgentHostDatabase(singletonPath);
    database.close();
    let raw = new RawDatabase(singletonPath);
    raw.exec("DELETE FROM runtime_terminal_consumers");
    raw.close();
    expect(() => new AgentHostDatabase(singletonPath)).toThrow(
      /consumer singleton/i,
    );

    const triggerDirectory = await temporaryDirectory();
    const triggerPath = path.join(
      triggerDirectory,
      "missing-trigger.db",
    );
    database = new AgentHostDatabase(triggerPath);
    database.close();
    raw = new RawDatabase(triggerPath);
    raw.exec("DROP TRIGGER runtime_terminal_delivery_append_only");
    raw.close();
    expect(() => new AgentHostDatabase(triggerPath)).toThrow(
      /schema manifest/i,
    );
  });

  it("fails startup when a terminal session loses both its outbox event and delivery", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-missing-graph",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    const appendOnlyTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_delivery_append_only'`,
      )
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER runtime_terminal_delivery_append_only");
    raw.prepare(
      `DELETE FROM runtime_terminal_deliveries
       WHERE outbox_sequence = ?`,
    ).run(terminal.outboxSequence);
    raw.prepare(
      "DELETE FROM outbox_events WHERE sequence = ?",
    ).run(terminal.outboxSequence);
    raw.exec(appendOnlyTrigger);
    raw.close();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      /session\/outbox graph/i,
    );
  });

  it("fails startup when an exact delivery tuple no longer matches the terminal session version", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-version-drift",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    raw.pragma("foreign_keys = OFF");
    const deliveryTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_delivery_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    const outboxTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec(`
      DROP TRIGGER runtime_terminal_delivery_tuple_immutable;
      DROP TRIGGER runtime_terminal_outbox_tuple_immutable;
    `);
    raw.prepare(
      `UPDATE outbox_events SET aggregate_version = ?
       WHERE sequence = ?`,
    ).run(
      terminal.session.version + 1,
      terminal.outboxSequence,
    );
    raw.prepare(
      `UPDATE runtime_terminal_deliveries
       SET aggregate_version = ? WHERE outbox_sequence = ?`,
    ).run(
      terminal.session.version + 1,
      terminal.outboxSequence,
    );
    raw.exec(`${deliveryTrigger}; ${outboxTrigger};`);
    raw.close();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      /session\/outbox graph/i,
    );
  });

  it("fails startup on unsafe consumer versions, delivery dates, and sealed commit hashes", async () => {
    const unsafeVersionDirectory = await temporaryDirectory();
    const unsafeVersionPath = path.join(
      unsafeVersionDirectory,
      "unsafe-consumer-version.db",
    );
    let database = new AgentHostDatabase(unsafeVersionPath);
    database.close();
    let raw = new RawDatabase(unsafeVersionPath);
    raw.exec(
      `UPDATE runtime_terminal_consumers
       SET version = 9007199254740992`,
    );
    raw.close();
    expect(() => new AgentHostDatabase(unsafeVersionPath)).toThrow(
      /consumer singleton/i,
    );

    const unsafeDateDirectory = await temporaryDirectory();
    const unsafeDatePath = path.join(
      unsafeDateDirectory,
      "unsafe-delivery-date.db",
    );
    database = new AgentHostDatabase(unsafeDatePath);
    let lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-unsafe-date",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    const claim = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-unsafe-date",
      nowMs: 5_000,
    }).deliveries[0]!;
    database.deferRuntimeTerminalDelivery({
      ...claim,
      failureCode: "store_io_transient",
      nowMs: 5_100,
    });
    database.close();
    raw = new RawDatabase(unsafeDatePath);
    raw.exec(
      `UPDATE runtime_terminal_deliveries
       SET next_attempt_at_ms = 9000000000000000`,
    );
    raw.close();
    expect(() => new AgentHostDatabase(unsafeDatePath)).toThrow(
      /terminal delivery/i,
    );

    const commitDirectory = await temporaryDirectory();
    const commitPath = path.join(
      commitDirectory,
      "corrupt-terminal-commit.db",
    );
    database = new AgentHostDatabase(commitPath);
    lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-corrupt-commit",
      resultConsumer: "none",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();
    raw = new RawDatabase(commitPath);
    raw.prepare(
      `UPDATE runtime_terminal_commits
       SET payload_hash = ?`,
    ).run("0".repeat(64));
    raw.close();
    expect(() => new AgentHostDatabase(commitPath)).toThrow(
      /terminal commit/i,
    );

    const timestampDirectory = await temporaryDirectory();
    const timestampPath = path.join(
      timestampDirectory,
      "corrupt-runtime-timestamp.db",
    );
    database = new AgentHostDatabase(timestampPath);
    lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-corrupt-timestamp",
      resultConsumer: "none",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();
    raw = new RawDatabase(timestampPath);
    raw.exec(
      `UPDATE runtime_sessions
       SET updated_at = 'not-an-instant'`,
    );
    raw.close();
    expect(() => new AgentHostDatabase(timestampPath)).toThrow(
      /persisted Runtime session/i,
    );
  });

  it("fails startup before materializing an oversized terminal payload", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-oversized-payload",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    const immutableTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER runtime_terminal_outbox_tuple_immutable");
    raw.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE sequence = ?`,
    ).run(
      JSON.stringify({
        sessionId: terminal.session.sessionId,
        state: "failed",
        generation: 1,
        padding: "x".repeat(5 * 1024),
      }),
      terminal.outboxSequence,
    );
    raw.exec(immutableTrigger);
    raw.close();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      /session\/outbox graph/i,
    );
  });

  it("fails startup before parsing invalid terminal JSON", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-invalid-json",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    const immutableTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER runtime_terminal_outbox_tuple_immutable");
    raw.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE sequence = ?`,
    ).run("{not-json", terminal.outboxSequence);
    raw.exec(immutableTrigger);
    raw.close();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      /session\/outbox graph/i,
    );
  });

  it("quarantines a concurrently oversized payload without returning it from claim", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-live-oversized-payload",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    const raw = new RawDatabase(database.filePath);
    const immutableTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER runtime_terminal_outbox_tuple_immutable");
    raw.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE sequence = ?`,
    ).run(
      JSON.stringify({ padding: "x".repeat(128 * 1024) }),
      terminal.outboxSequence,
    );
    raw.exec(immutableTrigger);
    raw.close();

    const result = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-live-oversized",
      limit: 2,
      nowMs: 8_000,
    });
    expect(result.deliveries).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("x".repeat(1_024));
    expect(
      database.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 8_000,
      }),
    ).toMatchObject({
      counts: { deferred: 1 },
      failureCounts: { malformed_payload: 1 },
    });
    database.close();
  });

  it("atomically routes only explicit Runtime Chat terminals and ignores generic publish state", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      120_000,
      1_000,
    );
    const chat = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-chat-1",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-none-1",
      resultConsumer: "none",
      schedulerEpoch: lease.epoch!,
      nowMs: 5_000,
    });
    expect(
      database.acknowledgeOutbox(
        chat.outboxSequence,
        "2026-07-19T00:00:00.000Z",
      ),
    ).toBe(true);

    expect(
      database.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 8_000,
      }),
    ).toMatchObject({
      counts: {
        pending: 1,
        claimed: 0,
        deferred: 0,
        acknowledged: 0,
      },
    });
    const page = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-a",
      limit: 10,
      claimLeaseMs: 5_000,
      nowMs: 8_000,
    });
    expect(page.deliveries).toHaveLength(1);
    const claim = page.deliveries[0]!;
    expect(claim).toMatchObject({
      outboxSequence: chat.outboxSequence,
      eventId: chat.eventId,
      aggregateId: "runtime-terminal-chat-1",
      resultConsumer: "ari-runtime-chat-v1",
      eventType: "runtime.session.failed",
      payload: {
        sessionId: "runtime-terminal-chat-1",
        state: "failed",
        generation: 1,
        failureCode: "runtime_output_failed",
      },
    });

    const raw = new RawDatabase(database.filePath, {
      readonly: true,
    });
    const columns = (
      raw.pragma(
        "table_info(runtime_terminal_deliveries)",
      ) as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).toContain("claim_nonce_hash");
    expect(columns).not.toContain("claim_nonce");
    const storedClaim = raw
      .prepare(
        `SELECT claim_nonce_hash
         FROM runtime_terminal_deliveries
         WHERE consumer_id = ? AND outbox_sequence = ?`,
      )
      .get(
        claim.consumerId,
        claim.outboxSequence,
      ) as { claim_nonce_hash: string };
    expect(storedClaim.claim_nonce_hash).toBe(
      sha256(
        `ari-runtime-terminal-claim-v1\0${claim.claimNonce}`,
      ),
    );
    expect(storedClaim.claim_nonce_hash).not.toContain(
      claim.claimNonce,
    );
    raw.close();

    expect(
      database.acknowledgeRuntimeTerminalDelivery({
        ...claim,
        nowMs: 8_100,
      }),
    ).toEqual({
      acknowledged: true,
      replayed: false,
      deliveryVersion: claim.deliveryVersion + 1,
    });
    expect(
      database.acknowledgeRuntimeTerminalDelivery({
        ...claim,
        nowMs: 8_100,
      }),
    ).toEqual({
      acknowledged: true,
      replayed: true,
      deliveryVersion: claim.deliveryVersion + 1,
    });
    expect(() =>
      database.acknowledgeRuntimeTerminalDelivery({
        ...claim,
        claimNonce:
          "8e9d1e34-3cdb-4a69-baa9-a0e741c91fe4",
        nowMs: 8_100,
      }),
    ).toThrow(AgentHostConflictError);
    expect(
      database.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 8_100,
      }),
    ).toMatchObject({
      counts: {
        pending: 0,
        claimed: 0,
        deferred: 0,
        acknowledged: 1,
      },
    });
    database.close();
  });

  it("defers with Host-owned backoff, replays exactly, and fences an expired claim", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      120_000,
      1_000,
    );
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-defer-1",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    const first = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-a",
      claimLeaseMs: 2_000,
      nowMs: 6_000,
    }).deliveries[0]!;
    const deferred =
      database.deferRuntimeTerminalDelivery({
        ...first,
        failureCode: "store_io_transient",
        nowMs: 6_100,
      });
    expect(deferred).toMatchObject({
      replayed: false,
      attemptCount: 1,
      failureCode: "store_io_transient",
      nextAttemptAt: new Date(11_100).toISOString(),
    });
    expect(
      database.deferRuntimeTerminalDelivery({
        ...first,
        failureCode: "store_io_transient",
        nowMs: 6_200,
      }),
    ).toEqual({ ...deferred, replayed: true });
    expect(
      database.claimRuntimeTerminalDeliveries({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "terminal-worker-b",
        nowMs: 11_099,
      }).deliveries,
    ).toEqual([]);

    const second = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-b",
      claimLeaseMs: 1_000,
      nowMs: 11_100,
    }).deliveries[0]!;
    expect(second).toMatchObject({
      outboxSequence: first.outboxSequence,
      attemptCount: 2,
      claimOwnerId: "terminal-worker-b",
    });
    expect(second.claimNonce).not.toBe(first.claimNonce);
    expect(() =>
      database.acknowledgeRuntimeTerminalDelivery({
        ...first,
        nowMs: 11_101,
      }),
    ).toThrow(AgentHostConflictError);
    expect(
      database.acknowledgeRuntimeTerminalDelivery({
        ...second,
        nowMs: 11_101,
      }),
    ).toMatchObject({
      acknowledged: true,
      replayed: false,
    });
    database.close();
  });

  it("rolls terminal outbox, delivery, session, job, and command back when delivery insertion aborts", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      120_000,
      1_000,
    );
    const sessionId = "runtime-terminal-atomic-abort";
    const start = database.createRuntimeSession(
      runtimeSessionStart({
        sessionId,
        resultConsumer: "ari-runtime-chat-v1",
        attemptId: "attempt-terminal-atomic-abort",
        agentSessionId: "agent-terminal-atomic-abort",
        schedulerEpoch: lease.epoch!,
        idempotencyKey: "runtime-start-atomic-abort",
        nowMs: 2_000,
      }),
    );
    expect(
      database.claimJob({
        jobId: start.jobId,
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        jobLeaseMs: 60_000,
        nowMs: 2_001,
      }),
    ).toMatchObject({ state: "running" });
    const starting = database.transitionRuntimeSession(
      runtimeTransition({
        sessionId,
        expectedState: "queued",
        nextState: "starting",
        schedulerEpoch: lease.epoch!,
        expectedVersion: 1,
        idempotencyKey: "runtime-starting-atomic-abort",
        nowMs: 2_002,
      }),
    );
    const terminalInput = sealTerminalTransition(
      database,
      runtimeTransition({
        sessionId,
        expectedState: "starting",
        nextState: "failed",
        schedulerEpoch: lease.epoch!,
        expectedVersion: starting.session.version,
        idempotencyKey: "runtime-terminal-atomic-abort",
        exitCode: -1,
        failureCode: "runtime_output_failed",
        lastOutputSequence: 0,
        outputCheckpoint: { sequence: 0 },
        sanitizedReportedUsage: { source: "unavailable" },
        terminalJobState: "failed",
        nowMs: 2_003,
      }),
    );
    const raw = new RawDatabase(database.filePath);
    raw.exec(`
      CREATE TRIGGER test_abort_runtime_terminal_delivery
      BEFORE INSERT ON runtime_terminal_deliveries
      BEGIN
        SELECT RAISE(
          ABORT,
          'forced runtime terminal delivery abort'
        );
      END;
    `);
    raw.close();
    expect(() =>
      database.transitionRuntimeSession(terminalInput),
    ).toThrow(/forced runtime terminal delivery abort/);
    expect(database.getRuntimeSession(sessionId)).toMatchObject({
      state: "starting",
      version: starting.session.version,
    });
    expect(database.getJob(start.jobId)).toMatchObject({
      state: "running",
    });
    expect(
      database
        .listTerminalRuntimeOutbox()
        .filter((event) => event.aggregateId === sessionId),
    ).toEqual([]);
    expect(
      database.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 2_004,
      }).counts.pending,
    ).toBe(0);

    const cleanup = new RawDatabase(database.filePath);
    cleanup.exec(
      "DROP TRIGGER test_abort_runtime_terminal_delivery",
    );
    cleanup.close();
    const terminal =
      database.transitionRuntimeSession(terminalInput);
    expect(terminal.session.state).toBe("failed");
    expect(
      database.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 2_004,
      }).counts.pending,
    ).toBe(1);
    database.close();
  });

  it("allows only one live worker claim and transfers ownership after exact lease expiry", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      120_000,
      1_000,
    );
    terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-worker-race",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    const first = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-first",
      claimLeaseMs: 1_000,
      nowMs: 5_000,
    }).deliveries[0]!;
    expect(
      database.claimRuntimeTerminalDeliveries({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "terminal-worker-second",
        claimLeaseMs: 1_000,
        nowMs: 5_999,
      }).deliveries,
    ).toEqual([]);
    const second = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-second",
      claimLeaseMs: 1_000,
      nowMs: 6_000,
    }).deliveries[0]!;
    expect(second).toMatchObject({
      outboxSequence: first.outboxSequence,
      claimOwnerId: "terminal-worker-second",
      attemptCount: 2,
    });
    expect(() =>
      database.acknowledgeRuntimeTerminalDelivery({
        ...first,
        nowMs: 6_001,
      }),
    ).toThrow(AgentHostConflictError);
    expect(
      database.acknowledgeRuntimeTerminalDelivery({
        ...second,
        nowMs: 6_001,
      }),
    ).toMatchObject({ acknowledged: true });
    database.close();
  });

  it("reserves wrapped due capacity under continuous forward terminal production", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      240_000,
      1_000,
    );
    for (let index = 0; index < 6; index += 1) {
      terminalRuntimeSession(database, {
        sessionId: `runtime-fair-old-${index}`,
        resultConsumer: "ari-runtime-chat-v1",
        schedulerEpoch: lease.epoch!,
        nowMs: 2_000 + index * 100,
      });
    }
    const initial = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-initial",
      limit: 6,
      nowMs: 5_000,
    }).deliveries;
    expect(initial).toHaveLength(6);
    const wrappedSequence = initial[0]!.outboxSequence;
    database.deferRuntimeTerminalDelivery({
      ...initial[0]!,
      failureCode: "binding_missing",
      nowMs: 5_100,
    });
    for (const claim of initial.slice(1)) {
      database.acknowledgeRuntimeTerminalDelivery({
        ...claim,
        nowMs: 5_100,
      });
    }
    for (let index = 0; index < 8; index += 1) {
      terminalRuntimeSession(database, {
        sessionId: `runtime-fair-new-${index}`,
        resultConsumer: "ari-runtime-chat-v1",
        schedulerEpoch: lease.epoch!,
        nowMs: 6_000 + index * 100,
      });
    }

    const fairPage = database.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-fair",
      limit: 2,
      nowMs: 10_100,
    }).deliveries;
    expect(fairPage).toHaveLength(2);
    expect(
      fairPage.map((claim) => claim.outboxSequence),
    ).toContain(wrappedSequence);
    expect(
      fairPage.some(
        (claim) => claim.outboxSequence > wrappedSequence,
      ),
    ).toBe(true);
    database.close();
  });

  it("quarantines one malformed event without pinning a later valid delivery", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      120_000,
      1_000,
    );
    const malformed = terminalRuntimeSession(database, {
      sessionId: "runtime-malformed-1",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    const valid = terminalRuntimeSession(database, {
      sessionId: "runtime-valid-after-malformed-1",
      resultConsumer: "ari-runtime-chat-v1",
      schedulerEpoch: lease.epoch!,
      nowMs: 5_000,
    });
    database.close();

    const raw = new RawDatabase(
      path.join(directory, "host.db"),
    );
    const immutableTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec(`
      DROP TRIGGER runtime_terminal_outbox_tuple_immutable;
      UPDATE outbox_events
      SET payload_json =
        '{"sessionId":"runtime-malformed-1","state":"failed","generation":1,"prompt":"MALFORMED_PRIVATE_CANARY"}'
      WHERE sequence = ${malformed.outboxSequence};
    `);
    raw.exec(immutableTrigger);
    raw.close();

    const reopened = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const page = reopened.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-quarantine",
      limit: 10,
      nowMs: 9_000,
    });
    expect(page.deliveries).toHaveLength(1);
    expect(page.deliveries[0]?.outboxSequence).toBe(
      valid.outboxSequence,
    );
    expect(JSON.stringify(page)).not.toContain(
      "MALFORMED_PRIVATE_CANARY",
    );
    expect(
      reopened.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 9_000,
      }),
    ).toMatchObject({
      counts: {
        pending: 0,
        claimed: 1,
        deferred: 1,
        acknowledged: 0,
      },
      failureCounts: {
        malformed_payload: 1,
      },
    });
    reopened.close();
  });

  it("persists cursor progress across 101 bounded poison events and reaches the later valid delivery", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      1_000_000,
      1_000,
    );
    const terminals = Array.from(
      { length: 102 },
      (_, index) =>
        terminalRuntimeSession(database, {
          sessionId:
            index === 101
              ? "runtime-poison-later-valid"
              : `runtime-poison-${index.toString().padStart(3, "0")}`,
          resultConsumer: "ari-runtime-chat-v1",
          schedulerEpoch: lease.epoch!,
          nowMs: 2_000 + index * 10,
        }),
    );
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    const immutableTrigger = raw
      .prepare(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger'
           AND name = 'runtime_terminal_outbox_tuple_immutable'`,
      )
      .pluck()
      .get() as string;
    raw.exec("DROP TRIGGER runtime_terminal_outbox_tuple_immutable");
    const corrupt = raw.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE sequence = ?`,
    );
    raw.transaction(() => {
      for (const terminal of terminals.slice(0, 101)) {
        corrupt.run(
          JSON.stringify({
            sessionId: terminal.session.sessionId,
            state: "failed",
            generation: 1,
            failureCode: "runtime_output_failed",
            unexpected: true,
          }),
          terminal.outboxSequence,
        );
      }
    })();
    raw.exec(immutableTrigger);
    raw.close();

    let reopened = new AgentHostDatabase(filePath);
    const first = reopened.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-poison-first",
      limit: 2,
      nowMs: 10_000,
    });
    expect(first.deliveries).toEqual([]);
    expect(
      reopened.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 10_000,
      }),
    ).toMatchObject({
      counts: {
        pending: 2,
        claimed: 0,
        deferred: 100,
        acknowledged: 0,
      },
      failureCounts: { malformed_payload: 100 },
    });
    reopened.close();

    reopened = new AgentHostDatabase(filePath);
    const second = reopened.claimRuntimeTerminalDeliveries({
      consumerId: "ari-runtime-chat-v1",
      workerOwnerId: "terminal-worker-poison-second",
      limit: 2,
      nowMs: 10_001,
    });
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0]).toMatchObject({
      aggregateId: "runtime-poison-later-valid",
      outboxSequence: terminals[101]!.outboxSequence,
    });
    expect(JSON.stringify(second)).not.toContain("unexpected");
    reopened.acknowledgeRuntimeTerminalDelivery({
      ...second.deliveries[0]!,
      nowMs: 10_002,
    });
    reopened.close();

    reopened = new AgentHostDatabase(filePath);
    expect(
      reopened.runtimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
        nowMs: 10_003,
      }),
    ).toMatchObject({
      counts: {
        pending: 0,
        claimed: 0,
        deferred: 101,
        acknowledged: 1,
      },
      failureCounts: { malformed_payload: 101 },
    });
    reopened.close();
  }, 60_000);

  it("fails closed when a raw delivery does not match the exact outbox tuple", async () => {
    const { database, directory } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const terminal = terminalRuntimeSession(database, {
      sessionId: "runtime-terminal-tuple-corrupt",
      resultConsumer: "none",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });
    database.close();

    const filePath = path.join(directory, "host.db");
    const raw = new RawDatabase(filePath);
    raw.pragma("foreign_keys = OFF");
    raw.prepare(
      `INSERT INTO runtime_terminal_deliveries(
         consumer_id, outbox_sequence, event_id,
         aggregate_id, aggregate_version, state,
         attempt_count, next_attempt_at_ms,
         created_at, updated_at, version
       ) VALUES (
         'ari-runtime-chat-v1', ?, 'forged-event-id',
         ?, ?, 'pending', 0, 0, ?, ?, 1
       )`,
    ).run(
      terminal.outboxSequence,
      terminal.session.sessionId,
      terminal.session.version,
      terminal.session.createdAt,
      terminal.session.updatedAt,
    );
    raw.close();
    expect(() => new AgentHostDatabase(filePath)).toThrow(
      AgentHostIntegrityError,
    );
  });

  it("rejects unbound Chat routing and generic Runtime namespace forgery", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    expect(() =>
      database.createRuntimeSession(
        runtimeSessionStart({
          resultConsumer: "ari-runtime-chat-v1",
          attemptId: undefined,
          schedulerEpoch: lease.epoch!,
        }),
      ),
    ).toThrow(AgentHostConflictError);
    expect(() =>
      database.transitionState({
        ...transition("runtime-namespace-aggregate"),
        aggregateType: "runtime-session",
      }),
    ).toThrow(AgentHostConflictError);
    expect(() =>
      database.transitionState({
        ...transition("runtime-namespace-event"),
        eventType: "runtime.session.failed",
      }),
    ).toThrow(AgentHostConflictError);
    expect(database.listOutbox()).toEqual([]);
    database.close();
  });

  it("stores only explicit safe runtime columns and replays one start ten times as one session", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    const canary = "RUNTIME_SECRET_CANARY_SHOULD_NOT_PERSIST";
    const input = {
      ...runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
        toolGrant: ["web-search"],
      }),
      prompt: canary,
      cwd: `C:\\${canary}`,
      executable: canary,
      env: { TOKEN: canary },
      promptHash: sha256(canary),
      promptByteCount: Buffer.byteLength(canary, "utf8"),
    } as RuntimeSessionStartInput & {
      prompt: string;
      cwd: string;
      executable: string;
      env: Record<string, string>;
    };

    const attempts = Array.from({ length: 10 }, () =>
      database.createRuntimeSession(input),
    );
    expect(attempts[0]?.replayed).toBe(false);
    expect(attempts.slice(1).every((item) => item.replayed)).toBe(true);
    expect(new Set(attempts.map((item) => item.session.sessionId))).toEqual(
      new Set(["runtime-session-1"]),
    );
    expect(new Set(attempts.map((item) => item.eventId))).toHaveLength(1);
    expect(new Set(attempts.map((item) => item.jobId))).toEqual(
      new Set(["runtime:runtime-session-1"]),
    );

    const raw = new RawDatabase(database.filePath, { readonly: true });
    const columns = (
      raw.pragma("table_info(runtime_sessions)") as Array<{ name: string }>
    ).map((column) => column.name);
    const count = raw
      .prepare("SELECT COUNT(*) AS count FROM runtime_sessions")
      .get() as { count: number };
    const jobCount = raw
      .prepare(
        "SELECT COUNT(*) AS count FROM queue_jobs WHERE job_type = 'runtime.session.start'",
      )
      .get() as { count: number };
    const command = raw
      .prepare(
        "SELECT idempotency_key, method, payload_hash, result_json FROM durable_commands WHERE idempotency_key = ?",
      )
      .get(sha256(`ari-idempotency-v1\0${input.idempotencyKey}`)) as {
        idempotency_key: string;
        method: string;
        payload_hash: string;
        result_json: string;
      };
    raw.close();

    expect(count.count).toBe(1);
    expect(jobCount.count).toBe(1);
    expect(database.getJob(attempts[0]!.jobId)).toMatchObject({
      state: "queued",
      recoveryPolicy: "interrupt",
      payload: {
        sessionId: "runtime-session-1",
        effectiveSandbox: "read-only",
        toolGrant: ["web-search"],
      },
    });
    expect(JSON.stringify(database.getJob(attempts[0]!.jobId))).not.toContain(
      canary,
    );
    expect(
      columns.some((column) =>
        ["prompt", "cwd", "executable", "env", "environment"].includes(
          column.toLowerCase(),
        ),
      ),
    ).toBe(false);
    expect(JSON.stringify(command)).not.toContain(canary);
    expect(JSON.stringify(database.listOutbox())).not.toContain(canary);
    expect(command.method).toBe("runtime.session.start");
    expect(command.idempotency_key).toBe(
      sha256(`ari-idempotency-v1\0${input.idempotencyKey}`),
    );
    expect(command.idempotency_key).not.toContain(input.idempotencyKey);

    expect(() =>
      database.createRuntimeSession({
        ...runtimeSessionStart({
          sessionId: "runtime-chat-tool-forbidden",
          idempotencyKey: "runtime-chat-tool-forbidden-start",
          resultConsumer: "ari-runtime-chat-v1",
          attemptId: "runtime-chat-tool-forbidden-attempt",
          agentSessionId: "runtime-chat-tool-forbidden-agent",
          toolGrant: ["web-search"],
          schedulerEpoch: lease.epoch!,
        }),
      }),
    ).toThrow("does not grant tools");

    expect(() =>
      database.createRuntimeSession({
        ...runtimeSessionStart({
          ownerId: "host-a",
          schedulerEpoch: lease.epoch!,
          nowMs: 1_000,
        }),
        resolvedModel: "gpt-different",
      }),
    ).toThrow(AgentHostConflictError);
    expect(() =>
      database.createRuntimeSession({
        ...runtimeSessionStart({
          ownerId: "host-a",
          schedulerEpoch: lease.epoch!,
          nowMs: 1_000,
        }),
        idempotencyKey: "runtime-start-different-key",
      }),
    ).toThrow(/session ID is already in use/);
    database.close();
  });

  it("replays the same immutable runtime start across a new Host lease fence", async () => {
    const { database } = await temporaryDatabase();
    const firstLease = database.acquireLease(
      "scheduler",
      "host-a",
      10_000,
      1_000,
    );
    const firstInput = runtimeSessionStart({
      ownerId: "host-a",
      schedulerEpoch: firstLease.epoch!,
      nowMs: 1_000,
    });
    const first = database.createRuntimeSession(firstInput);
    expect(
      database.releaseLease("scheduler", "host-a", firstLease.epoch!),
    ).toBe(true);
    const secondLease = database.acquireLease(
      "scheduler",
      "host-b",
      10_000,
      1_100,
    );
    const replay = database.createRuntimeSession({
      ...firstInput,
      ownerId: "host-b",
      schedulerEpoch: secondLease.epoch!,
      nowMs: 1_100,
    });
    expect(replay).toMatchObject({
      replayed: true,
      jobId: first.jobId,
      eventId: first.eventId,
      session: {
        sessionId: first.session.sessionId,
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch,
      },
    });
    database.close();
  });

  it("claims one known runtime job exactly once after idempotent start replay", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    const start = runtimeSessionStart({
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: 1_000,
    });
    const starts = Array.from({ length: 10 }, () =>
      database.createRuntimeSession(start),
    );
    expect(new Set(starts.map((result) => result.jobId))).toEqual(
      new Set(["runtime:runtime-session-1"]),
    );

    const claimed = database.claimJob({
      jobId: starts[0]!.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: lease.epoch!,
      nowMs: 1_000,
      jobLeaseMs: 2_000,
    });
    expect(claimed).toMatchObject({
      jobId: "runtime:runtime-session-1",
      state: "running",
      recoveryPolicy: "interrupt",
      leaseOwnerId: "host-a",
      leaseEpoch: 1,
      attemptCount: 1,
    });
    expect(
      database.claimJob({
        jobId: starts[0]!.jobId,
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        nowMs: 1_001,
        jobLeaseMs: 2_000,
      }),
    ).toBeUndefined();
    expect(database.getJob(starts[0]!.jobId)).toMatchObject({
      state: "running",
      attemptCount: 1,
    });
    database.close();
  });

  it("enforces the runtime state machine and immutable owner, epoch, generation, and provenance", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    const start = runtimeSessionStart({
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: 1_000,
    });
    const created = database.createRuntimeSession(start);
    const initial = created.session;
    expect(
      database.claimJob({
        jobId: created.jobId,
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        jobLeaseMs: 10_000,
        nowMs: 1_000,
      }),
    ).toMatchObject({ state: "running" });

    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "queued",
          nextState: "running",
          processId: 4321,
          idempotencyKey: "runtime-invalid-queued-running",
        }),
      ),
    ).toThrow(AgentHostConflictError);
    const starting = database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-transition-starting",
      }),
    );
    expect(starting.session).toMatchObject({ state: "starting", version: 2 });
    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "starting",
          nextState: "running",
          idempotencyKey: "runtime-running-without-pid",
        }),
      ),
    ).toThrow(/requires a process ID/);
    const running = database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 4321,
        idempotencyKey: "runtime-transition-running",
      }),
    );
    expect(running.session).toMatchObject({
      state: "running",
      version: 3,
      processId: 4321,
    });

    for (const stale of [
      { ownerId: "host-b" },
      { schedulerEpoch: 2 },
      { generation: 2 },
    ]) {
      expect(() =>
        database.transitionRuntimeSession(
          runtimeTransition({
            expectedState: "running",
            nextState: "completed",
            exitCode: 0,
            idempotencyKey: `runtime-stale-${Object.keys(stale)[0]}`,
            ...stale,
          }),
        ),
      ).toThrow(AgentHostConflictError);
    }
    expect(database.getRuntimeSession(initial.sessionId)).toMatchObject({
      state: "running",
      version: 3,
      ownerId: "host-a",
      schedulerEpoch: 1,
      generation: 1,
    });

    const completed = database.transitionRuntimeSession(
      sealTerminalTransition(database, runtimeTransition({
        expectedState: "running",
        nextState: "completed",
        exitCode: 0,
        lastOutputSequence: 12,
        outputCheckpoint: {
          sequence: 12,
          hash: sha256("runtime-checkpoint-12"),
        },
        sanitizedFinalResponse: {
          text: "Sanitized Codex result",
          finishReason: "stop",
        },
        sanitizedReportedUsage: {
          source: "cli_reported",
          inputTokens: 120,
          outputTokens: 30,
          totalTokens: 150,
        },
        idempotencyKey: "runtime-transition-completed",
      })),
    );
    expect(completed.session).toMatchObject({
      state: "completed",
      version: 4,
      exitCode: 0,
      processId: 4321,
      runtimeProfileId: initial.runtimeProfileId,
      runtimeProfileRevision: initial.runtimeProfileRevision,
      modelProfileId: initial.modelProfileId,
      modelProfileRevision: initial.modelProfileRevision,
      requestedModel: initial.requestedModel,
      resolvedModel: initial.resolvedModel,
      requestedReasoning: initial.requestedReasoning,
      resolvedReasoning: initial.resolvedReasoning,
      workspaceBindingId: initial.workspaceBindingId,
      permissionPolicyId: initial.permissionPolicyId,
      permissionPolicyHash: initial.permissionPolicyHash,
      effectiveSandbox: "read-only",
      promptHash: initial.promptHash,
      promptByteCount: initial.promptByteCount,
      lastOutputSequence: 12,
      outputCheckpoint: {
        sequence: 12,
        hash: sha256("runtime-checkpoint-12"),
      },
      sanitizedFinalResponse: {
        text: "Sanitized Codex result",
        finishReason: "stop",
      },
      sanitizedReportedUsage: {
        source: "cli_reported",
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
      },
    });
    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "completed",
          nextState: "failed",
          failureCode: "late_failure",
          idempotencyKey: "runtime-transition-after-terminal",
        }),
      ),
    ).toThrow(AgentHostConflictError);
    expect(
      database
        .listOutbox()
        .filter((event) => event.aggregateType === "runtime-session")
        .map((event) => event.aggregateVersion),
    ).toEqual([1, 2, 3, 4]);
    database.close();
  });

  it("commits a terminal runtime transition and its claimed job in one transaction", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      20_000,
      1_000,
    );
    const start = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-atomic-starting",
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 9876,
        idempotencyKey: "runtime-atomic-running",
      }),
    );

    const terminal = runtimeTransition({
      expectedState: "running",
      nextState: "completed",
      exitCode: 0,
      lastOutputSequence: 4,
      outputCheckpoint: {
        sequence: 4,
        hash: sha256("runtime-atomic-terminal"),
      },
      sanitizedFinalResponse: {
        text: "Atomic terminal result",
        finishReason: "stop",
      },
      sanitizedReportedUsage: { source: "unavailable" },
      terminalJobState: "completed",
      idempotencyKey: "runtime-atomic-completed",
    });
    expect(() =>
      sealTerminalTransition(database, terminal),
    ).toThrow(/job fence changed before terminal sealing/);
    expect(database.getRuntimeSession(start.session.sessionId)).toMatchObject({
      state: "running",
      version: 3,
    });
    expect(database.getJob(start.jobId)).toMatchObject({
      state: "queued",
      attemptCount: 0,
    });

    expect(
      database.claimJob({
        jobId: start.jobId,
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        jobLeaseMs: 10_000,
        nowMs: 2_000,
      }),
    ).toMatchObject({ state: "running", attemptCount: 1 });
    const sealedTerminal = sealTerminalTransition(
      database,
      terminal,
    );
    expect(database.transitionRuntimeSession(sealedTerminal).session).toMatchObject({
      state: "completed",
      version: 4,
    });
    expect(database.getJob(start.jobId)).toMatchObject({
      state: "completed",
      attemptCount: 1,
    });
    expect(database.getJob(start.jobId)?.leaseOwnerId).toBeUndefined();
    expect(database.getJob(start.jobId)?.leaseEpoch).toBeUndefined();
    database.close();
  });

  it("recovers one sealed terminal result after scheduler takeover exactly once", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(
      directory,
      "runtime-terminal-recovery.db",
    );
    let database = new AgentHostDatabase(filePath);
    const firstLease = database.acquireLease(
      "scheduler",
      "host-a",
      5_000,
      1_000,
    );
    const start = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: start.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: firstLease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-recovery-starting",
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 4567,
        idempotencyKey: "runtime-recovery-running",
      }),
    );
    const checkpointHash = sha256(
      "runtime-recovery-terminal-frame",
    );
    const sealed = database.sealRuntimeTerminalCommit({
      sessionId: start.session.sessionId,
      expectedState: "running",
      nextState: "completed",
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: firstLease.epoch!,
      generation: 1,
      expectedVersion: 3,
      exitCode: 0,
      lastOutputSequence: 7,
      outputCheckpoint: {
        sequence: 7,
        hash: checkpointHash,
      },
      terminalFrameSequence: 7,
      terminalFrameHash: checkpointHash,
      sanitizedFinalResponse: {
        text: "Recovered result",
        finishReason: "stop",
      },
      sanitizedReportedUsage: {
        source: "cli_reported",
        inputTokens: 4,
        outputTokens: 2,
        totalTokens: 6,
      },
      nowMs: 2_000,
    });
    expect(sealed.replayed).toBe(false);
    expect(
      database.sealRuntimeTerminalCommit({
        sessionId: start.session.sessionId,
        expectedState: "running",
        nextState: "completed",
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch!,
        generation: 1,
        expectedVersion: 3,
        exitCode: 0,
        lastOutputSequence: 7,
        outputCheckpoint: {
          sequence: 7,
          hash: checkpointHash,
        },
        terminalFrameSequence: 7,
        terminalFrameHash: checkpointHash,
        sanitizedFinalResponse: {
          text: "Recovered result",
          finishReason: "stop",
        },
        sanitizedReportedUsage: {
          source: "cli_reported",
          inputTokens: 4,
          outputTokens: 2,
          totalTokens: 6,
        },
        nowMs: 2_001,
      }),
    ).toMatchObject({
      replayed: true,
      commit: { payloadHash: sealed.commit.payloadHash },
    });
    expect(() =>
      database.requestRuntimeCancellation({
        sessionId: start.session.sessionId,
        generation: 1,
        expectedVersion: 3,
        expectedAgentSessionId: "agent-session-1",
        expectedPermissionPolicyHash:
          sha256("permission-policy-v1"),
        expectedWorkspaceBindingId: "workspace-binding-1",
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch!,
        idempotencyKey:
          "runtime-recovery-cancel-after-seal-0001",
        lastOutputSequence: 0,
        outputCheckpoint: { sequence: 0 },
        nowMs: 2_002,
      }),
    ).toThrow(/sealed runtime terminal result blocks cancellation/i);
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toHaveLength(1);
    database.close();

    database = new AgentHostDatabase(filePath);
    const takeover = database.acquireLease(
      "scheduler",
      "host-b",
      5_000,
      6_001,
    );
    const recovered =
      database.recoverSealedRuntimeTerminalCommit({
        sessionId: start.session.sessionId,
        generation: 1,
        payloadHash: sealed.commit.payloadHash,
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        nowMs: 6_001,
      });
    expect(recovered).toMatchObject({
      state: "completed",
      version: 4,
      exitCode: 0,
      sanitizedFinalResponse: {
        text: "Recovered result",
      },
    });
    expect(database.getJob(start.jobId)).toMatchObject({
      state: "completed",
    });
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toEqual([]);
    expect(
      database.getRuntimeTerminalCommit(start.session.sessionId),
    ).toMatchObject({
      state: "committed",
      payloadHash: sealed.commit.payloadHash,
      committedSessionVersion: 4,
    });
    expect(
      database
        .listOutbox()
        .filter(
          (event) =>
            event.eventType === "runtime.session.completed" &&
            event.aggregateId === start.session.sessionId,
        ),
    ).toHaveLength(1);
    expect(() =>
      database.recoverSealedRuntimeTerminalCommit({
        sessionId: start.session.sessionId,
        generation: 1,
        payloadHash: sealed.commit.payloadHash,
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        nowMs: 6_002,
      }),
    ).toThrow(/unavailable/);
    database.close();
  });

  it("records cancellation intent exactly once and never interrupts an unverifiable stale cancellation", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      5_000,
      1_000,
    );
    const start = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: start.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: lease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-cancel-intent-starting",
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 7654,
        idempotencyKey: "runtime-cancel-intent-running",
      }),
    );
    const input = {
      sessionId: start.session.sessionId,
      generation: 1,
      expectedVersion: 3,
      expectedAgentSessionId: "agent-session-1",
      expectedPermissionPolicyHash:
        sha256("permission-policy-v1"),
      expectedWorkspaceBindingId: "workspace-binding-1",
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      idempotencyKey: "runtime-cancel-intent-command-0001",
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
      nowMs: 1_500,
    } as const;
    const attempts = Array.from({ length: 10 }, () =>
      database.requestRuntimeCancellation(input),
    );
    expect(attempts[0]).toMatchObject({
      intentAccepted: true,
      replayed: false,
      session: { state: "cancelling", version: 4 },
    });
    expect(
      attempts.slice(1).every((attempt) => attempt.replayed),
    ).toBe(true);
    expect(
      database
        .listOutbox()
        .filter(
          (event) =>
            event.eventType === "runtime.session.cancelling",
        ),
    ).toHaveLength(1);
    expect(() =>
      database.requestRuntimeCancellation({
        ...input,
        expectedVersion: 5,
        nowMs: 1_501,
      }),
    ).toThrow(/cancellation fence is stale/i);
    expect(() =>
      database.requestRuntimeCancellation({
        ...input,
        expectedVersion: 4,
        expectedPermissionPolicyHash: sha256("wrong-policy"),
        idempotencyKey:
          "runtime-cancel-intent-wrong-provenance-0001",
        nowMs: 1_501,
      }),
    ).toThrow(/provenance changed/);
    expect(() =>
      database.sealRuntimeTerminalCommit({
        sessionId: start.session.sessionId,
        expectedState: "running",
        nextState: "failed",
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        generation: 1,
        expectedVersion: 3,
        exitCode: 1,
        failureCode: "late_running_exit",
        lastOutputSequence: 1,
        outputCheckpoint: {
          sequence: 1,
          hash: sha256("late-running-terminal"),
        },
        terminalFrameSequence: 1,
        terminalFrameHash: sha256("late-running-terminal"),
        sanitizedReportedUsage: { source: "unavailable" },
        nowMs: 1_502,
      }),
    ).toThrow(/fence is stale|state changed/i);

    const takeover = database.acquireLease(
      "scheduler",
      "host-b",
      5_000,
      6_001,
    );
    expect(() =>
      database.replayRuntimeCancellation({
        ...input,
        expectedVersion: 4,
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        nowMs: 6_001,
      }),
    ).toThrow(/cancellation fence is stale/i);
    expect(() =>
      database.interruptStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        nowMs: 6_001,
      }),
    ).toThrow(/termination proof/);
    expect(
      database.staleRuntimeCancellationCount(
        "host-b",
        takeover.epoch!,
      ),
    ).toBe(1);
    expect(
      database.recoverExpiredJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        epoch: takeover.epoch!,
        nowMs: 6_001,
      }),
    ).toBe(0);
    expect(database.getRuntimeSession(start.session.sessionId)).toMatchObject({
      state: "cancelling",
      version: 4,
    });
    expect(database.getJob(start.jobId)).toMatchObject({
      state: "running",
    });
    database.close();
  });

  it("accepts cancellation across a normal starting-to-running version advance", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      5_000,
      1_000,
    );
    const start = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: start.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: lease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    const starting = database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-cancel-race-starting",
      }),
    ).session;
    expect(starting.version).toBe(2);
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 7788,
        idempotencyKey: "runtime-cancel-race-running",
      }),
    );

    expect(
      database.requestRuntimeCancellation({
        sessionId: start.session.sessionId,
        generation: 1,
        expectedVersion: starting.version,
        expectedAgentSessionId: "agent-session-1",
        expectedPermissionPolicyHash:
          sha256("permission-policy-v1"),
        expectedWorkspaceBindingId: "workspace-binding-1",
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        idempotencyKey:
          "runtime-cancel-race-command-0001",
        lastOutputSequence: 0,
        outputCheckpoint: { sequence: 0 },
        nowMs: 1_500,
      }),
    ).toMatchObject({
      intentAccepted: true,
      session: {
        state: "cancelling",
        version: 4,
      },
    });
    database.close();
  });

  it("requires exact process-tree termination proof before stale runtime takeover", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "runtime-restart.db");
    let database = new AgentHostDatabase(filePath);
    const firstLease = database.acquireLease(
      "scheduler",
      "host-a",
      5_000,
      1_000,
    );
    const created = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: created.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: firstLease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-restart-starting",
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 9876,
        idempotencyKey: "runtime-restart-running",
      }),
    );
    database.close();

    database = new AgentHostDatabase(filePath);
    const takeover = database.acquireLease(
      "scheduler",
      "host-b",
      5_000,
      6_001,
    );
    expect(takeover).toMatchObject({
      acquired: true,
      ownerId: "host-b",
      epoch: 2,
    });
    expect(() =>
      database.reconcileStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        receipts: [],
        nowMs: 6_001,
      }),
    ).toThrow(/termination proof/);
    expect(database.getRuntimeSession("runtime-session-1")).toMatchObject({
      state: "running",
      version: 3,
    });
    expect(database.getJob("runtime:runtime-session-1")).toMatchObject({
      state: "running",
      leaseOwnerId: "host-a",
      leaseEpoch: 1,
    });

    const receiptAuthority =
      new RuntimeTerminationReceiptAuthority();
    database.bindRuntimeTerminationReceiptAuthority(
      receiptAuthority,
    );
    const receipt = receiptAuthority.issue(
      {
        sessionId: "runtime-session-1",
        generation: 1,
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: 1,
      },
      {},
    );
    expect(() =>
      database.reconcileStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        receipts: [{ ...receipt }],
        nowMs: 6_001,
      }),
    ).toThrow(/process-local capability/);
    const recovered = database.reconcileStaleRuntimeSessions({
      schedulerLeaseName: "scheduler",
      ownerId: "host-b",
      schedulerEpoch: takeover.epoch!,
      receipts: [receipt],
      nowMs: 6_001,
    });
    const interrupted = recovered.interrupted;
    expect(recovered.consumedSessionIds).toEqual([
      "runtime-session-1",
    ]);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({
      sessionId: "runtime-session-1",
      state: "interrupted",
      version: 4,
      failureCode: "runtime_tree_termination_confirmed",
      ownerId: "host-a",
      schedulerEpoch: 1,
      generation: 1,
      processId: 9876,
    });
    expect(interrupted[0]?.interruptedAt).toBeDefined();
    expect(
      database.reconcileStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        receipts: [receipt],
        nowMs: 6_002,
      }).interrupted,
    ).toEqual([]);
    expect(database.getJob("runtime:runtime-session-1")).toMatchObject({
      state: "failed",
      recoveryPolicy: "interrupt",
    });
    expect(
      database.claimJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        epoch: takeover.epoch!,
        nowMs: 6_002,
      }),
    ).toEqual([]);
    expect(
      database
        .listOutbox()
        .filter(
          (event) =>
            event.aggregateType === "runtime-session" &&
            event.eventType === "runtime.session.interrupted",
        ),
    ).toHaveLength(1);
    database.close();
  });

  it.each([
    ["unclaimed", false],
    ["claimed by the expired owner", true],
  ] as const)(
    "interrupts a stale queued runtime whose start job was %s",
    async (_description, claimed) => {
      const directory = await temporaryDirectory();
      const filePath = path.join(directory, `queued-${claimed}.db`);
      let database = new AgentHostDatabase(filePath);
      const firstLease = database.acquireLease(
        "scheduler",
        "host-a",
        5_000,
        1_000,
      );
      const created = database.createRuntimeSession(
        runtimeSessionStart({
          sessionId: `runtime-queued-${claimed}`,
          ownerId: "host-a",
          schedulerEpoch: firstLease.epoch!,
          idempotencyKey: `runtime-queued-${claimed}-start`,
          nowMs: 1_000,
        }),
      );
      if (claimed) {
        expect(
          database.claimJob({
            jobId: created.jobId,
            schedulerLeaseName: "scheduler",
            ownerId: "host-a",
            epoch: firstLease.epoch!,
            jobLeaseMs: 2_000,
            nowMs: 1_000,
          }),
        ).toMatchObject({
          jobType: "runtime.session.start",
          state: "running",
        });
      }
      database.close();

      database = new AgentHostDatabase(filePath);
      const takeover = database.acquireLease(
        "scheduler",
        "host-b",
        5_000,
        6_001,
      );
      const recovered = database.reconcileStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        receipts: [],
        nowMs: 6_001,
      });

      expect(recovered.consumedSessionIds).toEqual([]);
      expect(recovered.interrupted).toHaveLength(1);
      expect(
        database.getRuntimeSession(`runtime-queued-${claimed}`),
      ).toMatchObject({
        state: "interrupted",
        failureCode: "host_restarted_before_start",
      });
      expect(database.getJob(created.jobId)).toMatchObject({
        jobType: "runtime.session.start",
        state: "failed",
      });
      expect(database.getJob(created.jobId)).not.toHaveProperty(
        "leaseOwnerId",
      );
      expect(database.getJob(created.jobId)).not.toHaveProperty(
        "leaseEpoch",
      );
      database.close();
    },
  );

  it("never expires a job independently while its runtime session is live", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    const created = database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    expect(
      database.claimJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        nowMs: 1_000,
        jobLeaseMs: 2_000,
      }),
    ).toHaveLength(1);

    expect(
      database.recoverExpiredJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        nowMs: 3_001,
      }),
    ).toBe(0);
    expect(database.getJob(created.jobId)).toMatchObject({
      state: "running",
      recoveryPolicy: "interrupt",
      attemptCount: 1,
    });
    expect(database.getRuntimeSession(created.session.sessionId))
      .toMatchObject({ state: "queued" });
    database.close();
  });

  it("rejects oversized or malformed sanitized terminal metadata", async () => {
    const { database } = await temporaryDatabase();
    const lease = database.acquireLease("scheduler", "host-a", 10_000, 1_000);
    database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey: "runtime-bounds-starting",
      }),
    );
    database.transitionRuntimeSession(
      runtimeTransition({
        expectedState: "starting",
        nextState: "running",
        processId: 4321,
        idempotencyKey: "runtime-bounds-running",
      }),
    );

    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "running",
          nextState: "failed",
          failureCode: "bounded_failure",
          sanitizedFailureDetail: "x".repeat(2_001),
          idempotencyKey: "runtime-bounds-failure-detail",
        }),
      ),
    ).toThrow(AgentHostConflictError);
    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "running",
          nextState: "completed",
          exitCode: 0,
          sanitizedFinalResponse: {
            text: "x".repeat(256 * 1024 + 1),
            finishReason: "stop",
          },
          idempotencyKey: "runtime-bounds-final-response",
        }),
      ),
    ).toThrow(AgentHostConflictError);
    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "running",
          nextState: "completed",
          exitCode: 0,
          sanitizedReportedUsage: {
            source: "cli_reported",
            totalTokens: 1_000_000_000_000_001,
          },
          idempotencyKey: "runtime-bounds-usage",
        }),
      ),
    ).toThrow(AgentHostConflictError);
    expect(database.getRuntimeSession("runtime-session-1")).toMatchObject({
      state: "running",
      version: 3,
    });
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

  it("projects only terminal runtime events in global sequence order and includes published rows", async () => {
    const { database } = await temporaryDatabase();
    const canary = "unrelated-prompt-canary";
    database.transitionState({
      aggregateType: "run",
      aggregateId: "run-unrelated",
      nextState: "recorded",
      statePayload: {},
      eventType: "run.updated",
      eventPayload: { prompt: canary },
      idempotencyKey: "terminal-projection-run",
      commandPayload: { command: 1 },
    });
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      1_000,
    );
    const failed = terminalRuntimeSession(database, {
      sessionId: "runtime-projection-failed",
      resultConsumer: "none",
      schedulerEpoch: lease.epoch!,
      nowMs: 2_000,
    });

    const publishedAt = "2026-07-18T00:00:00.000Z";
    expect(
      database.acknowledgeOutbox(failed.outboxSequence, publishedAt),
    ).toBe(true);

    const terminalEvents = database.listTerminalRuntimeOutbox();
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      sequence: failed.outboxSequence,
      eventType: "runtime.session.failed",
      publishedAt,
    });
    expect(
      database.listTerminalRuntimeOutbox(
        failed.outboxSequence,
        2,
      ),
    ).toEqual([]);
    expect(JSON.stringify(terminalEvents)).not.toContain(canary);
    expect(database.listOutbox().length).toBeGreaterThan(1);
    database.close();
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

  it("probes completed state transition replay without creating a command on miss", async () => {
    const { database } = await temporaryDatabase();
    const input = transition("state-replay-probe");
    expect(database.replayCompletedStateTransition(
      input.idempotencyKey,
      input.commandPayload,
    )).toBeUndefined();
    expect(database.aggregateState("run", "run-1")).toBeUndefined();
    expect(database.listOutbox()).toEqual([]);

    const first = database.transitionState(input);
    expect(database.replayCompletedStateTransition(
      input.idempotencyKey,
      input.commandPayload,
    )).toMatchObject({
      eventId: first.eventId,
      version: first.version,
      replayed: true,
    });
    expect(() => database.replayCompletedStateTransition(
      input.idempotencyKey,
      { different: true },
    )).toThrow(/different payload/iu);
    expect(database.listOutbox()).toHaveLength(1);
    database.close();
  });

  it("rejects an incomplete state transition replay probe", async () => {
    const { database } = await temporaryDatabase();
    const filePath = database.filePath;
    const idempotencyKey = "state-replay-incomplete";
    const commandPayload = { action: "probe-incomplete" };
    database.close();
    const raw = new RawDatabase(filePath);
    raw.prepare(
      `INSERT INTO durable_commands(
         idempotency_key, method, payload_hash, state, created_at, updated_at
       ) VALUES (?, 'state.transition', ?, 'in_progress', ?, ?)`,
    ).run(
      sha256(`ari-idempotency-v1\0${idempotencyKey}`),
      payloadHash(commandPayload),
      "2026-08-05T00:00:00.000Z",
      "2026-08-05T00:00:00.000Z",
    );
    raw.close();

    const reopened = new AgentHostDatabase(filePath);
    expect(() => reopened.replayCompletedStateTransition(
      idempotencyKey,
      commandPayload,
    )).toThrow(/not complete/iu);
    reopened.close();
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
    expect(
      database.recoverExpiredJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: 1,
        nowMs: 4_001,
      }),
    ).toBe(1);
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

  it("dry-runs, commits, replays and rolls back a lossless JSON v4 migration", async () => {
    const { database, directory } = await temporaryDatabase();
    const source = JSON.stringify(fixture(), null, 2);
    const sourcePath = path.join(directory, "ari.json");
    await writeFile(sourcePath, source, "utf8");

    const dryRun = database.migrateJson(source, "dry-run");
    expect(dryRun).toMatchObject({ mode: "dry-run", sourceVersion: 4 });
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

  it("rejects an existing zero-byte database without changing its identity or sidecars", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "zero-byte.db");
    await writeFile(filePath, Buffer.alloc(0));
    const before = await readFile(filePath);
    const stateBefore = await stableTestFileState(filePath);
    const namesBefore = (await readdir(directory)).sort();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      AgentHostIntegrityError,
    );

    expect(await readFile(filePath)).toEqual(before);
    expect(await stableTestFileState(filePath)).toEqual(stateBefore);
    expect((await readdir(directory)).sort()).toEqual(namesBefore);
  });

  it("rejects a v4 DDL change before a writable SQLite open", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "v4-schema-tamper.db");
    const database = new AgentHostDatabase(filePath);
    database.close();
    const raw = new RawDatabase(filePath);
    raw.exec(`
      DROP INDEX queue_jobs_ready_idx;
      CREATE INDEX queue_jobs_ready_idx
        ON queue_jobs(state, lease_expires_at_ms, available_at_ms);
    `);
    raw.pragma("journal_mode = DELETE");
    raw.close();
    const before = await readFile(filePath);
    const namesBefore = (await readdir(directory)).sort();

    expect(() => new AgentHostDatabase(filePath)).toThrow(
      AgentHostIntegrityError,
    );

    expect(await readFile(filePath)).toEqual(before);
    expect((await readdir(directory)).sort()).toEqual(namesBefore);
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

function runtimeSessionStart(
  overrides: Partial<RuntimeSessionStartInput> = {},
): RuntimeSessionStartInput {
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 3,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 7,
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    agentSessionId: "agent-session-1",
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("permission-policy-v1"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-sol",
    resolvedModel: "gpt-5.6-sol",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash: sha256("safe runtime prompt fixture"),
    promptByteCount: Buffer.byteLength(
      "safe runtime prompt fixture",
      "utf8",
    ),
    schedulerLeaseName: "scheduler",
    ownerId: "host-a",
    schedulerEpoch: 1,
    generation: 1,
    idempotencyKey: "runtime-start-command-0001",
    nowMs: 1_000,
    ...overrides,
  };
}

function terminalRuntimeSession(
  database: AgentHostDatabase,
  input: {
    sessionId: string;
    resultConsumer: "ari-runtime-chat-v1" | "none";
    schedulerEpoch: number;
    nowMs: number;
  },
) {
  const started = database.createRuntimeSession(
    runtimeSessionStart({
      sessionId: input.sessionId,
      resultConsumer: input.resultConsumer,
      attemptId: `attempt-${input.sessionId}`,
      agentSessionId: `agent-${input.sessionId}`,
      schedulerEpoch: input.schedulerEpoch,
      idempotencyKey: `runtime-start-${input.sessionId}`,
      nowMs: input.nowMs,
    }),
  );
  expect(
    database.claimJob({
      jobId: started.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: input.schedulerEpoch,
      jobLeaseMs: 60_000,
      nowMs: input.nowMs + 1,
    }),
  ).toMatchObject({ state: "running" });
  const starting = database.transitionRuntimeSession(
    runtimeTransition({
      sessionId: input.sessionId,
      expectedState: "queued",
      nextState: "starting",
      schedulerEpoch: input.schedulerEpoch,
      expectedVersion: started.session.version,
      idempotencyKey:
        `runtime-starting-${input.sessionId}`,
      nowMs: input.nowMs + 2,
    }),
  );
  const terminalInput = runtimeTransition({
    sessionId: input.sessionId,
    expectedState: "starting",
    nextState: "failed",
    schedulerEpoch: input.schedulerEpoch,
    expectedVersion: starting.session.version,
    idempotencyKey:
      `runtime-terminal-${input.sessionId}`,
    exitCode: -1,
    failureCode: "runtime_output_failed",
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    sanitizedReportedUsage: {
      source: "unavailable",
    },
    terminalJobState: "failed",
    nowMs: input.nowMs + 3,
  });
  return database.transitionRuntimeSession(
    sealTerminalTransition(database, terminalInput),
  );
}

function runtimeTransition(
  overrides: Partial<RuntimeSessionTransitionInput> &
    Pick<
      RuntimeSessionTransitionInput,
      "expectedState" | "nextState" | "idempotencyKey"
    >,
): RuntimeSessionTransitionInput {
  return {
    sessionId: "runtime-session-1",
    schedulerLeaseName: "scheduler",
    ownerId: "host-a",
    schedulerEpoch: 1,
    generation: 1,
    nowMs: 2_000,
    ...overrides,
  };
}

function sealTerminalTransition(
  database: AgentHostDatabase,
  transition: RuntimeSessionTransitionInput,
): RuntimeSessionTransitionInput {
  const session = database.getRuntimeSession(transition.sessionId);
  const emptyPreSpawnFailure =
    transition.expectedState === "starting" &&
    transition.nextState === "failed" &&
    transition.exitCode === -1 &&
    transition.failureCode === "runtime_output_failed" &&
    transition.lastOutputSequence === 0 &&
    transition.outputCheckpoint?.sequence === 0 &&
    transition.outputCheckpoint.hash === undefined;
  if (
    !session ||
    (
      transition.expectedState !== "starting" &&
      transition.expectedState !== "running" &&
      transition.expectedState !== "cancelling"
    ) ||
    (
      transition.nextState !== "completed" &&
      transition.nextState !== "failed" &&
      transition.nextState !== "cancelled"
    ) ||
    transition.exitCode === undefined ||
    transition.lastOutputSequence === undefined ||
    !transition.outputCheckpoint ||
    (
      transition.outputCheckpoint.sequence > 0 &&
      !transition.outputCheckpoint.hash
    ) ||
    (
      transition.outputCheckpoint.sequence === 0 &&
      !emptyPreSpawnFailure
    ) ||
    !transition.sanitizedReportedUsage
  ) {
    throw new Error("The terminal transition test fixture is incomplete.");
  }
  const expectedVersion = session.version;
  const sealed = database.sealRuntimeTerminalCommit({
    sessionId: transition.sessionId,
    expectedState: transition.expectedState,
    nextState: transition.nextState,
    schedulerLeaseName: transition.schedulerLeaseName,
    ownerId: transition.ownerId,
    schedulerEpoch: transition.schedulerEpoch,
    generation: transition.generation,
    expectedVersion,
    exitCode: transition.exitCode,
    ...(transition.failureCode
      ? { failureCode: transition.failureCode }
      : {}),
    ...(transition.sanitizedFailureDetail
      ? {
          sanitizedFailureDetail:
            transition.sanitizedFailureDetail,
        }
      : {}),
    lastOutputSequence: transition.lastOutputSequence,
    outputCheckpoint: transition.outputCheckpoint,
    ...(transition.outputCheckpoint.sequence > 0
      ? {
          terminalFrameSequence:
            transition.outputCheckpoint.sequence,
          terminalFrameHash:
            transition.outputCheckpoint.hash!,
        }
      : {}),
    ...(transition.sanitizedFinalResponse
      ? {
          sanitizedFinalResponse:
            transition.sanitizedFinalResponse,
        }
      : {}),
    sanitizedReportedUsage:
      transition.sanitizedReportedUsage,
    ...(transition.nowMs !== undefined
      ? { nowMs: transition.nowMs }
      : {}),
  });
  return {
    ...transition,
    expectedVersion,
    ...(transition.outputCheckpoint.sequence > 0
      ? {
          terminalFrameSequence:
            transition.outputCheckpoint.sequence,
          terminalFrameHash:
            transition.outputCheckpoint.hash,
        }
      : {}),
    terminalJobState: transition.nextState,
    terminalCommitHash: sealed.commit.payloadHash,
  };
}

function fixture() {
  return {
    version: 4,
    projects: [{ id: "project-1", name: "Migration fixture" }],
    threads: [{ id: "thread-1", projectId: "project-1", mode: "chat" }],
    messages: [],
    runs: [],
    runTasks: [],
    runEvents: [],
    usageEntries: [],
    providerStatuses: [],
    providerConnections: [],
    forgeConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [],
    agentSessions: [],
    workspaceBindings: [],
    registryEvents: [],
    settings: { theme: "system", language: "ko-KR" },
  };
}

async function coordinatedUpgrade(
  databasePath: string,
  directory: string,
): Promise<void> {
  const store = new AriJsonStore({
    dataDir: path.join(directory, "ari-data"),
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  await coordinateV4SchemaUpgrade({
    ariStorePath: store.filePath,
    hostDatabasePath: databasePath,
  });
  await coordinateHostDatabaseV5Upgrade({ databasePath });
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

async function stableTestFileState(filePath: string) {
  const value = await stat(filePath, { bigint: true });
  return {
    dev: value.dev,
    ino: value.ino,
    nlink: value.nlink,
    mode: value.mode,
    size: value.size,
    mtimeNs: value.mtimeNs,
    ctimeNs: value.ctimeNs,
  };
}

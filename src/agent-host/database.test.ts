import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { canonicalJson, sha256 } from "./canonical";
import {
  AgentHostDatabase,
  type RuntimeSessionStartInput,
  type RuntimeSessionTransitionInput,
} from "./database";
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
    expect(database.schemaVersion).toBe(2);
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

  it("migrates schema v1 to v2 and preserves a runtime session across restart", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "schema-upgrade.db");
    let database = new AgentHostDatabase(filePath);
    database.enqueueJob({
      jobId: "legacy-job",
      jobType: "legacy",
      payload: { value: 1 },
      availableAtMs: 500,
    });
    database.close();

    const schemaOne = new RawDatabase(filePath);
    schemaOne.exec(`
      ALTER TABLE queue_jobs RENAME TO queue_jobs_v2;
      CREATE TABLE queue_jobs (
        job_id TEXT PRIMARY KEY,
        job_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        available_at_ms INTEGER NOT NULL,
        lease_owner_id TEXT,
        lease_epoch INTEGER,
        lease_expires_at_ms INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO queue_jobs(
        job_id, job_type, payload_json, state, available_at_ms,
        lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
        created_at, updated_at
      )
      SELECT
        job_id, job_type, payload_json, state, available_at_ms,
        lease_owner_id, lease_epoch, lease_expires_at_ms, attempt_count,
        created_at, updated_at
      FROM queue_jobs_v2;
      DROP TABLE queue_jobs_v2;
      CREATE INDEX queue_jobs_ready_idx
        ON queue_jobs(state, available_at_ms, lease_expires_at_ms);
      DROP TABLE runtime_sessions;
      DELETE FROM schema_migrations WHERE version = 2;
    `);
    schemaOne.close();

    database = new AgentHostDatabase(filePath);
    expect(database.schemaVersion).toBe(2);
    const preMigrationBackup = new RawDatabase(
      `${filePath}.pre-v1-to-v2.bak`,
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

    database = new AgentHostDatabase(filePath);
    expect(database.getRuntimeSession("runtime-session-1")).toEqual(
      created.session,
    );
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
    const initial = database.createRuntimeSession(start).session;

    expect(() =>
      database.transitionRuntimeSession(
        runtimeTransition({
          expectedState: "queued",
          nextState: "running",
          processId: 4321,
          idempotencyKey: "runtime-invalid-queued-running",
        }),
      ),
    ).toThrow(/cannot transition/);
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
      runtimeTransition({
        expectedState: "running",
        nextState: "completed",
        exitCode: 0,
        lastOutputSequence: 12,
        outputCheckpoint: {
          sequence: 8,
          hash: sha256("runtime-checkpoint-8"),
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
      }),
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
        sequence: 8,
        hash: sha256("runtime-checkpoint-8"),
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
    ).toThrow(/cannot transition/);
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
      terminalJobState: "completed",
      idempotencyKey: "runtime-atomic-completed",
    });
    expect(() =>
      database.transitionRuntimeSession(terminal),
    ).toThrow(/job changed before terminal transition/);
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
    expect(database.transitionRuntimeSession(terminal).session).toMatchObject({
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

  it("marks stale active runtime sessions interrupted after takeover without queuing a retry", async () => {
    const directory = await temporaryDirectory();
    const filePath = path.join(directory, "runtime-restart.db");
    let database = new AgentHostDatabase(filePath);
    const firstLease = database.acquireLease(
      "scheduler",
      "host-a",
      5_000,
      1_000,
    );
    database.createRuntimeSession(
      runtimeSessionStart({
        ownerId: "host-a",
        schedulerEpoch: firstLease.epoch!,
        nowMs: 1_000,
      }),
    );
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
    const interrupted = database.interruptStaleRuntimeSessions({
      schedulerLeaseName: "scheduler",
      ownerId: "host-b",
      schedulerEpoch: takeover.epoch!,
      nowMs: 6_001,
    });
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({
      sessionId: "runtime-session-1",
      state: "interrupted",
      version: 4,
      failureCode: "host_restarted",
      sanitizedFailureDetail: "The owning Agent Host restarted.",
      ownerId: "host-a",
      schedulerEpoch: 1,
      generation: 1,
      processId: 9876,
    });
    expect(interrupted[0]?.interruptedAt).toBeDefined();
    expect(
      database.interruptStaleRuntimeSessions({
        schedulerLeaseName: "scheduler",
        ownerId: "host-b",
        schedulerEpoch: takeover.epoch!,
        nowMs: 6_002,
      }),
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

  it("never requeues an expired interrupt-policy runtime job", async () => {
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

    expect(database.recoverExpiredJobs(3_001)).toBe(1);
    expect(database.getJob(created.jobId)).toMatchObject({
      state: "failed",
      recoveryPolicy: "interrupt",
      attemptCount: 1,
    });
    expect(
      database.claimJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        epoch: lease.epoch!,
        nowMs: 3_001,
      }),
    ).toEqual([]);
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

function runtimeSessionStart(
  overrides: Partial<RuntimeSessionStartInput> = {},
): RuntimeSessionStartInput {
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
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

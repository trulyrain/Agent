import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "../database";
import { ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL } from
  "./assistant-schedule-history-schema-v10";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import {
  assistantScheduleHistoryEntrySchema,
  assistantScheduleReadModelSchema,
  assistantScheduleTriggerSchema,
} from "./assistant-schedule-protocol";
import { assistantSchedulePolicySnapshotHash } from "./assistant-schedule-policy";
import { nextScheduleOccurrence } from "./assistant-schedule-recurrence";

const directories: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const REQUEST = {
  blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
  sha256: "a".repeat(64),
  byteCount: 128,
};
const SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "e".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "f".repeat(64),
    projectId: PROJECT_ID,
  },
};
const RESTORED_SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "1".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "2".repeat(64),
    projectId: PROJECT_ID,
  },
};
const PROJECT_SCOPE_COMMITMENT = {
  project: SCOPE_COMMITMENT.project,
};
const COMPOSITION_CORE = {
  schemaVersion: 1 as const,
  snapshotId: "snapshot:schedule-read",
  routingPolicy: "balanced" as const,
  assignments: ["main", "verifier", "researcher"].map((role) => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 1,
    packageDigestSha256: "c".repeat(64),
    providerConnectionId: "provider:codex",
    providerConnectionRevision: 1,
    modelProfileId: "model:gpt",
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "d".repeat(64),
  })),
  capturedAt: "2026-08-04T00:00:00.000Z",
};
const COMPOSITION = {
  ...COMPOSITION_CORE,
  policySnapshotHash: assistantSchedulePolicySnapshotHash(COMPOSITION_CORE),
};
const COMPOSITION_V2_ASSIGNMENTS = COMPOSITION_CORE.assignments.map(
  (binding, index) => index === 0
    ? {
        ...binding,
        runtimeProfileId: "runtime:codex-cli",
        runtimeProfileRevision: 3,
      }
    : binding,
);
const COMPOSITION_V2_CORE = {
  ...COMPOSITION_CORE,
  schemaVersion: 2 as const,
  assignments: COMPOSITION_V2_ASSIGNMENTS,
  publicIdentitySnapshot: {
    schemaVersion: 1 as const,
    assignments: COMPOSITION_V2_ASSIGNMENTS.map((binding) => ({
      role: binding.role,
      agentDisplayName: `${binding.role} Agent`,
      ownerKind: "runtimeProfileId" in binding
        ? "runtime" as const
        : "provider" as const,
      ownerDisplayName: "Codex subscription",
      modelDisplayName: "GPT 5.6 Terra",
    })),
  },
};
const COMPOSITION_V2 = {
  ...COMPOSITION_V2_CORE,
  policySnapshotHash: assistantSchedulePolicySnapshotHash(COMPOSITION_V2_CORE),
};

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("AC-10A assistant schedule recurrence", () => {
  it("resolves one-off, daily and weekly occurrences strictly after the fence", () => {
    expect(nextScheduleOccurrence({ kind: "once", at: "2026-08-04T01:00:00.000Z" }, "2026-08-04T00:59:00.000Z"))
      .toBe("2026-08-04T01:00:00.000Z");
    expect(nextScheduleOccurrence({ kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul", dstGapPolicy: "skip", dstOverlapPolicy: "earlier" }, "2026-08-04T00:00:00.000Z"))
      .toBe("2026-08-05T00:00:00.000Z");
    expect(nextScheduleOccurrence({ kind: "weekly", daysOfWeek: [1], localTime: "09:00", timeZone: "Asia/Seoul", dstGapPolicy: "skip", dstOverlapPolicy: "earlier" }, "2026-08-04T00:00:00.000Z"))
      .toBe("2026-08-10T00:00:00.000Z");
  });

  it("skips a DST gap and chooses the earlier instant in an overlap", () => {
    const daily = (localTime: string) => ({ kind: "daily" as const, localTime, timeZone: "America/New_York", dstGapPolicy: "skip" as const, dstOverlapPolicy: "earlier" as const });
    expect(nextScheduleOccurrence(daily("02:30"), "2026-03-08T05:00:00.000Z"))
      .toBe("2026-03-09T06:30:00.000Z");
    expect(nextScheduleOccurrence(daily("01:30"), "2026-11-01T04:00:00.000Z"))
      .toBe("2026-11-01T05:30:00.000Z");
  });

  it("rejects unsupported zones and duplicate weekdays", () => {
    expect(assistantScheduleTriggerSchema.safeParse({ kind: "daily", localTime: "09:00", timeZone: "Not/AZone" }).success).toBe(false);
    expect(assistantScheduleTriggerSchema.safeParse({ kind: "weekly", daysOfWeek: [1, 1], localTime: "09:00", timeZone: "Asia/Seoul" }).success).toBe(false);
  });
});

describe("AC-10F assistant schedule activation history contract", () => {
  const entry = {
    schemaVersion: 2 as const,
    scheduleId: "schedule:history-contract",
    scheduleVersion: 4,
    action: "activated" as const,
    occurredAt: "2026-08-04T00:04:00.000Z",
    nextRunAt: "2026-08-05T00:04:00.000Z",
  };

  it("requires exact predecessor provenance only on activated history", () => {
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...entry,
      activation: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: 3,
      },
    }).success).toBe(true);
    expect(assistantScheduleHistoryEntrySchema.safeParse(entry).success)
      .toBe(false);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...entry,
      nextRunAt: undefined,
      activation: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: 3,
      },
    }).success).toBe(false);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...entry,
      action: "paused",
      activation: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: 3,
      },
    }).success).toBe(false);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...entry,
      activation: {
        schemaVersion: 1,
        kind: "resume",
        activationOrdinal: 2,
        resumedFromVersion: 2,
        pauseVersion: 3,
        pausedAt: "2026-08-04T00:03:00.000Z",
        pauseCause: "manual",
      },
    }).success).toBe(false);
  });

  it("versions archive restore history without changing legacy entries", () => {
    const archiveRestoreActivation = {
      schemaVersion: 3 as const,
      scheduleId: "schedule:history-contract",
      scheduleVersion: 8,
      action: "activated" as const,
      occurredAt: "2026-08-04T00:08:00.000Z",
      nextRunAt: "2026-08-05T00:08:00.000Z",
      activation: {
        schemaVersion: 2 as const,
        kind: "archive-restore" as const,
        activationOrdinal: 1,
        activatedFromVersion: 7,
        archiveVersion: 5,
        archivedAt: "2026-08-04T00:05:00.000Z",
        restoreVersion: 6,
        restoredAt: "2026-08-04T00:06:00.000Z",
      },
    };
    expect(
      assistantScheduleHistoryEntrySchema.safeParse(archiveRestoreActivation)
        .success,
    ).toBe(true);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...archiveRestoreActivation,
      schemaVersion: 2,
    }).success).toBe(false);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      ...archiveRestoreActivation,
      activation: {
        ...archiveRestoreActivation.activation,
        restoreVersion: 5,
      },
    }).success).toBe(false);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      schemaVersion: 3,
      scheduleId: "schedule:history-contract",
      scheduleVersion: 6,
      action: "restored",
      occurredAt: "2026-08-04T00:06:00.000Z",
    }).success).toBe(true);
    expect(assistantScheduleHistoryEntrySchema.safeParse({
      schemaVersion: 2,
      scheduleId: "schedule:history-contract",
      scheduleVersion: 6,
      action: "restored",
      occurredAt: "2026-08-04T00:06:00.000Z",
    }).success).toBe(false);
  });
});

describe("AC-10A assistant schedule journal", () => {
  it("persists pause, activation and exact occurrence advancement across restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-")); directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const firstDatabase = new AgentHostDatabase(databasePath);
    const first = new AssistantScheduleJournal(firstDatabase);
    const created = first.create({
      idempotencyKey: "schedule:create:one",
      scheduleId: "schedule:morning-report",
      displayName: "Morning report",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:30:00.000Z",
    });
    expect(created.schedule).toMatchObject({ state: "paused", version: 1 });
    const replayed = first.create({
      idempotencyKey: "schedule:create:one",
      scheduleId: "schedule:morning-report",
      displayName: "Morning report",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:30:00.000Z",
    });
    expect(replayed).toMatchObject({ replayed: true, schedule: { version: 1 } });
    const active = first.activate({ idempotencyKey: "schedule:activate:one", scheduleId: created.schedule.scheduleId, expectedVersion: 1, timestamp: "2026-08-04T00:30:00.000Z" });
    expect(active.schedule).toMatchObject({ state: "active", version: 2, nextRunAt: "2026-08-05T00:00:00.000Z" });
    const dispatched = first.recordDispatch({ idempotencyKey: "schedule:dispatch:one", scheduleId: active.schedule.scheduleId, expectedVersion: 2, scheduledFor: active.schedule.nextRunAt!, timestamp: "2026-08-05T00:00:02.000Z" });
    expect(dispatched.schedule).toMatchObject({ state: "active", version: 3, nextRunAt: "2026-08-06T00:00:00.000Z", lastScheduledFor: "2026-08-05T00:00:00.000Z" });
    firstDatabase.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.get(created.schedule.scheduleId)).toEqual(dispatched.schedule);
    const paused = restarted.pause({ idempotencyKey: "schedule:pause:one", scheduleId: created.schedule.scheduleId, expectedVersion: 3, timestamp: "2026-08-05T00:01:00.000Z" });
    expect(paused.schedule).toMatchObject({ state: "paused", version: 4 });
    expect(paused.schedule).not.toHaveProperty("nextRunAt");
    restartedDatabase.close();
  });

  it("restores archived schedules to paused with recaptured scope and exact replay", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-schedule-restore-"),
    );
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:restore",
      scheduleId: "schedule:restore",
      displayName: "Restore schedule",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "run-once",
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    const archived = journal.archive({
      idempotencyKey: "schedule:archive:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: "2026-08-04T00:01:00.000Z",
    });
    expect(() => journal.restore({
      idempotencyKey: "schedule:restore:restore:closed-scope",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: {
        ...RESTORED_SCOPE_COMMITMENT,
        project: {
          ...RESTORED_SCOPE_COMMITMENT.project,
          version: 1,
        },
      },
      timestamp: "2026-08-04T00:02:00.000Z",
    })).toThrow(/scope generation changed/iu);
    expect(journal.get(created.schedule.scheduleId)).toEqual(
      archived.schedule,
    );
    expect(database.listOutbox()).toHaveLength(2);
    const restored = journal.restore({
      idempotencyKey: "schedule:restore:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:02:00.000Z",
    });
    expect(restored).toMatchObject({
      replayed: false,
      schedule: {
        version: 3,
        state: "paused",
        scopeCommitment: RESTORED_SCOPE_COMMITMENT,
        trigger: created.schedule.trigger,
        request: created.schedule.request,
        createdAt: created.schedule.createdAt,
      },
    });
    expect(restored.schedule).not.toHaveProperty("nextRunAt");
    expect(restored.schedule).not.toHaveProperty("composition");
    expect(database.listOutbox()).toMatchObject([
      { eventType: "assistant.schedule.created" },
      { eventType: "assistant.schedule.archived" },
      {
        aggregateVersion: restored.schedule.version,
        eventType: "assistant.schedule.restored",
        payload: {},
      },
    ]);
    const sqlite = (database as unknown as {
      database: RawDatabase.Database;
    }).database;
    expect((sqlite.prepare(
      "SELECT COUNT(*) AS count FROM queue_jobs",
    ).get() as { count: number }).count).toBe(0);
    expect(journal.replayMutation({
      action: "restored",
      idempotencyKey: "schedule:restore:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
    })).toEqual({
      found: true,
      replayed: true,
      schedule: restored.schedule,
    });
    expect(() => journal.replayMutation({
      action: "restored",
      idempotencyKey: "schedule:restore:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version + 1,
    })).toThrow(/different payload/iu);
    expect(journal.restore({
      idempotencyKey: "schedule:restore:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      timestamp: "2026-08-04T01:02:00.000Z",
    })).toEqual({
      replayed: true,
      schedule: restored.schedule,
    });
    expect(() => journal.restore({
      idempotencyKey: "schedule:restore:restore:stale",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-04T01:02:00.000Z",
    })).toThrow(/changed/iu);
    expect(() => journal.activate({
      idempotencyKey: "schedule:activate:restore:missing-composition",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: restored.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:03:00.000Z",
    })).toThrow(/frozen composition/iu);
    expect(journal.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 10,
    }).entries).toContainEqual(expect.objectContaining({
      schemaVersion: 3,
      scheduleVersion: restored.schedule.version,
      action: "restored",
    }));
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.get(created.schedule.scheduleId)).toEqual(
      restored.schedule,
    );
    expect(restarted.restore({
      idempotencyKey: "schedule:restore:restore",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      timestamp: "2026-08-05T00:00:00.000Z",
    })).toEqual({ replayed: true, schedule: restored.schedule });
    restartedDatabase.close();
  });

  it("validates every archive restore pair and projects the latest boundary", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:restore-history",
    );
    const paused = journal.pause({
      idempotencyKey: "schedule:pause:restore-history",
      scheduleId: "schedule:restore-history",
      expectedVersion: 2,
      timestamp: "2026-08-04T00:31:00.000Z",
    });
    const firstArchive = journal.archive({
      idempotencyKey: "schedule:archive:restore-history:first",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-04T00:32:00.000Z",
    });
    const firstRestore = journal.restore({
      idempotencyKey: "schedule:restore:restore-history:first",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: firstArchive.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:33:00.000Z",
    });
    const updated = journal.update({
      idempotencyKey: "schedule:update:restore-history",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: firstRestore.schedule.version,
      displayName: "Restore history updated",
      timestamp: "2026-08-04T00:34:00.000Z",
    });
    const secondArchive = journal.archive({
      idempotencyKey: "schedule:archive:restore-history:second",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: updated.schedule.version,
      timestamp: "2026-08-04T00:35:00.000Z",
    });
    const secondRestore = journal.restore({
      idempotencyKey: "schedule:restore:restore-history:second",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: secondArchive.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      // Wall-clock order is display-only; aggregate versions own ordering.
      timestamp: "2026-08-04T00:20:00.000Z",
    });
    const activated = journal.activate({
      idempotencyKey: "schedule:activate:restore-history:second",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: secondRestore.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:21:00.000Z",
    });
    const completeHistory = journal.historyPage({
      scheduleId: paused.schedule.scheduleId,
      limit: 100,
    }).entries;
    const history = completeHistory.find(
      (entry) => entry.scheduleVersion === activated.schedule.version,
    );
    expect(history).toMatchObject({
      schemaVersion: 3,
      scheduleVersion: activated.schedule.version,
      action: "activated",
      activation: {
        schemaVersion: 2,
        kind: "archive-restore",
        activationOrdinal: 2,
        activatedFromVersion: secondRestore.schedule.version,
        archiveVersion: secondArchive.schedule.version,
        archivedAt: completeHistory.find(
          (entry) => entry.scheduleVersion === secondArchive.schedule.version,
        )?.occurredAt,
        restoreVersion: secondRestore.schedule.version,
        restoredAt: completeHistory.find(
          (entry) => entry.scheduleVersion === secondRestore.schedule.version,
        )?.occurredAt,
      },
    });
    expect(history?.activation?.kind).toBe("archive-restore");

    const sqlite = (database as unknown as {
      database: RawDatabase.Database;
    }).database;
    const canary = "archive-restore-payload-canary";
    sqlite.prepare(
      `UPDATE outbox_events
       SET payload_json = ?
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ?
         AND aggregate_version = ?`,
    ).run(
      JSON.stringify({ unexpected: canary }),
      paused.schedule.scheduleId,
      firstRestore.schedule.version,
    );
    let failure: unknown;
    try {
      journal.historyPage({
        scheduleId: paused.schedule.scheduleId,
        limit: 1,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).toMatch(/history boundary/iu);
    expect(inspect(failure)).not.toContain(canary);
    database.close();
  });

  it("uses the latest restore boundary before a schedule has ever activated", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-schedule-restore-before-activation-"),
    );
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:restore-before-activation",
      scheduleId: "schedule:restore-before-activation",
      displayName: "Restore before activation",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      composition: COMPOSITION,
      scopeCommitment: SCOPE_COMMITMENT,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    const firstArchive = journal.archive({
      idempotencyKey: "schedule:archive:restore-before-activation:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: "2026-08-04T00:01:00.000Z",
    });
    const firstRestore = journal.restore({
      idempotencyKey: "schedule:restore:restore-before-activation:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: firstArchive.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:02:00.000Z",
    });
    const latestArchive = journal.archive({
      idempotencyKey: "schedule:archive:restore-before-activation:latest",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: firstRestore.schedule.version,
      timestamp: "2026-08-04T00:03:00.000Z",
    });
    const latestRestore = journal.restore({
      idempotencyKey: "schedule:restore:restore-before-activation:latest",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: latestArchive.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:04:00.000Z",
    });
    const activated = journal.activate({
      idempotencyKey: "schedule:activate:restore-before-activation",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: latestRestore.schedule.version,
      scopeCommitment: SCOPE_COMMITMENT,
      timestamp: "2026-08-04T00:05:00.000Z",
    });
    expect(journal.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 1,
    }).entries[0]).toMatchObject({
      schemaVersion: 3,
      scheduleVersion: activated.schedule.version,
      activation: {
        schemaVersion: 2,
        kind: "archive-restore",
        activationOrdinal: 1,
        activatedFromVersion: latestRestore.schedule.version,
        archiveVersion: latestArchive.schedule.version,
        restoreVersion: latestRestore.schedule.version,
      },
    });
    database.close();
  });

  it("preserves trigger, request, composition and prior dispatch metadata on restore", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:restore-preserves-metadata",
    );
    const active = journal.get("schedule:restore-preserves-metadata")!;
    const dispatched = journal.recordDispatch({
      idempotencyKey: "schedule:dispatch:restore-preserves-metadata",
      scheduleId: active.scheduleId,
      expectedVersion: active.version,
      scheduledFor: active.nextRunAt!,
      timestamp: "2026-08-05T00:00:01.000Z",
    });
    const paused = journal.pause({
      idempotencyKey: "schedule:pause:restore-preserves-metadata",
      scheduleId: active.scheduleId,
      expectedVersion: dispatched.schedule.version,
      timestamp: "2026-08-05T00:01:00.000Z",
    });
    const archived = journal.archive({
      idempotencyKey: "schedule:archive:restore-preserves-metadata",
      scheduleId: active.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-05T00:02:00.000Z",
    });
    const restored = journal.restore({
      idempotencyKey: "schedule:restore:restore-preserves-metadata",
      scheduleId: active.scheduleId,
      expectedVersion: archived.schedule.version,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
      timestamp: "2026-08-05T00:03:00.000Z",
    }).schedule;
    expect(restored).toMatchObject({
      state: "paused",
      trigger: active.trigger,
      request: active.request,
      composition: active.composition,
      createdAt: active.createdAt,
      lastScheduledFor: dispatched.schedule.lastScheduledFor,
      lastDispatchedAt: dispatched.schedule.lastDispatchedAt,
      scopeCommitment: RESTORED_SCOPE_COMMITMENT,
    });
    expect(restored).not.toHaveProperty("nextRunAt");
    database.close();
  });

  it("completes a one-off schedule and rejects stale or mismatched dispatch", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-once-")); directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({ idempotencyKey: "schedule:create:once", scheduleId: "schedule:one-off", displayName: "One off", projectId: PROJECT_ID, threadId: THREAD_ID, request: REQUEST, scopeCommitment: SCOPE_COMMITMENT, composition: COMPOSITION, trigger: { kind: "once", at: "2026-08-04T02:00:00.000Z" }, misfirePolicy: "run-once", timestamp: "2026-08-04T01:00:00.000Z" });
    const active = journal.activate({ idempotencyKey: "schedule:activate:once", scheduleId: created.schedule.scheduleId, expectedVersion: 1, timestamp: "2026-08-04T01:00:00.000Z" });
    expect(() => journal.recordDispatch({ idempotencyKey: "schedule:dispatch:wrong", scheduleId: active.schedule.scheduleId, expectedVersion: 2, scheduledFor: "2026-08-04T02:01:00.000Z", timestamp: "2026-08-04T02:01:00.000Z" })).toThrow(/changed/iu);
    const completed = journal.recordDispatch({ idempotencyKey: "schedule:dispatch:once", scheduleId: active.schedule.scheduleId, expectedVersion: 2, scheduledFor: active.schedule.nextRunAt!, timestamp: "2026-08-04T02:00:01.000Z" });
    expect(completed.schedule).toMatchObject({ state: "completed", version: 3 });
    expect(completed.schedule).not.toHaveProperty("nextRunAt");
    expect(() => journal.pause({ idempotencyKey: "schedule:pause:stale", scheduleId: active.schedule.scheduleId, expectedVersion: 2, timestamp: "2026-08-04T02:01:00.000Z" })).toThrow(/changed/iu);
    expect(JSON.stringify(completed.schedule)).not.toContain("Morning report request body");
    database.close();
  });

  it("uses the Host timestamp to reject dead one-off creates and updates", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-once-clock-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const timestamp = "2026-08-05T03:04:05.000Z";
    const input = {
      idempotencyKey: "schedule:create:host-clock",
      scheduleId: "schedule:host-clock",
      displayName: "Host clock",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "once" as const, at: timestamp },
      misfirePolicy: "skip" as const,
      timestamp,
    };

    expect(() => journal.create(input)).toThrow(/no future occurrence/iu);
    expect(journal.get(input.scheduleId)).toBeUndefined();
    expect(database.listOutbox()).toEqual([]);

    const created = journal.create({
      ...input,
      idempotencyKey: "schedule:create:host-clock-future",
      scheduleId: "schedule:host-clock-future",
      trigger: { kind: "once", at: "2026-08-05T03:04:06.000Z" },
    });
    const replayed = journal.create({
      ...input,
      idempotencyKey: "schedule:create:host-clock-future",
      scheduleId: "schedule:host-clock-future",
      trigger: { kind: "once", at: "2026-08-05T03:04:06.000Z" },
      timestamp: "2026-08-05T03:04:07.000Z",
    });
    expect(replayed).toMatchObject({ replayed: true, schedule: { version: 1 } });
    expect(() => journal.update({
      idempotencyKey: "schedule:update:host-clock-past",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      trigger: { kind: "once", at: timestamp },
      timestamp,
    })).toThrow(/no future occurrence/iu);
    expect(journal.get(created.schedule.scheduleId)).toMatchObject({
      version: 1,
      trigger: { at: "2026-08-05T03:04:06.000Z" },
    });
    database.close();
  });

  it("replays every user mutation exactly after later transitions and restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-replay-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    const createInput = {
      idempotencyKey: "schedule:create:lost-response",
      operationIntentHash: "1".repeat(64),
      scheduleId: "schedule:lost-response",
      displayName: "Lost response",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "once" as const, at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip" as const,
      timestamp: "2026-08-04T01:00:00.000Z",
    };
    expect(journal.replayMutation({
      action: "created",
      idempotencyKey: createInput.idempotencyKey,
      scheduleId: createInput.scheduleId,
      operationIntentHash: createInput.operationIntentHash,
    })).toEqual({ found: false });
    expect(database.listOutbox()).toEqual([]);
    expect(journal.get(createInput.scheduleId)).toBeUndefined();
    const created = journal.create(createInput);
    const updateInput = {
      idempotencyKey: "schedule:update:lost-response",
      operationIntentHash: "2".repeat(64),
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 1,
      displayName: "Lost response updated",
      timestamp: "2026-08-04T01:01:00.000Z",
    };
    const updated = journal.update(updateInput);
    expect(updated.schedule.request).toEqual(REQUEST);
    const activated = journal.activate({
      idempotencyKey: "schedule:activate:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 2,
      timestamp: "2026-08-04T01:02:00.000Z",
    });
    expect(journal.replayMutation({
      action: "activated",
      idempotencyKey: "schedule:activate:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 2,
    })).toMatchObject({
      found: true,
      replayed: true,
      schedule: { version: 3, state: "active" },
    });
    const paused = journal.pause({
      idempotencyKey: "schedule:pause:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 3,
      timestamp: "2026-08-04T01:03:00.000Z",
    });
    const archived = journal.archive({
      idempotencyKey: "schedule:archive:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 4,
      timestamp: "2026-08-04T01:04:00.000Z",
    });

    expect(journal.create({
      ...createInput,
      composition: { ...COMPOSITION, capturedAt: "2026-08-04T02:00:00.000Z" },
      timestamp: "2026-08-04T02:00:00.000Z",
    })).toMatchObject({ replayed: true, schedule: { version: 1 } });
    expect(journal.update({
      ...updateInput,
      composition: { ...COMPOSITION, capturedAt: "2026-08-04T02:01:00.000Z" },
      timestamp: "2026-08-04T02:01:00.000Z",
    })).toMatchObject({
      replayed: true,
      schedule: { version: 2, displayName: "Lost response updated" },
    });
    expect(journal.activate({
      idempotencyKey: "schedule:activate:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 2,
      scopeCommitment: {
        project: { version: 99, eligibilityHash: "1".repeat(64) },
        thread: {
          version: 99,
          eligibilityHash: "2".repeat(64),
          projectId: PROJECT_ID,
        },
      },
      timestamp: "2026-08-04T02:02:00.000Z",
    })).toMatchObject({ replayed: true, schedule: { version: 3, state: "active" } });
    expect(journal.pause({
      idempotencyKey: "schedule:pause:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 3,
      timestamp: "2026-08-04T02:03:00.000Z",
    })).toMatchObject({ replayed: true, schedule: { version: 4, state: "paused" } });
    expect(journal.get(created.schedule.scheduleId)).toEqual(archived.schedule);
    expect(database.listOutbox()).toHaveLength(5);
    expect(journal.replayMutation({
      action: "updated",
      idempotencyKey: updateInput.idempotencyKey,
      scheduleId: updateInput.scheduleId,
      expectedVersion: updateInput.expectedVersion,
      operationIntentHash: updateInput.operationIntentHash,
    })).toMatchObject({
      found: true,
      replayed: true,
      schedule: { version: 2, displayName: "Lost response updated" },
    });
    expect(() => journal.replayMutation({
      action: "updated",
      idempotencyKey: updateInput.idempotencyKey,
      scheduleId: updateInput.scheduleId,
      expectedVersion: updateInput.expectedVersion,
      operationIntentHash: "9".repeat(64),
    })).toThrow(/different payload/iu);
    expect(() => journal.update({
      ...updateInput,
      operationIntentHash: "9".repeat(64),
      timestamp: "2026-08-04T02:04:00.000Z",
    })).toThrow(/different payload/iu);
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.replayMutation({
      action: "created",
      idempotencyKey: createInput.idempotencyKey,
      scheduleId: createInput.scheduleId,
      operationIntentHash: createInput.operationIntentHash,
    })).toMatchObject({
      found: true,
      replayed: true,
      schedule: { version: 1, state: "paused" },
    });
    expect(restarted.replayMutation({
      action: "activated",
      idempotencyKey: "schedule:activate:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 2,
    })).toMatchObject({
      found: true,
      replayed: true,
      schedule: { version: 3, state: "active" },
    });
    expect(restarted.archive({
      idempotencyKey: "schedule:archive:lost-response",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: 4,
      timestamp: "2026-08-04T03:00:00.000Z",
    })).toMatchObject({ replayed: true, schedule: { version: 5, state: "archived" } });
    expect(restartedDatabase.listOutbox()).toHaveLength(5);
    restartedDatabase.close();
  });

  it("pages immutable creation order after SQL project/state filters across restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-read-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    const sameCreatedAt = "2026-08-04T00:30:00.000Z";
    for (const suffix of ["a", "b", "c"]) {
      journal.create({
        idempotencyKey: `schedule:create:read-${suffix}`,
        scheduleId: `schedule:read-${suffix}`,
        displayName: `Read ${suffix}`,
        projectId: PROJECT_ID,
        request: REQUEST,
        scopeCommitment: PROJECT_SCOPE_COMMITMENT,
        ...(suffix === "c" ? { composition: COMPOSITION } : {}),
        trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
        misfirePolicy: "skip",
        timestamp: sameCreatedAt,
      });
    }
    journal.create({
      idempotencyKey: "schedule:create:other-project",
      scheduleId: "schedule:other-project",
      displayName: "Other project newer item",
      projectId: "22222222-2222-4222-8222-222222222222",
      request: REQUEST,
      scopeCommitment: {
        project: {
          version: 0,
          eligibilityHash: "e".repeat(64),
        },
      },
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T02:00:00.000Z",
    });
    const archived = journal.create({
      idempotencyKey: "schedule:create:archived-newer",
      scheduleId: "schedule:archived-newer",
      displayName: "Archived newer item",
      projectId: PROJECT_ID,
      request: REQUEST,
      scopeCommitment: PROJECT_SCOPE_COMMITMENT,
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T01:00:00.000Z",
    });
    journal.archive({
      idempotencyKey: "schedule:archive:newer",
      scheduleId: archived.schedule.scheduleId,
      expectedVersion: archived.schedule.version,
      timestamp: "2026-08-04T01:01:00.000Z",
    });

    const first = journal.listReadPage({ projectId: PROJECT_ID, limit: 2 });
    expect(first.schedules.map((schedule) => schedule.scheduleId)).toEqual([
      "schedule:read-c",
      "schedule:read-b",
    ]);
    expect(first.schedules[0]).toMatchObject({ compositionStatus: "captured" });
    expect(first.nextCursor).toBeDefined();
    const firstJson = JSON.stringify(first);
    expect(firstJson).not.toContain(REQUEST.blobRef);
    expect(firstJson).not.toContain(REQUEST.sha256);
    expect(firstJson).not.toContain("provider:codex");

    const mutable = journal.get("schedule:read-a")!;
    journal.update({
      idempotencyKey: "schedule:update:read-a",
      scheduleId: mutable.scheduleId,
      expectedVersion: mutable.version,
      displayName: "Read a updated",
      request: REQUEST,
      trigger: mutable.trigger,
      misfirePolicy: mutable.misfirePolicy,
      timestamp: "2026-08-05T10:00:00.000Z",
    });
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    const second = restarted.listReadPage({
      projectId: PROJECT_ID,
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second).toMatchObject({
      schedules: [{
        scheduleId: "schedule:read-a",
        displayName: "Read a updated",
        compositionStatus: "missing",
      }],
    });
    expect(second).not.toHaveProperty("nextCursor");
    expect(restarted.listReadPage({
      projectId: PROJECT_ID,
      states: ["archived"],
      limit: 1,
    }).schedules.map((schedule) => schedule.scheduleId)).toEqual([
      "schedule:archived-newer",
    ]);
    expect(() => restarted.listReadPage({
      projectId: PROJECT_ID,
      states: ["archived"],
      limit: 2,
      cursor: first.nextCursor,
    })).toThrow(/cursor/iu);
    restartedDatabase.close();
  });

  it("projects only frozen v2 display identities and preserves legacy status across restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-summary-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    journal.create({
      idempotencyKey: "schedule:create:summary-v2",
      scheduleId: "schedule:summary-v2",
      displayName: "Frozen identities",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION_V2,
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:30:00.000Z",
    });
    journal.create({
      idempotencyKey: "schedule:create:summary-v1",
      scheduleId: "schedule:summary-v1",
      displayName: "Legacy identities",
      projectId: PROJECT_ID,
      request: REQUEST,
      scopeCommitment: PROJECT_SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:31:00.000Z",
    });

    const summary = journal.getReadModel("schedule:summary-v2")!;
    expect(summary).toMatchObject({
      compositionStatus: "captured",
      compositionSummaryStatus: "available",
      compositionSummary: {
        schemaVersion: 1,
        capturedAt: COMPOSITION_V2.capturedAt,
        routingPolicy: "balanced",
        assignments: expect.arrayContaining([{
          role: "main",
          agentDisplayName: "main Agent",
          agentDefinitionRevision: 1,
          ownerKind: "runtime",
          ownerDisplayName: "Codex subscription",
          ownerRevision: 3,
          modelDisplayName: "GPT 5.6 Terra",
          modelProfileRevision: 1,
          reasoningEffort: "medium",
        }]),
      },
    });
    const json = JSON.stringify(summary);
    for (const forbidden of [
      REQUEST.blobRef,
      REQUEST.sha256,
      COMPOSITION_V2.snapshotId,
      COMPOSITION_V2.policySnapshotHash,
      COMPOSITION_V2.assignments[0]!.agentDefinitionId,
      COMPOSITION_V2.assignments[0]!.packageId,
      COMPOSITION_V2.assignments[0]!.packageDigestSha256,
      COMPOSITION_V2.assignments[0]!.providerConnectionId,
      "runtime:codex-cli",
      COMPOSITION_V2.assignments[0]!.modelProfileId,
      COMPOSITION_V2.assignments[0]!.permissionPolicyId,
      COMPOSITION_V2.assignments[0]!.permissionPolicyHash,
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(assistantScheduleReadModelSchema.safeParse({
      ...summary,
      compositionSummaryStatus: "legacy",
    }).success).toBe(false);
    const missingSummary = { ...summary };
    delete missingSummary.compositionSummary;
    expect(assistantScheduleReadModelSchema.safeParse(missingSummary).success)
      .toBe(false);
    expect(journal.getReadModel("schedule:summary-v1")).toMatchObject({
      compositionStatus: "captured",
      compositionSummaryStatus: "legacy",
    });
    expect(journal.getReadModel("schedule:summary-v1"))
      .not.toHaveProperty("compositionSummary");
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.getReadModel("schedule:summary-v2"))
      .toEqual(summary);
    expect(restarted.getReadModel("schedule:summary-v1")).toMatchObject({
      compositionStatus: "captured",
      compositionSummaryStatus: "legacy",
    });
    restartedDatabase.close();
  });

  it("returns version-keyed content-safe history and fails closed for missing schedules", async () => {
    const { database, databasePath, journal } = await activeDailySchedule(
      "schedule:history-safe",
    );
    const lease = database.acquireLease(
      "scheduler",
      "host-history",
      60_000,
      Date.parse("2026-08-05T00:00:02.000Z"),
    );
    journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-history",
      schedulerEpoch: lease.epoch!,
      now: "2026-08-05T00:00:02.000Z",
    });
    const first = journal.historyPage({
      scheduleId: "schedule:history-safe",
      limit: 2,
    });
    expect(first.entries).toMatchObject([
      {
        scheduleVersion: 3,
        action: "dispatched",
        scheduledFor: "2026-08-05T00:00:00.000Z",
        nextRunAt: "2026-08-06T00:00:00.000Z",
      },
      { scheduleVersion: 2, action: "activated" },
    ]);
    expect(first.nextCursor).toBeDefined();
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain("jobId");
    expect(serialized).not.toContain("assistant-schedule:");
    expect(serialized).not.toContain(REQUEST.blobRef);
    expect(serialized).not.toContain(REQUEST.sha256);

    database.close();
    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.historyPage({
      scheduleId: "schedule:history-safe",
      limit: 2,
      cursor: first.nextCursor,
    })).toMatchObject({
      entries: [{ scheduleVersion: 1, action: "created" }],
    });
    expect(() => restarted.historyPage({
      scheduleId: "schedule:missing",
      limit: 10,
    })).toThrow(/does not exist/iu);
    restartedDatabase.close();
  });

  it("distinguishes initial activation from paged pause-resume cycles across replay and restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-resume-history-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:resume-history",
      scheduleId: "schedule:resume-history",
      displayName: "Resume history",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    const updatedBeforeStart = journal.update({
      idempotencyKey: "schedule:update:resume-history:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      displayName: "Resume history ready",
      timestamp: "2026-08-04T00:01:00.000Z",
    });
    const initial = journal.activate({
      idempotencyKey: "schedule:activate:resume-history:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: updatedBeforeStart.schedule.version,
      timestamp: "2026-08-04T00:02:00.000Z",
    });
    const firstPause = journal.pause({
      idempotencyKey: "schedule:pause:resume-history:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: initial.schedule.version,
      timestamp: "2026-08-04T00:03:00.000Z",
    });
    const updatedWhilePaused = journal.update({
      idempotencyKey: "schedule:update:resume-history:paused",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: firstPause.schedule.version,
      displayName: "Resume history edited while paused",
      timestamp: "2026-08-04T00:04:00.000Z",
    });
    const firstResume = journal.activate({
      idempotencyKey: "schedule:activate:resume-history:second",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: updatedWhilePaused.schedule.version,
      timestamp: "2026-08-04T00:05:00.000Z",
    });
    const secondPause = journal.pause({
      idempotencyKey: "schedule:pause:resume-history:second",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: firstResume.schedule.version,
      timestamp: "2026-08-04T00:06:00.000Z",
    });
    const finalActivationInput = {
      idempotencyKey: "schedule:activate:resume-history:third",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: secondPause.schedule.version,
      timestamp: "2026-08-04T00:07:00.000Z",
    };
    const secondResume = journal.activate(finalActivationInput);
    expect(journal.activate({
      ...finalActivationInput,
      timestamp: "2026-08-04T01:07:00.000Z",
    })).toMatchObject({ replayed: true, schedule: { version: 8 } });
    expect(database.listOutbox()).toHaveLength(8);

    const history = journal.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 100,
    }).entries;
    const historyAt = (version: number) => history.find(
      (entry) => entry.scheduleVersion === version,
    );
    expect(historyAt(initial.schedule.version)).toMatchObject({
      schemaVersion: 2,
      action: "activated",
      activation: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: updatedBeforeStart.schedule.version,
      },
    });
    expect(historyAt(firstResume.schedule.version)).toMatchObject({
      action: "activated",
      activation: {
        kind: "resume",
        activationOrdinal: 2,
        resumedFromVersion: updatedWhilePaused.schedule.version,
        pauseVersion: firstPause.schedule.version,
        pauseCause: "manual",
        pausedAt: historyAt(firstPause.schedule.version)?.occurredAt,
      },
    });
    expect(historyAt(secondResume.schedule.version)).toMatchObject({
      action: "activated",
      activation: {
        kind: "resume",
        activationOrdinal: 3,
        resumedFromVersion: secondPause.schedule.version,
        pauseVersion: secondPause.schedule.version,
        pauseCause: "manual",
        pausedAt: historyAt(secondPause.schedule.version)?.occurredAt,
      },
    });
    expect(JSON.stringify(history)).not.toContain(REQUEST.blobRef);
    expect(JSON.stringify(history)).not.toContain(REQUEST.sha256);

    const newestOnly = journal.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 1,
    });
    expect(newestOnly.entries).toMatchObject([{
      scheduleVersion: secondResume.schedule.version,
      activation: { kind: "resume", activationOrdinal: 3 },
    }]);
    expect(newestOnly.entries[0]).toEqual(
      historyAt(secondResume.schedule.version),
    );
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleJournal(restartedDatabase);
    expect(restarted.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 1,
    }).entries).toEqual(newestOnly.entries);
    expect(restartedDatabase.listOutbox()).toHaveLength(8);
    restartedDatabase.close();
  });

  it("uses version order when the wall clock moves backward between pause and resume", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:resume-clock-rollback",
    );
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2030-01-02T10:00:00.000Z"));
      const paused = journal.pause({
        idempotencyKey: "schedule:pause:resume-clock-rollback",
        scheduleId: "schedule:resume-clock-rollback",
        expectedVersion: 2,
        timestamp: "2026-08-04T01:00:00.000Z",
      });
      vi.setSystemTime(new Date("2030-01-02T09:00:00.000Z"));
      const resumed = journal.activate({
        idempotencyKey: "schedule:activate:resume-clock-rollback:second",
        scheduleId: "schedule:resume-clock-rollback",
        expectedVersion: paused.schedule.version,
        timestamp: "2026-08-04T01:01:00.000Z",
      });
      const history = journal.historyPage({
        scheduleId: resumed.schedule.scheduleId,
        limit: 1,
      }).entries[0]!;
      expect(history).toMatchObject({
        scheduleVersion: resumed.schedule.version,
        activation: {
          kind: "resume",
          pauseVersion: paused.schedule.version,
        },
      });
      expect(history.activation?.kind).toBe("resume");
      if (history.activation?.kind !== "resume") {
        throw new Error("Expected resume activation provenance.");
      }
      expect(Date.parse(history.activation.pausedAt)).toBeGreaterThan(
        Date.parse(history.occurredAt),
      );
    } finally {
      vi.useRealTimers();
      database.close();
    }
  });

  it("derives a large-ledger activation page with two set reads instead of per-row scans", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:history-query-budget",
    );
    for (let index = 0; index < 512; index += 1) {
      database.transitionState({
        aggregateType: "history-query-noise",
        aggregateId: `history-query-noise:${index}`,
        expectedVersion: 0,
        nextState: "recorded",
        statePayload: { index },
        eventType: "history.query.noise.recorded",
        eventPayload: {},
        idempotencyKey: `history-query-noise:${index}`,
        commandPayload: { index },
      });
    }
    let version = 2;
    for (let ordinal = 2; ordinal <= 20; ordinal += 1) {
      const paused = journal.pause({
        idempotencyKey: `schedule:pause:history-query-budget:${ordinal}`,
        scheduleId: "schedule:history-query-budget",
        expectedVersion: version,
        timestamp: `2026-08-04T${String(ordinal).padStart(2, "0")}:00:00.000Z`,
      });
      const resumed = journal.activate({
        idempotencyKey: `schedule:activate:history-query-budget:${ordinal}`,
        scheduleId: "schedule:history-query-budget",
        expectedVersion: paused.schedule.version,
        timestamp: `2026-08-04T${String(ordinal).padStart(2, "0")}:01:00.000Z`,
      });
      version = resumed.schedule.version;
    }
    const sqlite = (database as unknown as {
      database: { prepare: (source: string) => unknown };
    }).database;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const history = journal.historyPage({
        scheduleId: "schedule:history-query-budget",
        limit: 500,
      });
      expect(history.entries.filter((entry) => entry.action === "activated"))
        .toHaveLength(20);
      const outboxReads = prepare.mock.calls.filter(([source]) =>
        /FROM outbox_events/iu.test(source)
      );
      expect(outboxReads).toHaveLength(2);
      expect(outboxReads[1]?.[0]).toContain("schedule_events AS MATERIALIZED");
    } finally {
      prepare.mockRestore();
      database.close();
    }
  });

  it("validates an activation-free created and updated page with two set reads", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-schedule-history-no-activation-"),
    );
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:history-no-activation",
      scheduleId: "schedule:history-no-activation",
      displayName: "History without activation",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    const firstUpdate = journal.update({
      idempotencyKey: "schedule:update:history-no-activation:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      displayName: "History without activation one",
      timestamp: "2026-08-04T00:01:00.000Z",
    });
    journal.update({
      idempotencyKey: "schedule:update:history-no-activation:second",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: firstUpdate.schedule.version,
      displayName: "History without activation two",
      timestamp: "2026-08-04T00:02:00.000Z",
    });
    const sqlite = (database as unknown as {
      database: { prepare: (source: string) => unknown };
    }).database;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      expect(journal.historyPage({
        scheduleId: created.schedule.scheduleId,
        limit: 1,
      })).toMatchObject({
        entries: [{ scheduleVersion: 3, action: "updated" }],
        nextCursor: expect.any(String),
      });
      const outboxReads = prepare.mock.calls.filter(([source]) =>
        /FROM outbox_events/iu.test(source)
      );
      expect(outboxReads).toHaveLength(2);
      expect(outboxReads[1]?.[0]).toContain("ledger_summary AS MATERIALIZED");
      expect(database.assistantScheduleHistoryQueryMetricsForTest).toEqual({
        pageQueryKind: "head",
        pageRowCount: 2,
        provenanceRowCount: 1,
        provenanceSummaryRowCount: 1,
        provenanceDetailRowCount: 0,
        validatedActivationSegmentCount: 0,
        validatedThroughVersion: 3,
      });
    } finally {
      prepare.mockRestore();
      database.close();
    }
  });

  it("returns bounded provenance rows for six hundred activation segments", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:history-bounded-provenance",
    );
    const current = journal.get("schedule:history-bounded-provenance")!;
    const sqlite = (database as unknown as {
      database: RawDatabase.Database;
    }).database;
    const insert = sqlite.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'assistant-schedule', ?, ?, ?, ?, ?)`,
    );
    sqlite.transaction(() => {
      let version = current.version;
      for (let ordinal = 2; ordinal <= 600; ordinal += 1) {
        version += 1;
        insert.run(
          `event:history-bounded-pause:${ordinal}`,
          current.scheduleId,
          version,
          "assistant.schedule.paused",
          "{}",
          "2026-08-04T01:00:00.000Z",
        );
        version += 1;
        insert.run(
          `event:history-bounded-activate:${ordinal}`,
          current.scheduleId,
          version,
          "assistant.schedule.activated",
          JSON.stringify({ nextRunAt: current.nextRunAt }),
          "2026-08-04T01:01:00.000Z",
        );
      }
      sqlite.prepare(
        `UPDATE aggregate_states
         SET version = ?, payload_json = ?, updated_at = ?
         WHERE aggregate_type = 'assistant-schedule' AND aggregate_id = ?`,
      ).run(
        1_200,
        JSON.stringify({
          ...current,
          version: 1_200,
          updatedAt: "2026-08-04T01:01:00.000Z",
        }),
        "2026-08-04T01:01:00.000Z",
        current.scheduleId,
      );
    })();

    try {
      const first = journal.historyPage({
        scheduleId: current.scheduleId,
        limit: 1,
      });
      expect(first.entries).toMatchObject([{
        scheduleVersion: 1_200,
        activation: { kind: "resume", activationOrdinal: 600 },
      }]);
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(database.assistantScheduleHistoryQueryMetricsForTest).toEqual({
        pageQueryKind: "head",
        pageRowCount: 2,
        provenanceRowCount: 2,
        provenanceSummaryRowCount: 1,
        provenanceDetailRowCount: 1,
        validatedActivationSegmentCount: 600,
        validatedThroughVersion: 1_200,
      });

      journal.historyPage({
        scheduleId: current.scheduleId,
        limit: 1,
        cursor: first.nextCursor,
      });
      expect(database.assistantScheduleHistoryQueryMetricsForTest).toEqual({
        pageQueryKind: "cursor",
        pageRowCount: 2,
        provenanceRowCount: 2,
        provenanceSummaryRowCount: 1,
        provenanceDetailRowCount: 1,
        validatedActivationSegmentCount: 600,
        validatedThroughVersion: 1_200,
      });
    } finally {
      database.close();
    }
  });

  it("uses the partial history index for captured head, cursor, and provenance SQL", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-schedule-history-query-plan-"),
    );
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"), {
      testTargetSchemaVersion: 9,
    });
    expect(database.schemaVersion).toBe(9);
    const sqlite = (database as unknown as {
      database: RawDatabase.Database;
    }).database;
    sqlite.exec(ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL);
    const journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:history-query-plan",
      scheduleId: "schedule:history-query-plan",
      displayName: "History query plan",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: SCOPE_COMMITMENT,
      composition: COMPOSITION,
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "skip",
      timestamp: "2026-08-04T00:00:00.000Z",
    });
    const active = journal.activate({
      idempotencyKey: "schedule:activate:history-query-plan:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: "2026-08-04T00:01:00.000Z",
    });
    const paused = journal.pause({
      idempotencyKey: "schedule:pause:history-query-plan",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: active.schedule.version,
      timestamp: "2026-08-04T00:02:00.000Z",
    });
    journal.activate({
      idempotencyKey: "schedule:activate:history-query-plan:second",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-04T00:03:00.000Z",
    });
    const insertNoise = sqlite.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'history-plan-noise', ?, ?,
                 'history.plan.noise', '{}', ?)`,
    );
    sqlite.transaction(() => {
      for (let index = 1; index <= 100_000; index += 1) {
        insertNoise.run(
          `event:history-plan-noise:${index}`,
          `history-plan-noise:${index % 100}`,
          index,
          "2026-08-04T00:00:00.000Z",
        );
      }
    })();

    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      database.listAssistantScheduleHistory({
        scheduleId: created.schedule.scheduleId,
        limit: 1,
      });
      database.listAssistantScheduleHistory({
        scheduleId: created.schedule.scheduleId,
        limit: 1,
        beforeVersion: 4,
      });
      const sources = prepare.mock.calls.map(([source]) => source);
      const headSql = sources.find((source) =>
        source.includes("ORDER BY aggregate_version DESC, sequence DESC") &&
        !source.includes("AND aggregate_version < ?")
      );
      const cursorSql = sources.find((source) =>
        source.includes("ORDER BY aggregate_version DESC, sequence DESC") &&
        source.includes("AND aggregate_version < ?")
      );
      const provenanceSql = sources.find((source) =>
        source.includes("WITH RECURSIVE requested_versions AS MATERIALIZED")
      );
      expect(headSql).toEqual(expect.any(String));
      expect(cursorSql).toEqual(expect.any(String));
      expect(provenanceSql).toEqual(expect.any(String));

      const explain = (source: string, ...params: Array<string | number>) =>
        sqlite.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...params) as Array<{
          detail: string;
        }>;
      const plans = [
        explain(headSql!, created.schedule.scheduleId, 2),
        explain(cursorSql!, created.schedule.scheduleId, 4, 2),
        explain(
          provenanceSql!,
          JSON.stringify([{ sequence: 4, aggregateVersion: 4 }]),
          created.schedule.scheduleId,
          created.schedule.scheduleId,
        ),
      ];
      for (const plan of plans) {
        expect(plan.some((entry) =>
          entry.detail.includes("SEARCH") &&
          entry.detail.includes(
            "USING INDEX outbox_events_assistant_schedule_history_v10",
          )
        )).toBe(true);
        expect(plan.some((entry) =>
          /\bSCAN (?:outbox_events|event)\b/iu.test(entry.detail)
        )).toBe(false);
      }
      expect(sqlite.prepare(
        `SELECT COUNT(*) AS count FROM outbox_events
         WHERE aggregate_type = 'history-plan-noise'`,
      ).get()).toEqual({ count: 100_000 });
    } finally {
      prepare.mockRestore();
      database.close();
    }
  }, 60_000);

  it("finds an old corrupt activation behind a non-activation lookahead", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:history-corrupt-before-tail",
    );
    try {
      const firstActive = journal.get("schedule:history-corrupt-before-tail")!;
      database.transitionAssistantScheduleState({
        aggregateType: "assistant-schedule",
        aggregateId: firstActive.scheduleId,
        expectedVersion: firstActive.version,
        nextState: "active",
        statePayload: {
          ...firstActive,
          version: firstActive.version + 1,
          updatedAt: "2026-08-04T01:00:00.000Z",
        },
        eventType: "assistant.schedule.activated",
        eventPayload: { nextRunAt: firstActive.nextRunAt! },
        idempotencyKey: "schedule:activate:history-corrupt-before-tail:repeat",
        commandPayload: {
          action: "activated",
          scheduleId: firstActive.scheduleId,
          expectedVersion: firstActive.version,
        },
      }, {
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        commitment: SCOPE_COMMITMENT,
      });
      let current = journal.get(firstActive.scheduleId)!;
      for (let index = 0; index < 2; index += 1) {
        const dispatched = journal.recordDispatch({
          idempotencyKey:
            `schedule:dispatch:history-corrupt-before-tail:${index}`,
          scheduleId: current.scheduleId,
          expectedVersion: current.version,
          scheduledFor: current.nextRunAt!,
          timestamp: `2026-08-0${5 + index}T00:00:01.000Z`,
        });
        current = dispatched.schedule;
      }

      expect(() => journal.historyPage({
        scheduleId: firstActive.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      database.close();
    }
  });

  it("fails closed for a missing ledger version after the last activation", async () => {
    const { database, databasePath, journal } = await activeDailySchedule(
      "schedule:history-missing-tail-version",
    );
    let current = journal.get("schedule:history-missing-tail-version")!;
    for (let index = 0; index < 3; index += 1) {
      const dispatched = journal.recordDispatch({
        idempotencyKey: `schedule:dispatch:history-missing-tail:${index}`,
        scheduleId: current.scheduleId,
        expectedVersion: current.version,
        scheduledFor: current.nextRunAt!,
        timestamp: `2026-08-0${5 + index}T00:00:01.000Z`,
      });
      current = dispatched.schedule;
    }
    database.close();
    const raw = new RawDatabase(databasePath);
    raw.prepare(
      `DELETE FROM outbox_events
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = 3`,
    ).run(current.scheduleId);
    raw.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: current.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("fails closed for a duplicate ledger version after the last activation", async () => {
    const { database, databasePath, journal } = await activeDailySchedule(
      "schedule:history-duplicate-tail-version",
    );
    let current = journal.get("schedule:history-duplicate-tail-version")!;
    for (let index = 0; index < 2; index += 1) {
      const dispatched = journal.recordDispatch({
        idempotencyKey: `schedule:dispatch:history-duplicate-tail:${index}`,
        scheduleId: current.scheduleId,
        expectedVersion: current.version,
        scheduledFor: current.nextRunAt!,
        timestamp: `2026-08-0${5 + index}T00:00:01.000Z`,
      });
      current = dispatched.schedule;
    }
    database.close();
    const raw = new RawDatabase(databasePath);
    raw.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'assistant-schedule', ?, ?,
                 'assistant.schedule.updated', '{}', ?)`
    ).run(
      "event:history-duplicate-tail-version",
      current.scheduleId,
      current.version,
      "2026-08-06T00:00:02.000Z",
    );
    raw.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: current.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("fails closed when SQLite stores a REAL aggregate version in the ledger", async () => {
    const { database, databasePath, journal } = await activeDailySchedule(
      "schedule:history-real-tail-version",
    );
    let current = journal.get("schedule:history-real-tail-version")!;
    for (let index = 0; index < 2; index += 1) {
      const dispatched = journal.recordDispatch({
        idempotencyKey: `schedule:dispatch:history-real-tail:${index}`,
        scheduleId: current.scheduleId,
        expectedVersion: current.version,
        scheduledFor: current.nextRunAt!,
        timestamp: `2026-08-0${5 + index}T00:00:01.000Z`,
      });
      current = dispatched.schedule;
    }
    database.close();
    const raw = new RawDatabase(databasePath);
    raw.prepare(
      `UPDATE outbox_events SET aggregate_version = 2.5
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = 3`,
    ).run(current.scheduleId);
    expect(raw.prepare(
      `SELECT typeof(aggregate_version) AS storage_class
       FROM outbox_events
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = 2.5`,
    ).get(current.scheduleId)).toEqual({ storage_class: "real" });
    raw.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: current.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("fails closed for malformed or impossible off-page resume boundaries", async () => {
    for (const corruption of [
      {
        suffix: "payload",
        apply(raw: RawDatabase.Database, fixture: ResumeHistoryFixture) {
          raw.prepare(
            `UPDATE outbox_events SET payload_json = ?
             WHERE aggregate_type = 'assistant-schedule'
               AND aggregate_id = ? AND aggregate_version = ?`,
          ).run(
            JSON.stringify({ unexpected: "off-page-boundary-canary" }),
            fixture.scheduleId,
            fixture.pauseVersion,
          );
        },
      },
      {
        suffix: "duplicate-pause",
        apply(raw: RawDatabase.Database, fixture: ResumeHistoryFixture) {
          raw.prepare(
            `UPDATE outbox_events
             SET event_type = 'assistant.schedule.paused', payload_json = '{}'
             WHERE aggregate_type = 'assistant-schedule'
               AND aggregate_id = ? AND aggregate_version = ?`,
          ).run(fixture.scheduleId, fixture.updateVersion);
        },
      },
      {
        suffix: "archive-after-pause",
        apply(raw: RawDatabase.Database, fixture: ResumeHistoryFixture) {
          raw.prepare(
            `UPDATE outbox_events
             SET event_type = 'assistant.schedule.archived', payload_json = '{}'
             WHERE aggregate_type = 'assistant-schedule'
               AND aggregate_id = ? AND aggregate_version = ?`,
          ).run(fixture.scheduleId, fixture.updateVersion);
        },
      },
    ]) {
      const fixture = await resumeHistoryFixture(corruption.suffix);
      fixture.database.close();
      const raw = new RawDatabase(fixture.databasePath);
      corruption.apply(raw, fixture);
      raw.close();
      const restartedDatabase = new AgentHostDatabase(fixture.databasePath, {
        testTargetSchemaVersion: 10,
      });
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: fixture.scheduleId,
        limit: 1,
      }), corruption.suffix).toThrow(/history|payload|boundary/iu);
      restartedDatabase.close();
    }
  });

  it("summarizes an old malformed pause payload without returning its segment", async () => {
    const fixture = await resumeHistoryFixture("bounded-old-payload");
    const journal = new AssistantScheduleJournal(fixture.database);
    const paused = journal.pause({
      idempotencyKey: "schedule:pause:bounded-old-payload:latest",
      scheduleId: fixture.scheduleId,
      expectedVersion: fixture.resumeVersion,
      timestamp: "2026-08-04T00:05:00.000Z",
    });
    journal.activate({
      idempotencyKey: "schedule:activate:bounded-old-payload:latest",
      scheduleId: fixture.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-04T00:06:00.000Z",
    });
    const sqlite = (fixture.database as unknown as {
      database: RawDatabase.Database;
    }).database;
    sqlite.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = ?`,
    ).run("{malformed-json", fixture.scheduleId, fixture.pauseVersion);

    try {
      expect(() => journal.historyPage({
        scheduleId: fixture.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
      expect(
        fixture.database.assistantScheduleHistoryQueryMetricsForTest,
      ).toEqual({
        pageQueryKind: "head",
        pageRowCount: 2,
        provenanceRowCount: 2,
        provenanceSummaryRowCount: 1,
        provenanceDetailRowCount: 1,
        validatedActivationSegmentCount: 3,
        validatedThroughVersion: 7,
      });
    } finally {
      fixture.database.close();
    }
  });

  it("redacts a malformed payload on the requested history page", async () => {
    const canary = "secret-page-payload-canary";
    const canaryPrefix = canary.slice(0, 10);
    const { database, journal } = await activeDailySchedule(
      "schedule:history-malformed-page-payload",
    );
    const current = journal.get("schedule:history-malformed-page-payload")!;
    const sqlite = (database as unknown as {
      database: RawDatabase.Database;
    }).database;
    sqlite.prepare(
      `UPDATE outbox_events SET payload_json = ?
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = ?`,
    ).run(`${canary}{`, current.scheduleId, current.version);

    try {
      let thrown: unknown;
      try {
        journal.historyPage({ scheduleId: current.scheduleId, limit: 1 });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(
        "An assistant schedule history payload is invalid.",
      );
      expect((thrown as Error & { cause?: unknown }).cause).toBeUndefined();
      const rendered = inspect(thrown, { depth: 5 });
      expect(rendered).not.toContain(canary);
      expect(rendered).not.toContain(canaryPrefix);
      expect((thrown as Error).stack ?? "").not.toContain(canary);
      expect((thrown as Error).stack ?? "").not.toContain(canaryPrefix);
    } finally {
      database.close();
    }
  });

  it("fails closed when an older corrupt activation precedes a valid latest resume", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:history-corrupt-middle-activation",
    );
    try {
      const firstActive = journal.get(
        "schedule:history-corrupt-middle-activation",
      )!;
      database.transitionAssistantScheduleState({
        aggregateType: "assistant-schedule",
        aggregateId: firstActive.scheduleId,
        expectedVersion: firstActive.version,
        nextState: "active",
        statePayload: {
          ...firstActive,
          version: firstActive.version + 1,
          updatedAt: "2026-08-04T01:00:00.000Z",
        },
        eventType: "assistant.schedule.activated",
        eventPayload: { nextRunAt: firstActive.nextRunAt! },
        idempotencyKey:
          "schedule:activate:history-corrupt-middle-activation:repeat",
        commandPayload: {
          action: "activated",
          scheduleId: firstActive.scheduleId,
          expectedVersion: firstActive.version,
        },
      }, {
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        commitment: SCOPE_COMMITMENT,
      });
      const paused = journal.pause({
        idempotencyKey:
          "schedule:pause:history-corrupt-middle-activation:latest",
        scheduleId: firstActive.scheduleId,
        expectedVersion: firstActive.version + 1,
        timestamp: "2026-08-04T01:01:00.000Z",
      });
      journal.activate({
        idempotencyKey:
          "schedule:activate:history-corrupt-middle-activation:latest",
        scheduleId: firstActive.scheduleId,
        expectedVersion: paused.schedule.version,
        timestamp: "2026-08-04T01:02:00.000Z",
      });

      expect(() => journal.historyPage({
        scheduleId: firstActive.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      database.close();
    }
  });

  it("fails closed when the initial activation prefix is missing version one", async () => {
    const { database, databasePath } = await activeDailySchedule(
      "schedule:history-missing-initial-version",
    );
    database.close();
    const raw = new RawDatabase(databasePath);
    raw.prepare(
      `DELETE FROM outbox_events
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = 1`,
    ).run("schedule:history-missing-initial-version");
    raw.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: "schedule:history-missing-initial-version",
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("fails closed when a resume activation prefix has a missing version", async () => {
    const fixture = await resumeHistoryFixture("missing-resume-version");
    fixture.database.close();
    const raw = new RawDatabase(fixture.databasePath);
    raw.prepare(
      `DELETE FROM outbox_events
       WHERE aggregate_type = 'assistant-schedule'
         AND aggregate_id = ? AND aggregate_version = ?`,
    ).run(fixture.scheduleId, fixture.updateVersion);
    raw.close();

    const restartedDatabase = new AgentHostDatabase(fixture.databasePath, {
      testTargetSchemaVersion: 10,
    });
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: fixture.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("fails closed when a resume activation prefix has a duplicate version", async () => {
    const fixture = await resumeHistoryFixture("duplicate-resume-version");
    fixture.database.close();
    const raw = new RawDatabase(fixture.databasePath);
    raw.prepare(
      `INSERT INTO outbox_events(
         event_id, aggregate_type, aggregate_id, aggregate_version,
         event_type, payload_json, created_at
       ) VALUES (?, 'assistant-schedule', ?, ?,
                 'assistant.schedule.updated', '{}', ?)`
    ).run(
      "event:history-duplicate-resume-version",
      fixture.scheduleId,
      fixture.updateVersion,
      "2026-08-04T00:03:30.000Z",
    );
    raw.close();

    const restartedDatabase = new AgentHostDatabase(fixture.databasePath, {
      testTargetSchemaVersion: 10,
    });
    try {
      const restarted = new AssistantScheduleJournal(restartedDatabase);
      expect(() => restarted.historyPage({
        scheduleId: fixture.scheduleId,
        limit: 1,
      })).toThrow(/activation history boundary is invalid/iu);
    } finally {
      restartedDatabase.close();
    }
  });

  it("keeps a pre-S6-compatible schema-v9 ledger byte-stable across v2 history and replay reads", async () => {
    const fixture = await resumeHistoryFixture("legacy-v4-shape", 9);
    fixture.database.close();
    const before = durableScheduleSnapshot(fixture.databasePath);
    expect(before.schemaMigrations.at(-1)?.version).toBe(9);
    expect(before.aggregateStates).toHaveLength(1);
    expect(JSON.parse(before.aggregateStates[0]!.payload_json))
      .toMatchObject({ schemaVersion: 1, scheduleId: fixture.scheduleId });
    expect(legacyV4HistoryProjection(before.outboxEvents)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ schemaVersion: 1, action: "activated" }),
        expect.objectContaining({ schemaVersion: 1, action: "paused" }),
      ]),
    );

    const reopenedDatabase = new AgentHostDatabase(fixture.databasePath, {
      testTargetSchemaVersion: 9,
    });
    const reopened = new AssistantScheduleJournal(reopenedDatabase);
    expect(reopened.historyPage({
      scheduleId: fixture.scheduleId,
      limit: 1,
    }).entries[0]).toMatchObject({
      schemaVersion: 2,
      activation: { kind: "resume" },
    });
    expect(reopened.replayMutation({
      action: "activated",
      idempotencyKey: fixture.resumeIdempotencyKey,
      scheduleId: fixture.scheduleId,
      expectedVersion: fixture.updateVersion,
    })).toMatchObject({ found: true, replayed: true });
    reopenedDatabase.close();

    expect(durableScheduleSnapshot(fixture.databasePath)).toEqual(before);
  });

  it("fails closed when a repeated activation has no intervening pause boundary", async () => {
    const { database, journal } = await activeDailySchedule(
      "schedule:resume-history-corrupt",
    );
    const active = journal.get("schedule:resume-history-corrupt")!;
    database.transitionAssistantScheduleState({
      aggregateType: "assistant-schedule",
      aggregateId: active.scheduleId,
      expectedVersion: active.version,
      nextState: "active",
      statePayload: {
        ...active,
        version: active.version + 1,
        updatedAt: "2026-08-04T01:00:00.000Z",
      },
      eventType: "assistant.schedule.activated",
      eventPayload: { nextRunAt: active.nextRunAt! },
      idempotencyKey: "schedule:activate:resume-history-corrupt-repeat",
      commandPayload: {
        action: "activated",
        scheduleId: active.scheduleId,
        expectedVersion: active.version,
      },
    }, {
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      commitment: SCOPE_COMMITMENT,
    });
    expect(() => journal.historyPage({
      scheduleId: active.scheduleId,
      limit: 10,
    })).toThrow(/activation history boundary is invalid/iu);
    database.close();
  });
});

describe("AC-10C durable due dispatch", () => {
  it("atomically advances an exact occurrence and queues one reference-only Work job", async () => {
    const { database, journal } = await activeDailySchedule("schedule:dispatch-exact");
    const now = "2026-08-05T00:00:02.000Z";
    const lease = database.acquireLease("scheduler", "host-a", 60_000, Date.parse(now));

    const dispatched = journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      now,
    });

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      outcome: "dispatched",
      replayed: false,
      schedule: {
        state: "active",
        version: 3,
        lastEvaluatedFor: "2026-08-05T00:00:00.000Z",
        lastOutcome: "dispatched",
        nextRunAt: "2026-08-06T00:00:00.000Z",
      },
      job: {
        jobType: "assistant.schedule.dispatch",
        state: "queued",
        recoveryPolicy: "retry",
      },
    });
    expect(journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      now,
    })).toEqual([]);
    expect(JSON.stringify(dispatched)).not.toContain("scheduled request canary");
    expect(dispatched[0].job?.payload).toMatchObject({
      schemaVersion: 1,
      scheduleId: "schedule:dispatch-exact",
      scheduleVersion: 3,
      mode: "work",
      request: REQUEST,
    });
    database.close();
  });

  it("applies missed-run skip and run-once without replaying an offline backlog", async () => {
    const skipped = await activeDailySchedule("schedule:misfire-skip", "skip");
    const runOnce = await activeDailySchedule("schedule:misfire-once", "run-once");
    const now = "2026-08-05T02:00:00.000Z";
    const skippedLease = skipped.database.acquireLease("scheduler", "host-skip", 60_000, Date.parse(now));
    const onceLease = runOnce.database.acquireLease("scheduler", "host-once", 60_000, Date.parse(now));

    const skippedResult = skipped.journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-skip",
      schedulerEpoch: skippedLease.epoch!,
      now,
      misfireGraceMs: 60_000,
    });
    expect(skippedResult[0]).toMatchObject({
      outcome: "misfire-skipped",
      schedule: {
        lastOutcome: "misfire-skipped",
        nextRunAt: "2026-08-06T00:00:00.000Z",
      },
    });
    expect(skippedResult[0]).not.toHaveProperty("job");

    const runOnceResult = runOnce.journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-once",
      schedulerEpoch: onceLease.epoch!,
      now,
      misfireGraceMs: 60_000,
    });
    expect(runOnceResult[0]).toMatchObject({
      outcome: "dispatched",
      schedule: {
        lastScheduledFor: "2026-08-05T00:00:00.000Z",
        nextRunAt: "2026-08-06T00:00:00.000Z",
      },
      job: { state: "queued" },
    });
    expect(runOnce.journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-once",
      schedulerEpoch: onceLease.epoch!,
      now,
      misfireGraceMs: 60_000,
    })).toEqual([]);
    skipped.database.close();
    runOnce.database.close();
  });

  it("skips overlap while the prior occurrence remains queued", async () => {
    const { database, journal } = await activeDailySchedule("schedule:overlap");
    const firstNow = "2026-08-05T00:00:02.000Z";
    const lease = database.acquireLease("scheduler", "host-a", 24 * 60 * 60 * 1_000, Date.parse(firstNow));
    const first = journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      now: firstNow,
    });
    const priorJobId = first[0].job!.jobId;

    const second = journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      now: "2026-08-06T00:00:01.000Z",
    });
    expect(second[0]).toMatchObject({
      outcome: "overlap-skipped",
      schedule: {
        lastJobId: priorJobId,
        lastOutcome: "overlap-skipped",
        nextRunAt: "2026-08-07T00:00:00.000Z",
      },
    });
    expect(second[0]).not.toHaveProperty("job");
    expect(database.getJob(priorJobId)).toMatchObject({ state: "queued" });
    database.close();
  });

  it("fences a stale scheduler and creates no duplicate after takeover", async () => {
    const { database, journal } = await activeDailySchedule("schedule:takeover");
    const dueMs = Date.parse("2026-08-05T00:00:02.000Z");
    const first = database.acquireLease("scheduler", "host-a", 1_000, dueMs - 2_000);
    const takeover = database.acquireLease("scheduler", "host-b", 60_000, dueMs);
    expect(takeover).toMatchObject({ acquired: true, epoch: first.epoch! + 1 });
    expect(() => journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: first.epoch!,
      now: "2026-08-05T00:00:02.000Z",
    })).toThrow(/lease fence/iu);

    const dispatched = journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-b",
      schedulerEpoch: takeover.epoch!,
      now: "2026-08-05T00:00:02.000Z",
    });
    expect(dispatched).toHaveLength(1);
    expect(journal.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-b",
      schedulerEpoch: takeover.epoch!,
      now: "2026-08-05T00:00:02.000Z",
    })).toEqual([]);
    expect(database.getJob(dispatched[0].job!.jobId)).toMatchObject({ attemptCount: 0 });
    database.close();
  });

  it("rolls schedule, outbox, durable command and queue back together", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-atomic-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const lease = database.acquireLease("scheduler", "host-a", 60_000, 1_000);
    for (const failPoint of ["after-transition", "after-queue"] as const) {
      const suffix = failPoint.replace("after-", "");
      expect(() => database.transitionAssistantScheduleStateWithQueueJob({
        schedulerLeaseName: "scheduler",
        ownerId: "host-a",
        schedulerEpoch: lease.epoch!,
        nowMs: 1_000,
        transition: {
          aggregateType: "assistant-schedule",
          aggregateId: `schedule:atomic-${suffix}`,
          expectedVersion: 0,
          nextState: "active",
          statePayload: { canary: suffix },
          eventType: "assistant.schedule.dispatched",
          eventPayload: {},
          idempotencyKey: `schedule:atomic:${suffix}`,
          commandPayload: { suffix, jobId: `job:atomic-${suffix}` },
        },
        queueJob: {
          jobId: `job:atomic-${suffix}`,
          jobType: "assistant.schedule.dispatch",
          payload: { suffix },
        },
        failPoint,
      }, {
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        commitment: SCOPE_COMMITMENT,
      })).toThrow(/Injected failure/iu);
      expect(database.aggregateState("assistant-schedule", `schedule:atomic-${suffix}`)).toBeUndefined();
      expect(database.getJob(`job:atomic-${suffix}`)).toBeUndefined();
    }
    expect(database.listOutbox()).toEqual([]);
    database.close();
  });
});

async function activeDailySchedule(
  scheduleId: string,
  misfirePolicy: "skip" | "run-once" = "run-once",
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-due-"));
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath);
  const journal = new AssistantScheduleJournal(database);
  const created = journal.create({
    idempotencyKey: `schedule:create:${scheduleId.split(":").at(-1)}`,
    scheduleId,
    displayName: "Scheduled report",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    request: REQUEST,
    scopeCommitment: SCOPE_COMMITMENT,
    composition: COMPOSITION,
    trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
    misfirePolicy,
    timestamp: "2026-08-04T00:30:00.000Z",
  });
  journal.activate({
    idempotencyKey: `schedule:activate:${scheduleId.split(":").at(-1)}`,
    scheduleId,
    expectedVersion: created.schedule.version,
    timestamp: "2026-08-04T00:30:00.000Z",
  });
  return { database, databasePath, journal };
}

type ResumeHistoryFixture = {
  database: AgentHostDatabase;
  databasePath: string;
  scheduleId: string;
  pauseVersion: number;
  updateVersion: number;
  resumeVersion: number;
  resumeIdempotencyKey: string;
};

async function resumeHistoryFixture(
  suffix: string,
  targetSchemaVersion: 9 | 10 = 10,
): Promise<ResumeHistoryFixture> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), `ari-schedule-history-${suffix}-`),
  );
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath, {
    testTargetSchemaVersion: targetSchemaVersion,
  });
  const journal = new AssistantScheduleJournal(database);
  const scheduleId = `schedule:history-${suffix}`;
  const created = journal.create({
    idempotencyKey: `schedule:create:history-${suffix}`,
    scheduleId,
    displayName: `History ${suffix}`,
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    request: REQUEST,
    scopeCommitment: SCOPE_COMMITMENT,
    composition: COMPOSITION,
    trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
    misfirePolicy: "skip",
    timestamp: "2026-08-04T00:00:00.000Z",
  });
  const active = journal.activate({
    idempotencyKey: `schedule:activate:history-${suffix}:first`,
    scheduleId,
    expectedVersion: created.schedule.version,
    timestamp: "2026-08-04T00:01:00.000Z",
  });
  const paused = journal.pause({
    idempotencyKey: `schedule:pause:history-${suffix}`,
    scheduleId,
    expectedVersion: active.schedule.version,
    timestamp: "2026-08-04T00:02:00.000Z",
  });
  const updated = journal.update({
    idempotencyKey: `schedule:update:history-${suffix}`,
    scheduleId,
    expectedVersion: paused.schedule.version,
    displayName: `History ${suffix} updated`,
    timestamp: "2026-08-04T00:03:00.000Z",
  });
  const resumeIdempotencyKey = `schedule:activate:history-${suffix}:second`;
  const resumed = journal.activate({
    idempotencyKey: resumeIdempotencyKey,
    scheduleId,
    expectedVersion: updated.schedule.version,
    timestamp: "2026-08-04T00:04:00.000Z",
  });
  return {
    database,
    databasePath,
    scheduleId,
    pauseVersion: paused.schedule.version,
    updateVersion: updated.schedule.version,
    resumeVersion: resumed.schedule.version,
    resumeIdempotencyKey,
  };
}

function durableScheduleSnapshot(databasePath: string) {
  const raw = new RawDatabase(databasePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return {
      databaseBytes: raw.serialize().toString("base64"),
      schemaMigrations: raw.prepare(
        "SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version",
      ).all() as Array<{
        version: number;
        checksum: string;
        applied_at: string;
      }>,
      aggregateStates: raw.prepare(
        `SELECT aggregate_type, aggregate_id, state, version, payload_json, updated_at
         FROM aggregate_states ORDER BY aggregate_type, aggregate_id`,
      ).all() as Array<{
        aggregate_type: string;
        aggregate_id: string;
        state: string;
        version: number;
        payload_json: string;
        updated_at: string;
      }>,
      outboxEvents: raw.prepare(
        `SELECT sequence, event_id, aggregate_type, aggregate_id,
                aggregate_version, event_type, payload_json, created_at,
                published_at
         FROM outbox_events ORDER BY sequence`,
      ).all() as Array<{
        sequence: number;
        event_id: string;
        aggregate_type: string;
        aggregate_id: string;
        aggregate_version: number;
        event_type: string;
        payload_json: string;
        created_at: string;
        published_at: string | null;
      }>,
      durableCommands: raw.prepare(
        `SELECT idempotency_key, method, payload_hash, state, result_json,
                created_at, updated_at
         FROM durable_commands ORDER BY idempotency_key`,
      ).all() as Array<{
        idempotency_key: string;
        method: string;
        payload_hash: string;
        state: string;
        result_json: string | null;
        created_at: string;
        updated_at: string;
      }>,
    };
  } finally {
    raw.close();
  }
}

function legacyV4HistoryProjection(
  rows: ReturnType<typeof durableScheduleSnapshot>["outboxEvents"],
) {
  return rows
    .filter((row) => row.aggregate_type === "assistant-schedule")
    .map((row) => {
      const action = row.event_type.replace("assistant.schedule.", "");
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (action === "activated") {
        expect(Object.keys(payload)).toEqual(["nextRunAt"]);
        expect(typeof payload.nextRunAt).toBe("string");
      } else {
        expect(payload).toEqual({});
      }
      return {
        schemaVersion: 1,
        scheduleId: row.aggregate_id,
        scheduleVersion: row.aggregate_version,
        action,
        occurredAt: row.created_at,
        ...(typeof payload.nextRunAt === "string"
          ? { nextRunAt: payload.nextRunAt }
          : {}),
      };
    });
}

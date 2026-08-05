import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import {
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

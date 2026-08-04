import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { assistantScheduleTriggerSchema } from "./assistant-schedule-protocol";
import { nextScheduleOccurrence } from "./assistant-schedule-recurrence";

const directories: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST = {
  blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
  sha256: "a".repeat(64),
  byteCount: 128,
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
      request: REQUEST,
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
      request: REQUEST,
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
    const created = journal.create({ idempotencyKey: "schedule:create:once", scheduleId: "schedule:one-off", displayName: "One off", projectId: PROJECT_ID, request: REQUEST, trigger: { kind: "once", at: "2026-08-04T02:00:00.000Z" }, misfirePolicy: "run-once", timestamp: "2026-08-04T01:00:00.000Z" });
    const active = journal.activate({ idempotencyKey: "schedule:activate:once", scheduleId: created.schedule.scheduleId, expectedVersion: 1, timestamp: "2026-08-04T01:00:00.000Z" });
    expect(() => journal.recordDispatch({ idempotencyKey: "schedule:dispatch:wrong", scheduleId: active.schedule.scheduleId, expectedVersion: 2, scheduledFor: "2026-08-04T02:01:00.000Z", timestamp: "2026-08-04T02:01:00.000Z" })).toThrow(/changed/iu);
    const completed = journal.recordDispatch({ idempotencyKey: "schedule:dispatch:once", scheduleId: active.schedule.scheduleId, expectedVersion: 2, scheduledFor: active.schedule.nextRunAt!, timestamp: "2026-08-04T02:00:01.000Z" });
    expect(completed.schedule).toMatchObject({ state: "completed", version: 3 });
    expect(completed.schedule).not.toHaveProperty("nextRunAt");
    expect(() => journal.pause({ idempotencyKey: "schedule:pause:stale", scheduleId: active.schedule.scheduleId, expectedVersion: 2, timestamp: "2026-08-04T02:01:00.000Z" })).toThrow(/changed/iu);
    expect(JSON.stringify(completed.schedule)).not.toContain("Morning report request body");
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
      expect(() => database.transitionStateWithQueueJob({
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
  const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
  const journal = new AssistantScheduleJournal(database);
  const created = journal.create({
    idempotencyKey: `schedule:create:${scheduleId.split(":").at(-1)}`,
    scheduleId,
    displayName: "Scheduled report",
    projectId: PROJECT_ID,
    request: REQUEST,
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
  return { database, journal };
}

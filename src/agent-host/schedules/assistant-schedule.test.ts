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

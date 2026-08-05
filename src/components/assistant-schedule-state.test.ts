import { describe, expect, it } from "vitest";

import type { PublicAssistantSchedule } from "@/server/assistant-schedules/public";
import {
  assistantScheduleHistoryLabel,
  assistantScheduleOutcomeLabel,
  assistantScheduleTriggerLabel,
  mergeAssistantSchedulePage,
  reconcileAssistantScheduleSelection,
} from "./assistant-schedule-state";

describe("assistant Schedule UI state", () => {
  it("formats once, daily and weekly triggers without hiding timezone", () => {
    expect(assistantScheduleTriggerLabel({
      kind: "once",
      at: "2026-08-06T00:00:00.000Z",
    })).toContain("한 번");
    expect(assistantScheduleTriggerLabel({
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    })).toBe("매일 09:00 · Asia/Seoul");
    expect(assistantScheduleTriggerLabel({
      kind: "weekly",
      daysOfWeek: [1, 5],
      localTime: "17:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    })).toBe("매주 월·금 17:00 · Asia/Seoul");

    const once = { kind: "once" as const, at: "2026-08-06T00:00:00.000Z" };
    expect(assistantScheduleTriggerLabel(once, "en-US", "Asia/Seoul"))
      .toContain("9:00 AM");
    expect(assistantScheduleTriggerLabel(once, "en-US", "UTC"))
      .toContain("12:00 AM");
  });

  it("never labels dispatch as completed Work", () => {
    expect(assistantScheduleOutcomeLabel("dispatched"))
      .toBe("실행 요청 전달");
    expect(assistantScheduleHistoryLabel("dispatched"))
      .toBe("실행 요청 전달");
  });

  it("merges cursor pages without duplicates and preserves page order", () => {
    const first = schedule("schedule:first", 1);
    const changed = schedule("schedule:first", 2);
    const second = schedule("schedule:second", 1);
    expect(mergeAssistantSchedulePage([first], [changed, second]))
      .toEqual([changed, second]);
  });

  it("keeps an exact selection or recovers to the first remaining schedule", () => {
    const first = schedule("schedule:first", 1);
    const second = schedule("schedule:second", 1);
    expect(reconcileAssistantScheduleSelection("schedule:second", [first, second]))
      .toBe("schedule:second");
    expect(reconcileAssistantScheduleSelection("schedule:missing", [first, second]))
      .toBe("schedule:first");
    expect(reconcileAssistantScheduleSelection("schedule:missing", []))
      .toBeUndefined();
  });
});

function schedule(
  scheduleId: string,
  version: number,
): PublicAssistantSchedule {
  return {
    schemaVersion: 1,
    scheduleId,
    version,
    displayName: scheduleId,
    projectId: "11111111-1111-4111-8111-111111111111",
    mode: "work",
    trigger: {
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    state: "active",
    misfirePolicy: "skip",
    overlapPolicy: "skip",
    compositionStatus: "captured",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

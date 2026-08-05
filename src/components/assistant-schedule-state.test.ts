import { describe, expect, it } from "vitest";

import type {
  PublicAssistantSchedule,
  PublicAssistantScheduleHistoryEntry,
} from "@/server/assistant-schedules/public";
import {
  assistantScheduleHistoryLabel,
  assistantScheduleHistoryPresentation,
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

  it("presents initial activation from entry provenance without page inference", () => {
    expect(assistantScheduleHistoryPresentation(history({
      scheduleVersion: 2,
      action: "activated",
      nextRunAt: "2026-08-06T00:00:00.000Z",
      activation: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: 1,
      },
    }), "ko-KR", "UTC")).toEqual({
      label: "처음 활성화",
      icon: "initial",
      details: [
        "활성화 1회차 · 버전 1 설정에서 시작",
        expect.stringMatching(/^결과 버전 2 · 다음 실행/u),
      ],
    });
  });

  it.each([
    ["manual", "직접 일시정지"],
    ["scope-blocked", "실행 범위 검증으로 일시정지"],
  ] as const)("presents resume with its exact %s pause boundary", (
    pauseCause,
    pauseLabel,
  ) => {
    const presentation = assistantScheduleHistoryPresentation(history({
      scheduleVersion: 8,
      action: "activated",
      nextRunAt: "2026-08-06T00:00:00.000Z",
      activation: {
        schemaVersion: 1,
        kind: "resume",
        activationOrdinal: 3,
        resumedFromVersion: 7,
        pauseVersion: 5,
        pausedAt: "2026-08-05T01:00:00.000Z",
        pauseCause,
      },
    }), "ko-KR", "UTC");
    expect(presentation.label).toBe("일정 재개");
    expect(presentation.icon).toBe("resume");
    expect(presentation.details[0]).toContain(`${pauseLabel} · 버전 5`);
    expect(presentation.details[1]).toBe(
      "활성화 3회차 · 버전 7 설정에서 재개 · 기존 실행 이력 유지",
    );
    expect(presentation.details[2]).toMatch(/^결과 버전 8 · 다음 실행/u);
  });

  it("presents archive restore without implying activation or exposing identifiers", () => {
    const presentation = assistantScheduleHistoryPresentation({
      schemaVersion: 3,
      scheduleId: "schedule:internal-identifier-must-not-render",
      scheduleVersion: 12,
      action: "restored",
      occurredAt: "2026-08-05T03:00:00.000Z",
    }, "ko-KR", "UTC");
    expect(presentation).toEqual({
      label: "보관에서 복원",
      icon: "restore",
      details: [
        "버전 12 · 일시정지 상태로 복원",
        "자동 실행 없음 · 실행하려면 별도 활성화",
      ],
    });
    expect(JSON.stringify(presentation)).not.toContain("internal-identifier");
  });

  it("presents activation after archive restore with exact public boundaries", () => {
    const presentation = assistantScheduleHistoryPresentation({
      schemaVersion: 3,
      scheduleId: "schedule:history",
      scheduleVersion: 14,
      action: "activated",
      occurredAt: "2026-08-05T05:00:00.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
      activation: {
        schemaVersion: 2,
        kind: "archive-restore",
        activationOrdinal: 4,
        activatedFromVersion: 13,
        archiveVersion: 11,
        archivedAt: "2026-08-05T01:00:00.000Z",
        restoreVersion: 12,
        restoredAt: "2026-08-05T03:00:00.000Z",
      },
    }, "ko-KR", "UTC");
    expect(presentation.label).toBe("보관 복원 후 활성화");
    expect(presentation.icon).toBe("restore");
    expect(presentation.details[0]).toMatch(/^보관 버전 11 ·/u);
    expect(presentation.details[1]).toMatch(/^복원 버전 12 ·/u);
    expect(presentation.details[2]).toBe(
      "활성화 4회차 · 버전 13 설정에서 활성화 · 기존 실행 이력 유지",
    );
    expect(presentation.details[3]).toMatch(/^결과 버전 14 · 다음 실행/u);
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

function history(
  input: Omit<Extract<
    PublicAssistantScheduleHistoryEntry,
    { action: "activated" }
  >, "schemaVersion" |
    "scheduleId" | "occurredAt">,
): PublicAssistantScheduleHistoryEntry {
  return {
    schemaVersion: 2,
    scheduleId: "schedule:history",
    occurredAt: "2026-08-05T02:00:00.000Z",
    ...input,
  } as PublicAssistantScheduleHistoryEntry;
}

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

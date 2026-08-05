import { describe, expect, it } from "vitest";

import type { PublicAssistantSchedule } from "@/server/assistant-schedules/public";
import {
  assistantScheduleSubmissionFields,
  createAssistantScheduleDraft,
  validateAssistantScheduleDraft,
} from "./assistant-schedule-editor";

describe("assistant schedule editor", () => {
  it("requires an exact Work thread and non-blank instruction for paused-first create", () => {
    const draft = createAssistantScheduleDraft({
      mode: "create",
      activeProjectId: "11111111-1111-4111-8111-111111111111",
      appTimeZone: "Asia/Seoul",
      now: new Date("2098-01-01T00:00:00.000Z"),
    });
    expect(validateAssistantScheduleDraft(draft, "create")).toMatchObject({
      threadId: expect.any(String),
      instruction: expect.any(String),
    });
  });

  it("falls back to the first eligible project when the active project is ineligible", () => {
    const draft = createAssistantScheduleDraft({
      mode: "create",
      firstProjectId: "33333333-3333-4333-8333-333333333333",
      appTimeZone: "Asia/Seoul",
      now: new Date("2098-01-01T00:00:00.000Z"),
    });
    expect(draft.projectId).toBe("33333333-3333-4333-8333-333333333333");
  });

  it("preserves instruction bytes exactly and excludes browser timestamps", () => {
    const draft = {
      ...createAssistantScheduleDraft({
        mode: "create",
        activeProjectId: "11111111-1111-4111-8111-111111111111",
        appTimeZone: "Asia/Seoul",
        now: new Date("2098-01-01T00:00:00.000Z"),
      }),
      threadId: "22222222-2222-4222-8222-222222222222",
      instruction: "  원문을 유지해 주세요.\n",
      displayName: " 리서치 예약 ",
      onceAt: "2099-01-01T09:00",
    };
    const input = assistantScheduleSubmissionFields(
      draft,
      "create",
      { operationId: "operation-test" },
    );
    expect(input).toMatchObject({
      operationId: "operation-test",
      displayName: "리서치 예약",
      threadId: draft.threadId,
      instruction: "  원문을 유지해 주세요.\n",
      specialistRoles: ["researcher"],
    });
    expect(input).not.toHaveProperty("requestedAt");
  });

  it("blocks a past one-off schedule before creating a dead paused record", () => {
    const draft = {
      ...createAssistantScheduleDraft({
        mode: "create",
        activeProjectId: "11111111-1111-4111-8111-111111111111",
      }),
      threadId: "22222222-2222-4222-8222-222222222222",
      instruction: "미래 업무",
      onceAt: "2020-01-01T00:00",
    };
    expect(validateAssistantScheduleDraft(draft, "create").onceAt)
      .toContain("미래");
  });

  it("keeps edit composition and instruction when no replacement is entered", () => {
    const schedule = fixture();
    const draft = createAssistantScheduleDraft({ mode: "edit", schedule });
    const input = assistantScheduleSubmissionFields(
      draft,
      "edit",
      { operationId: "operation-edit" },
      schedule.version,
    );
    expect(input).toMatchObject({
      operationId: "operation-edit",
      expectedVersion: 3,
      displayName: "매일 리서치",
    });
    expect(input).not.toHaveProperty("instruction");
    expect(input).not.toHaveProperty("specialistRoles");
    expect(input).not.toHaveProperty("projectId");
    expect(input).not.toHaveProperty("threadId");
  });
});

function fixture(): PublicAssistantSchedule {
  return {
    schemaVersion: 1,
    scheduleId: "schedule:research",
    version: 3,
    displayName: "매일 리서치",
    projectId: "11111111-1111-4111-8111-111111111111",
    threadId: "22222222-2222-4222-8222-222222222222",
    mode: "work",
    trigger: {
      kind: "daily",
      localTime: "09:00",
      timeZone: "Asia/Seoul",
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    },
    state: "paused",
    misfirePolicy: "skip",
    overlapPolicy: "skip",
    compositionStatus: "captured",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

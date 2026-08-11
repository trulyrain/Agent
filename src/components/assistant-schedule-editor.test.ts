import { describe, expect, it } from "vitest";

import type { PublicAssistantScheduleDetail } from "@/server/assistant-schedules/public";
import {
  assistantScheduleDraftFingerprint,
  assistantScheduleDraftTrigger,
  assistantSchedulePreviewFields,
  assistantScheduleTriggerFingerprint,
  assistantScheduleSubmissionFields,
  createAssistantScheduleDraft,
  isAssistantSchedulePreviewCurrent,
  parseAssistantSchedulePreviewResponse,
  validateAssistantScheduleDraft,
  validateAssistantScheduleTriggerDraft,
  type AssistantScheduleDraft,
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

  it("does not use the browser clock as the authority for one-off saves", () => {
    const draft = {
      ...createAssistantScheduleDraft({
        mode: "create",
        activeProjectId: "11111111-1111-4111-8111-111111111111",
      }),
      threadId: "22222222-2222-4222-8222-222222222222",
      instruction: "미래 업무",
      onceAt: "2020-01-01T00:00",
    };
    expect(validateAssistantScheduleDraft(draft, "create")).not
      .toHaveProperty("onceAt");
  });

  it("keeps edit composition and instruction when no replacement is entered", () => {
    const schedule = fixture();
    const draft = createAssistantScheduleDraft({ mode: "edit", schedule });
    expect(draft.specialistRoles).toEqual(["researcher", "coder"]);
    expect(draft.rebindComposition).toBe(false);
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
    expect(input).not.toHaveProperty("bindingUpdate");
  });

  it("refreshes the frozen composition only after explicit opt-in and canonicalizes roles", () => {
    const schedule = fixture();
    const initialDraft = createAssistantScheduleDraft({ mode: "edit", schedule });
    const refreshDraft: AssistantScheduleDraft = {
      ...initialDraft,
      rebindComposition: true,
      specialistRoles: [
        "analyst",
        "architect",
        "usage-monitor",
        "deployer",
        "researcher",
        "tester",
        "coder",
      ],
    };

    expect(assistantScheduleDraftFingerprint(initialDraft)).not.toBe(
      assistantScheduleDraftFingerprint(refreshDraft),
    );
    expect(validateAssistantScheduleDraft(refreshDraft, "edit")).toEqual({});
    expect(assistantScheduleSubmissionFields(
      refreshDraft,
      "edit",
      { operationId: "operation-rebind" },
      schedule.version,
    )).toMatchObject({
      expectedVersion: schedule.version,
      bindingUpdate: {
        mode: "refresh",
        specialistRoles: [
          "researcher",
          "coder",
          "tester",
          "architect",
          "usage-monitor",
          "deployer",
          "analyst",
        ],
      },
    });
  });

  it("requires a specialist role for explicit rebind and falls back safely without a summary", () => {
    const legacySchedule = {
      ...fixture(),
      compositionSummaryStatus: "legacy" as const,
    };
    const draft = createAssistantScheduleDraft({
      mode: "edit",
      schedule: legacySchedule,
    });
    expect(draft.specialistRoles).toEqual(["researcher"]);
    expect(validateAssistantScheduleDraft({
      ...draft,
      rebindComposition: true,
      specialistRoles: [],
    }, "edit")).toMatchObject({
      specialistRoles: "전문 Agent 역할을 하나 이상 선택하세요.",
    });
  });

  it("validates and serializes only the trigger for save-before preview", () => {
    const draft = {
      ...createAssistantScheduleDraft({
        mode: "create" as const,
        now: new Date("2098-01-01T00:00:00.000Z"),
      }),
      displayName: "preview must not include this",
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "22222222-2222-4222-8222-222222222222",
      instruction: "preview must not include this either",
      triggerKind: "weekly" as const,
      localTime: "09:30",
      timeZone: " Asia/Seoul ",
      daysOfWeek: [5, 1, 3],
    };

    expect(validateAssistantScheduleTriggerDraft(draft)).toEqual({});
    expect(assistantScheduleDraftTrigger(draft)).toEqual({
      kind: "weekly",
      localTime: "09:30",
      timeZone: "Asia/Seoul",
      daysOfWeek: [1, 3, 5],
      dstGapPolicy: "skip",
      dstOverlapPolicy: "earlier",
    });
    expect(assistantSchedulePreviewFields(draft)).toEqual({
      trigger: assistantScheduleDraftTrigger(draft),
    });
    expect(Object.keys(assistantSchedulePreviewFields(draft))).toEqual([
      "trigger",
    ]);
    expect(JSON.parse(assistantScheduleTriggerFingerprint(draft))).toEqual({
      kind: "weekly",
      localTime: "09:30",
      timeZone: "Asia/Seoul",
      daysOfWeek: [1, 3, 5],
    });
  });

  it("rejects stale and out-of-order preview responses by generation and trigger fingerprint", () => {
    const current = { generation: 4, triggerFingerprint: "weekly:current" };
    expect(isAssistantSchedulePreviewCurrent(current, current)).toBe(true);
    expect(isAssistantSchedulePreviewCurrent(
      { generation: 3, triggerFingerprint: "weekly:current" },
      current,
    )).toBe(false);
    expect(isAssistantSchedulePreviewCurrent(
      { generation: 4, triggerFingerprint: "weekly:stale" },
      current,
    )).toBe(false);
  });

  it("allows past one-off preview validation to reach the Host", () => {
    const draft = {
      ...createAssistantScheduleDraft({
        mode: "create" as const,
        now: new Date("2098-01-01T00:00:00.000Z"),
      }),
      onceAt: "2097-12-31T23:59",
    };
    expect(validateAssistantScheduleTriggerDraft(draft)).toEqual({});
  });

  it("strictly parses only canonical Host preview responses", () => {
    expect(parseAssistantSchedulePreviewResponse({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T03:04:05.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
    })).toEqual({
      schemaVersion: 1,
      evaluatedAt: "2026-08-05T03:04:05.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
    });
    for (const body of [
      null,
      [],
      { schemaVersion: 2, evaluatedAt: "2026-08-05T03:04:05.000Z" },
      { schemaVersion: 1, evaluatedAt: "August 5, 2026" },
      {
        schemaVersion: 1,
        evaluatedAt: "2026-08-05T03:04:05.000Z",
        internalPath: "C:\\private",
      },
      {
        schemaVersion: 1,
        evaluatedAt: "2026-08-05T03:04:05.000Z",
        nextRunAt: null,
      },
      {
        schemaVersion: 1,
        evaluatedAt: "2026-08-05T03:04:05.000Z",
        nextRunAt: "2026-08-05T03:04:05.000Z",
      },
    ]) {
      expect(() => parseAssistantSchedulePreviewResponse(body)).toThrow(
        /올바르지 않은 미리보기 응답/u,
      );
    }
  });
});

function fixture(): PublicAssistantScheduleDetail {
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
    compositionSummaryStatus: "available",
    compositionSummary: {
      schemaVersion: 1,
      capturedAt: "2026-08-01T00:00:00.000Z",
      routingPolicy: "balanced",
      assignments: [
        {
          role: "main",
          agentDisplayName: "Ari",
          agentDefinitionRevision: 4,
          ownerKind: "provider",
          ownerDisplayName: "Codex",
          ownerRevision: 3,
          modelDisplayName: "GPT-5.6 Terra",
          modelProfileRevision: 7,
          reasoningEffort: "medium",
        },
        {
          role: "coder",
          agentDisplayName: "Code Agent",
          agentDefinitionRevision: 2,
          ownerKind: "runtime",
          ownerDisplayName: "Codex CLI",
          ownerRevision: 5,
          modelDisplayName: "GPT-5.6 Sol",
          modelProfileRevision: 8,
          reasoningEffort: "high",
        },
        {
          role: "researcher",
          agentDisplayName: "Research Agent",
          agentDefinitionRevision: 2,
          ownerKind: "provider",
          ownerDisplayName: "Local LLM",
          ownerRevision: 6,
          modelDisplayName: "Research Model",
          modelProfileRevision: 9,
          reasoningEffort: "medium",
        },
        {
          role: "verifier",
          agentDisplayName: "Verifier",
          agentDefinitionRevision: 3,
          ownerKind: "provider",
          ownerDisplayName: "Codex",
          ownerRevision: 3,
          modelDisplayName: "GPT-5.6 Terra",
          modelProfileRevision: 7,
          reasoningEffort: "high",
        },
      ],
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

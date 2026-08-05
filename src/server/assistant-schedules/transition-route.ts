import { assistantScheduleGetParamsSchema } from "@/agent-host/schedules/assistant-schedule-protocol";
import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assertNoAssistantScheduleQuery,
  assistantScheduleApiError,
  parseAssistantScheduleControlJson,
} from "@/server/assistant-schedules/http";
import {
  assistantScheduleIdempotencyKey,
  assistantScheduleTransitionWebSchema,
  captureAssistantScheduleScopeCommitment,
} from "@/server/assistant-schedules/mutations";
import { publicAssistantSchedule } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

type AssistantScheduleTransitionAction = "activate" | "pause" | "archive";

export async function assistantScheduleTransitionRoute(
  request: Request,
  context: { params: Promise<{ scheduleId: string }> },
  action: AssistantScheduleTransitionAction,
) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoAssistantScheduleQuery(request);
    await ariRuntime.initialize();
    const [{ scheduleId }, input] = await Promise.all([
      context.params.then((params) =>
        assistantScheduleGetParamsSchema.parse(params)),
      parseAssistantScheduleControlJson(request).then((body) =>
        assistantScheduleTransitionWebSchema.parse(body)),
    ]);
    const client = requireAgentHostClient();
    const idempotencyKey = assistantScheduleIdempotencyKey(
      action,
      input.operationId,
    );
    if (action === "activate") {
      const replay = await client.replayAssistantScheduleMutation({
        action: "activated",
        idempotencyKey,
        scheduleId,
        expectedVersion: input.expectedVersion,
      });
      if (replay.found) {
        const current = await client.getAssistantSchedule(scheduleId);
        return scheduleTransitionResponse(
          current.schedule ?? replay.schedule,
          true,
        );
      }
    }
    const existing = action === "activate"
      ? (await client.getAssistantSchedule(scheduleId)).schedule
      : undefined;
    if (action === "activate" && !existing) {
      throw new StoreConflictError("예약 업무를 찾을 수 없습니다.");
    }
    const scopeCommitment = action === "activate"
      ? await captureActivationScope(existing!)
      : undefined;
    const params = {
      idempotencyKey,
      scheduleId,
      expectedVersion: input.expectedVersion,
      ...(scopeCommitment ? { scopeCommitment } : {}),
    };
    const result = action === "activate"
      ? await client.activateAssistantSchedule(params)
      : action === "pause"
        ? await client.pauseAssistantSchedule(params)
        : await client.archiveAssistantSchedule(params);
    const current = await client.getAssistantSchedule(scheduleId);
    const schedule = current.schedule ?? result.schedule;
    return scheduleTransitionResponse(schedule, result.replayed);
  } catch (error) {
    return assistantScheduleApiError(error);
  }
}

function scheduleTransitionResponse(
  schedule: Parameters<typeof publicAssistantSchedule>[0],
  replayed: boolean,
) {
  return NextResponse.json({
    schedule: publicAssistantSchedule(schedule),
    replayed,
  }, {
    headers: { "cache-control": "no-store" },
  });
}

async function captureActivationScope(schedule: {
  projectId: string;
  threadId?: string;
}) {
  if (!schedule.threadId) {
    throw new StoreConflictError(
      "Work 대화가 고정되지 않은 기존 예약 업무는 활성화할 수 없습니다.",
    );
  }
  return captureAssistantScheduleScopeCommitment({
    projectId: schedule.projectId,
    threadId: schedule.threadId,
  });
}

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
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";

type AssistantScheduleTransitionAction =
  | "activate"
  | "pause"
  | "archive"
  | "restore";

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
    if (action === "activate" || action === "restore") {
      const replay = await client.replayAssistantScheduleMutation({
        action: action === "activate" ? "activated" : "restored",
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
    const existing = action === "activate" || action === "restore"
      ? (await client.getAssistantSchedule(scheduleId)).schedule
      : undefined;
    if ((action === "activate" || action === "restore") && !existing) {
      throw new StoreConflictError("예약 업무를 찾을 수 없습니다.");
    }
    if (
      action === "restore" &&
      (existing!.version !== input.expectedVersion ||
        existing!.state !== "archived")
    ) {
      const racedReplay = await client.replayAssistantScheduleMutation({
        action: "restored",
        idempotencyKey,
        scheduleId,
        expectedVersion: input.expectedVersion,
      });
      if (racedReplay.found) {
        const current = await client.getAssistantSchedule(scheduleId);
        return scheduleTransitionResponse(
          current.schedule ?? racedReplay.schedule,
          true,
        );
      }
      throw new StoreConflictError(
        "예약 업무가 변경되었거나 보관 상태가 아닙니다. 최신 상태를 다시 확인하세요.",
      );
    }
    const scopeCommitment = action === "activate" || action === "restore"
      ? await captureRunnableScope(existing!, action)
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
        : action === "archive"
          ? await client.archiveAssistantSchedule(params)
          : await client.restoreAssistantSchedule({
              idempotencyKey,
              scheduleId,
              expectedVersion: input.expectedVersion,
              scopeCommitment: scopeCommitment!,
            });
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

async function captureRunnableScope(schedule: {
  projectId: string;
  threadId?: string;
}, action: "activate" | "restore") {
  if (!schedule.threadId) {
    throw new StoreConflictError(
      action === "activate"
        ? "Work 대화가 고정되지 않은 기존 예약 업무는 활성화할 수 없습니다."
        : "Work 대화가 고정되지 않은 기존 예약 업무는 복원할 수 없습니다.",
    );
  }
  try {
    return await captureAssistantScheduleScopeCommitment({
      projectId: schedule.projectId,
      threadId: schedule.threadId,
    });
  } catch (error) {
    if (error instanceof StoreNotFoundError) {
      throw new StoreConflictError(
        "예약 업무에 연결된 Project 또는 Work 대화를 사용할 수 없습니다.",
      );
    }
    throw error;
  }
}

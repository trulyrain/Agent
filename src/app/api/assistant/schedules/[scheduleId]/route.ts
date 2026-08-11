import { assistantScheduleGetParamsSchema } from "@/agent-host/schedules/assistant-schedule-protocol";
import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assertNoAssistantScheduleQuery,
  assistantScheduleApiError,
  parseAssistantScheduleMutationJson,
} from "@/server/assistant-schedules/http";
import {
  assistantScheduleIdempotencyKey,
  assistantScheduleUpdateIntentHash,
  assistantScheduleUpdateWebSchema,
  captureAssistantScheduleCompositionAndScope,
  captureAssistantScheduleScopeCommitment,
  encodeAssistantScheduleInstruction,
  sha256Bytes,
  type AssistantScheduleSpecialistRole,
} from "@/server/assistant-schedules/mutations";
import {
  publicAssistantSchedule,
  publicAssistantScheduleDetail,
} from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ scheduleId: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoAssistantScheduleQuery(request);
    await ariRuntime.initialize();
    const input = assistantScheduleGetParamsSchema.parse(await context.params);
    const result = await requireAgentHostClient()
      .getAssistantSchedule(input.scheduleId);
    if (!result.schedule) return notFound();
    return NextResponse.json({
      schedule: publicAssistantScheduleDetail(result.schedule),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantScheduleApiError(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  let instructionBytes: Uint8Array | undefined;
  try {
    assertLoopbackSameOrigin(request);
    assertNoAssistantScheduleQuery(request);
    await ariRuntime.initialize();
    const [{ scheduleId }, input] = await Promise.all([
      context.params.then((params) =>
        assistantScheduleGetParamsSchema.parse(params)),
      parseAssistantScheduleMutationJson(request).then((body) =>
        assistantScheduleUpdateWebSchema.parse(body)),
    ]);
    const client = requireAgentHostClient();
    const instructionSha256 = input.instruction === undefined
      ? undefined
      : sha256Bytes(
          instructionBytes = encodeAssistantScheduleInstruction(
            input.instruction,
          ),
        );
    const idempotencyKey = assistantScheduleIdempotencyKey(
      "update",
      input.operationId,
    );
    const operationIntentHash = assistantScheduleUpdateIntentHash(
      scheduleId,
      {
        operationId: input.operationId,
        expectedVersion: input.expectedVersion,
        ...(input.displayName === undefined
          ? {}
          : { displayName: input.displayName }),
        ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
        ...(input.misfirePolicy === undefined
          ? {}
          : { misfirePolicy: input.misfirePolicy }),
        bindingUpdate: input.bindingUpdate,
      },
      instructionSha256,
    );
    const replayParams = {
      action: "updated",
      idempotencyKey,
      scheduleId,
      expectedVersion: input.expectedVersion,
      operationIntentHash,
    } as const;
    const replay = await client.replayAssistantScheduleMutation(replayParams);
    if (replay.found) {
      const current = await client.getAssistantSchedule(scheduleId);
      return scheduleMutationResponse(current.schedule ?? replay.schedule, true);
    }
    const existing = await client.getAssistantSchedule(scheduleId);
    if (!existing.schedule) return notFound();
    if (
      existing.schedule.version !== input.expectedVersion ||
      existing.schedule.state !== "paused"
    ) {
      const racedReplay = await client.replayAssistantScheduleMutation(
        replayParams,
      );
      if (racedReplay.found) {
        const current = await client.getAssistantSchedule(scheduleId);
        return scheduleMutationResponse(
          current.schedule ?? racedReplay.schedule,
          true,
        );
      }
      throw new StoreConflictError(
        "예약 업무가 변경되었거나 일시정지 상태가 아닙니다. 최신 상태를 다시 확인하세요.",
      );
    }

    const refreshed = input.bindingUpdate.mode === "refresh"
      ? await captureRefreshedBinding({
          operationId: input.operationId,
          schedule: existing.schedule,
          specialistRoles: input.bindingUpdate.specialistRoles,
        })
      : undefined;
    const scopeCommitment = refreshed?.scopeCommitment ??
      await captureExistingScope(existing.schedule);
    const staged = instructionBytes
      ? await client.stageAssistantScheduleRequest(instructionBytes)
      : undefined;
    const result = await client.updateAssistantSchedule({
      idempotencyKey,
      operationIntentHash,
      scheduleId,
      expectedVersion: input.expectedVersion,
      displayName: input.displayName ?? existing.schedule.displayName,
      ...(staged ? { request: staged.request } : {}),
      ...(staged ? { requestStageId: staged.stageId } : {}),
      ...(refreshed ? { composition: refreshed.composition } : {}),
      scopeCommitment,
      trigger: input.trigger ?? existing.schedule.trigger,
      misfirePolicy:
        input.misfirePolicy ?? existing.schedule.misfirePolicy,
    });
    const current = await client.getAssistantSchedule(scheduleId);
    return scheduleMutationResponse(
      current.schedule ?? result.schedule,
      result.replayed,
    );
  } catch (error) {
    return assistantScheduleApiError(error);
  } finally {
    instructionBytes?.fill(0);
  }
}

function scheduleMutationResponse(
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

async function captureRefreshedBinding(input: {
  operationId: string;
  schedule: {
    projectId: string;
    threadId?: string;
  };
  specialistRoles: AssistantScheduleSpecialistRole[];
}) {
  if (!input.schedule.threadId) {
    throw new StoreConflictError(
      "Work 대화가 고정되지 않은 기존 예약 업무는 Agent 구성을 새로 고칠 수 없습니다.",
    );
  }
  return captureAssistantScheduleCompositionAndScope({
    operationId: input.operationId,
    projectId: input.schedule.projectId,
    threadId: input.schedule.threadId,
    specialistRoles: input.specialistRoles,
  });
}

async function captureExistingScope(schedule: {
  projectId: string;
  threadId?: string;
}) {
  if (!schedule.threadId) {
    throw new StoreConflictError(
      "Work 대화가 고정되지 않은 기존 예약 업무는 수정할 수 없습니다.",
    );
  }
  return captureAssistantScheduleScopeCommitment({
    projectId: schedule.projectId,
    threadId: schedule.threadId,
  });
}

function notFound() {
  return NextResponse.json(
    { error: "예약 업무를 찾을 수 없습니다." },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}

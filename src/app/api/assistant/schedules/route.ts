import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantScheduleStateSchema,
  decodeAssistantScheduleListWebCursor,
  encodeAssistantScheduleListWebCursor,
  type AssistantScheduleState,
} from "@/server/assistant-schedules/cursor";
import {
  assertNoAssistantScheduleQuery,
  assistantScheduleApiError,
  parseAssistantScheduleMutationJson,
} from "@/server/assistant-schedules/http";
import {
  assistantScheduleCreateIntentHash,
  assistantScheduleCreateWebSchema,
  assistantScheduleId,
  assistantScheduleIdempotencyKey,
  captureAssistantScheduleCompositionAndScope,
  encodeAssistantScheduleInstruction,
  sha256Bytes,
} from "@/server/assistant-schedules/mutations";
import { publicAssistantSchedule } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_STATES: AssistantScheduleState[] = [
  "paused",
  "active",
  "completed",
];
const STATE_ORDER: AssistantScheduleState[] = [
  "paused",
  "active",
  "completed",
  "archived",
];
const querySchema = z.object({
  projectId: z.string().uuid().optional(),
  states: z.array(assistantScheduleStateSchema).min(1).max(4),
  limit: z.number().int().min(1).max(50).default(25),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const url = new URL(request.url);
    assertQueryKeys(url.searchParams, new Set([
      "projectId",
      "state",
      "limit",
      "cursor",
    ]));
    const states = canonicalStates(url.searchParams.getAll("state"));
    const query = querySchema.parse({
      projectId: single(url.searchParams, "projectId"),
      states,
      limit: url.searchParams.has("limit")
        ? Number(single(url.searchParams, "limit"))
        : undefined,
      cursor: single(url.searchParams, "cursor"),
    });
    const filter = { projectId: query.projectId, states: query.states };
    const result = await requireAgentHostClient().listAssistantSchedules({
      ...filter,
      limit: query.limit,
      ...(query.cursor
        ? {
            cursor: decodeAssistantScheduleListWebCursor(
              query.cursor,
              filter,
            ),
          }
        : {}),
    });
    return NextResponse.json({
      schedules: result.schedules.map(publicAssistantSchedule),
      ...(result.nextCursor
        ? {
            nextCursor: encodeAssistantScheduleListWebCursor(
              result.nextCursor,
              filter,
            ),
          }
        : {}),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantScheduleApiError(error);
  }
}

export async function POST(request: Request) {
  let instructionBytes: Uint8Array | undefined;
  try {
    assertLoopbackSameOrigin(request);
    assertNoAssistantScheduleQuery(request);
    await ariRuntime.initialize();
    const input = assistantScheduleCreateWebSchema.parse(
      await parseAssistantScheduleMutationJson(request),
    );
    instructionBytes = encodeAssistantScheduleInstruction(input.instruction);
    const instructionSha256 = sha256Bytes(instructionBytes);
    const client = requireAgentHostClient();
    const scheduleId = assistantScheduleId(input.operationId);
    const idempotencyKey = assistantScheduleIdempotencyKey(
      "create",
      input.operationId,
    );
    const operationIntentHash = assistantScheduleCreateIntentHash(
      {
        operationId: input.operationId,
        displayName: input.displayName,
        projectId: input.projectId,
        threadId: input.threadId,
        trigger: input.trigger,
        misfirePolicy: input.misfirePolicy,
        specialistRoles: input.specialistRoles,
      },
      instructionSha256,
    );
    const replayParams = {
      action: "created",
      idempotencyKey,
      scheduleId,
      operationIntentHash,
    } as const;
    const replay = await client.replayAssistantScheduleMutation(replayParams);
    if (replay.found) {
      const current = await client.getAssistantSchedule(scheduleId);
      return scheduleMutationResponse(current.schedule ?? replay.schedule, true);
    }
    if ((await client.getAssistantSchedule(scheduleId)).schedule) {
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
        "같은 예약 업무 ID가 이미 존재하지만 완료된 생성 요청과 일치하지 않습니다.",
      );
    }
    const binding = await captureAssistantScheduleCompositionAndScope({
      operationId: input.operationId,
      projectId: input.projectId,
      threadId: input.threadId,
      specialistRoles: input.specialistRoles,
    });
    const staged = await client.stageAssistantScheduleRequest(instructionBytes);
    const result = await client.createAssistantSchedule({
      idempotencyKey,
      operationIntentHash,
      scheduleId,
      displayName: input.displayName,
      projectId: input.projectId,
      threadId: input.threadId,
      request: staged.request,
      requestStageId: staged.stageId,
      composition: binding.composition,
      scopeCommitment: binding.scopeCommitment,
      trigger: input.trigger,
      misfirePolicy: input.misfirePolicy,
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

function canonicalStates(values: string[]): AssistantScheduleState[] {
  if (values.length === 0) return [...DEFAULT_STATES];
  const parsed = values.map((value) => assistantScheduleStateSchema.parse(value));
  if (new Set(parsed).size !== parsed.length) {
    throw queryError("예약 업무 상태 필터는 중복될 수 없습니다.", "state");
  }
  return STATE_ORDER.filter((state) => parsed.includes(state));
}

function single(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  if (values.length > 1) {
    throw queryError(`'${key}' 조회 조건은 한 번만 지정할 수 있습니다.`, key);
  }
  return values.length === 0 ? undefined : values[0];
}

function assertQueryKeys(params: URLSearchParams, allowed: Set<string>) {
  for (const key of params.keys()) {
    if (!allowed.has(key)) {
      throw queryError(`지원하지 않는 조회 조건 '${key}'입니다.`, key);
    }
  }
}

function queryError(message: string, key: string) {
  return new z.ZodError([{ code: "custom", path: [key], message }]);
}

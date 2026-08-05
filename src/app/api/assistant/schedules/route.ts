import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantScheduleStateSchema,
  decodeAssistantScheduleListWebCursor,
  encodeAssistantScheduleListWebCursor,
  type AssistantScheduleState,
} from "@/server/assistant-schedules/cursor";
import { assistantScheduleApiError } from "@/server/assistant-schedules/http";
import { publicAssistantSchedule } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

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

import {
  assistantScheduleGetParamsSchema,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  decodeAssistantScheduleHistoryWebCursor,
  encodeAssistantScheduleHistoryWebCursor,
} from "@/server/assistant-schedules/cursor";
import { assistantScheduleApiError } from "@/server/assistant-schedules/http";
import { publicAssistantScheduleHistoryEntry } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ scheduleId: string }> };
const querySchema = z.object({
  limit: z.number().int().min(1).max(50).default(25),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();

export async function GET(request: Request, context: RouteContext) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { scheduleId } = assistantScheduleGetParamsSchema.parse(
      await context.params,
    );
    const url = new URL(request.url);
    assertQuery(url.searchParams);
    const query = querySchema.parse({
      limit: url.searchParams.has("limit")
        ? Number(single(url.searchParams, "limit"))
        : undefined,
      cursor: single(url.searchParams, "cursor"),
    });
    const client = requireAgentHostClient();
    const current = await client.getAssistantSchedule(scheduleId);
    if (!current.schedule) return notFound();
    const result = await client.listAssistantScheduleHistory({
      scheduleId,
      limit: query.limit,
      ...(query.cursor
        ? {
            cursor: decodeAssistantScheduleHistoryWebCursor(
              query.cursor,
              scheduleId,
            ),
          }
        : {}),
    });
    return NextResponse.json({
      entries: result.entries.map(publicAssistantScheduleHistoryEntry),
      ...(result.nextCursor
        ? {
            nextCursor: encodeAssistantScheduleHistoryWebCursor(
              result.nextCursor,
              scheduleId,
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

function single(params: URLSearchParams, key: string) {
  const values = params.getAll(key);
  if (values.length > 1) {
    throw queryError(`'${key}' 조회 조건은 한 번만 지정할 수 있습니다.`, key);
  }
  return values.length === 0 ? undefined : values[0];
}

function assertQuery(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (key !== "limit" && key !== "cursor") {
      throw queryError(`지원하지 않는 조회 조건 '${key}'입니다.`, key);
    }
  }
}

function queryError(message: string, key: string) {
  return new z.ZodError([{ code: "custom", path: [key], message }]);
}

function notFound() {
  return NextResponse.json(
    { error: "예약 업무를 찾을 수 없습니다." },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}

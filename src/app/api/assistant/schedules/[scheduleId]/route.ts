import { assistantScheduleGetParamsSchema } from "@/agent-host/schedules/assistant-schedule-protocol";
import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { assistantScheduleApiError } from "@/server/assistant-schedules/http";
import { publicAssistantSchedule } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ scheduleId: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = assistantScheduleGetParamsSchema.parse(await context.params);
    const result = await requireAgentHostClient()
      .getAssistantSchedule(input.scheduleId);
    if (!result.schedule) return notFound();
    return NextResponse.json({
      schedule: publicAssistantSchedule(result.schedule),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantScheduleApiError(error);
  }
}

function notFound() {
  return NextResponse.json(
    { error: "예약 업무를 찾을 수 없습니다." },
    { status: 404, headers: { "cache-control": "no-store" } },
  );
}

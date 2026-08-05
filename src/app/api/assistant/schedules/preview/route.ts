import { NextResponse } from "next/server";
import { z } from "zod";

import { assistantScheduleTriggerSchema } from "@/agent-host/schedules/assistant-schedule-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assertNoAssistantScheduleQuery,
  assistantSchedulePreviewApiError,
  parseAssistantSchedulePreviewJson,
} from "@/server/assistant-schedules/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const previewBodySchema = z.object({
  trigger: assistantScheduleTriggerSchema,
}).strict();

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoAssistantScheduleQuery(request);
    const input = previewBodySchema.parse(
      await parseAssistantSchedulePreviewJson(request),
    );
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().previewAssistantSchedule({
      trigger: input.trigger,
    });
    return NextResponse.json({
      schemaVersion: result.schemaVersion,
      evaluatedAt: result.evaluatedAt,
      ...(result.nextRunAt ? { nextRunAt: result.nextRunAt } : {}),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantSchedulePreviewApiError(error);
  }
}

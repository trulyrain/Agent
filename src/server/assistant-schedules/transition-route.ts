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
} from "@/server/assistant-schedules/mutations";
import { publicAssistantSchedule } from "@/server/assistant-schedules/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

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
    const params = {
      idempotencyKey: assistantScheduleIdempotencyKey(
        action,
        input.operationId,
      ),
      scheduleId,
      expectedVersion: input.expectedVersion,
    };
    const result = action === "activate"
      ? await client.activateAssistantSchedule(params)
      : action === "pause"
        ? await client.pauseAssistantSchedule(params)
        : await client.archiveAssistantSchedule(params);
    const current = await client.getAssistantSchedule(scheduleId);
    const schedule = current.schedule ?? result.schedule;
    return NextResponse.json({
      schedule: publicAssistantSchedule(schedule),
      replayed: result.replayed,
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantScheduleApiError(error);
  }
}

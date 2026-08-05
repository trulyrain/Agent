import { NextResponse } from "next/server";
import { z } from "zod";

import { assistantNotificationQuietHoursSchema } from "@/agent-host/schedules/assistant-notification-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantNotificationApiError,
  parseAssistantNotificationJson,
} from "@/server/assistant-notifications/http";
import { publicAssistantNotificationPolicy } from "@/server/assistant-notifications/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
  operationId: z.string().uuid().toLowerCase(),
  requestedAt: z.string().datetime(),
  expectedVersion: z.number().int().nonnegative().safe(),
  channels: z.object({
    browser: z.boolean(),
  }).strict(),
  quietHours: assistantNotificationQuietHoursSchema,
}).strict();

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const result = await requireAgentHostClient()
      .getAssistantNotificationPolicy();
    return NextResponse.json({
      policy: publicAssistantNotificationPolicy(result.policy),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

export async function PATCH(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = updateSchema.parse(
      await parseAssistantNotificationJson(request),
    );
    const result = await requireAgentHostClient()
      .updateAssistantNotificationPolicy({
        idempotencyKey:
          `assistant-notification-policy:web:${input.operationId}`,
        expectedVersion: input.expectedVersion,
        channels: { browser: input.channels.browser, desktop: false },
        quietHours: input.quietHours,
        timestamp: input.requestedAt,
      });
    const current = await requireAgentHostClient()
      .getAssistantNotificationPolicy();
    return NextResponse.json({
      policy: publicAssistantNotificationPolicy(current.policy),
      replayed: result.replayed,
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

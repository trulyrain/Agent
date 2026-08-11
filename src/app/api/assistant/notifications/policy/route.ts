import { NextResponse } from "next/server";
import { z } from "zod";

import { assistantNotificationQuietHoursSchema } from "@/agent-host/schedules/assistant-notification-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantNotificationApiError,
  parseAssistantNotificationJson,
} from "@/server/assistant-notifications/http";
import { publicAssistantNotificationPolicy } from "@/server/assistant-notifications/public";
import { resolveAssistantDesktopNotificationCapability } from "@/server/assistant-notifications/desktop-consumer-status";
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
    desktop: z.boolean(),
  }).strict(),
  quietHours: assistantNotificationQuietHoursSchema,
}).strict();

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const result = await requireAgentHostClient()
      .getAssistantNotificationPolicy();
    const desktopCapability =
      await resolveAssistantDesktopNotificationCapability();
    return NextResponse.json({
      policy: publicAssistantNotificationPolicy(result.policy, desktopCapability),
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
    const desktopCapability =
      await resolveAssistantDesktopNotificationCapability();
    if (input.channels.desktop && desktopCapability !== "user-session") {
      return NextResponse.json(
        { error: "데스크톱 알림 소비자가 실행 중일 때만 이 채널을 켤 수 있습니다." },
        { status: 409, headers: { "cache-control": "no-store" } },
      );
    }
    const result = await requireAgentHostClient()
      .updateAssistantNotificationPolicy({
        idempotencyKey:
          `assistant-notification-policy:web:${input.operationId}`,
        expectedVersion: input.expectedVersion,
        channels: input.channels,
        quietHours: input.quietHours,
        timestamp: input.requestedAt,
      });
    const current = await requireAgentHostClient()
      .getAssistantNotificationPolicy();
    return NextResponse.json({
      policy: publicAssistantNotificationPolicy(current.policy, desktopCapability),
      replayed: result.replayed,
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

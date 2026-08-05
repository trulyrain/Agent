import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantNotificationApiError,
  parseAssistantNotificationJson,
} from "@/server/assistant-notifications/http";
import { publicAssistantNotification } from "@/server/assistant-notifications/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const transitionSchema = z.object({
  action: z.enum(["read", "archive"]),
  operationId: z.string().uuid().toLowerCase(),
  requestedAt: z.string().datetime(),
  expectedVersion: z.number().int().positive().safe(),
}).strict();

type RouteContext = { params: Promise<{ notificationId: string }> };

export async function GET(request: Request, context: RouteContext) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { notificationId } = await context.params;
    const result = await requireAgentHostClient()
      .getAssistantNotification(notificationId);
    if (!result.notification) {
      return notFound();
    }
    return NextResponse.json({
      notification: publicAssistantNotification(result.notification),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const [{ notificationId }, input] = await Promise.all([
      context.params,
      parseAssistantNotificationJson(request)
        .then((body) => transitionSchema.parse(body)),
    ]);
    const params = {
      idempotencyKey:
        `assistant-notification-${input.action}:web:${input.operationId}`,
      notificationId,
      expectedVersion: input.expectedVersion,
      timestamp: input.requestedAt,
    };
    const client = requireAgentHostClient();
    const result = input.action === "read"
      ? await client.markAssistantNotificationRead(params)
      : await client.archiveAssistantNotification(params);
    const current = await client.getAssistantNotification(notificationId);
    if (!current.notification) {
      return notFound();
    }
    return NextResponse.json({
      notification: publicAssistantNotification(current.notification),
      replayed: result.replayed,
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

function notFound() {
  return NextResponse.json(
    { error: "알림을 찾을 수 없습니다." },
    {
      status: 404,
      headers: { "cache-control": "no-store" },
    },
  );
}

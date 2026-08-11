import { NextResponse } from "next/server";
import { z } from "zod";

import { ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID } from "@/agent-host/schedules/assistant-notification-protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  assistantNotificationApiError,
  parseAssistantNotificationJson,
} from "@/server/assistant-notifications/http";
import {
  publicAssistantNotification,
  publicBrowserDeliveryClaims,
} from "@/server/assistant-notifications/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("claim"),
  }).strict(),
  z.object({
    action: z.literal("ack"),
    operationId: z.string().uuid().toLowerCase(),
    jobId: z.string().trim().min(2).max(200),
    attemptCount: z.number().int().positive().safe(),
  }).strict(),
  z.object({
    action: z.literal("defer"),
    operationId: z.string().uuid().toLowerCase(),
    jobId: z.string().trim().min(2).max(200),
    attemptCount: z.number().int().positive().safe(),
    reason: z.literal("display-failed"),
  }).strict(),
]);

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = requestSchema.parse(
      await parseAssistantNotificationJson(request),
    );
    const client = requireAgentHostClient();
    if (input.action === "claim") {
      const result = await client.claimAssistantNotificationDeliveries({
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        limit: 1,
        leaseMs: 60_000,
      });
      return json(publicBrowserDeliveryClaims(result));
    }
    if (input.action === "ack") {
      const result = await client.acknowledgeAssistantNotificationDelivery({
        idempotencyKey:
          `assistant-notification-delivery-ack:web:${input.operationId}`,
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        jobId: input.jobId,
        attemptCount: input.attemptCount,
      });
      return json({
        acknowledged: true,
        notification: publicAssistantNotification(result.notification),
      });
    }
    const result = await client.deferAssistantNotificationDelivery({
      idempotencyKey:
        `assistant-notification-delivery-defer:web:${input.operationId}`,
      consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
      channel: "browser",
      jobId: input.jobId,
      attemptCount: input.attemptCount,
      retryDelayMs: 60_000,
      failureCode: "browser-display-failed",
    });
    return json({
      deferred: result.deferred,
      nextAttemptAt: result.nextAttemptAt,
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

function json(body: unknown) {
  return NextResponse.json(body, {
    headers: { "cache-control": "no-store" },
  });
}

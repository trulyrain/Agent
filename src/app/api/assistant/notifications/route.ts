import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  decodeAssistantNotificationWebCursor,
  encodeAssistantNotificationWebCursor,
} from "@/server/assistant-notifications/cursor";
import { assistantNotificationApiError } from "@/server/assistant-notifications/http";
import { publicAssistantNotification } from "@/server/assistant-notifications/public";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  projectId: z.string().uuid().optional(),
  state: z.enum(["unread", "read", "archived"]).optional(),
  limit: z.number().int().min(1).max(50).default(25),
  cursor: z.string().min(1).max(2048).optional(),
}).strict();

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const url = new URL(request.url);
    const query = querySchema.parse({
      projectId: url.searchParams.get("projectId") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
      limit: url.searchParams.has("limit")
        ? Number(url.searchParams.get("limit"))
        : undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    const input = {
      projectId: query.projectId,
      state: query.state,
      limit: query.limit,
      ...(query.cursor
        ? {
            cursor: decodeAssistantNotificationWebCursor(query.cursor, query),
          }
        : {}),
    };
    const result = await requireAgentHostClient()
      .listAssistantNotifications(input);
    return NextResponse.json({
      notifications: result.notifications.map(publicAssistantNotification),
      ...(result.nextCursor
        ? {
            nextCursor: encodeAssistantNotificationWebCursor(
              result.nextCursor,
              query,
            ),
          }
        : {}),
    }, {
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return assistantNotificationApiError(error);
  }
}

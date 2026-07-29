import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const deviceIdSchema = z.string().uuid();

export async function GET(
  request: Request,
  context: { params: Promise<{ deviceId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { deviceId: rawDeviceId } = await context.params;
    const deviceId = deviceIdSchema.parse(rawDeviceId);
    const inventory =
      await requireAgentHostClient().listRemoteSessions(deviceId);
    return NextResponse.json(
      {
        remoteAccess: {
          schemaVersion: 1,
          deviceId,
          sessions: inventory.sessions,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

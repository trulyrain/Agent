import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import {
  remoteAccessToken,
  remoteTokenHash,
} from "@/server/remote-session-security";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    const tokenHash = remoteTokenHash(remoteAccessToken(request));
    await ariRuntime.initialize();
    const result = await requireAgentHostClient().inspectRemoteSession({
      tokenHash,
      timestamp: new Date().toISOString(),
    });
    return NextResponse.json(
      { remoteSession: { schemaVersion: 1, ...result } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

import { NextResponse } from "next/server";

import { loadAuthorizedTerminalSession } from "@/server/agent-host/terminal-gateway";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: {
    params: Promise<{ projectId: string; sessionId: string }>;
  },
) {
  try {
    assertLoopbackSameOrigin(request);
    const { projectId, sessionId } = await context.params;
    const { session } = await loadAuthorizedTerminalSession(
      projectId,
      sessionId,
      { requireReady: false },
    );
    return NextResponse.json(
      { session },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

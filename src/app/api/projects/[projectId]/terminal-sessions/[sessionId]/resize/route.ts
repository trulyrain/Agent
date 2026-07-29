import { NextResponse } from "next/server";

import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalSessionResizeParamsSchema,
} from "@/agent-host/terminal/terminal-protocol";
import { loadAuthorizedTerminalSession } from "@/server/agent-host/terminal-gateway";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = terminalSessionResizeParamsSchema.omit({
  protocolVersion: true,
  terminalSessionId: true,
});

export async function POST(
  request: Request,
  context: {
    params: Promise<{ projectId: string; sessionId: string }>;
  },
) {
  try {
    assertLoopbackSameOrigin(request);
    const [{ projectId, sessionId }, body] = await Promise.all([
      context.params,
      request.json().then((value) => bodySchema.parse(value)),
    ]);
    const { client, session } = await loadAuthorizedTerminalSession(
      projectId,
      sessionId,
      { requireReady: true },
    );
    if (
      session.generation !== body.generation ||
      !session.capabilities.canResize
    ) {
      throw new StoreConflictError(
        "The terminal session cannot resize in this generation.",
      );
    }
    const result = await client.resizeTerminalSession({
      ...body,
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: sessionId,
    });
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

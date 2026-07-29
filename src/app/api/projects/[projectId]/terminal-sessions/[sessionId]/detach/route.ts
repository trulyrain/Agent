import { NextResponse } from "next/server";

import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalSessionDetachParamsSchema,
} from "@/agent-host/terminal/terminal-protocol";
import { loadAuthorizedTerminalSession } from "@/server/agent-host/terminal-gateway";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = terminalSessionDetachParamsSchema.omit({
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
      { requireReady: false },
    );
    if (session.generation !== body.generation) {
      throw new StoreConflictError(
        "The terminal generation changed before detach.",
      );
    }
    const result = await client.detachTerminalSession({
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

import { NextResponse } from "next/server";

import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalSessionTerminateParamsSchema,
} from "@/agent-host/terminal/terminal-protocol";
import {
  assertUnchangedTerminalBinding,
  loadAuthorizedTerminalSession,
} from "@/server/agent-host/terminal-gateway";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = terminalSessionTerminateParamsSchema.omit({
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
      !session.capabilities.canTerminate
    ) {
      throw new StoreConflictError(
        "The terminal session cannot terminate in this generation.",
      );
    }
    const result = await client.terminateTerminalSession({
      ...body,
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: sessionId,
    });
    assertUnchangedTerminalBinding(projectId, session, result.session);
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

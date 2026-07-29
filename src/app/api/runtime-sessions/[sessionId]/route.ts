import { NextResponse } from "next/server";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { runtimeSessionMatchesBinding } from "@/server/agent-host/runtime-session-provenance";
import { apiError } from "@/server/http";
import { toPublicRuntimeSession } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const { sessionId } = await context.params;
    const result = await requireAgentHostClient().getRuntimeSession({
      sessionId,
    });
    if (result.session.sessionId !== sessionId) {
      throw new StoreConflictError(
        "Agent Host returned a different Runtime session.",
      );
    }
    await ariRuntime.initialize();
    const snapshot = await ariRuntime.store.snapshot();
    const boundMessages = snapshot.messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.runtimeChat?.messageKind === "response" &&
        message.runtimeChat.execution.runtimeSessionId === sessionId &&
        message.runtimeChat.execution.generation ===
          result.session.generation,
    );
    const boundMessage = boundMessages[0];
    const binding = boundMessage?.runtimeChat?.execution;
    const thread = boundMessage
      ? snapshot.threads.find((item) => item.id === boundMessage.threadId)
      : undefined;
    if (
      boundMessages.length !== 1 ||
      !binding ||
      !thread ||
      !runtimeSessionMatchesBinding(result.session, binding, {
        projectId: thread.projectId,
        threadId: thread.id,
      })
    ) {
      throw new StoreConflictError(
        "Runtime session is not uniquely bound to this Ari conversation.",
      );
    }
    return NextResponse.json(
      { session: toPublicRuntimeSession(result.session) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

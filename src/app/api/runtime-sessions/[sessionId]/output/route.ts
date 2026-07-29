import { NextResponse } from "next/server";

import { runtimeSessionOutputParamsSchema } from "@/agent-host/protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { runtimeSessionMatchesBinding } from "@/server/agent-host/runtime-session-provenance";
import { apiError } from "@/server/http";
import {
  toPublicRuntimeOutputPage,
  type PublicRuntimeTerminalAuthority,
} from "@/server/public-projection";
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
    const url = new URL(request.url);
    const input = runtimeSessionOutputParamsSchema.parse({
      sessionId,
      generation: queryNumber(url, "generation"),
      ...(url.searchParams.has("afterSequence")
        ? { afterSequence: queryNumber(url, "afterSequence") }
        : {}),
      ...(url.searchParams.has("limit")
        ? { limit: queryNumber(url, "limit") }
        : {}),
    });
    const client = requireAgentHostClient();
    const current = await client.getRuntimeSession({ sessionId });
    await ariRuntime.initialize();
    const snapshot = await ariRuntime.store.snapshot();
    const boundMessages = snapshot.messages.filter(
      (message) =>
        message.role === "assistant" &&
        message.runtimeChat?.messageKind === "response" &&
        message.runtimeChat.execution.runtimeSessionId === sessionId &&
        message.runtimeChat.execution.generation === input.generation,
    );
    const boundMessage = boundMessages[0];
    const binding = boundMessage?.runtimeChat?.execution;
    const thread = boundMessage
      ? snapshot.threads.find((item) => item.id === boundMessage.threadId)
      : undefined;
    if (
      current.session.generation !== input.generation ||
      boundMessages.length !== 1 ||
      !binding ||
      !thread ||
      !runtimeSessionMatchesBinding(current.session, binding, {
        projectId: thread.projectId,
        threadId: thread.id,
      })
    ) {
      throw new StoreConflictError(
        "Runtime output is not uniquely bound to this Ari conversation.",
      );
    }
    const result = await client.readRuntimeOutput(input);
    if (
      result.sessionId !== sessionId ||
      result.generation !== input.generation ||
      result.cursor.sessionId !== sessionId ||
      result.cursor.generation !== input.generation
    ) {
      throw new StoreConflictError(
        "Agent Host output does not match this Runtime session.",
      );
    }
    const authoritative = await client.getRuntimeSession({ sessionId });
    if (
      authoritative.session.generation !== input.generation ||
      !runtimeSessionMatchesBinding(authoritative.session, binding, {
        projectId: thread.projectId,
        threadId: thread.id,
      })
    ) {
      throw new StoreConflictError(
        "Runtime output changed binding while it was being read.",
      );
    }
    const terminalAuthority = publicTerminalAuthority(
      authoritative.session.state,
      authoritative.session.exitCode,
    );
    const terminalFrames = result.frames.filter(
      (frame) => frame.kind === "terminal",
    );
    if (
      terminalFrames.length > 0 &&
      (!terminalAuthority ||
        terminalFrames.some(
          (frame) =>
            !terminalFrameMatchesAuthority(
              frame.payload,
              terminalAuthority,
            ),
        ))
    ) {
      throw new StoreConflictError(
        "Runtime output terminal state is not authoritative yet.",
      );
    }
    const hasMessageFrame = result.frames.some(
      (frame) => frame.kind === "message",
    );
    if (
      hasMessageFrame &&
      ![
        "completed",
        "failed",
        "cancelled",
        "interrupted",
      ].includes(authoritative.session.state)
    ) {
      throw new StoreConflictError(
        "Runtime output finalization is still pending.",
      );
    }
    if (
      hasMessageFrame &&
      authoritative.session.state === "completed" &&
      !authoritative.session.sanitizedFinalResponse
    ) {
      throw new StoreConflictError(
        "Runtime output completed without an authoritative final response.",
      );
    }
    const publicOutput = toPublicRuntimeOutputPage(result, {
      ...(authoritative.session.state === "completed" &&
      authoritative.session.sanitizedFinalResponse
        ? {
            completedFinalText:
              authoritative.session.sanitizedFinalResponse.text,
          }
        : {}),
      ...(terminalAuthority ? { terminalAuthority } : {}),
    });
    return NextResponse.json(publicOutput, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

function queryNumber(url: URL, key: string): number | undefined {
  const value = url.searchParams.get(key);
  return value === null || value.trim() === "" ? undefined : Number(value);
}

function publicTerminalAuthority(
  state: string,
  exitCode: number | undefined,
): PublicRuntimeTerminalAuthority | undefined {
  if (
    (state !== "completed" &&
      state !== "failed" &&
      state !== "cancelled") ||
    exitCode === undefined
  ) {
    return undefined;
  }
  return { state, exitCode };
}

function terminalFrameMatchesAuthority(
  payload: string,
  authority: PublicRuntimeTerminalAuthority,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return false;
  }
  return (
    Boolean(parsed) &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    (parsed as { state?: unknown }).state === authority.state &&
    (parsed as { exitCode?: unknown }).exitCode === authority.exitCode
  );
}

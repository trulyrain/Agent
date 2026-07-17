import { NextResponse } from "next/server";

import { runtimeSessionOutputParamsSchema } from "@/agent-host/protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";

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
    const result = await requireAgentHostClient().readRuntimeOutput(input);
    const frames = result.frames.filter(
      (frame) => frame.kind !== "stderr",
    );
    return NextResponse.json({
      ...result,
      frames,
      suppressedFrameCount: result.frames.length - frames.length,
    }, {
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

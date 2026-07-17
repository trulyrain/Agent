import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { assertRuntimeCancellationPolicy } from "@/server/agent-host/cancel-policy";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cancelBodySchema = z
  .object({
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const [{ sessionId }, body] = await Promise.all([
      context.params,
      request.json().then((value) => cancelBodySchema.parse(value)),
    ]);
    const client = requireAgentHostClient();
    const current = await client.getRuntimeSession({ sessionId });
    await assertRuntimeCancellationPolicy(current.session);
    const result = await client.cancelRuntimeSession({
      sessionId,
      generation: body.generation,
    });
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

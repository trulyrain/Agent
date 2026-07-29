import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { cancelRuntimeSessionWithPolicy } from "@/server/agent-host/cancel-policy";
import { apiError } from "@/server/http";
import { toPublicRuntimeSession } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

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
    if (
      current.session.sessionId !== sessionId ||
      current.session.generation !== body.generation
    ) {
      throw new StoreConflictError(
        "Agent Host Runtime session does not match this cancel request.",
      );
    }
    await ariRuntime.initialize();
    const result = await (async () => {
      try {
        return await cancelRuntimeSessionWithPolicy({
          session: current.session,
          store: ariRuntime.store,
          client,
        });
      } finally {
        // The helper can durably dispatch an intent before a 503 or connection
        // loss. Wake after the attempt settles so recovery never depends on a
        // later unrelated Web request.
        ariRuntime.wakeRuntimeCancellationRecovery();
      }
    })();
    return NextResponse.json(
      {
        ...result,
        session: toPublicRuntimeSession(result.session),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

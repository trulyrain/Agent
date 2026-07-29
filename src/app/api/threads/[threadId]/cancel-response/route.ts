import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { toPublicMessage } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cancelSchema = z
  .object({
    responseId: z.string().uuid().optional(),
  })
  .strict();

export async function POST(
  request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    const [{ threadId }, body] = await Promise.all([
      context.params,
      request.json().then((value) => cancelSchema.parse(value)),
    ]);
    const result = await ariRuntime.cancelChatResponse(threadId, body.responseId);
    return NextResponse.json({
      cancellationRequested: result.cancellationRequested,
      ...(result.message
        ? { message: toPublicMessage(result.message) }
        : {}),
    }, {
      status: result.cancellationRequested ? 202 : 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiError(error);
  }
}

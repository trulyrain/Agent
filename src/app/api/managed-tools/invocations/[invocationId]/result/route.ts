import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({
  invocationId: z.string().trim().min(2).max(160)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u),
}).strict();

export async function GET(
  request: Request,
  context: { params: Promise<{ invocationId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const { invocationId } = paramsSchema.parse(await context.params);
    const client = requireAgentHostClient();
    const invocation = (await client.getManagedToolInvocation(invocationId)).invocation;
    if (!invocation || invocation.state !== "completed" || !invocation.resultHashSha256) {
      return NextResponse.json(
        { error: "완료된 Tool 결과를 찾지 못했습니다." },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    const result = await client.getManagedToolInvocationResult(
      invocationId,
      invocation.resultHashSha256,
    );
    const bytes = Buffer.from(result.contentBase64, "base64");
    try {
      return NextResponse.json(
        {
          invocationId: result.invocationId,
          mediaType: result.mediaType,
          sha256: result.sha256,
          byteCount: result.byteCount,
          content: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        },
        { headers: { "cache-control": "no-store" } },
      );
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    return apiError(error);
  }
}

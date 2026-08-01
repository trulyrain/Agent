import { NextResponse } from "next/server";

import { projectTemplateUpsertParamsSchema } from "@/agent-host/protocol";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const input = projectTemplateUpsertParamsSchema.parse(await request.json());
    const result = await requireAgentHostClient().upsertProjectTemplate(input);
    return NextResponse.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

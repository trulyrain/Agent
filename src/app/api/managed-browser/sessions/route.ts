import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import { apiError } from "@/server/http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const runIdSchema = z.string().trim().min(2).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u).optional();

export async function GET(request: Request) {
  try {
    assertLoopbackSameOrigin(request);
    await ariRuntime.initialize();
    const runId = runIdSchema.parse(new URL(request.url).searchParams.get("runId") ?? undefined);
    const result = await requireAgentHostClient().listManagedBrowserSessions(runId);
    return NextResponse.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

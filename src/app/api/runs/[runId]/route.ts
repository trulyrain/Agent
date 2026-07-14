import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await ariRuntime.initialize();
    const { runId } = await context.params;
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    const [enriched] = await ariRuntime.enrichedRuns([run]);
    return NextResponse.json({ run: enriched }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return apiError(error);
  }
}

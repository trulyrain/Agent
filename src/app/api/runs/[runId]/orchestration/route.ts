import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { toPublicOrchestrationSnapshot } from "@/server/agent-host/public-orchestration-projection";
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
    const snapshot = await requireAgentHostClient()
      .orchestrationSnapshot(run.id);
    return NextResponse.json(
      {
        orchestration: toPublicOrchestrationSnapshot(snapshot, {
          runId: run.id,
          projectId: run.projectId,
          threadId: run.threadId,
        }),
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

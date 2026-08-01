import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { toRemoteRunDetail } from "@/server/remote-public-projection";
import { ariRuntime } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await authorizeRemoteApiRequest(request, "runs.read");
    const { runId } = await context.params;
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    const [tasks, events] = await Promise.all([
      ariRuntime.store.listRunTasks(runId),
      ariRuntime.store.listRunEvents(runId),
    ]);
    return NextResponse.json(
      { remoteRun: toRemoteRunDetail(run, tasks, events) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

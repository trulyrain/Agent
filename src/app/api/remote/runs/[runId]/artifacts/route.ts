import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { toRemoteArtifactManifest } from "@/server/remote-public-projection";
import { ariRuntime } from "@/server/runtime";
import { StoreNotFoundError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await authorizeRemoteApiRequest(request, "artifacts.read");
    const { runId } = await context.params;
    if (!(await ariRuntime.store.getRun(runId))) {
      throw new StoreNotFoundError("Run", runId);
    }
    const tasks = await ariRuntime.store.listRunTasks(runId);
    return NextResponse.json(
      {
        remoteArtifacts: {
          schemaVersion: 1,
          runId,
          artifacts: toRemoteArtifactManifest(tasks),
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

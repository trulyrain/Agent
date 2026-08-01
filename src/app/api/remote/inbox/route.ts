import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { toRemoteRunSummary } from "@/server/remote-public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    await authorizeRemoteApiRequest(request, "inbox.read");
    const runs = await ariRuntime.store.listRuns();
    return NextResponse.json(
      {
        remoteInbox: {
          schemaVersion: 1,
          approvals: runs
            .filter((run) => run.status === "awaiting_approval")
            .slice(0, 50)
            .map(toRemoteRunSummary),
          questions: runs
            .filter((run) =>
              run.status === "planning" &&
              toRemoteRunSummary(run).clarification?.state === "open"
            )
            .slice(0, 50)
            .map(toRemoteRunSummary),
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

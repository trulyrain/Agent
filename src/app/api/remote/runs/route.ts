import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { toRemoteRunSummary } from "@/server/remote-public-projection";
import { ariRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z
    .enum([
      "planning",
      "awaiting_approval",
      "queued",
      "running",
      "verifying",
      "synthesizing",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ])
    .optional(),
});

export async function GET(request: Request) {
  try {
    await authorizeRemoteApiRequest(request, "runs.read");
    const url = new URL(request.url);
    const query = querySchema.parse({
      limit: url.searchParams.get("limit") ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
    });
    const runs = (await ariRuntime.store.listRuns())
      .filter((run) => !query.status || run.status === query.status)
      .slice(0, query.limit)
      .map(toRemoteRunSummary);
    return NextResponse.json(
      { remoteRuns: { schemaVersion: 1, runs } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

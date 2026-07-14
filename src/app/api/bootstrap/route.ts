import { NextResponse } from "next/server";

import { apiError } from "@/server/http";
import { ariRuntime, summarizeUsage } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await ariRuntime.initialize();
    const [data, providers] = await Promise.all([
      ariRuntime.store.snapshot(),
      ariRuntime.providerStatuses(),
    ]);
    const runs = await ariRuntime.enrichedRuns(data.runs);
    const usage = summarizeUsage(data.usageEntries);
    const temporaryThreadIds = new Set(
      data.threads.filter((thread) => thread.temporary).map((thread) => thread.id),
    );

    return NextResponse.json(
      {
        projects: data.projects,
        threads: data.threads.filter((thread) => !thread.temporary),
        messages: data.messages.filter(
          (message) => message.role !== "tool" && !temporaryThreadIds.has(message.threadId),
        ),
        runs: runs.filter((run) => !temporaryThreadIds.has(run.threadId)),
        providers,
        usage,
        settings: data.settings,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

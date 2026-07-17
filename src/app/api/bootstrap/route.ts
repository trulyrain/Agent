import { NextResponse } from "next/server";
import { z } from "zod";

import { apiError } from "@/server/http";
import { ariRuntime, summarizeUsage } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  temporaryThreadId: z.string().uuid().optional(),
});

export async function GET(request: Request) {
  try {
    await ariRuntime.initialize();
    const url = new URL(request.url);
    const query = querySchema.parse({
      temporaryThreadId: url.searchParams.get("temporaryThreadId") ?? undefined,
    });
    const [data, providers, modelCatalog, defaultModelSelection] = await Promise.all([
      ariRuntime.store.snapshot(),
      ariRuntime.providerStatuses(),
      ariRuntime.selectableModelCatalog(),
      ariRuntime.defaultModelSelection(),
    ]);
    const runs = await ariRuntime.enrichedRuns(data.runs);
    const usage = summarizeUsage(data.usageEntries);
    const hiddenTemporaryThreadIds = new Set(
      data.threads
        .filter((thread) => thread.temporary && thread.id !== query.temporaryThreadId)
        .map((thread) => thread.id),
    );

    return NextResponse.json(
      {
        projects: data.projects,
        threads: data.threads.filter(
          (thread) => !thread.temporary || thread.id === query.temporaryThreadId,
        ),
        messages: data.messages.filter(
          (message) => message.role !== "tool" && !hiddenTemporaryThreadIds.has(message.threadId),
        ),
        runs: runs.filter((run) => !hiddenTemporaryThreadIds.has(run.threadId)),
        providers,
        modelCatalog,
        defaultModelSelection,
        usage,
        settings: data.settings,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

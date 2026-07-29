import { NextResponse } from "next/server";
import { z } from "zod";

import type { Message } from "@/core/types";
import { apiError } from "@/server/http";
import { safeAgentHostTerminalStatus } from "@/server/agent-host/client";
import {
  type PublicMessage,
  type PublicRun,
  toPublicMessage,
  toPublicProject,
  toPublicRun,
  toPublicThread,
} from "@/server/public-projection";
import { toPublicRegistrySnapshot } from "@/server/registry/public";
import {
  ariRuntime,
  type EnrichedRun,
  summarizeUsage,
} from "@/server/runtime";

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
    const [
      data,
      providers,
      modelCatalog,
      defaultModelSelection,
      terminal,
    ] = await Promise.all([
      ariRuntime.store.snapshot(),
      ariRuntime.providerStatuses(),
      ariRuntime.selectableModelCatalog(),
      ariRuntime.defaultModelSelection(),
      safeAgentHostTerminalStatus(),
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
        projects: data.projects.map(toPublicProject),
        threads: data.threads
          .filter(
            (thread) =>
              !thread.temporary || thread.id === query.temporaryThreadId,
          )
          .map(toPublicThread),
        messages: toPublicBootstrapMessages(
          data.messages.filter(
            (message) =>
              message.role !== "tool" &&
              !hiddenTemporaryThreadIds.has(message.threadId),
          ),
        ),
        runs: toPublicBootstrapRuns(
          runs.filter(
            (run) => !hiddenTemporaryThreadIds.has(run.threadId),
          ),
        ),
        providers,
        registry: toPublicRegistrySnapshot(data),
        modelCatalog,
        defaultModelSelection,
        terminal,
        terminalWorkspaces: data.workspaceBindings.map((binding) => ({
          id: binding.id,
          revision: binding.revision,
          displayName: binding.displayName,
          projectId: binding.projectId,
          kind: binding.kind,
          access: binding.access,
          status: binding.status,
          enabled: binding.enabled && !binding.userDisabled,
          managedBy: binding.managedBy,
        })),
        usage,
        settings: data.settings,
      },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

export function toPublicBootstrapMessages(
  messages: readonly Message[],
): PublicMessage[] {
  return messages.map(toPublicMessage);
}

export function toPublicBootstrapRuns(
  runs: readonly EnrichedRun[],
): PublicRun[] {
  return runs.map(toPublicRun);
}

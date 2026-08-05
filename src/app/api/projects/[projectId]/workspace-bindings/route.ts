import { payloadHash, sha256 } from "@/agent-host/canonical";
import type { WorkspaceBinding } from "@/core/registry";
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  coordinateWorkspaceAssistantScheduleScopeMutation,
  type ProjectScopeTarget,
} from "@/server/assistant-schedules/scope-fence-coordinator";
import {
  assertNoLifecycleQuery,
  lifecycleApiError,
  parseLifecycleMutationJson,
} from "@/server/lifecycle-http";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import {
  StoreConflictError,
  workspaceBindingIdForOperation,
} from "@/server/store";
import {
  createWorkspaceBackend,
  type PreparedProjectWorkspaceBinding,
  toPublicWorkspaceBinding,
} from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const paramsSchema = z.object({ projectId: z.string().uuid() });
const operationSchema = {
  operationId: z.string().uuid().toLowerCase(),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
};
const bindingSchema = z.discriminatedUnion("kind", [
  z.object({
    ...operationSchema,
    kind: z.literal("managed"),
    replace: z.boolean().optional(),
  }).strict(),
  z.object({
    ...operationSchema,
    kind: z.literal("linked-folder"),
    linkedRoot: z.string().trim().min(1).max(4096),
    replace: z.boolean().optional(),
  }).strict(),
]);

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoLifecycleQuery(request);
    const { projectId } = paramsSchema.parse(await context.params);
    const input = bindingSchema.parse(
      await parseLifecycleMutationJson(request),
    );
    await ariRuntime.initialize();
    const backend = createWorkspaceBackend(ariRuntime.store);
    const bindingIntent = {
      operationId: input.operationId,
      projectId,
      kind: input.kind,
      replace: input.replace ?? false,
    } as const;
    const bindingId = workspaceBindingIdForOperation(input.operationId);
    let prepared: PreparedProjectWorkspaceBinding | undefined;
    const outcome = await coordinateWorkspaceAssistantScheduleScopeMutation({
      operationId: input.operationId,
      requestIntentHash: payloadHash({
        schemaVersion: 1,
        boundary: "ari.web.project-workspace-lifecycle",
        operationId: input.operationId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        projectId,
        kind: input.kind,
        replace: input.replace ?? false,
        requestedRootSha256: input.kind === "linked-folder"
          ? sha256(input.linkedRoot)
          : null,
      }),
      projectId,
      expectedUpdatedAt: input.expectedUpdatedAt,
      async planTarget(source): Promise<ProjectScopeTarget> {
        prepared =
          await backend.findPreparedProjectBinding(bindingIntent) ??
          await backend.prepareProjectBinding({
            ...bindingIntent,
            ...(input.kind === "linked-folder"
              ? { linkedRoot: input.linkedRoot }
              : {}),
          });
        return {
          project: source.project,
          workspaceBindings: targetWorkspaceBindings(
            source.workspaceBindings,
            prepared.binding,
            prepared.replace,
          ),
        };
      },
      async mutate(mutation) {
        if (!prepared) {
          throw new StoreConflictError(
            "The workspace lifecycle target was not prepared.",
          );
        }
        await backend.commitPreparedProjectBinding({
          operationId: mutation.operationId,
          expectedProjectUpdatedAt: mutation.expectedUpdatedAt,
          prepared,
        });
      },
      resultFromTarget(target) {
        const binding = target.snapshot.workspaceBindings.find((item) =>
          item.id === bindingId);
        if (!binding || !target.project) {
          throw new StoreConflictError(
            "The workspace lifecycle result is unavailable.",
          );
        }
        return {
          workspace: toPublicWorkspaceBinding(binding),
          projectUpdatedAt: target.project.updatedAt,
        };
      },
    }, {
      store: ariRuntime.store,
      host: requireAgentHostClient(),
    });
    return NextResponse.json(
      outcome.result,
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return lifecycleApiError(error);
  }
}

function targetWorkspaceBindings(
  current: WorkspaceBinding[],
  next: WorkspaceBinding,
  replace: boolean,
) {
  return [
    ...current.map((binding) =>
      replace && binding.enabled && binding.kind === next.kind
        ? { ...binding, enabled: false }
        : binding),
    next,
  ];
}

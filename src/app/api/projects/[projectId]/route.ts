import { payloadHash } from "@/agent-host/canonical";
import type { Project } from "@/core/types";
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  coordinateProjectAssistantScheduleScopeMutation,
  type ProjectScopeTarget,
} from "@/server/assistant-schedules/scope-fence-coordinator";
import {
  assertNoLifecycleQuery,
  lifecycleApiError,
  parseLifecycleMutationJson,
} from "@/server/lifecycle-http";
import { toPublicProject } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime, resolveSensitivity } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const operationSchema = z.object({
  operationId: z.string().uuid().toLowerCase(),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
});

const projectPatchSchema = operationSchema.extend({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().max(10_000).optional(),
  sensitivity: z.enum(["public", "internal", "confidential"]).optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
}).strict().refine(
  (value) => PROJECT_MUTATION_KEYS.some((key) => value[key] !== undefined),
  "변경할 Project 값을 입력하세요.",
);

const projectDeleteSchema = operationSchema.strict();

const PROJECT_MUTATION_KEYS = [
  "name",
  "description",
  "instructions",
  "sensitivity",
  "archived",
  "pinned",
] as const;

const PROJECT_ELIGIBILITY_KEYS = [
  "name",
  "description",
  "instructions",
  "sensitivity",
  "archived",
] as const;

type ProjectPatchInput = z.infer<typeof projectPatchSchema>;

export async function PATCH(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoLifecycleQuery(request);
    const input = projectPatchSchema.parse(
      await parseLifecycleMutationJson(request),
    );
    const { projectId } = projectParamsSchema.parse(await context.params);
    await ariRuntime.initialize();

    if (!hasProjectEligibilityMutation(input)) {
      const project = await ariRuntime.store.updateProject(
        projectId,
        projectStorePatch(input),
        { expectedUpdatedAt: input.expectedUpdatedAt },
      );
      return projectResponse(project);
    }

    const action = input.archived === true
      ? "archive" as const
      : input.archived === false
        ? "restore" as const
        : "eligibility-update" as const;
    const outcome =
      await coordinateProjectAssistantScheduleScopeMutation({
        operationId: input.operationId,
        requestIntentHash: projectMutationIntentHash(projectId, input),
        projectId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        action,
        planTarget(source): ProjectScopeTarget {
          return {
            project: applyProjectTargetPatch(source.project, input),
            workspaceBindings: source.workspaceBindings,
          };
        },
        async mutate(mutation) {
          await ariRuntime.store.updateProject(
            projectId,
            projectStorePatch(input),
            { expectedUpdatedAt: mutation.expectedUpdatedAt },
          );
        },
        resultFromTarget(target) {
          if (!target.project) {
            throw new StoreConflictError(
              "The Project lifecycle result is unavailable.",
            );
          }
          return target.project;
        },
      }, {
        store: ariRuntime.store,
        host: requireAgentHostClient(),
      });
    return projectResponse(outcome.result);
  } catch (error) {
    return lifecycleApiError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoLifecycleQuery(request);
    const input = projectDeleteSchema.parse(
      await parseLifecycleMutationJson(request),
    );
    const { projectId } = projectParamsSchema.parse(await context.params);
    await ariRuntime.initialize();

    await coordinateProjectAssistantScheduleScopeMutation({
      operationId: input.operationId,
      requestIntentHash: payloadHash({
        schemaVersion: 1,
        boundary: "ari.web.project-lifecycle",
        action: "delete",
        projectId,
        operationId: input.operationId,
        expectedUpdatedAt: input.expectedUpdatedAt,
      }),
      projectId,
      expectedUpdatedAt: input.expectedUpdatedAt,
      action: "delete",
      planTarget: () => ({ project: null }),
      async mutate(mutation) {
        await ariRuntime.store.deleteProject(projectId, {
          expectedUpdatedAt: mutation.expectedUpdatedAt,
        });
      },
      resultFromTarget: () => undefined,
    }, {
      store: ariRuntime.store,
      host: requireAgentHostClient(),
    });
    return new NextResponse(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  } catch (error) {
    return lifecycleApiError(error);
  }
}

const projectParamsSchema = z.object({
  projectId: z.string().trim().min(1).max(120),
}).strict();

function hasProjectEligibilityMutation(input: ProjectPatchInput) {
  return PROJECT_ELIGIBILITY_KEYS.some((key) => input[key] !== undefined);
}

function projectStorePatch(input: ProjectPatchInput) {
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.description !== undefined
      ? { description: input.description }
      : {}),
    ...(input.instructions !== undefined
      ? { instructions: input.instructions }
      : {}),
    ...(input.sensitivity !== undefined
      ? { sensitivity: resolveSensitivity(input.sensitivity) }
      : {}),
    ...(input.archived !== undefined
      ? { status: input.archived ? "archived" as const : "active" as const }
      : {}),
    ...(input.pinned !== undefined
      ? { pinnedAt: input.pinned ? new Date().toISOString() : "" }
      : {}),
  };
}

function applyProjectTargetPatch(
  source: Project,
  input: ProjectPatchInput,
): Project {
  const target = { ...source };
  if (input.name !== undefined) target.name = input.name;
  if (input.description !== undefined) target.description = input.description;
  if (input.instructions !== undefined) target.instructions = input.instructions;
  if (input.sensitivity !== undefined) {
    target.sensitivity = resolveSensitivity(input.sensitivity);
  }
  if (input.archived !== undefined) {
    target.status = input.archived ? "archived" : "active";
  }
  if (input.pinned === true) target.pinnedAt = new Date().toISOString();
  if (input.pinned === false) delete target.pinnedAt;
  return target;
}

function projectMutationIntentHash(
  projectId: string,
  input: ProjectPatchInput,
) {
  return payloadHash({
    schemaVersion: 1,
    boundary: "ari.web.project-lifecycle",
    action: "patch",
    projectId,
    operationId: input.operationId,
    expectedUpdatedAt: input.expectedUpdatedAt,
    patch: Object.fromEntries(PROJECT_MUTATION_KEYS
      .filter((key) => input[key] !== undefined)
      .map((key) => [key, input[key]])),
  });
}

function projectResponse(project: Project) {
  return NextResponse.json(
    { project: toPublicProject(project) },
    { headers: { "cache-control": "no-store" } },
  );
}

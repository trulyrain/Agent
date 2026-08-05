import { payloadHash } from "@/agent-host/canonical";
import type { Thread } from "@/core/types";
import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAgentHostClient } from "@/server/agent-host/client";
import {
  coordinateThreadAssistantScheduleScopeMutation,
  type ThreadScopeTarget,
} from "@/server/assistant-schedules/scope-fence-coordinator";
import {
  assertNoLifecycleQuery,
  lifecycleApiError,
  parseLifecycleMutationJson,
} from "@/server/lifecycle-http";
import { toPublicThread } from "@/server/public-projection";
import { assertLoopbackSameOrigin } from "@/server/request-security";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const THREAD_MUTATION_KEYS = [
  "title",
  "mode",
  "projectId",
  "archived",
  "pinned",
] as const;

const THREAD_ELIGIBILITY_KEYS = ["mode", "projectId", "archived"] as const;

const operationSchema = z.object({
  operationId: z.string().uuid().toLowerCase(),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
});

const threadPatchSchema = operationSchema.extend({
  title: z.string().trim().min(1).max(120).optional(),
  mode: z.enum(["chat", "work"]).optional(),
  projectId: z.string().trim().min(1).max(120).optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (!THREAD_MUTATION_KEYS.some((key) => value[key] !== undefined)) {
    context.addIssue({
      code: "custom",
      message: "변경할 대화 값을 입력하세요.",
    });
  }
  if (value.projectId !== undefined && value.archived !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "대화 이동과 보관 상태 변경은 별도 요청으로 수행하세요.",
    });
  }
});

const threadDeleteSchema = operationSchema.strict();
const threadParamsSchema = z.object({
  threadId: z.string().trim().min(1).max(120),
}).strict();

type ThreadPatchInput = z.infer<typeof threadPatchSchema>;

export async function PATCH(
  request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoLifecycleQuery(request);
    const input = threadPatchSchema.parse(
      await parseLifecycleMutationJson(request),
    );
    const { threadId } = threadParamsSchema.parse(await context.params);
    await ariRuntime.initialize();

    if (!hasThreadEligibilityMutation(input)) {
      const thread = await ariRuntime.store.updateThread(
        threadId,
        threadStorePatch(input),
        { expectedUpdatedAt: input.expectedUpdatedAt },
      );
      return threadResponse(thread);
    }

    const action = input.projectId !== undefined
      ? "move" as const
      : input.archived === true
        ? "archive" as const
        : input.archived === false
          ? "restore" as const
          : "eligibility-update" as const;
    const outcome = await coordinateThreadAssistantScheduleScopeMutation({
      operationId: input.operationId,
      requestIntentHash: threadMutationIntentHash(threadId, input),
      threadId,
      expectedUpdatedAt: input.expectedUpdatedAt,
      action,
      planTarget(source): ThreadScopeTarget {
        if (
          source.thread.status !== "active" &&
          input.archived === undefined
        ) {
          throw new StoreConflictError(
            "An archived conversation must be restored before changing its Schedule eligibility.",
          );
        }
        return { thread: applyThreadTargetPatch(source.thread, input) };
      },
      async mutate(mutation) {
        await ariRuntime.store.updateThread(
          threadId,
          threadStorePatch(input),
          {
            expectedUpdatedAt: mutation.expectedUpdatedAt,
            ...(mutation.targetProjectExpectedUpdatedAt
              ? {
                  targetProjectExpectedUpdatedAt:
                    mutation.targetProjectExpectedUpdatedAt,
                }
              : {}),
          },
        );
      },
      resultFromTarget(target) {
        if (!target.thread) {
          throw new StoreConflictError(
            "The conversation lifecycle result is unavailable.",
          );
        }
        return target.thread;
      },
    }, {
      store: ariRuntime.store,
      host: requireAgentHostClient(),
    });
    return threadResponse(outcome.result);
  } catch (error) {
    return lifecycleApiError(error);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ threadId: string }> },
) {
  try {
    assertLoopbackSameOrigin(request);
    assertNoLifecycleQuery(request);
    const input = threadDeleteSchema.parse(
      await parseLifecycleMutationJson(request),
    );
    const { threadId } = threadParamsSchema.parse(await context.params);
    await ariRuntime.initialize();

    await coordinateThreadAssistantScheduleScopeMutation({
      operationId: input.operationId,
      requestIntentHash: payloadHash({
        schemaVersion: 1,
        boundary: "ari.web.thread-lifecycle",
        action: "delete",
        threadId,
        operationId: input.operationId,
        expectedUpdatedAt: input.expectedUpdatedAt,
      }),
      threadId,
      expectedUpdatedAt: input.expectedUpdatedAt,
      action: "delete",
      planTarget: () => ({ thread: null }),
      async mutate(mutation) {
        await ariRuntime.store.deleteThread(threadId, {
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

function hasThreadEligibilityMutation(input: ThreadPatchInput) {
  return THREAD_ELIGIBILITY_KEYS.some((key) => input[key] !== undefined);
}

function threadStorePatch(input: ThreadPatchInput) {
  return {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    ...(input.archived !== undefined
      ? { status: input.archived ? "archived" as const : "active" as const }
      : {}),
    ...(input.pinned !== undefined
      ? { pinnedAt: input.pinned ? new Date().toISOString() : "" }
      : {}),
  };
}

function applyThreadTargetPatch(
  source: Thread,
  input: ThreadPatchInput,
): Thread {
  const target = { ...source };
  if (input.title !== undefined) target.title = input.title;
  if (input.mode !== undefined) target.mode = input.mode;
  if (input.projectId !== undefined) target.projectId = input.projectId;
  if (input.archived !== undefined) {
    target.status = input.archived ? "archived" : "active";
  }
  if (input.pinned === true) target.pinnedAt = new Date().toISOString();
  if (input.pinned === false) delete target.pinnedAt;
  return target;
}

function threadMutationIntentHash(threadId: string, input: ThreadPatchInput) {
  return payloadHash({
    schemaVersion: 1,
    boundary: "ari.web.thread-lifecycle",
    action: "patch",
    threadId,
    operationId: input.operationId,
    expectedUpdatedAt: input.expectedUpdatedAt,
    patch: Object.fromEntries(THREAD_MUTATION_KEYS
      .filter((key) => input[key] !== undefined)
      .map((key) => [key, input[key]])),
  });
}

function threadResponse(thread: Thread) {
  return NextResponse.json(
    { thread: toPublicThread(thread) },
    { headers: { "cache-control": "no-store" } },
  );
}

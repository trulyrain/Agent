import { NextResponse } from "next/server";
import { z } from "zod";

import { GIT_WORKSPACE_PROTOCOL_VERSION } from "@/agent-host/workspace/git-protocol";
import { apiError } from "@/server/http";
import { requireAgentHostClient } from "@/server/agent-host/client";
import { derivedRepositoryId } from "@/server/agent-host/work-runtime-worktree";
import { toPublicRunTask } from "@/server/public-projection";
import { authorizeRemoteApiRequest } from "@/server/remote-request-authorization";
import { ariRuntime } from "@/server/runtime";
import { StoreConflictError, StoreNotFoundError } from "@/server/store";
import { LocalWorkspaceBackend } from "@/server/workspaces/backend";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const querySchema = z.object({
  attemptId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  try {
    await authorizeRemoteApiRequest(request, "diff.read");
    const { runId } = await context.params;
    const query = querySchema.parse({
      attemptId: new URL(request.url).searchParams.get("attemptId"),
    });
    const run = await ariRuntime.store.getRun(runId);
    if (!run) throw new StoreNotFoundError("Run", runId);
    const tasks = await ariRuntime.store.listRunTasks(runId);
    const task = tasks.find(
      (candidate) =>
        toPublicRunTask(candidate).worktreeResult?.attemptId ===
        query.attemptId,
    );
    const receipt = task ? toPublicRunTask(task).worktreeResult : undefined;
    if (!task || !receipt) {
      throw new StoreNotFoundError("Run diff", query.attemptId);
    }

    const host = requireAgentHostClient();
    const { attempt } = await host.getGitWorktree({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: query.attemptId,
    });
    if (
      attempt.projectId !== run.projectId ||
      attempt.runId !== run.id ||
      attempt.taskId !== task.id ||
      attempt.baseSha !== receipt.baseSha ||
      attempt.headSha !== receipt.commitSha
    ) {
      throw new StoreConflictError(
        "Run diff의 Host 소유권 정보가 일치하지 않습니다.",
      );
    }

    const registry = await ariRuntime.store.registrySnapshot();
    const source = registry.workspaceBindings.find(
      (binding) =>
        binding.projectId === run.projectId &&
        binding.revision === attempt.repositoryRevision &&
        binding.enabled &&
        !binding.userDisabled &&
        binding.status === "ready" &&
        derivedRepositoryId({
          projectId: run.projectId,
          selection: {
            sourceWorkspaceBindingId: binding.id,
            sourceRepositoryRelativePath: "",
          },
        }) === attempt.repositoryId,
    );
    if (!source) {
      throw new StoreConflictError(
        "Run diff의 원본 저장소 연결을 확인할 수 없습니다.",
      );
    }

    const registration = {
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      repositoryId: attempt.repositoryId,
      repositoryRevision: attempt.repositoryRevision,
      projectId: run.projectId,
      workspaceBindingId: source.id,
      workspaceBindingRevision: source.revision,
      idempotencyKey: `repo-register:${attempt.repositoryId}:${attempt.repositoryRevision}`,
    } as const;
    const claim = await new LocalWorkspaceBackend(
      ariRuntime.store,
    ).resolveGitRepositoryWorkspace({
      workspaceId: source.id,
      revision: source.revision,
      projectId: run.projectId,
      relativePath: "",
    });
    let repositoryPath = claim.takeCanonicalRoot();
    try {
      await host.stageGitRepository({ registration, repositoryPath });
    } finally {
      repositoryPath = "";
    }
    const diff = await host.getGitWorktreeDiff({
      protocolVersion: GIT_WORKSPACE_PROTOCOL_VERSION,
      attemptId: attempt.attemptId,
      projectId: attempt.projectId,
      runId: attempt.runId,
      taskId: attempt.taskId,
      expectedStateVersion: attempt.stateVersion,
      baseSha: attempt.baseSha,
      headSha: attempt.headSha,
    });
    return NextResponse.json(
      { remoteDiff: { schemaVersion: 1, runId, taskId: task.id, ...diff } },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return apiError(error);
  }
}

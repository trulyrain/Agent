import type { RunEvent, RunTask, WorkRun } from "@/core/types";

import { toPublicRunTask } from "./public-projection";
import { pendingWorkClarification } from "./work-clarification";

export function toRemoteRunSummary(run: WorkRun) {
  const clarification = pendingWorkClarification(run.metadata);
  return {
    schemaVersion: 1 as const,
    runId: run.id,
    projectId: run.projectId,
    threadId: run.threadId,
    objective: run.objective,
    status: run.status,
    approvalRequired: run.approvalRequired,
    approvalPending: run.status === "awaiting_approval",
    ...(run.plan ? { planSummary: run.plan.summary } : {}),
    ...(clarification
      ? {
          clarification: {
            gateId: clarification.gateId,
            requestHash: clarification.requestHash,
            question: clarification.question,
            state: clarification.state,
            version: clarification.version,
            createdAt: clarification.createdAt,
          },
        }
      : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.completedAt ? { completedAt: run.completedAt } : {}),
  };
}

export function toRemoteRunDetail(
  run: WorkRun,
  tasks: readonly RunTask[],
  events: readonly RunEvent[],
) {
  return {
    ...toRemoteRunSummary(run),
    ...(run.plan
      ? {
          plan: {
            summary: run.plan.summary,
            tasks: run.plan.tasks.map((task) => ({
              id: task.id,
              title: task.title,
              description: task.description,
              role: task.role,
              dependsOn: [...task.dependsOn],
            })),
          },
        }
      : {}),
    tasks: tasks.map((task) => ({
      taskId: task.id,
      title: task.title,
      description: task.description,
      role: task.role,
      status: task.status,
      attempt: task.attempt,
      updatedAt: task.updatedAt,
    })),
    events: events.slice(-100).map((event) => ({
      eventId: event.id,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      type: event.type,
      ...(event.label ? { label: event.label } : {}),
      ...(event.message ? { message: event.message } : {}),
      createdAt: event.createdAt,
    })),
  };
}

export function toRemoteArtifactManifest(tasks: readonly RunTask[]) {
  return tasks.flatMap((task) => {
    const worktree = toPublicRunTask(task).worktreeResult;
    if (!worktree) return [];
    return worktree.artifacts.map((artifact) => ({
      schemaVersion: 1 as const,
      taskId: task.id,
      attemptId: worktree.attemptId,
      commitSha: worktree.commitSha,
      artifactId: artifact.artifactId,
      relativePath: artifact.path,
      contentSha256: artifact.contentSha256,
      byteCount: artifact.byteCount,
      mediaType: artifact.mediaType,
    }));
  });
}

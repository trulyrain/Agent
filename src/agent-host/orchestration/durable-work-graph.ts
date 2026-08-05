import type { Sensitivity, WorkPlan, WorkTask } from "../../core/types";
import { sha256 } from "../canonical";
import type { OrchestrationTaskProposal } from "./orchestration-protocol-v1";

export const DURABLE_VERIFICATION_TASK_ID = "ari-verification";
export const DURABLE_SYNTHESIS_TASK_ID = "ari-synthesis";

/**
 * Maps a Web Work plan task to the immutable task identity owned by Agent Host.
 * All producers and consumers of durable Work must use this exact byte contract.
 */
export function durableTaskId(runId: string, planTaskId: string): string {
  return `task:${sha256(`${runId}\u0000${planTaskId}`).slice(0, 48)}`;
}

/**
 * Produces the sole durable task graph for a WorkPlan: specialist tasks first,
 * then verification over all specialists, then synthesis over verification.
 */
export function durableWorkTaskGraph(input: {
  runId: string;
  plan: WorkPlan;
  sensitivity: Sensitivity;
  attemptLimits?: Readonly<Record<string, number>>;
}): OrchestrationTaskProposal[] {
  const mapped = new Map(
    input.plan.tasks.map((task) => [task.id, durableTaskId(input.runId, task.id)]),
  );
  const specialistTasks = input.plan.tasks.map((task) => ({
    taskId: mapped.get(task.id)!,
    title: task.title,
    role: task.role,
    dependsOn: task.dependsOn.map((dependency) => {
      const durableDependency = mapped.get(dependency);
      if (!durableDependency) {
        throw new TypeError("The Work plan contains an unknown task dependency.");
      }
      return durableDependency;
    }),
    requiredCapabilities: requiredCapabilities(task),
    privacyClass: input.sensitivity,
    completionAuthority: "specialist" as const,
    maxAttempts: boundedMaxAttempts(input.attemptLimits?.[task.id]),
  }));
  const verificationTaskId = durableTaskId(
    input.runId,
    DURABLE_VERIFICATION_TASK_ID,
  );
  return [
    ...specialistTasks,
    {
      taskId: verificationTaskId,
      title: "Verify specialist evidence",
      role: "verifier",
      dependsOn: specialistTasks.map((task) => task.taskId),
      requiredCapabilities: ["json"],
      privacyClass: input.sensitivity,
      completionAuthority: "specialist",
      maxAttempts: boundedMaxAttempts(
        input.attemptLimits?.[DURABLE_VERIFICATION_TASK_ID],
      ),
    },
    {
      taskId: durableTaskId(input.runId, DURABLE_SYNTHESIS_TASK_ID),
      title: "Synthesize final response",
      role: "synthesizer",
      dependsOn: [verificationTaskId],
      requiredCapabilities: ["text"],
      privacyClass: input.sensitivity,
      completionAuthority: "specialist",
      maxAttempts: boundedMaxAttempts(
        input.attemptLimits?.[DURABLE_SYNTHESIS_TASK_ID],
      ),
    },
  ];
}

function requiredCapabilities(task: WorkTask): string[] {
  if (task.role === "coder") return ["workspace"];
  if (task.role === "verifier") return ["json"];
  return ["text"];
}

function boundedMaxAttempts(value: number | undefined): number {
  return Math.min(10, Math.max(1, positiveInteger(value) ?? 2));
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0
    ? value
    : undefined;
}

import type { WorkPlan } from "../../core/types";
import { AgentHostConflictError } from "../errors";
import type { AssistantScheduleComposition } from "../schedules/assistant-schedule-protocol";

export const SCHEDULED_WORK_SPECIALIST_ROLES = [
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
] as const;

export type ScheduledWorkSpecialistRole =
  (typeof SCHEDULED_WORK_SPECIALIST_ROLES)[number];
export type ScheduledWorkAgentBinding =
  AssistantScheduleComposition["assignments"][number];

export interface ScheduledWorkBindings {
  main: ScheduledWorkAgentBinding;
  verifier: ScheduledWorkAgentBinding;
  specialists: Array<
    ScheduledWorkAgentBinding & { role: ScheduledWorkSpecialistRole }
  >;
}

/**
 * Fail-closed role contract for scheduled Work. Legacy aliases are deliberately
 * not accepted because the frozen role is part of exact dispatch provenance.
 */
export function scheduledWorkBindings(
  composition: AssistantScheduleComposition,
): ScheduledWorkBindings {
  const supported = new Set<string>([
    "main",
    "verifier",
    ...SCHEDULED_WORK_SPECIALIST_ROLES,
  ]);
  if (composition.assignments.some((binding) => !supported.has(binding.role))) {
    throw new AgentHostConflictError(
      "Scheduled Work contains an unsupported or legacy Agent role.",
    );
  }
  const main = composition.assignments.filter((binding) => binding.role === "main");
  const verifier = composition.assignments.filter(
    (binding) => binding.role === "verifier",
  );
  const specialists = composition.assignments.filter(
    (binding): binding is ScheduledWorkAgentBinding & {
      role: ScheduledWorkSpecialistRole;
    } => SCHEDULED_WORK_SPECIALIST_ROLES.includes(
      binding.role as ScheduledWorkSpecialistRole,
    ),
  );
  if (main.length !== 1 || verifier.length !== 1 || specialists.length < 1) {
    throw new AgentHostConflictError(
      "Scheduled Work requires exactly one main Agent, one verifier, and at least one supported specialist.",
    );
  }
  return { main: main[0]!, verifier: verifier[0]!, specialists };
}

export function scheduledWorkPlanTaskId(
  role: ScheduledWorkSpecialistRole,
): string {
  return `scheduled-${role}`;
}

/** Creates the Web WorkPlan projection shared by Host composition and adoption. */
export function scheduledWorkPlan(
  composition: AssistantScheduleComposition,
  summary: string,
): WorkPlan {
  const { specialists } = scheduledWorkBindings(composition);
  return {
    summary,
    tasks: specialists.map((binding) => ({
      id: scheduledWorkPlanTaskId(binding.role),
      title: `Scheduled ${binding.role} task`,
      description: `Complete the frozen scheduled ${binding.role} assignment.`,
      role: binding.role,
      dependsOn: [],
    })),
  };
}

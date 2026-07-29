import { z } from "zod";

import { payloadHash } from "../canonical";
import { AgentHostError } from "../errors";

export const ORCHESTRATION_PROTOCOL_VERSION = 1 as const;

const identifier = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const capability = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z][a-z0-9.-]{0,99}$/u);
const privacy = z.enum([
  "public",
  "internal",
  "confidential",
  "restricted",
]);

export const orchestrationTaskProposalSchema = z
  .object({
    taskId: identifier,
    title: z.string().trim().min(1).max(500),
    role: identifier,
    dependsOn: z.array(identifier).max(64),
    requiredCapabilities: z.array(capability).max(32),
    privacyClass: privacy,
    completionAuthority: z.enum([
      "specialist",
      "verifier",
      "main-agent",
    ]),
    maxAttempts: z.number().int().min(1).max(10),
  })
  .strict();

export const orchestrationPlanProposalSchema = z
  .object({
    protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
    runId: identifier,
    revision: z.number().int().positive().safe(),
    proposedByAgentId: identifier,
    summary: z.string().trim().min(1).max(4_000),
    tasks: z.array(orchestrationTaskProposalSchema).min(1).max(64),
  })
  .strict();

export type OrchestrationPlanProposal = z.infer<
  typeof orchestrationPlanProposalSchema
>;
export type OrchestrationTaskProposal = z.infer<
  typeof orchestrationTaskProposalSchema
>;

export function validateOrchestrationPlan(
  value: unknown,
): OrchestrationPlanProposal {
  const plan = orchestrationPlanProposalSchema.parse(value);
  const byId = new Map<string, OrchestrationTaskProposal>();
  for (const task of plan.tasks) {
    if (byId.has(task.taskId)) {
      throw planError("orchestration_task_duplicate");
    }
    if (new Set(task.dependsOn).size !== task.dependsOn.length) {
      throw planError("orchestration_dependency_duplicate");
    }
    byId.set(task.taskId, task);
  }
  for (const task of plan.tasks) {
    for (const dependency of task.dependsOn) {
      if (dependency === task.taskId) {
        throw planError("orchestration_dependency_self");
      }
      if (!byId.has(dependency)) {
        throw planError("orchestration_dependency_missing");
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (taskId: string) => {
    if (visited.has(taskId)) return;
    if (visiting.has(taskId)) {
      throw planError("orchestration_dependency_cycle");
    }
    visiting.add(taskId);
    for (const dependency of byId.get(taskId)!.dependsOn) visit(dependency);
    visiting.delete(taskId);
    visited.add(taskId);
  };
  for (const task of plan.tasks) visit(task.taskId);
  return plan;
}

export const mainAgentDecisionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
      kind: z.literal("direct"),
      response: z.string().trim().min(1).max(100_000),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
      kind: z.literal("delegate"),
      plan: orchestrationPlanProposalSchema,
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
      kind: z.literal("clarify"),
      question: z.string().trim().min(1).max(4_000),
      requestHash: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(ORCHESTRATION_PROTOCOL_VERSION),
      kind: z.literal("approval"),
      actionSummary: z.string().trim().min(1).max(4_000),
      payloadHash: z.string().regex(/^[a-f0-9]{64}$/u),
      riskLevel: z.enum(["R1", "R2", "R3"]),
    })
    .strict(),
]);

export type MainAgentDecision = z.infer<typeof mainAgentDecisionSchema>;

export function validateMainAgentDecision(
  mode: "chat" | "work",
  value: unknown,
): MainAgentDecision {
  const decision = mainAgentDecisionSchema.parse(value);
  if (mode === "chat" && decision.kind === "delegate") {
    throw planError("chat_delegation_forbidden");
  }
  if (decision.kind === "delegate") {
    validateOrchestrationPlan(decision.plan);
  }
  return decision;
}

export const routeCandidateSchema = z
  .object({
    profileId: identifier,
    providerConnectionId: identifier,
    providerConnectionRevision: z.number().int().positive().safe(),
    modelProfileId: identifier,
    modelProfileRevision: z.number().int().positive().safe(),
    model: z.string().trim().min(1).max(300),
    capabilities: z.array(capability).max(64),
    maximumPrivacyClass: privacy,
    local: z.boolean(),
    enabled: z.boolean(),
    health: z.enum(["ready", "degraded", "unavailable"]),
    circuit: z.enum(["closed", "half-open", "open"]),
    quotaAvailable: z.boolean(),
    concurrencyAvailable: z.boolean(),
    estimatedCostMicrousd: z.number().int().nonnegative().safe().optional(),
    expectedLatencyMs: z.number().int().positive().safe(),
    reliabilityPermille: z.number().int().min(0).max(1_000),
    reasoningEfforts: z
      .array(
        z.enum([
          "auto",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ]),
      )
      .min(1)
      .max(8),
  })
  .strict();

export const routeRequestSchema = z
  .object({
    requiredCapabilities: z.array(capability).max(32),
    privacyClass: privacy,
    localOnly: z.boolean(),
    reasoningEffort: z.enum([
      "auto",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]),
    policy: z.enum(["economy", "balanced", "quality", "fast"]),
    budgetRemainingMicrousd: z.number().int().nonnegative().safe().optional(),
    manualProfileId: identifier.optional(),
  })
  .strict();

export type RouteCandidate = z.infer<typeof routeCandidateSchema>;
export type OrchestrationRouteRequest = z.infer<typeof routeRequestSchema>;

export interface DeterministicRouteDecision {
  selectionMode: "manual" | "auto";
  selected: RouteCandidate;
  hardConstraintsHash: string;
  candidateSetHash: string;
  selectedProfileHash: string;
  reasonCode: string;
}

export function selectDeterministicRoute(
  requestValue: unknown,
  candidateValues: readonly unknown[],
): DeterministicRouteDecision {
  const request = routeRequestSchema.parse(requestValue);
  const candidates = candidateValues.map((value) =>
    routeCandidateSchema.parse(value),
  );
  const profileIds = new Set<string>();
  for (const candidate of candidates) {
    if (profileIds.has(candidate.profileId)) {
      throw planError("routing_candidate_duplicate");
    }
    profileIds.add(candidate.profileId);
  }
  const eligible = candidates.filter((candidate) =>
    eligibleCandidate(request, candidate),
  );
  let selected: RouteCandidate | undefined;
  let selectionMode: "manual" | "auto";
  if (request.manualProfileId) {
    selectionMode = "manual";
    selected = eligible.find(
      (candidate) => candidate.profileId === request.manualProfileId,
    );
    if (!selected) throw planError("manual_route_ineligible", 409);
  } else {
    selectionMode = "auto";
    selected = [...eligible].sort((left, right) =>
      compareCandidate(request.policy, left, right),
    )[0];
    if (!selected) throw planError("no_eligible_route", 503);
  }
  const hardConstraints = {
    requiredCapabilities: [...request.requiredCapabilities].sort(),
    privacyClass: request.privacyClass,
    localOnly: request.localOnly,
    reasoningEffort: request.reasoningEffort,
    budgetRemainingMicrousd: request.budgetRemainingMicrousd ?? null,
  };
  return {
    selectionMode,
    selected,
    hardConstraintsHash: payloadHash(hardConstraints),
    candidateSetHash: payloadHash(
      [...candidates].sort((a, b) =>
        a.profileId.localeCompare(b.profileId),
      ),
    ),
    selectedProfileHash: payloadHash(selected),
    reasonCode:
      selectionMode === "manual"
        ? "manual_exact_eligible"
        : `auto_${request.policy}`,
  };
}

function eligibleCandidate(
  request: OrchestrationRouteRequest,
  candidate: RouteCandidate,
): boolean {
  const required = new Set(request.requiredCapabilities);
  const provided = new Set(candidate.capabilities);
  const privacyRank = [
    "public",
    "internal",
    "confidential",
    "restricted",
  ];
  return (
    candidate.enabled &&
    candidate.health === "ready" &&
    candidate.circuit !== "open" &&
    candidate.quotaAvailable &&
    candidate.concurrencyAvailable &&
    (!request.localOnly || candidate.local) &&
    (request.privacyClass !== "restricted" || candidate.local) &&
    privacyRank.indexOf(candidate.maximumPrivacyClass) >=
      privacyRank.indexOf(request.privacyClass) &&
    [...required].every((item) => provided.has(item)) &&
    candidate.reasoningEfforts.includes(request.reasoningEffort) &&
    (request.budgetRemainingMicrousd === undefined ||
      (candidate.estimatedCostMicrousd !== undefined &&
        candidate.estimatedCostMicrousd <=
          request.budgetRemainingMicrousd))
  );
}

function compareCandidate(
  policy: OrchestrationRouteRequest["policy"],
  left: RouteCandidate,
  right: RouteCandidate,
): number {
  const cost = (candidate: RouteCandidate) =>
    candidate.estimatedCostMicrousd ?? Number.MAX_SAFE_INTEGER;
  const compare =
    policy === "economy"
      ? cost(left) - cost(right) ||
        right.reliabilityPermille - left.reliabilityPermille ||
        left.expectedLatencyMs - right.expectedLatencyMs
      : policy === "fast"
        ? left.expectedLatencyMs - right.expectedLatencyMs ||
          right.reliabilityPermille - left.reliabilityPermille ||
          cost(left) - cost(right)
        : policy === "quality"
          ? right.reliabilityPermille - left.reliabilityPermille ||
            left.expectedLatencyMs - right.expectedLatencyMs ||
            cost(left) - cost(right)
          : balancedScore(left) - balancedScore(right);
  return compare || left.profileId.localeCompare(right.profileId);
}

function balancedScore(candidate: RouteCandidate): number {
  const cost = Math.min(
    candidate.estimatedCostMicrousd ?? 10_000_000,
    10_000_000,
  );
  return (
    cost +
    candidate.expectedLatencyMs * 1_000 +
    (1_000 - candidate.reliabilityPermille) * 100_000
  );
}

function planError(code: string, status = 400): AgentHostError {
  return new AgentHostError(
    code,
    "The orchestration contract was rejected.",
    status,
  );
}

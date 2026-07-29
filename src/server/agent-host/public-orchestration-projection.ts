import { z } from "zod";

import { AgentHostClientError } from "./client";

const id = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const timestamp = z.string().datetime({ offset: true });
const nonnegative = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();

const runSchema = z
  .object({
    run_id: id,
    project_id: id,
    thread_id: id,
    parent_run_id: id.nullable(),
    revision_number: positive,
    state: z.enum([
      "planning",
      "awaiting-approval",
      "queued",
      "running",
      "waiting",
      "paused",
      "verifying",
      "synthesizing",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ]),
    current_plan_revision: nonnegative,
    budget_limit_microusd: nonnegative.nullable(),
    budget_reserved_microusd: nonnegative,
    budget_settled_microusd: nonnegative,
    created_at: timestamp,
    updated_at: timestamp,
    terminal_at: timestamp.nullable(),
  })
  .passthrough();

const taskSchema = z
  .object({
    run_id: id,
    plan_revision: positive,
    task_id: id,
    role: id,
    state: z.enum([
      "blocked",
      "ready",
      "dispatching",
      "running",
      "waiting",
      "verifying",
      "completed",
      "failed",
      "skipped",
      "cancelled",
      "interrupted",
    ]),
    max_attempts: positive,
    current_attempt_number: nonnegative,
    task_version: positive,
    created_at: timestamp,
    updated_at: timestamp,
    terminal_at: timestamp.nullable(),
  })
  .passthrough();

const attemptSchema = z
  .object({
    attempt_id: id,
    run_id: id,
    plan_revision: positive,
    task_id: id,
    attempt_number: positive,
    agent_definition_id: id,
    agent_definition_revision: positive,
    provider_connection_id: id,
    provider_connection_revision: positive,
    model_profile_id: id,
    model_profile_revision: positive,
    runtime_profile_id: id.nullable(),
    runtime_profile_revision: positive.nullable(),
    reasoning_effort: z.enum([
      "auto",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]),
    state: z.enum([
      "reserved",
      "dispatched",
      "running",
      "waiting",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
      "stale",
    ]),
    failure_code: id.nullable(),
    created_at: timestamp,
    updated_at: timestamp,
    terminal_at: timestamp.nullable(),
  })
  .passthrough();

const gateSchema = z
  .object({
    gate_id: id,
    run_id: id,
    plan_revision: positive,
    task_id: id.nullable(),
    gate_kind: z.enum(["clarification", "approval", "budget", "replan"]),
    state: z.enum(["open", "resolved", "rejected"]),
    gate_version: positive,
    created_at: timestamp,
    updated_at: timestamp,
    resolved_at: timestamp.nullable(),
  })
  .passthrough();

const usageSchema = z
  .object({
    usage_id: id,
    attempt_id: id,
    source: z.enum(["provider", "runtime", "estimated", "unavailable"]),
    state: z.enum(["reserved", "settled"]),
    input_tokens: nonnegative.nullable(),
    output_tokens: nonnegative.nullable(),
    total_tokens: nonnegative.nullable(),
    cost_microusd: nonnegative.nullable(),
    reservation_microusd: nonnegative,
    created_at: timestamp,
    settled_at: timestamp.nullable(),
  })
  .passthrough();

const snapshotSchema = z
  .object({
    run: runSchema,
    tasks: z.array(taskSchema).max(1_000),
    attempts: z.array(attemptSchema).max(10_000),
    gates: z.array(gateSchema).max(1_000),
    usage: z.array(usageSchema).max(20_000),
  })
  .passthrough();

export interface PublicOrchestrationSnapshot {
  schemaVersion: 1;
  run: {
    runId: string;
    projectId: string;
    threadId: string;
    parentRunId?: string;
    revisionNumber: number;
    state: z.infer<typeof runSchema>["state"];
    currentPlanRevision: number;
    budgetLimitMicrousd?: number;
    budgetReservedMicrousd: number;
    budgetSettledMicrousd: number;
    createdAt: string;
    updatedAt: string;
    terminalAt?: string;
  };
  tasks: Array<{
    taskId: string;
    planRevision: number;
    role: string;
    state: z.infer<typeof taskSchema>["state"];
    maxAttempts: number;
    currentAttemptNumber: number;
    taskVersion: number;
    createdAt: string;
    updatedAt: string;
    terminalAt?: string;
  }>;
  attempts: Array<{
    attemptId: string;
    taskId: string;
    planRevision: number;
    attemptNumber: number;
    agentDefinitionId: string;
    agentDefinitionRevision: number;
    providerConnectionId: string;
    providerConnectionRevision: number;
    modelProfileId: string;
    modelProfileRevision: number;
    runtimeProfileId?: string;
    runtimeProfileRevision?: number;
    reasoningEffort: z.infer<typeof attemptSchema>["reasoning_effort"];
    state: z.infer<typeof attemptSchema>["state"];
    failureCode?: string;
    createdAt: string;
    updatedAt: string;
    terminalAt?: string;
  }>;
  gates: Array<{
    gateId: string;
    taskId?: string;
    planRevision: number;
    kind: z.infer<typeof gateSchema>["gate_kind"];
    state: z.infer<typeof gateSchema>["state"];
    version: number;
    createdAt: string;
    updatedAt: string;
    resolvedAt?: string;
  }>;
  usage: Array<{
    usageId: string;
    attemptId: string;
    source: z.infer<typeof usageSchema>["source"];
    state: z.infer<typeof usageSchema>["state"];
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costMicrousd?: number;
    reservationMicrousd: number;
    createdAt: string;
    settledAt?: string;
  }>;
}

export function toPublicOrchestrationSnapshot(
  value: unknown,
  expected: {
    runId: string;
    projectId: string;
    threadId: string;
  },
): PublicOrchestrationSnapshot {
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) {
    throw protocolError("Agent Host returned an invalid orchestration snapshot.");
  }
  const snapshot = parsed.data;
  if (
    snapshot.run.run_id !== expected.runId ||
    snapshot.run.project_id !== expected.projectId ||
    snapshot.run.thread_id !== expected.threadId ||
    snapshot.tasks.some((task) => task.run_id !== expected.runId) ||
    snapshot.attempts.some((attempt) => attempt.run_id !== expected.runId) ||
    snapshot.gates.some((gate) => gate.run_id !== expected.runId)
  ) {
    throw protocolError("Agent Host orchestration ownership does not match this Run.");
  }
  const taskIds = new Set(snapshot.tasks.map((task) => task.task_id));
  const attemptIds = new Set(
    snapshot.attempts.map((attempt) => attempt.attempt_id),
  );
  if (
    snapshot.attempts.some((attempt) => !taskIds.has(attempt.task_id)) ||
    snapshot.gates.some((gate) => gate.task_id && !taskIds.has(gate.task_id)) ||
    snapshot.usage.some((usage) => !attemptIds.has(usage.attempt_id))
  ) {
    throw protocolError("Agent Host orchestration references are inconsistent.");
  }
  return {
    schemaVersion: 1,
    run: {
      runId: snapshot.run.run_id,
      projectId: snapshot.run.project_id,
      threadId: snapshot.run.thread_id,
      ...(snapshot.run.parent_run_id
        ? { parentRunId: snapshot.run.parent_run_id }
        : {}),
      revisionNumber: snapshot.run.revision_number,
      state: snapshot.run.state,
      currentPlanRevision: snapshot.run.current_plan_revision,
      ...(snapshot.run.budget_limit_microusd === null
        ? {}
        : { budgetLimitMicrousd: snapshot.run.budget_limit_microusd }),
      budgetReservedMicrousd: snapshot.run.budget_reserved_microusd,
      budgetSettledMicrousd: snapshot.run.budget_settled_microusd,
      createdAt: snapshot.run.created_at,
      updatedAt: snapshot.run.updated_at,
      ...(snapshot.run.terminal_at
        ? { terminalAt: snapshot.run.terminal_at }
        : {}),
    },
    tasks: snapshot.tasks.map((task) => ({
      taskId: task.task_id,
      planRevision: task.plan_revision,
      role: task.role,
      state: task.state,
      maxAttempts: task.max_attempts,
      currentAttemptNumber: task.current_attempt_number,
      taskVersion: task.task_version,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
      ...(task.terminal_at ? { terminalAt: task.terminal_at } : {}),
    })),
    attempts: snapshot.attempts.map((attempt) => ({
      attemptId: attempt.attempt_id,
      taskId: attempt.task_id,
      planRevision: attempt.plan_revision,
      attemptNumber: attempt.attempt_number,
      agentDefinitionId: attempt.agent_definition_id,
      agentDefinitionRevision: attempt.agent_definition_revision,
      providerConnectionId: attempt.provider_connection_id,
      providerConnectionRevision: attempt.provider_connection_revision,
      modelProfileId: attempt.model_profile_id,
      modelProfileRevision: attempt.model_profile_revision,
      ...(attempt.runtime_profile_id
        ? { runtimeProfileId: attempt.runtime_profile_id }
        : {}),
      ...(attempt.runtime_profile_revision
        ? { runtimeProfileRevision: attempt.runtime_profile_revision }
        : {}),
      reasoningEffort: attempt.reasoning_effort,
      state: attempt.state,
      ...(attempt.failure_code ? { failureCode: attempt.failure_code } : {}),
      createdAt: attempt.created_at,
      updatedAt: attempt.updated_at,
      ...(attempt.terminal_at ? { terminalAt: attempt.terminal_at } : {}),
    })),
    gates: snapshot.gates.map((gate) => ({
      gateId: gate.gate_id,
      ...(gate.task_id ? { taskId: gate.task_id } : {}),
      planRevision: gate.plan_revision,
      kind: gate.gate_kind,
      state: gate.state,
      version: gate.gate_version,
      createdAt: gate.created_at,
      updatedAt: gate.updated_at,
      ...(gate.resolved_at ? { resolvedAt: gate.resolved_at } : {}),
    })),
    usage: snapshot.usage.map((usage) => ({
      usageId: usage.usage_id,
      attemptId: usage.attempt_id,
      source: usage.source,
      state: usage.state,
      ...(usage.input_tokens === null
        ? {}
        : { inputTokens: usage.input_tokens }),
      ...(usage.output_tokens === null
        ? {}
        : { outputTokens: usage.output_tokens }),
      ...(usage.total_tokens === null
        ? {}
        : { totalTokens: usage.total_tokens }),
      ...(usage.cost_microusd === null
        ? {}
        : { costMicrousd: usage.cost_microusd }),
      reservationMicrousd: usage.reservation_microusd,
      createdAt: usage.created_at,
      ...(usage.settled_at ? { settledAt: usage.settled_at } : {}),
    })),
  };
}

function protocolError(message: string): AgentHostClientError {
  return new AgentHostClientError("protocol_error", message, 502);
}

import { payloadHash, sha256 } from "@/agent-host/canonical";
import type { OrchestrationHostCommand } from "@/agent-host/orchestration/orchestration-host-protocol";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@/agent-host/orchestration/orchestration-protocol-v1";
import type {
  ModelResponse,
  Sensitivity,
  WorkPlan,
  WorkRun,
  WorkTask,
} from "@/core/types";
import type {
  DurableAttemptLifecycle,
  DurableAttemptReservation,
  WorkAgentModelSelection,
} from "@/server/orchestrator";
import type { RouteRequest, RoutingDecision, RoutingPolicy } from "@/server/router";
import type { AgentHostClient } from "./client";
import {
  DURABLE_SYNTHESIS_TASK_ID,
  DURABLE_VERIFICATION_TASK_ID,
} from "./durable-work-contract";

interface SnapshotTask {
  run_id: string;
  plan_revision: number;
  task_id: string;
  state: string;
  current_attempt_number: number;
  task_version: number;
}

interface SnapshotRun {
  run_id: string;
  budget_limit_microusd: number | null;
  budget_reserved_microusd: number;
  budget_settled_microusd: number;
}

interface OrchestrationSnapshot {
  run: SnapshotRun;
  tasks: SnapshotTask[];
}

export interface DurableRunCreationInput {
  run: WorkRun;
  budgetUsd?: number;
  policy?: RoutingPolicy;
}

export interface DurablePlanInput {
  run: WorkRun;
  plan: WorkPlan;
  proposedByAgentId?: string;
  attemptLimits?: Readonly<Record<string, number>>;
}

export interface DurableClarificationInput {
  runId: string;
  gateId: string;
  requestHash: string;
}

/**
 * Bridges the Web Work projection to Agent Host's durable v8 journal.
 *
 * Prompt text and model output are represented only by hashes. The Host owns
 * lifecycle, dispatch fencing, exact model/Agent provenance and usage
 * settlement; AriJsonStore remains a user-facing compatibility projection.
 */
export class AgentHostDurableWorkCoordinator implements DurableAttemptLifecycle {
  constructor(
    private readonly host: Pick<
      AgentHostClient,
      "orchestrationCommand" | "orchestrationSnapshot"
    >,
    private readonly ownerHostId = "ari-web-gateway",
  ) {}

  async createRun(input: DurableRunCreationInput): Promise<void> {
    const timestamp = new Date().toISOString();
    const metadata = input.run.metadata ?? {};
    const parentRunId =
      typeof metadata.parentRunId === "string" ? metadata.parentRunId : undefined;
    const revisionNumber = positiveInteger(metadata.revisionNumber) ?? 1;
    await this.command(
      {
        kind: "run.create",
        runId: input.run.id,
        projectId: input.run.projectId,
        threadId: input.run.threadId,
        ...(parentRunId ? { parentRunId } : {}),
        revisionNumber,
        requestHash: payloadHash({
          objective: input.run.objective,
          requestedByMessageId: input.run.requestedByMessageId,
        }),
        policySnapshotHash: payloadHash({
          approvalRequired: input.run.approvalRequired,
          policy: input.policy ?? "balanced",
          sensitivity: input.run.sensitivity,
        }),
        ...(input.budgetUsd === undefined
          ? {}
          : { budgetLimitMicrousd: usdToMicrousd(input.budgetUsd) }),
        timestamp,
      },
      `run-create:${input.run.id}`,
    );
  }

  async proposePlan(input: DurablePlanInput): Promise<void> {
    const timestamp = new Date().toISOString();
    const mapped = new Map(
      input.plan.tasks.map((task) => [task.id, durableTaskId(input.run.id, task.id)]),
    );
    const verificationTaskId = durableTaskId(
      input.run.id,
      DURABLE_VERIFICATION_TASK_ID,
    );
    const synthesisTaskId = durableTaskId(
      input.run.id,
      DURABLE_SYNTHESIS_TASK_ID,
    );
    await this.command(
      {
        kind: "plan.propose",
        plan: {
          protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          runId: input.run.id,
          revision: 1,
          proposedByAgentId: safeId(
            input.proposedByAgentId ?? "agent:system:main",
            "agent",
          ),
          summary: input.plan.summary,
          tasks: [
            ...input.plan.tasks.map((task) => ({
              taskId: mapped.get(task.id)!,
              title: task.title,
              role: safeId(task.role, "role"),
              dependsOn: task.dependsOn.map((dependency) => mapped.get(dependency)!),
              requiredCapabilities: requiredCapabilities(task),
              privacyClass: privacyClass(input.run.sensitivity),
              completionAuthority: "specialist" as const,
              maxAttempts: boundedMaxAttempts(input.attemptLimits?.[task.id]),
            })),
            {
              taskId: verificationTaskId,
              title: "Verify specialist evidence",
              role: "verifier",
              dependsOn: [...mapped.values()],
              requiredCapabilities: ["json"],
              privacyClass: privacyClass(input.run.sensitivity),
              completionAuthority: "specialist",
              maxAttempts: boundedMaxAttempts(
                input.attemptLimits?.[DURABLE_VERIFICATION_TASK_ID],
              ),
            },
            {
              taskId: synthesisTaskId,
              title: "Synthesize final response",
              role: "synthesizer",
              dependsOn: [verificationTaskId],
              requiredCapabilities: ["text"],
              privacyClass: privacyClass(input.run.sensitivity),
              completionAuthority: "specialist",
              maxAttempts: boundedMaxAttempts(
                input.attemptLimits?.[DURABLE_SYNTHESIS_TASK_ID],
              ),
            },
          ],
        },
        timestamp,
      },
      `plan-propose:${input.run.id}:1`,
    );
  }

  async approvePlan(runId: string): Promise<void> {
    await this.command(
      {
        kind: "plan.approve",
        runId,
        planRevision: 1,
        timestamp: new Date().toISOString(),
      },
      `plan-approve:${runId}:1`,
    );
  }

  async openClarification(input: DurableClarificationInput): Promise<void> {
    await this.command(
      {
        kind: "gate.open",
        gateId: input.gateId,
        runId: input.runId,
        planRevision: 1,
        gateKind: "clarification",
        requestHash: input.requestHash,
        timestamp: new Date().toISOString(),
      },
      `clarification-open:${input.runId}:${input.gateId}`,
    );
  }

  async resolveClarification(input: DurableClarificationInput & {
    answerHash: string;
  }): Promise<void> {
    await this.command(
      {
        kind: "gate.resolve",
        gateId: input.gateId,
        resolutionHash: input.answerHash,
        accepted: true,
        timestamp: new Date().toISOString(),
      },
      `clarification-resolve:${input.runId}:${input.gateId}:${input.answerHash}`,
    );
  }

  async reserve(input: {
    run: WorkRun;
    task: WorkTask;
    selection: WorkAgentModelSelection;
    route: RoutingDecision;
    routeRequest: RouteRequest;
    invocationAttempt: number;
  }): Promise<DurableAttemptReservation> {
    if (
      input.route.providerId !== input.selection.providerId ||
      input.route.model !== input.selection.model
    ) {
      throw new Error("The durable dispatch route does not match the selected Agent model.");
    }
    if (
      !input.selection.modelProfileId ||
      !input.selection.modelProfileRevision ||
      !input.selection.ownerProfileId ||
      !input.selection.ownerProfileRevision ||
      !input.selection.capabilities ||
      !input.selection.reasoningEfforts ||
      !input.selection.maxSensitivity ||
      typeof input.selection.local !== "boolean"
    ) {
      throw new Error("The selected Agent is missing durable Registry provenance.");
    }
    if (input.selection.managedToolIds?.length && !input.selection.packageBinding) {
      throw new Error("Managed Tool grants require an immutable Agent package binding.");
    }
    const snapshot = parseSnapshot(
      await this.host.orchestrationSnapshot(input.run.id),
      input.run.id,
    );
    const taskId = durableTaskId(input.run.id, input.task.id);
    const task = snapshot.tasks.find(
      (candidate) =>
        candidate.plan_revision === 1 && candidate.task_id === taskId,
    );
    if (!task || task.state !== "ready") {
      throw new Error("The durable Work task is not ready for dispatch.");
    }
    const attemptNumber = task.current_attempt_number + 1;
    const attemptId = safeDerivedStorageId(
      "attempt",
      `${input.run.id}\u0000${taskId}\u0000${attemptNumber}`,
    );
    const dispatchId = safeDerivedId(
      "dispatch",
      `${attemptId}\u0000${input.invocationAttempt}`,
    );
    const required = requiredCapabilities(input.task);
    const capabilities = [...new Set([
      ...input.selection.capabilities,
      ...required,
    ])].sort();
    const estimatedCostMicrousd =
      input.route.estimatedCostUsd === undefined
        ? undefined
        : usdToMicrousd(input.route.estimatedCostUsd);
    if (
      snapshot.run.budget_limit_microusd !== null &&
      estimatedCostMicrousd === undefined
    ) {
      throw new Error(
        "A budgeted durable Work dispatch requires a configured cost estimate.",
      );
    }
    const remainingBudget =
      snapshot.run.budget_limit_microusd === null
        ? undefined
        : Math.max(
            0,
            snapshot.run.budget_limit_microusd -
              snapshot.run.budget_reserved_microusd -
              snapshot.run.budget_settled_microusd,
          );
    const timestamp = new Date().toISOString();
    const schedulerEpoch = 1;
    const candidate = {
      profileId: safeId(input.selection.modelProfileId, "model-profile"),
      providerConnectionId: safeId(
        input.selection.ownerProfileId,
        "provider-owner",
      ),
      providerConnectionRevision: input.selection.ownerProfileRevision,
      modelProfileId: safeId(input.selection.modelProfileId, "model-profile"),
      modelProfileRevision: input.selection.modelProfileRevision,
      model: input.selection.model,
      capabilities,
      maximumPrivacyClass: privacyClass(input.selection.maxSensitivity),
      local: input.selection.local,
      enabled: true,
      health: "ready" as const,
      circuit: "closed" as const,
      quotaAvailable: true,
      concurrencyAvailable: true,
      ...(estimatedCostMicrousd === undefined
        ? {}
        : { estimatedCostMicrousd }),
      // Unknown telemetry is represented pessimistically rather than as a
      // measured latency/reliability claim. Manual exact routing ignores rank.
      expectedLatencyMs: Number.MAX_SAFE_INTEGER,
      reliabilityPermille: 0,
      reasoningEfforts: normalizedReasoningEfforts(input.selection),
    };
    await this.command(
      {
        kind: "attempt.reserve",
        attemptId,
        dispatchId,
        runId: input.run.id,
        planRevision: 1,
        taskId,
        expectedTaskVersion: task.task_version,
        agentDefinitionId: safeId(
          input.selection.agentDefinitionId,
          "agent-definition",
        ),
        agentDefinitionRevision: input.selection.agentDefinitionRevision,
        ...(input.selection.runtimeProfileId
          ? {
              runtimeProfileId: safeId(
                input.selection.runtimeProfileId,
                "runtime-profile",
              ),
              runtimeProfileRevision: input.selection.runtimeProfileRevision,
            }
          : {}),
        reasoningEffort: input.selection.reasoningEffort ?? "auto",
        routeRequest: {
          requiredCapabilities: required,
          privacyClass: privacyClass(input.run.sensitivity),
          localOnly: input.route.policy === "local-only",
          reasoningEffort: input.selection.reasoningEffort ?? "auto",
          policy: hostRoutingPolicy(input.route.policy),
          ...(remainingBudget === undefined
            ? {}
            : { budgetRemainingMicrousd: remainingBudget }),
          manualProfileId: candidate.profileId,
        },
        routeCandidates: [candidate],
        ownerHostId: safeId(this.ownerHostId, "owner-host"),
        schedulerEpoch,
        leaseExpiresAtMs: Date.now() + 15 * 60_000,
        timestamp,
      },
      `attempt-reserve:${attemptId}`,
    );
    await this.command(
      {
        kind: "attempt.dispatched",
        attemptId,
        dispatchId,
        schedulerEpoch,
        timestamp: new Date().toISOString(),
      },
      `attempt-dispatched:${attemptId}`,
    );
    await this.command(
      {
        kind: "attempt.running",
        attemptId,
        dispatchId,
        schedulerEpoch,
        timestamp: new Date().toISOString(),
      },
      `attempt-running:${attemptId}`,
    );
    const managedToolProvenance = input.selection.managedToolIds?.length && input.selection.packageBinding
      ? {
          attemptGeneration: attemptNumber,
          packageDigestSha256: input.selection.packageBinding.digestSha256,
          policyHashSha256: payloadHash({
            domain: "ari-managed-tool-policy-v1",
            agentDefinitionId: input.selection.agentDefinitionId,
            agentDefinitionRevision: input.selection.agentDefinitionRevision,
            packageDigestSha256: input.selection.packageBinding.digestSha256,
            permissionPolicyId: input.selection.permissionPolicyId ?? "",
            managedToolIds: [...new Set(input.selection.managedToolIds)].sort(),
            toolAllowlist: [...new Set(input.selection.toolAllowlist ?? [])].sort(),
          }),
        }
      : undefined;
    return { attemptId, dispatchId, schedulerEpoch, ...(managedToolProvenance ? { managedToolProvenance } : {}) };
  }

  async complete(
    reservation: DurableAttemptReservation,
    response: ModelResponse,
  ): Promise<void> {
    const timestamp = new Date().toISOString();
    const source = usageSource(response);
    const costMicrousd =
      response.costSource && response.costSource !== "unavailable"
        ? usdToMicrousd(response.usage.estimatedCostUsd)
        : 0;
    await this.command(
      {
        kind: "usage.settle",
        usageId: safeDerivedId("usage", reservation.attemptId),
        attemptId: reservation.attemptId,
        source,
        ...(source === "unavailable"
          ? {}
          : {
              inputTokens: response.usage.inputTokens,
              outputTokens: response.usage.outputTokens,
              totalTokens: response.usage.totalTokens,
            }),
        costMicrousd,
        timestamp,
      },
      `usage-settle:${reservation.attemptId}`,
    );
    await this.command(
      {
        kind: "attempt.complete",
        attemptId: reservation.attemptId,
        dispatchId: reservation.dispatchId,
        schedulerEpoch: reservation.schedulerEpoch,
        evidenceHash: payloadHash({
          responseId: response.id,
          provider: response.provider,
          model: response.model,
          finishReason: response.finishReason,
          outputHash: sha256(response.text),
        }),
        timestamp: new Date().toISOString(),
      },
      `attempt-complete:${reservation.attemptId}`,
    );
  }

  async fail(
    reservation: DurableAttemptReservation,
    error: unknown,
  ): Promise<void> {
    await this.command(
      {
        kind: "attempt.fail",
        attemptId: reservation.attemptId,
        dispatchId: reservation.dispatchId,
        schedulerEpoch: reservation.schedulerEpoch,
        failureCode: failureCode(error),
        timestamp: new Date().toISOString(),
      },
      `attempt-fail:${reservation.attemptId}`,
    );
  }

  async completeRun(runId: string, result: string): Promise<void> {
    await this.command(
      {
        kind: "run.complete",
        runId,
        finalEvidenceHash: payloadHash({ resultHash: sha256(result) }),
        timestamp: new Date().toISOString(),
      },
      `run-complete:${runId}`,
    );
  }

  async failRun(runId: string, error: unknown): Promise<void> {
    await this.command(
      {
        kind: "run.fail",
        runId,
        failureCode: failureCode(error),
        failureEvidenceHash: payloadHash({
          failureCode: failureCode(error),
        }),
        timestamp: new Date().toISOString(),
      },
      `run-fail:${runId}`,
    );
  }

  async cancelRun(runId: string): Promise<void> {
    await this.command(
      {
        kind: "run.cancel",
        runId,
        timestamp: new Date().toISOString(),
      },
      `run-cancel:${runId}`,
    );
  }

  private async command(
    command: OrchestrationHostCommand,
    idempotencyKey: string,
  ): Promise<unknown> {
    return this.host.orchestrationCommand(command, idempotencyKey);
  }
}

function durableTaskId(runId: string, planTaskId: string): string {
  return safeDerivedId("task", `${runId}\u0000${planTaskId}`);
}

function safeDerivedId(prefix: string, value: string): string {
  return `${prefix}:${sha256(value).slice(0, 48)}`;
}

function safeDerivedStorageId(prefix: string, value: string): string {
  return `${prefix}-${sha256(value).slice(0, 48)}`;
}

function safeId(value: string, prefix: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value)
    ? value
    : safeDerivedId(prefix, value);
}

function requiredCapabilities(task: WorkTask): string[] {
  if (task.role === "coder") return ["workspace"];
  if (task.role === "verifier") return ["json"];
  return ["text"];
}

function normalizedReasoningEfforts(
  selection: WorkAgentModelSelection,
): Array<
  "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra"
> {
  return [...new Set([
    ...(selection.reasoningEfforts ?? []),
    selection.reasoningEffort ?? "auto",
  ])];
}

function privacyClass(
  sensitivity: Sensitivity,
): "public" | "internal" | "confidential" {
  return sensitivity;
}

function hostRoutingPolicy(
  policy: RoutingPolicy,
): "economy" | "balanced" | "quality" | "fast" {
  return policy === "local-only" ? "balanced" : policy;
}

function usageSource(
  response: ModelResponse,
): "provider" | "runtime" | "estimated" | "unavailable" {
  if (response.usageSource === "provider_reported") return "provider";
  if (response.usageSource === "cli_reported") return "runtime";
  if (response.usageSource === "estimated") return "estimated";
  return "unavailable";
}

function usdToMicrousd(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Cost must be a finite nonnegative USD amount.");
  }
  const result = Math.round(value * 1_000_000);
  if (!Number.isSafeInteger(result)) {
    throw new Error("Cost exceeds the durable budget range.");
  }
  return result;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : undefined;
}

function boundedMaxAttempts(value: number | undefined): number {
  return Math.min(10, Math.max(1, positiveInteger(value) ?? 2));
}

function parseSnapshot(value: unknown, runId: string): OrchestrationSnapshot {
  if (!value || typeof value !== "object") {
    throw new Error("Agent Host returned an invalid orchestration snapshot.");
  }
  const root = value as Record<string, unknown>;
  const run = root.run;
  const tasks = root.tasks;
  if (!run || typeof run !== "object" || !Array.isArray(tasks)) {
    throw new Error("Agent Host returned an incomplete orchestration snapshot.");
  }
  const runRecord = run as Record<string, unknown>;
  if (
    runRecord.run_id !== runId ||
    !isNullableNonnegativeInteger(runRecord.budget_limit_microusd) ||
    !isNonnegativeInteger(runRecord.budget_reserved_microusd) ||
    !isNonnegativeInteger(runRecord.budget_settled_microusd)
  ) {
    throw new Error("Agent Host returned an invalid orchestration Run.");
  }
  const parsedTasks = tasks.map((task): SnapshotTask => {
    if (!task || typeof task !== "object") {
      throw new Error("Agent Host returned an invalid orchestration task.");
    }
    const record = task as Record<string, unknown>;
    if (
      record.run_id !== runId ||
      !isPositiveInteger(record.plan_revision) ||
      typeof record.task_id !== "string" ||
      typeof record.state !== "string" ||
      !isNonnegativeInteger(record.current_attempt_number) ||
      !isPositiveInteger(record.task_version)
    ) {
      throw new Error("Agent Host returned an invalid orchestration task.");
    }
    return {
      run_id: runId,
      plan_revision: record.plan_revision,
      task_id: record.task_id,
      state: record.state,
      current_attempt_number: record.current_attempt_number,
      task_version: record.task_version,
    };
  });
  return {
    run: {
      run_id: runId,
      budget_limit_microusd:
        runRecord.budget_limit_microusd as number | null,
      budget_reserved_microusd: runRecord.budget_reserved_microusd,
      budget_settled_microusd: runRecord.budget_settled_microusd,
    },
    tasks: parsedTasks,
  };
}

function isNonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNullableNonnegativeInteger(
  value: unknown,
): value is number | null {
  return value === null || isNonnegativeInteger(value);
}

function failureCode(error: unknown): string {
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Za-z][A-Za-z0-9._:-]{0,80}$/u.test(error.code)
      ? error.code
      : undefined;
  if (code) return safeId(code.toLowerCase(), "failure");
  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9._:-]{0,80}$/u.test(error.name)
      ? error.name
      : "work_execution_failed";
  return safeId(name.toLowerCase(), "failure");
}

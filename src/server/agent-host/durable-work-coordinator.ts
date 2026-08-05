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
  durableTaskId,
  durableWorkTaskGraph,
} from "./durable-work-contract";
import { managedToolPolicyHash } from "./managed-tool-policy";

interface SnapshotTask {
  run_id: string;
  plan_revision: number;
  task_id: string;
  state: string;
  current_attempt_number: number;
  task_version: number;
  role: string;
  title_hash: string;
  required_capabilities_json: string;
  privacy_class: string;
  completion_authority: string;
  max_attempts: number;
}

interface SnapshotRun {
  run_id: string;
  project_id: string;
  thread_id: string;
  request_hash: string;
  policy_snapshot_hash: string;
  state: string;
  current_plan_revision: number;
  budget_limit_microusd: number | null;
  budget_reserved_microusd: number;
  budget_settled_microusd: number;
}

interface SnapshotPlan {
  run_id: string;
  revision: number;
  plan_hash: string;
  proposed_by_agent_id: string;
  state: string;
}

interface SnapshotDependency {
  run_id: string;
  plan_revision: number;
  task_id: string;
  depends_on_task_id: string;
}

interface OrchestrationSnapshot {
  run: SnapshotRun;
  plans: SnapshotPlan[];
  tasks: SnapshotTask[];
  dependencies: SnapshotDependency[];
}

export interface PrecomposedDurableWorkValidationInput {
  runId: string;
  projectId: string;
  threadId: string;
  requestHash: string;
  policySnapshotHash: string;
  budgetLimitMicrousd?: number;
  sensitivity: Sensitivity;
  plan: WorkPlan;
  proposedByAgentId: string;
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

  async durableRunState(runId: string): Promise<string> {
    return parseSnapshot(
      await this.host.orchestrationSnapshot(runId),
      runId,
    ).run.state;
  }

  async proposePlan(input: DurablePlanInput): Promise<void> {
    const timestamp = new Date().toISOString();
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
          tasks: durableWorkTaskGraph({
            runId: input.run.id,
            plan: input.plan,
            sensitivity: input.run.sensitivity,
            attemptLimits: input.attemptLimits,
          }),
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

  /** Verifies, but never mutates, a Host-composed scheduled Run/Plan. */
  async validatePrecomposedRun(
    input: PrecomposedDurableWorkValidationInput,
  ): Promise<void> {
    const snapshot = parseSnapshot(
      await this.host.orchestrationSnapshot(input.runId),
      input.runId,
    );
    const expectedTasks = durableWorkTaskGraph({
      runId: input.runId,
      plan: input.plan,
      sensitivity: input.sensitivity,
    });
    const expectedPlan = {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      runId: input.runId,
      revision: 1,
      proposedByAgentId: input.proposedByAgentId,
      summary: input.plan.summary,
      tasks: expectedTasks,
    };
    const expectedDependencies = expectedTasks
      .flatMap((task) => task.dependsOn.map((dependency) =>
        `${task.taskId}\u0000${dependency}`))
      .sort();
    const actualDependencies = snapshot.dependencies
      .map((dependency) =>
        `${dependency.task_id}\u0000${dependency.depends_on_task_id}`)
      .sort();
    const tasksMatch = snapshot.tasks.length === expectedTasks.length &&
      expectedTasks.every((expected) => {
        const actual = snapshot.tasks.find((task) =>
          task.plan_revision === 1 && task.task_id === expected.taskId);
        const expectedState = expected.dependsOn.length ? "blocked" : "ready";
        return Boolean(
          actual &&
          actual.role === expected.role &&
          actual.title_hash === payloadHash(expected.title) &&
          actual.required_capabilities_json ===
            JSON.stringify([...expected.requiredCapabilities].sort()) &&
          actual.privacy_class === expected.privacyClass &&
          actual.completion_authority === expected.completionAuthority &&
          actual.max_attempts === expected.maxAttempts &&
          actual.current_attempt_number === 0 &&
          actual.state === expectedState,
        );
      });
    const plan = snapshot.plans[0];
    if (
      snapshot.run.project_id !== input.projectId ||
      snapshot.run.thread_id !== input.threadId ||
      snapshot.run.request_hash !== input.requestHash ||
      snapshot.run.policy_snapshot_hash !== input.policySnapshotHash ||
      snapshot.run.state !== "queued" ||
      snapshot.run.current_plan_revision !== 1 ||
      snapshot.run.budget_limit_microusd !==
        (input.budgetLimitMicrousd ?? null) ||
      snapshot.plans.length !== 1 ||
      !plan ||
      plan.revision !== 1 ||
      plan.state !== "approved" ||
      plan.proposed_by_agent_id !== input.proposedByAgentId ||
      plan.plan_hash !== payloadHash(expectedPlan) ||
      !tasksMatch ||
      actualDependencies.length !== expectedDependencies.length ||
      actualDependencies.some((value, index) =>
        value !== expectedDependencies[index])
    ) {
      throw new Error(
        "The Host-composed scheduled Work graph does not match its frozen execution snapshot.",
      );
    }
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
          policyHashSha256: managedToolPolicyHash({
            ...input.selection,
            packageBinding: input.selection.packageBinding,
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
      role: typeof record.role === "string" ? record.role : "",
      title_hash: typeof record.title_hash === "string" ? record.title_hash : "",
      required_capabilities_json:
        typeof record.required_capabilities_json === "string"
          ? record.required_capabilities_json
          : "",
      privacy_class:
        typeof record.privacy_class === "string" ? record.privacy_class : "",
      completion_authority:
        typeof record.completion_authority === "string"
          ? record.completion_authority
          : "",
      max_attempts: isPositiveInteger(record.max_attempts)
        ? record.max_attempts
        : 0,
    };
  });
  const parsedPlans = Array.isArray(root.plans)
    ? root.plans.map((item): SnapshotPlan => {
        if (!item || typeof item !== "object") {
          throw new Error("Agent Host returned an invalid orchestration plan.");
        }
        const record = item as Record<string, unknown>;
        if (
          record.run_id !== runId ||
          !isPositiveInteger(record.revision) ||
          typeof record.plan_hash !== "string" ||
          typeof record.proposed_by_agent_id !== "string" ||
          typeof record.state !== "string"
        ) {
          throw new Error("Agent Host returned an invalid orchestration plan.");
        }
        return {
          run_id: runId,
          revision: record.revision,
          plan_hash: record.plan_hash,
          proposed_by_agent_id: record.proposed_by_agent_id,
          state: record.state,
        };
      })
    : [];
  const parsedDependencies = Array.isArray(root.dependencies)
    ? root.dependencies.map((item): SnapshotDependency => {
        if (!item || typeof item !== "object") {
          throw new Error("Agent Host returned an invalid task dependency.");
        }
        const record = item as Record<string, unknown>;
        if (
          record.run_id !== runId ||
          !isPositiveInteger(record.plan_revision) ||
          typeof record.task_id !== "string" ||
          typeof record.depends_on_task_id !== "string"
        ) {
          throw new Error("Agent Host returned an invalid task dependency.");
        }
        return {
          run_id: runId,
          plan_revision: record.plan_revision,
          task_id: record.task_id,
          depends_on_task_id: record.depends_on_task_id,
        };
      })
    : [];
  return {
    run: {
      run_id: runId,
      project_id:
        typeof runRecord.project_id === "string" ? runRecord.project_id : "",
      thread_id:
        typeof runRecord.thread_id === "string" ? runRecord.thread_id : "",
      request_hash:
        typeof runRecord.request_hash === "string" ? runRecord.request_hash : "",
      policy_snapshot_hash:
        typeof runRecord.policy_snapshot_hash === "string"
          ? runRecord.policy_snapshot_hash
          : "",
      state: typeof runRecord.state === "string" ? runRecord.state : "",
      current_plan_revision: isNonnegativeInteger(
        runRecord.current_plan_revision,
      )
        ? runRecord.current_plan_revision
        : 0,
      budget_limit_microusd:
        runRecord.budget_limit_microusd as number | null,
      budget_reserved_microusd: runRecord.budget_reserved_microusd,
      budget_settled_microusd: runRecord.budget_settled_microusd,
    },
    plans: parsedPlans,
    tasks: parsedTasks,
    dependencies: parsedDependencies,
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

import Database from "better-sqlite3";

import { canonicalJson, payloadHash } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import {
  selectDeterministicRoute,
  validateOrchestrationPlan,
  type DeterministicRouteDecision,
  type OrchestrationPlanProposal,
} from "./orchestration-protocol-v1";

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const HASH = /^[a-f0-9]{64}$/u;

export interface CreateOrchestrationRunInput {
  runId: string;
  projectId: string;
  threadId: string;
  parentRunId?: string;
  revisionNumber?: number;
  requestHash: string;
  policySnapshotHash: string;
  budgetLimitMicrousd?: number;
  timestamp: string;
}

export interface ReserveOrchestrationAttemptInput {
  attemptId: string;
  dispatchId: string;
  runId: string;
  planRevision: number;
  taskId: string;
  expectedTaskVersion: number;
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  runtimeProfileId?: string;
  runtimeProfileRevision?: number;
  reasoningEffort:
    | "auto"
    | "minimal"
    | "low"
    | "medium"
    | "high"
    | "xhigh"
    | "max"
    | "ultra";
  routeRequest: unknown;
  routeCandidates: readonly unknown[];
  ownerHostId: string;
  schedulerEpoch: number;
  leaseExpiresAtMs: number;
  timestamp: string;
}

export interface AttemptCompletionInput {
  attemptId: string;
  dispatchId: string;
  schedulerEpoch: number;
  evidenceHash: string;
  timestamp: string;
}

export interface AttemptFailureInput {
  attemptId: string;
  dispatchId: string;
  schedulerEpoch: number;
  failureCode: string;
  timestamp: string;
}

export interface AttemptRecordV8 {
  attemptId: string;
  dispatchId: string;
  runId: string;
  planRevision: number;
  taskId: string;
  attemptNumber: number;
  state: string;
  schedulerEpoch: number;
  attemptVersion: number;
}

interface TaskRow {
  run_id: string;
  plan_revision: number;
  task_id: string;
  completion_authority: "specialist" | "verifier" | "main-agent";
  state: string;
  max_attempts: number;
  current_attempt_number: number;
  task_version: number;
}

interface AttemptRow {
  attempt_id: string;
  run_id: string;
  plan_revision: number;
  task_id: string;
  attempt_number: number;
  dispatch_id: string;
  state: string;
  scheduler_epoch: number;
  attempt_version: number;
}

export class DurableOrchestrationJournalV8 {
  constructor(private readonly database: Database.Database) {}

  createRun(input: CreateOrchestrationRunInput): void {
    assertId(input.runId);
    assertId(input.projectId);
    assertId(input.threadId);
    assertHash(input.requestHash);
    assertHash(input.policySnapshotHash);
    assertTimestamp(input.timestamp);
    if (input.budgetLimitMicrousd !== undefined) {
      assertNonnegative(input.budgetLimitMicrousd);
    }
    const revisionNumber = input.revisionNumber ?? 1;
    assertPositive(revisionNumber);
    this.transaction(() => {
      if (input.parentRunId) {
        assertId(input.parentRunId);
        const parent = this.database
          .prepare(
            `SELECT project_id, thread_id, revision_number
             FROM orchestration_runs_v8 WHERE run_id = ?`,
          )
          .get(input.parentRunId) as
          | {
              project_id: string;
              thread_id: string;
              revision_number: number;
            }
          | undefined;
        if (
          !parent ||
          parent.project_id !== input.projectId ||
          parent.thread_id !== input.threadId ||
          revisionNumber !== parent.revision_number + 1
        ) {
          throw conflict("The revision Run lineage is invalid.");
        }
      } else if (revisionNumber !== 1) {
        throw conflict("A root Run must use revision one.");
      }
      this.database
        .prepare(
          `INSERT INTO orchestration_runs_v8(
             run_id, project_id, thread_id, parent_run_id, revision_number,
             request_hash, policy_snapshot_hash, state,
             current_plan_revision, run_version, budget_limit_microusd,
             budget_reserved_microusd, budget_settled_microusd,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'planning', 0, 1, ?, 0, 0, ?, ?)`,
        )
        .run(
          input.runId,
          input.projectId,
          input.threadId,
          input.parentRunId ?? null,
          revisionNumber,
          input.requestHash,
          input.policySnapshotHash,
          input.budgetLimitMicrousd ?? null,
          input.timestamp,
          input.timestamp,
        );
    });
  }

  proposePlan(value: unknown, timestamp: string): OrchestrationPlanProposal {
    const plan = validateOrchestrationPlan(value);
    assertTimestamp(timestamp);
    return this.transaction(() => {
      const run = this.database
        .prepare(
          "SELECT current_plan_revision, state FROM orchestration_runs_v8 WHERE run_id = ?",
        )
        .get(plan.runId) as
        | { current_plan_revision: number; state: string }
        | undefined;
      if (!run || plan.revision !== run.current_plan_revision + 1) {
        throw conflict("The plan revision is not the next Run revision.");
      }
      this.database
        .prepare(
          `UPDATE orchestration_plans_v8
           SET state = 'superseded', updated_at = ?
           WHERE run_id = ? AND state IN ('proposed', 'validated')`,
        )
        .run(timestamp, plan.runId);
      this.database
        .prepare(
          `INSERT INTO orchestration_plans_v8(
             run_id, revision, plan_hash, proposed_by_agent_id,
             state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'validated', ?, ?)`,
        )
        .run(
          plan.runId,
          plan.revision,
          payloadHash(plan),
          plan.proposedByAgentId,
          timestamp,
          timestamp,
        );
      for (const task of plan.tasks) {
        this.database
          .prepare(
            `INSERT INTO orchestration_tasks_v8(
               run_id, plan_revision, task_id, title_hash, role,
               required_capabilities_json, privacy_class,
               completion_authority, state, max_attempts,
               current_attempt_number, task_version, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'blocked', ?, 0, 1, ?, ?)`,
          )
          .run(
            plan.runId,
            plan.revision,
            task.taskId,
            payloadHash(task.title),
            task.role,
            canonicalJson([...task.requiredCapabilities].sort()),
            task.privacyClass,
            task.completionAuthority,
            task.maxAttempts,
            timestamp,
            timestamp,
          );
      }
      for (const task of plan.tasks) {
        for (const dependency of task.dependsOn) {
          this.database
            .prepare(
              `INSERT INTO orchestration_task_dependencies_v8(
                 run_id, plan_revision, task_id, depends_on_task_id, created_at
               ) VALUES (?, ?, ?, ?, ?)`,
            )
            .run(
              plan.runId,
              plan.revision,
              task.taskId,
              dependency,
              timestamp,
            );
        }
      }
      this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'awaiting-approval', current_plan_revision = ?,
               run_version = run_version + 1, updated_at = ?
           WHERE run_id = ?`,
        )
        .run(plan.revision, timestamp, plan.runId);
      return plan;
    });
  }

  approvePlan(
    runId: string,
    revision: number,
    timestamp: string,
  ): void {
    assertId(runId);
    assertPositive(revision);
    assertTimestamp(timestamp);
    this.transaction(() => {
      const result = this.database
        .prepare(
          `UPDATE orchestration_plans_v8
           SET state = 'approved', updated_at = ?
           WHERE run_id = ? AND revision = ? AND state = 'validated'`,
        )
        .run(timestamp, runId, revision);
      if (result.changes !== 1) throw conflict("The plan is not approvable.");
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = CASE
             WHEN NOT EXISTS (
               SELECT 1 FROM orchestration_task_dependencies_v8 d
               WHERE d.run_id = orchestration_tasks_v8.run_id
                 AND d.plan_revision = orchestration_tasks_v8.plan_revision
                 AND d.task_id = orchestration_tasks_v8.task_id
             ) THEN 'ready' ELSE 'blocked' END,
             task_version = task_version + 1, updated_at = ?
           WHERE run_id = ? AND plan_revision = ?`,
        )
        .run(timestamp, runId, revision);
      this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'queued', run_version = run_version + 1, updated_at = ?
           WHERE run_id = ? AND current_plan_revision = ?`,
        )
        .run(timestamp, runId, revision);
    });
  }

  reserveAttempt(
    input: ReserveOrchestrationAttemptInput,
  ): {
    attempt: AttemptRecordV8;
    route: DeterministicRouteDecision;
  } {
    validateReserveInput(input);
    const route = selectDeterministicRoute(
      input.routeRequest,
      input.routeCandidates,
    );
    const reservation =
      route.selected.estimatedCostMicrousd ?? 0;
    return this.transaction(() => {
      if (this.hasOpenGate(input.runId, input.planRevision, input.taskId)) {
        throw conflict("A decision gate blocks this task.");
      }
      const task = this.task(
        input.runId,
        input.planRevision,
        input.taskId,
      );
      if (
        !task ||
        task.state !== "ready" ||
        task.task_version !== input.expectedTaskVersion ||
        task.current_attempt_number >= task.max_attempts ||
        !this.dependenciesCompleted(task)
      ) {
        throw conflict("The task is not ready for this dispatch.");
      }
      const budget = this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET budget_reserved_microusd = budget_reserved_microusd + ?,
               state = 'running', run_version = run_version + 1,
               updated_at = ?
           WHERE run_id = ? AND (
             budget_limit_microusd IS NULL OR
             budget_reserved_microusd + budget_settled_microusd + ?
               <= budget_limit_microusd
           )`,
        )
        .run(reservation, input.timestamp, input.runId, reservation);
      if (budget.changes !== 1) {
        throw new AgentHostError(
          "budget_exhausted",
          "The Run budget cannot reserve this attempt.",
          409,
        );
      }
      const attemptNumber = task.current_attempt_number + 1;
      this.database
        .prepare(
          `INSERT INTO orchestration_attempts_v8(
             attempt_id, run_id, plan_revision, task_id, attempt_number,
             dispatch_id, agent_definition_id, agent_definition_revision,
             provider_connection_id, provider_connection_revision,
             model_profile_id, model_profile_revision, runtime_profile_id,
             runtime_profile_revision, reasoning_effort, state,
             owner_host_id, scheduler_epoch, lease_expires_at_ms,
             attempt_version, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved',
             ?, ?, ?, 1, ?, ?
           )`,
        )
        .run(
          input.attemptId,
          input.runId,
          input.planRevision,
          input.taskId,
          attemptNumber,
          input.dispatchId,
          input.agentDefinitionId,
          input.agentDefinitionRevision,
          route.selected.providerConnectionId,
          route.selected.providerConnectionRevision,
          route.selected.modelProfileId,
          route.selected.modelProfileRevision,
          input.runtimeProfileId ?? null,
          input.runtimeProfileRevision ?? null,
          input.reasoningEffort,
          input.ownerHostId,
          input.schedulerEpoch,
          input.leaseExpiresAtMs,
          input.timestamp,
          input.timestamp,
        );
      this.database
        .prepare(
          `INSERT INTO orchestration_route_decisions_v8(
             route_decision_id, attempt_id, hard_constraints_hash,
             candidate_set_hash, selected_profile_hash, selection_mode,
             reason_code, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `route:${input.attemptId}`,
          input.attemptId,
          route.hardConstraintsHash,
          route.candidateSetHash,
          route.selectedProfileHash,
          route.selectionMode,
          route.reasonCode,
          input.timestamp,
        );
      this.database
        .prepare(
          `INSERT INTO orchestration_usage_ledger_v8(
             usage_id, attempt_id, source, state, reservation_microusd,
             usage_hash, created_at
           ) VALUES (?, ?, 'unavailable', 'reserved', ?, ?, ?)`,
        )
        .run(
          `usage-reserve:${input.attemptId}`,
          input.attemptId,
          reservation,
          payloadHash({
            attemptId: input.attemptId,
            reservation,
          }),
          input.timestamp,
        );
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'dispatching', current_attempt_number = ?,
               task_version = task_version + 1, updated_at = ?
           WHERE run_id = ? AND plan_revision = ? AND task_id = ?`,
        )
        .run(
          attemptNumber,
          input.timestamp,
          input.runId,
          input.planRevision,
          input.taskId,
        );
      return {
        attempt: this.attempt(input.attemptId)!,
        route,
      };
    });
  }

  markDispatched(
    attemptId: string,
    dispatchId: string,
    schedulerEpoch: number,
    timestamp: string,
  ): AttemptRecordV8 {
    return this.transitionAttempt(
      attemptId,
      dispatchId,
      schedulerEpoch,
      "reserved",
      "dispatched",
      timestamp,
    );
  }

  markRunning(
    attemptId: string,
    dispatchId: string,
    schedulerEpoch: number,
    timestamp: string,
  ): AttemptRecordV8 {
    return this.transaction(() => {
      const attempt = this.transitionAttempt(
        attemptId,
        dispatchId,
        schedulerEpoch,
        "dispatched",
        "running",
        timestamp,
      );
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'running', task_version = task_version + 1,
               updated_at = ?
           WHERE run_id = ? AND plan_revision = ? AND task_id = ?
             AND current_attempt_number = ? AND state = 'dispatching'`,
        )
        .run(
          timestamp,
          attempt.runId,
          attempt.planRevision,
          attempt.taskId,
          attempt.attemptNumber,
        );
      return attempt;
    });
  }

  completeAttempt(input: AttemptCompletionInput): {
    accepted: boolean;
    taskState?: string;
  } {
    validateCompletion(input);
    return this.transaction(() => {
      const row = this.attemptRow(input.attemptId);
      if (
        !row ||
        row.dispatch_id !== input.dispatchId ||
        row.scheduler_epoch !== input.schedulerEpoch ||
        !["running", "waiting"].includes(row.state)
      ) {
        return { accepted: false };
      }
      const task = this.task(row.run_id, row.plan_revision, row.task_id);
      if (
        !task ||
        task.current_attempt_number !== row.attempt_number ||
        !["running", "waiting"].includes(task.state)
      ) {
        return { accepted: false };
      }
      this.database
        .prepare(
          `UPDATE orchestration_attempts_v8
           SET state = 'completed', result_evidence_hash = ?,
               attempt_version = attempt_version + 1, updated_at = ?,
               terminal_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          input.evidenceHash,
          input.timestamp,
          input.timestamp,
          input.attemptId,
        );
      const taskState =
        task.completion_authority === "specialist"
          ? "completed"
          : "verifying";
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = ?, task_version = task_version + 1,
               updated_at = ?, terminal_at = CASE WHEN ? = 'completed' THEN ? ELSE NULL END
           WHERE run_id = ? AND plan_revision = ? AND task_id = ?`,
        )
        .run(
          taskState,
          input.timestamp,
          taskState,
          input.timestamp,
          row.run_id,
          row.plan_revision,
          row.task_id,
        );
      this.promoteReadyTasks(row.run_id, row.plan_revision, input.timestamp);
      return { accepted: true, taskState };
    });
  }

  authorizeTaskCompletion(input: {
    runId: string;
    planRevision: number;
    taskId: string;
    authority: "verifier" | "main-agent";
    evidenceHash: string;
    timestamp: string;
  }): void {
    assertHash(input.evidenceHash);
    assertTimestamp(input.timestamp);
    this.transaction(() => {
      const task = this.task(input.runId, input.planRevision, input.taskId);
      if (
        !task ||
        task.state !== "verifying" ||
        task.completion_authority !== input.authority
      ) {
        throw conflict("The completion authority does not match this task.");
      }
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'completed', task_version = task_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND plan_revision = ? AND task_id = ?`,
        )
        .run(
          input.timestamp,
          input.timestamp,
          input.runId,
          input.planRevision,
          input.taskId,
        );
      this.promoteReadyTasks(
        input.runId,
        input.planRevision,
        input.timestamp,
      );
    });
  }

  failAttempt(input: AttemptFailureInput): {
    accepted: boolean;
    retryable?: boolean;
  } {
    validateFailure(input);
    return this.transaction(() => {
      const row = this.attemptRow(input.attemptId);
      if (
        !row ||
        row.dispatch_id !== input.dispatchId ||
        row.scheduler_epoch !== input.schedulerEpoch ||
        !["dispatched", "running", "waiting"].includes(row.state)
      ) {
        return { accepted: false };
      }
      const task = this.task(row.run_id, row.plan_revision, row.task_id);
      if (!task || task.current_attempt_number !== row.attempt_number) {
        return { accepted: false };
      }
      this.database
        .prepare(
          `UPDATE orchestration_attempts_v8
           SET state = 'failed', failure_code = ?,
               attempt_version = attempt_version + 1, updated_at = ?,
               terminal_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          input.failureCode,
          input.timestamp,
          input.timestamp,
          input.attemptId,
        );
      const retryable = row.attempt_number < task.max_attempts;
      this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = ?, task_version = task_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND plan_revision = ? AND task_id = ?`,
        )
        .run(
          retryable ? "ready" : "failed",
          input.timestamp,
          retryable ? null : input.timestamp,
          row.run_id,
          row.plan_revision,
          row.task_id,
        );
      return { accepted: true, retryable };
    });
  }

  cancelRun(input: {
    runId: string;
    timestamp: string;
  }): { attempts: number; tasks: number; cancelled: boolean } {
    assertId(input.runId);
    assertTimestamp(input.timestamp);
    return this.transaction(() => {
      const activeAttempts = this.database
        .prepare(
          `SELECT attempt_id FROM orchestration_attempts_v8
           WHERE run_id = ? AND state IN (
             'reserved', 'dispatched', 'running', 'waiting'
           )`,
        )
        .all(input.runId) as Array<{ attempt_id: string }>;
      const attempts = this.database
        .prepare(
          `UPDATE orchestration_attempts_v8
           SET state = 'cancelled', failure_code = 'user_cancelled',
               attempt_version = attempt_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state IN (
             'reserved', 'dispatched', 'running', 'waiting'
           )`,
        )
        .run(input.timestamp, input.timestamp, input.runId).changes;
      const tasks = this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'cancelled', task_version = task_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state NOT IN (
             'completed', 'failed', 'skipped', 'cancelled', 'interrupted'
           )`,
        )
        .run(input.timestamp, input.timestamp, input.runId).changes;
      for (const { attempt_id } of activeAttempts) {
        this.settleUnavailableIfNeeded(attempt_id, input.timestamp);
      }
      const run = this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'cancelled', run_version = run_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state NOT IN (
             'completed', 'failed', 'cancelled', 'interrupted'
           )`,
        )
        .run(input.timestamp, input.timestamp, input.runId);
      return { attempts, tasks, cancelled: run.changes === 1 };
    });
  }

  pauseRun(runId: string, timestamp: string): boolean {
    assertId(runId);
    assertTimestamp(timestamp);
    const result = this.database
      .prepare(
        `UPDATE orchestration_runs_v8
         SET state = 'paused', run_version = run_version + 1, updated_at = ?
         WHERE run_id = ? AND state IN ('queued', 'waiting')`,
      )
      .run(timestamp, runId);
    return result.changes === 1;
  }

  resumeRun(runId: string, timestamp: string): boolean {
    assertId(runId);
    assertTimestamp(timestamp);
    const result = this.database
      .prepare(
        `UPDATE orchestration_runs_v8
         SET state = 'queued', run_version = run_version + 1, updated_at = ?
         WHERE run_id = ? AND state = 'paused'`,
      )
      .run(timestamp, runId);
    return result.changes === 1;
  }

  openGate(input: {
    gateId: string;
    runId: string;
    planRevision: number;
    taskId?: string;
    gateKind: "clarification" | "approval" | "budget" | "replan";
    requestHash: string;
    timestamp: string;
  }): void {
    assertId(input.gateId);
    assertHash(input.requestHash);
    assertTimestamp(input.timestamp);
    this.database
      .prepare(
        `INSERT INTO orchestration_decision_gates_v8(
           gate_id, run_id, plan_revision, task_id, gate_kind, request_hash,
           state, gate_version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
      )
      .run(
        input.gateId,
        input.runId,
        input.planRevision,
        input.taskId ?? null,
        input.gateKind,
        input.requestHash,
        input.timestamp,
        input.timestamp,
      );
  }

  resolveGate(input: {
    gateId: string;
    resolutionHash: string;
    accepted: boolean;
    timestamp: string;
  }): boolean {
    assertHash(input.resolutionHash);
    assertTimestamp(input.timestamp);
    const result = this.database
      .prepare(
        `UPDATE orchestration_decision_gates_v8
         SET state = ?, resolution_hash = ?, gate_version = gate_version + 1,
             updated_at = ?, resolved_at = ?
         WHERE gate_id = ? AND state = 'open'`,
      )
      .run(
        input.accepted ? "resolved" : "rejected",
        input.resolutionHash,
        input.timestamp,
        input.timestamp,
        input.gateId,
      );
    return result.changes === 1;
  }

  settleUsage(input: {
    usageId: string;
    attemptId: string;
    source: "provider" | "runtime" | "estimated" | "unavailable";
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costMicrousd?: number;
    timestamp: string;
  }): void {
    assertId(input.usageId);
    assertTimestamp(input.timestamp);
    const values =
      input.source === "unavailable"
        ? { inputTokens: null, outputTokens: null, totalTokens: null }
        : {
            inputTokens: requiredNonnegative(input.inputTokens),
            outputTokens: requiredNonnegative(input.outputTokens),
            totalTokens: requiredNonnegative(input.totalTokens),
          };
    const cost = input.costMicrousd ?? 0;
    assertNonnegative(cost);
    this.transaction(() => {
      const reservation = this.database
        .prepare(
          `SELECT u.reservation_microusd, a.run_id, r.budget_limit_microusd
           FROM orchestration_usage_ledger_v8 u
           JOIN orchestration_attempts_v8 a ON a.attempt_id = u.attempt_id
           JOIN orchestration_runs_v8 r ON r.run_id = a.run_id
           WHERE u.attempt_id = ? AND u.state = 'reserved'`,
        )
        .get(input.attemptId) as
        | {
            reservation_microusd: number;
            run_id: string;
            budget_limit_microusd: number | null;
          }
        | undefined;
      if (
        !reservation ||
        (reservation.budget_limit_microusd !== null &&
          cost > reservation.reservation_microusd)
      ) {
        throw new AgentHostError(
          "budget_settlement_invalid",
          "Usage cannot exceed its exact reservation.",
          409,
        );
      }
      this.database
        .prepare(
          `INSERT INTO orchestration_usage_ledger_v8(
             usage_id, attempt_id, source, state, input_tokens,
             output_tokens, total_tokens, cost_microusd,
             reservation_microusd, usage_hash, created_at, settled_at
           ) VALUES (?, ?, ?, 'settled', ?, ?, ?, ?, 0, ?, ?, ?)`,
        )
        .run(
          input.usageId,
          input.attemptId,
          input.source,
          values.inputTokens,
          values.outputTokens,
          values.totalTokens,
          cost,
          payloadHash({
            attemptId: input.attemptId,
            source: input.source,
            ...values,
            costMicrousd: cost,
          }),
          input.timestamp,
          input.timestamp,
        );
      this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET budget_reserved_microusd =
                 budget_reserved_microusd - ?,
               budget_settled_microusd =
                 budget_settled_microusd + ?,
               run_version = run_version + 1, updated_at = ?
           WHERE run_id = ? AND budget_reserved_microusd >= ?`,
        )
        .run(
          reservation.reservation_microusd,
          cost,
          input.timestamp,
          reservation.run_id,
          reservation.reservation_microusd,
        );
    });
  }

  interruptActiveOnRestart(timestamp: string): {
    attempts: number;
    tasks: number;
    runs: number;
  } {
    assertTimestamp(timestamp);
    return this.transaction(() => {
      const attempts = this.database
        .prepare(
          `UPDATE orchestration_attempts_v8
           SET state = 'interrupted', attempt_version = attempt_version + 1,
               failure_code = 'host_restart', updated_at = ?, terminal_at = ?
           WHERE state IN ('reserved', 'dispatched', 'running', 'waiting')`,
        )
        .run(timestamp, timestamp).changes;
      const tasks = this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'interrupted', task_version = task_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE state IN ('dispatching', 'running', 'waiting')`,
        )
        .run(timestamp, timestamp).changes;
      const runs = this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'interrupted', run_version = run_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE state IN ('running', 'waiting', 'verifying', 'synthesizing')`,
        )
        .run(timestamp, timestamp).changes;
      return { attempts, tasks, runs };
    });
  }

  attempt(attemptId: string): AttemptRecordV8 | undefined {
    const row = this.attemptRow(attemptId);
    return row
      ? {
          attemptId: row.attempt_id,
          dispatchId: row.dispatch_id,
          runId: row.run_id,
          planRevision: row.plan_revision,
          taskId: row.task_id,
          attemptNumber: row.attempt_number,
          state: row.state,
          schedulerEpoch: row.scheduler_epoch,
          attemptVersion: row.attempt_version,
        }
      : undefined;
  }

  taskState(runId: string, revision: number, taskId: string): string | undefined {
    return this.task(runId, revision, taskId)?.state;
  }

  completeRun(input: {
    runId: string;
    finalEvidenceHash: string;
    timestamp: string;
  }): boolean {
    assertId(input.runId);
    assertHash(input.finalEvidenceHash);
    assertTimestamp(input.timestamp);
    return this.transaction(() => {
      const unfinished = this.database
        .prepare(
          `SELECT COUNT(*) AS count FROM orchestration_tasks_v8
           WHERE run_id = ? AND state NOT IN ('completed', 'skipped')`,
        )
        .get(input.runId) as { count: number };
      if (unfinished.count !== 0) {
        throw conflict("The Run still has unfinished tasks.");
      }
      const result = this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'completed', final_evidence_hash = ?,
               run_version = run_version + 1, updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state IN (
             'running', 'verifying', 'synthesizing'
           )`,
        )
        .run(
          input.finalEvidenceHash,
          input.timestamp,
          input.timestamp,
          input.runId,
        );
      return result.changes === 1;
    });
  }

  failRun(input: {
    runId: string;
    failureCode: string;
    failureEvidenceHash: string;
    timestamp: string;
  }): { attempts: number; tasks: number; failed: boolean } {
    assertId(input.runId);
    assertId(input.failureCode);
    assertHash(input.failureEvidenceHash);
    assertTimestamp(input.timestamp);
    return this.transaction(() => {
      const activeAttempts = this.database
        .prepare(
          `SELECT attempt_id FROM orchestration_attempts_v8
           WHERE run_id = ? AND state IN (
             'reserved', 'dispatched', 'running', 'waiting'
           )`,
        )
        .all(input.runId) as Array<{ attempt_id: string }>;
      const attempts = this.database
        .prepare(
          `UPDATE orchestration_attempts_v8
           SET state = CASE
                 WHEN state = 'reserved' THEN 'cancelled'
                 ELSE 'failed'
               END,
               failure_code = ?,
               attempt_version = attempt_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state IN (
             'reserved', 'dispatched', 'running', 'waiting'
           )`,
        )
        .run(
          input.failureCode,
          input.timestamp,
          input.timestamp,
          input.runId,
        ).changes;
      const tasks = this.database
        .prepare(
          `UPDATE orchestration_tasks_v8
           SET state = 'failed', task_version = task_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state NOT IN (
             'completed', 'failed', 'skipped', 'cancelled', 'interrupted'
           )`,
        )
        .run(input.timestamp, input.timestamp, input.runId).changes;
      for (const { attempt_id } of activeAttempts) {
        this.settleUnavailableIfNeeded(attempt_id, input.timestamp);
      }
      const run = this.database
        .prepare(
          `UPDATE orchestration_runs_v8
           SET state = 'failed', final_evidence_hash = ?,
               run_version = run_version + 1,
               updated_at = ?, terminal_at = ?
           WHERE run_id = ? AND state NOT IN (
             'completed', 'failed', 'cancelled', 'interrupted'
           )`,
        )
        .run(
          input.failureEvidenceHash,
          input.timestamp,
          input.timestamp,
          input.runId,
        );
      return { attempts, tasks, failed: run.changes === 1 };
    });
  }

  snapshot(runId: string) {
    assertId(runId);
    const run = this.database
      .prepare(`SELECT * FROM orchestration_runs_v8 WHERE run_id = ?`)
      .get(runId) as Record<string, unknown> | undefined;
    if (!run) return undefined;
    return {
      run,
      plans: this.database
        .prepare(
          `SELECT * FROM orchestration_plans_v8
           WHERE run_id = ? ORDER BY revision`,
        )
        .all(runId),
      tasks: this.database
        .prepare(
          `SELECT * FROM orchestration_tasks_v8
           WHERE run_id = ? ORDER BY plan_revision, task_id`,
        )
        .all(runId),
      dependencies: this.database
        .prepare(
          `SELECT * FROM orchestration_task_dependencies_v8
           WHERE run_id = ?
           ORDER BY plan_revision, task_id, depends_on_task_id`,
        )
        .all(runId),
      attempts: this.database
        .prepare(
          `SELECT * FROM orchestration_attempts_v8
           WHERE run_id = ? ORDER BY created_at, attempt_id`,
        )
        .all(runId),
      gates: this.database
        .prepare(
          `SELECT * FROM orchestration_decision_gates_v8
           WHERE run_id = ? ORDER BY created_at, gate_id`,
        )
        .all(runId),
      usage: this.database
        .prepare(
          `SELECT usage.*
           FROM orchestration_usage_ledger_v8 usage
           JOIN orchestration_attempts_v8 attempt
             ON attempt.attempt_id = usage.attempt_id
           WHERE attempt.run_id = ?
           ORDER BY usage.created_at, usage.usage_id`,
        )
        .all(runId),
    };
  }

  threadHistory(threadId: string) {
    assertId(threadId);
    const runs = this.database
      .prepare(
        `SELECT run_id FROM orchestration_runs_v8
         WHERE thread_id = ? ORDER BY created_at, run_id`,
      )
      .all(threadId) as Array<{ run_id: string }>;
    return runs.map(({ run_id }) => this.snapshot(run_id)!);
  }

  private transitionAttempt(
    attemptId: string,
    dispatchId: string,
    schedulerEpoch: number,
    expectedState: string,
    nextState: string,
    timestamp: string,
  ): AttemptRecordV8 {
    assertId(attemptId);
    assertId(dispatchId);
    assertPositive(schedulerEpoch);
    assertTimestamp(timestamp);
    const result = this.database
      .prepare(
        `UPDATE orchestration_attempts_v8
         SET state = ?, attempt_version = attempt_version + 1, updated_at = ?
         WHERE attempt_id = ? AND dispatch_id = ? AND scheduler_epoch = ?
           AND state = ?`,
      )
      .run(
        nextState,
        timestamp,
        attemptId,
        dispatchId,
        schedulerEpoch,
        expectedState,
      );
    if (result.changes !== 1) {
      throw conflict("The dispatch fence is stale or changed.");
    }
    return this.attempt(attemptId)!;
  }

  private promoteReadyTasks(
    runId: string,
    revision: number,
    timestamp: string,
  ): void {
    this.database
      .prepare(
        `UPDATE orchestration_tasks_v8
         SET state = 'ready', task_version = task_version + 1,
             updated_at = ?
         WHERE run_id = ? AND plan_revision = ? AND state = 'blocked'
           AND NOT EXISTS (
             SELECT 1
             FROM orchestration_task_dependencies_v8 d
             JOIN orchestration_tasks_v8 dependency
               ON dependency.run_id = d.run_id
              AND dependency.plan_revision = d.plan_revision
              AND dependency.task_id = d.depends_on_task_id
             WHERE d.run_id = orchestration_tasks_v8.run_id
               AND d.plan_revision = orchestration_tasks_v8.plan_revision
               AND d.task_id = orchestration_tasks_v8.task_id
               AND dependency.state <> 'completed'
           )`,
      )
      .run(timestamp, runId, revision);
  }

  private hasOpenGate(
    runId: string,
    revision: number,
    taskId: string,
  ): boolean {
    const row = this.database
      .prepare(
        `SELECT 1 AS found FROM orchestration_decision_gates_v8
         WHERE run_id = ? AND plan_revision = ? AND state = 'open'
           AND (task_id IS NULL OR task_id = ?) LIMIT 1`,
      )
      .get(runId, revision, taskId) as { found: 1 } | undefined;
    return Boolean(row);
  }

  private settleUnavailableIfNeeded(
    attemptId: string,
    timestamp: string,
  ): void {
    const reservation = this.database
      .prepare(
        `SELECT u.reservation_microusd, a.run_id
         FROM orchestration_usage_ledger_v8 u
         JOIN orchestration_attempts_v8 a ON a.attempt_id = u.attempt_id
         WHERE u.attempt_id = ? AND u.state = 'reserved'
           AND NOT EXISTS (
             SELECT 1 FROM orchestration_usage_ledger_v8 settled
             WHERE settled.attempt_id = u.attempt_id
               AND settled.state = 'settled'
           )`,
      )
      .get(attemptId) as
      | { reservation_microusd: number; run_id: string }
      | undefined;
    if (!reservation) return;
    this.database
      .prepare(
        `INSERT INTO orchestration_usage_ledger_v8(
           usage_id, attempt_id, source, state, input_tokens,
           output_tokens, total_tokens, cost_microusd,
           reservation_microusd, usage_hash, created_at, settled_at
         ) VALUES (?, ?, 'unavailable', 'settled', NULL, NULL, NULL,
           0, 0, ?, ?, ?)`,
      )
      .run(
        `usage-cancel:${attemptId}`,
        attemptId,
        payloadHash({
          attemptId,
          source: "unavailable",
          reason: "cancelled",
        }),
        timestamp,
        timestamp,
      );
    this.database
      .prepare(
        `UPDATE orchestration_runs_v8
         SET budget_reserved_microusd =
               budget_reserved_microusd - ?,
             run_version = run_version + 1, updated_at = ?
         WHERE run_id = ? AND budget_reserved_microusd >= ?`,
      )
      .run(
        reservation.reservation_microusd,
        timestamp,
        reservation.run_id,
        reservation.reservation_microusd,
      );
  }

  private dependenciesCompleted(task: TaskRow): boolean {
    const row = this.database
      .prepare(
        `SELECT COUNT(*) AS count
         FROM orchestration_task_dependencies_v8 d
         JOIN orchestration_tasks_v8 dependency
           ON dependency.run_id = d.run_id
          AND dependency.plan_revision = d.plan_revision
          AND dependency.task_id = d.depends_on_task_id
         WHERE d.run_id = ? AND d.plan_revision = ? AND d.task_id = ?
           AND dependency.state <> 'completed'`,
      )
      .get(task.run_id, task.plan_revision, task.task_id) as {
      count: number;
    };
    return row.count === 0;
  }

  private task(
    runId: string,
    revision: number,
    taskId: string,
  ): TaskRow | undefined {
    return this.database
      .prepare(
        `SELECT run_id, plan_revision, task_id, completion_authority,
                state, max_attempts, current_attempt_number, task_version
         FROM orchestration_tasks_v8
         WHERE run_id = ? AND plan_revision = ? AND task_id = ?`,
      )
      .get(runId, revision, taskId) as TaskRow | undefined;
  }

  private attemptRow(attemptId: string): AttemptRow | undefined {
    return this.database
      .prepare(
        `SELECT attempt_id, run_id, plan_revision, task_id, attempt_number,
                dispatch_id, state, scheduler_epoch, attempt_version
         FROM orchestration_attempts_v8 WHERE attempt_id = ?`,
      )
      .get(attemptId) as AttemptRow | undefined;
  }

  private transaction<T>(operation: () => T): T {
    return this.database.transaction(operation).immediate();
  }
}

function validateReserveInput(input: ReserveOrchestrationAttemptInput): void {
  for (const value of [
    input.attemptId,
    input.dispatchId,
    input.runId,
    input.taskId,
    input.agentDefinitionId,
    input.ownerHostId,
  ]) {
    assertId(value);
  }
  for (const value of [
    input.planRevision,
    input.expectedTaskVersion,
    input.agentDefinitionRevision,
    input.schedulerEpoch,
    input.leaseExpiresAtMs,
  ]) {
    assertPositive(value);
  }
  if (
    (input.runtimeProfileId === undefined) !==
      (input.runtimeProfileRevision === undefined) ||
    (input.runtimeProfileId && !ID.test(input.runtimeProfileId)) ||
    (input.runtimeProfileRevision !== undefined &&
      (!Number.isSafeInteger(input.runtimeProfileRevision) ||
        input.runtimeProfileRevision < 1))
  ) {
    throw integrity();
  }
  assertTimestamp(input.timestamp);
}

function validateCompletion(input: AttemptCompletionInput): void {
  assertId(input.attemptId);
  assertId(input.dispatchId);
  assertPositive(input.schedulerEpoch);
  assertHash(input.evidenceHash);
  assertTimestamp(input.timestamp);
}

function validateFailure(input: AttemptFailureInput): void {
  assertId(input.attemptId);
  assertId(input.dispatchId);
  assertPositive(input.schedulerEpoch);
  assertId(input.failureCode);
  assertTimestamp(input.timestamp);
}

function assertId(value: string): void {
  if (!ID.test(value)) throw integrity();
}

function assertHash(value: string): void {
  if (!HASH.test(value)) throw integrity();
}

function assertPositive(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw integrity();
}

function assertNonnegative(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw integrity();
}

function requiredNonnegative(value: number | undefined): number {
  if (value === undefined) throw integrity();
  assertNonnegative(value);
  return value;
}

function assertTimestamp(value: string): void {
  if (Number.isNaN(Date.parse(value))) throw integrity();
}

function conflict(message: string): AgentHostConflictError {
  return new AgentHostConflictError(message);
}

function integrity(): AgentHostIntegrityError {
  return new AgentHostIntegrityError(
    "The durable orchestration state is invalid.",
  );
}

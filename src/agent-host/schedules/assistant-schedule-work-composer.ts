import type { AgentHostDatabase, QueueJobRecord } from "../database";
import { sha256 } from "../canonical";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import { AgentPackageCatalogJournal } from "../custom-agent/package-catalog-journal";
import { durableWorkTaskGraph } from "../orchestration/durable-work-graph";
import { OrchestrationHostRuntime } from "../orchestration/orchestration-host-runtime";
import { ORCHESTRATION_PROTOCOL_VERSION } from "../orchestration/orchestration-protocol-v1";
import { assistantSchedulePolicySnapshotMatches } from "./assistant-schedule-policy";
import {
  scheduledWorkBindings,
  scheduledWorkPlan,
} from "../orchestration/scheduled-work-contract";
import {
  ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
  assistantScheduleDispatchJobSchema,
  assistantScheduleSensitivity,
  type AssistantScheduleComposition,
  type AssistantScheduleExecutionJob,
} from "./assistant-schedule-protocol";

const JOB_TYPE = "assistant.schedule.dispatch";
const JOB_LEASE_MS = 30_000;

export interface AssistantScheduleWorkComposerInput {
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  nowMs: number;
  limit?: number;
}

export interface AssistantScheduleWorkCompositionResult {
  jobId: string;
  state: "completed" | "failed" | "retrying";
  runId?: string;
  executionJobId?: string;
}

export class AssistantScheduleWorkComposer {
  private readonly packages: AgentPackageCatalogJournal;
  private readonly orchestration: OrchestrationHostRuntime;

  constructor(private readonly database: AgentHostDatabase) {
    this.packages = new AgentPackageCatalogJournal(database);
    this.orchestration = new OrchestrationHostRuntime(database);
  }

  composeDue(
    input: AssistantScheduleWorkComposerInput,
  ): AssistantScheduleWorkCompositionResult[] {
    const jobs = this.database.claimJobsByType({
      jobType: JOB_TYPE,
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      epoch: input.schedulerEpoch,
      limit: input.limit ?? 10,
      jobLeaseMs: JOB_LEASE_MS,
      nowMs: input.nowMs,
    });
    return jobs.map((job) => this.composeClaimed(job, input));
  }

  private composeClaimed(
    job: QueueJobRecord,
    input: AssistantScheduleWorkComposerInput,
  ): AssistantScheduleWorkCompositionResult {
    try {
      const dispatch = assistantScheduleDispatchJobSchema.parse(job.payload);
      if (!dispatch.composition) {
        throw new AgentHostConflictError(
          "The scheduled Work composition snapshot is unavailable.",
        );
      }
      if (!dispatch.threadId) {
        throw new AgentHostConflictError(
          "Scheduled Work execution requires an exact Work thread binding.",
        );
      }
      if (!assistantSchedulePolicySnapshotMatches(dispatch.composition)) {
        throw new AgentHostConflictError(
          "The scheduled Work policy snapshot commitment does not match.",
        );
      }
      const bindings = scheduledWorkBindings(dispatch.composition);
      this.verifyComposition(dispatch.composition);
      const runId = `scheduled-run:${sha256(job.jobId).slice(0, 48)}`;
      const threadId = dispatch.threadId;
      const timestamp = new Date(input.nowMs).toISOString();
      this.orchestration.command({
        kind: "run.create",
        runId,
        projectId: dispatch.projectId,
        threadId,
        requestHash: dispatch.request.sha256,
        policySnapshotHash: dispatch.composition.policySnapshotHash,
        ...(dispatch.composition.budgetLimitMicrousd === undefined
          ? {}
          : { budgetLimitMicrousd: dispatch.composition.budgetLimitMicrousd }),
        timestamp,
      }, `scheduled:run:create:${sha256(job.jobId).slice(0, 32)}`);
      const plan = scheduledWorkPlan(
        dispatch.composition,
        `Scheduled Work ${dispatch.scheduleId}`,
      );
      this.orchestration.command({
        kind: "plan.propose",
        plan: {
          protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          runId,
          revision: 1,
          proposedByAgentId: bindings.main.agentDefinitionId,
          summary: plan.summary,
          tasks: durableWorkTaskGraph({
            runId,
            plan,
            sensitivity: assistantScheduleSensitivity(dispatch.composition),
          }),
        },
        timestamp,
      }, `scheduled:plan:propose:${sha256(job.jobId).slice(0, 32)}`);
      this.orchestration.command({
        kind: "plan.approve",
        runId,
        planRevision: 1,
        timestamp,
      }, `scheduled:plan:approve:${sha256(job.jobId).slice(0, 32)}`);
      const executionJobId =
        `schedule-execution:${sha256(job.jobId).slice(0, 48)}`;
      const execution: AssistantScheduleExecutionJob = {
        schemaVersion: 1,
        sourceJobId: job.jobId,
        runId,
        scheduleId: dispatch.scheduleId,
        scheduleVersion: dispatch.scheduleVersion,
        projectId: dispatch.projectId,
        threadId,
        mode: "work",
        request: dispatch.request,
        composition: dispatch.composition,
        scheduledFor: dispatch.scheduledFor,
        composedAt: timestamp,
      };
      this.database.enqueueJob({
        jobId: executionJobId,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: execution,
        recoveryPolicy: "retry",
        availableAtMs: input.nowMs,
      });
      if (!this.database.completeJob({
        jobId: job.jobId,
        schedulerLeaseName: input.schedulerLeaseName,
        ownerId: input.ownerId,
        epoch: input.schedulerEpoch,
        nowMs: input.nowMs,
      })) {
        throw new AgentHostConflictError(
          "The scheduled Work queue claim changed before completion.",
        );
      }
      return {
        jobId: job.jobId,
        state: "completed",
        runId,
        executionJobId,
      };
    } catch (error) {
      const terminal =
        error instanceof AgentHostConflictError ||
        error instanceof AgentHostIntegrityError;
      const settled = this.database.failJob({
        jobId: job.jobId,
        schedulerLeaseName: input.schedulerLeaseName,
        ownerId: input.ownerId,
        epoch: input.schedulerEpoch,
        ...(terminal ? {} : { retryDelayMs: 1_000 }),
        nowMs: input.nowMs,
      });
      if (!settled) throw error;
      return { jobId: job.jobId, state: terminal ? "failed" : "retrying" };
    }
  }

  private verifyComposition(composition: AssistantScheduleComposition): void {
    for (const binding of composition.assignments) {
      const catalog = this.packages.get(binding.packageId);
      const version = catalog?.versions.find(
        (candidate) => candidate.digestSha256 === binding.packageDigestSha256,
      );
      if (
        !catalog ||
        catalog.catalogVersion !== binding.packageCatalogVersion ||
        !version ||
        version.evaluation.status !== "passed" ||
        version.status !== "published" ||
        version.agentDefinitionId !== binding.agentDefinitionId ||
        version.agentDefinitionRevision !== binding.agentDefinitionRevision
      ) {
        throw new AgentHostConflictError(
          "The scheduled Agent package snapshot is no longer dispatchable.",
        );
      }
    }
  }
}

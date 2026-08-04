import type { AgentHostDatabase } from "../database";
import { sha256 } from "../canonical";
import { AgentHostConflictError, AgentHostIntegrityError } from "../errors";
import {
  assistantScheduleCreateParamsSchema,
  assistantScheduleDispatchJobSchema,
  assistantScheduleDispatchParamsSchema,
  assistantScheduleDueDispatchParamsSchema,
  assistantScheduleSchema,
  assistantScheduleTransitionParamsSchema,
  assistantScheduleUpdateParamsSchema,
  type AssistantSchedule,
  type AssistantScheduleCreateParams,
  type AssistantScheduleDispatchParams,
  type AssistantScheduleDueDispatchParams,
  type AssistantScheduleTransitionParams,
  type AssistantScheduleUpdateParams,
} from "./assistant-schedule-protocol";
import { nextScheduleOccurrence } from "./assistant-schedule-recurrence";

const TYPE = "assistant-schedule";

export class AssistantScheduleJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  get(scheduleId: string): AssistantSchedule | undefined {
    const aggregate = this.database.aggregateState(TYPE, scheduleId);
    if (!aggregate) return undefined;
    const parsed = assistantScheduleSchema.safeParse(aggregate.payload);
    if (!parsed.success || parsed.data.version !== aggregate.version || parsed.data.state !== aggregate.state) {
      throw new AgentHostIntegrityError("The assistant schedule aggregate is invalid.");
    }
    return parsed.data;
  }

  list(projectId?: string) {
    return this.database.listAggregateStates(TYPE)
      .map((item) => assistantScheduleSchema.parse(item.payload))
      .filter((item) => !projectId || item.projectId === projectId);
  }

  create(raw: AssistantScheduleCreateParams) {
    const input = assistantScheduleCreateParamsSchema.parse(raw);
    const schedule = assistantScheduleSchema.parse({
      schemaVersion: 1,
      scheduleId: input.scheduleId,
      version: 1,
      displayName: input.displayName,
      projectId: input.projectId,
      threadId: input.threadId,
      mode: "work",
      request: input.request,
      ...(input.composition ? { composition: input.composition } : {}),
      trigger: input.trigger,
      state: "paused",
      misfirePolicy: input.misfirePolicy,
      overlapPolicy: "skip",
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, 0, schedule, "created", {});
  }

  update(raw: AssistantScheduleUpdateParams) {
    const input = assistantScheduleUpdateParamsSchema.parse(raw);
    const current = this.require(input.scheduleId, input.expectedVersion, "paused");
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      displayName: input.displayName,
      request: input.request,
      ...(input.composition
        ? { composition: input.composition }
        : current.composition
          ? { composition: current.composition }
          : {}),
      trigger: input.trigger,
      misfirePolicy: input.misfirePolicy,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, current.version, schedule, "updated", {});
  }

  activate(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.require(input.scheduleId, input.expectedVersion, "paused");
    const nextRunAt = nextScheduleOccurrence(current.trigger, input.timestamp);
    if (!nextRunAt) throw new AgentHostConflictError("The one-off schedule has no future occurrence.");
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: "active",
      nextRunAt,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, current.version, schedule, "activated", { nextRunAt });
  }

  pause(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.require(input.scheduleId, input.expectedVersion, "active");
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: "paused",
      nextRunAt: undefined,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, current.version, schedule, "paused", {});
  }

  archive(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.require(input.scheduleId, input.expectedVersion, "paused", "completed");
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: "archived",
      nextRunAt: undefined,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, current.version, schedule, "archived", {});
  }

  recordDispatch(raw: AssistantScheduleDispatchParams) {
    const input = assistantScheduleDispatchParamsSchema.parse(raw);
    const current = this.require(input.scheduleId, input.expectedVersion, "active");
    if (current.nextRunAt !== input.scheduledFor) {
      throw new AgentHostConflictError("The scheduled occurrence changed before dispatch.");
    }
    const nextRunAt = nextScheduleOccurrence(current.trigger, input.scheduledFor);
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: nextRunAt ? "active" : "completed",
      nextRunAt,
      lastScheduledFor: input.scheduledFor,
      lastDispatchedAt: input.timestamp,
      updatedAt: input.timestamp,
    });
    return this.commit(input.idempotencyKey, current.version, schedule, "dispatched", {
      scheduledFor: input.scheduledFor,
      nextRunAt: nextRunAt ?? "none",
    });
  }

  dispatchDue(raw: AssistantScheduleDueDispatchParams) {
    const input = assistantScheduleDueDispatchParamsSchema.parse(raw);
    const nowMs = Date.parse(input.now);
    const due = this.list()
      .filter((schedule) =>
        schedule.state === "active" &&
        schedule.nextRunAt !== undefined &&
        Date.parse(schedule.nextRunAt) <= nowMs)
      .sort((left, right) =>
        left.nextRunAt!.localeCompare(right.nextRunAt!) ||
        left.scheduleId.localeCompare(right.scheduleId))
      .slice(0, input.limit);

    return due.map((schedule) => this.dispatchDueSchedule(schedule, {
      ...input,
      nowMs,
    }));
  }

  private dispatchDueSchedule(
    current: AssistantSchedule,
    input: ReturnType<typeof assistantScheduleDueDispatchParamsSchema.parse> & { nowMs: number },
  ) {
    const scheduledFor = current.nextRunAt!;
    const missed = input.nowMs - Date.parse(scheduledFor) > input.misfireGraceMs;
    const priorJob = current.lastJobId
      ? this.database.getJob(current.lastJobId)
      : undefined;
    const overlap =
      current.overlapPolicy === "skip" &&
      priorJob !== undefined &&
      (priorJob.state === "queued" || priorJob.state === "running");
    const skipOutcome = overlap
      ? "overlap-skipped" as const
      : missed && current.misfirePolicy === "skip"
        ? "misfire-skipped" as const
        : undefined;
    const nextFence = missed || overlap ? input.now : scheduledFor;
    const nextRunAt = nextScheduleOccurrence(current.trigger, nextFence);
    const jobId = `assistant-schedule:${sha256(`${current.scheduleId}\0${scheduledFor}`)}`;
    const schedule = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: nextRunAt ? "active" : "completed",
      nextRunAt,
      lastEvaluatedFor: scheduledFor,
      lastOutcome: skipOutcome ?? "dispatched",
      ...(!skipOutcome
        ? {
            lastScheduledFor: scheduledFor,
            lastDispatchedAt: input.now,
            lastJobId: jobId,
          }
        : {}),
      updatedAt: input.now,
    });
    const job = !skipOutcome
      ? assistantScheduleDispatchJobSchema.parse({
          schemaVersion: 1,
          scheduleId: current.scheduleId,
          scheduleVersion: schedule.version,
          projectId: current.projectId,
          ...(current.threadId ? { threadId: current.threadId } : {}),
          mode: "work",
          request: current.request,
          ...(current.composition ? { composition: current.composition } : {}),
          scheduledFor,
          enqueuedAt: input.now,
        })
      : undefined;
    const action = skipOutcome ?? "dispatched";
    const commandPayload = {
      action,
      schedule,
      ...(job ? { jobId, job } : {}),
    };
    const result = this.database.transitionStateWithQueueJob({
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      nowMs: input.nowMs,
      transition: {
        aggregateType: TYPE,
        aggregateId: current.scheduleId,
        expectedVersion: current.version,
        nextState: schedule.state,
        statePayload: schedule,
        eventType: `assistant.schedule.${action}`,
        eventPayload: {
          scheduledFor,
          nextRunAt: nextRunAt ?? "none",
          ...(job ? { jobId } : {}),
        },
        idempotencyKey: `schedule:due:${sha256(`${current.scheduleId}\0${scheduledFor}`).slice(0, 32)}`,
        commandPayload,
      },
      ...(job
        ? {
            queueJob: {
              jobId,
              jobType: "assistant.schedule.dispatch",
              payload: job,
              recoveryPolicy: "retry" as const,
              availableAtMs: input.nowMs,
            },
          }
        : {}),
    });
    return {
      schedule: this.get(current.scheduleId)!,
      outcome: skipOutcome ?? "dispatched" as const,
      ...(result.job ? { job: result.job } : {}),
      replayed: result.transition.replayed,
    };
  }

  private require(scheduleId: string, expectedVersion: number, ...states: AssistantSchedule["state"][]) {
    const current = this.get(scheduleId);
    if (!current || current.version !== expectedVersion || !states.includes(current.state)) {
      throw new AgentHostConflictError("The assistant schedule changed or is not in the required state.");
    }
    return current;
  }

  private commit(
    idempotencyKey: string,
    expectedVersion: number,
    schedule: AssistantSchedule,
    action: string,
    eventPayload: Record<string, string>,
  ) {
    const snapshot = JSON.parse(JSON.stringify(schedule)) as AssistantSchedule;
    const result = this.database.transitionState({
      aggregateType: TYPE,
      aggregateId: schedule.scheduleId,
      expectedVersion,
      nextState: schedule.state,
      statePayload: snapshot,
      eventType: `assistant.schedule.${action}`,
      eventPayload,
      idempotencyKey,
      commandPayload: { action, schedule: snapshot },
    });
    return { schedule: this.get(schedule.scheduleId)!, replayed: result.replayed };
  }
}

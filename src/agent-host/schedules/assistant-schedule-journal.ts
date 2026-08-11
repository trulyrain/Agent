import { z } from "zod";

import type { AgentHostDatabase } from "../database";
import { canonicalJson, sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
  AgentHostScheduleScopeConflictError,
} from "../errors";
import {
  assistantScheduleCreateParamsSchema,
  assistantScheduleActivatedHistoryPayloadSchema,
  assistantScheduleDispatchedHistoryPayloadSchema,
  assistantScheduleDispatchJobSchema,
  assistantScheduleDispatchParamsSchema,
  assistantScheduleDueDispatchParamsSchema,
  assistantScheduleActivationProvenanceSchema,
  assistantScheduleHistoryActionSchema,
  assistantScheduleHistoryEntrySchema,
  assistantScheduleHistoryParamsSchema,
  assistantScheduleEmptyHistoryPayloadSchema,
  assistantScheduleListParamsSchema,
  assistantScheduleReadModelSchema,
  assistantScheduleReplayParamsSchema,
  assistantScheduleRestoreParamsSchema,
  assistantScheduleSchema,
  assistantScheduleSkippedHistoryPayloadSchema,
  assistantScheduleTransitionParamsSchema,
  assistantScheduleUpdateParamsSchema,
  type AssistantSchedule,
  type AssistantScheduleCreateParams,
  type AssistantScheduleDispatchParams,
  type AssistantScheduleDueDispatchParams,
  type AssistantScheduleHistoryParams,
  type AssistantScheduleListParams,
  type AssistantScheduleReadModel,
  type AssistantScheduleReplayParams,
  type AssistantScheduleRestoreParams,
  type AssistantScheduleTransitionParams,
  type AssistantScheduleUpdateParams,
} from "./assistant-schedule-protocol";
import { nextScheduleOccurrence } from "./assistant-schedule-recurrence";
import { assistantSchedulePolicySnapshotMatches } from "./assistant-schedule-policy";
import { scheduledWorkBindings } from "../orchestration/scheduled-work-contract";

const TYPE = "assistant-schedule";
const LIST_CURSOR_DOMAIN = "ari:assistant-schedule-list-cursor:v1";
const HISTORY_CURSOR_DOMAIN = "ari:assistant-schedule-history-cursor:v1";
const timestampSchema = z.string().datetime();
const scheduleIdSchema = z.string().trim().min(2).max(160)
  .regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const scheduleStateSchema = z.enum([
  "paused",
  "active",
  "completed",
  "archived",
]);
const listCursorCoreSchema = z.object({
  schemaVersion: z.literal(1),
  createdAt: timestampSchema,
  scheduleId: scheduleIdSchema,
  projectId: z.string().uuid().nullable(),
  states: z.array(scheduleStateSchema).min(1).max(4),
}).strict();
const listCursorPayloadSchema = listCursorCoreSchema.extend({
  integrity: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
const historyCursorCoreSchema = z.object({
  schemaVersion: z.literal(1),
  scheduleId: scheduleIdSchema,
  beforeVersion: z.number().int().positive().safe(),
}).strict();
const historyCursorPayloadSchema = historyCursorCoreSchema.extend({
  integrity: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

type ListCursorPosition = z.infer<typeof listCursorCoreSchema>;
type HistoryCursorPosition = z.infer<typeof historyCursorCoreSchema>;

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

  getReadModel(scheduleId: string): AssistantScheduleReadModel | undefined {
    const schedule = this.get(scheduleId);
    return schedule ? scheduleReadModel(schedule) : undefined;
  }

  listReadPage(raw: AssistantScheduleListParams = {}) {
    const input = assistantScheduleListParamsSchema.parse(raw);
    const cursor = input.cursor
      ? decodeScheduleListCursor(input.cursor, input)
      : undefined;
    const schedules = this.database.listAssistantScheduleAggregateStates({
      projectId: input.projectId,
      states: input.states,
      limit: input.limit,
      cursor,
    }).map((item) => {
      const parsed = assistantScheduleSchema.safeParse(item.payload);
      if (
        !parsed.success ||
        parsed.data.scheduleId !== item.aggregateId ||
        parsed.data.version !== item.version ||
        parsed.data.state !== item.state ||
        parsed.data.createdAt !== item.createdAt
      ) {
        throw new AgentHostIntegrityError(
          "An assistant schedule list aggregate is invalid.",
        );
      }
      return scheduleReadModel(parsed.data);
    });
    const hasMore = schedules.length > input.limit;
    const page = schedules.slice(0, input.limit);
    const last = page.at(-1);
    return {
      schedules: page,
      ...(hasMore && last
        ? { nextCursor: encodeScheduleListCursor(last, input) }
        : {}),
    };
  }

  historyPage(raw: AssistantScheduleHistoryParams) {
    const input = assistantScheduleHistoryParamsSchema.parse(raw);
    if (!this.get(input.scheduleId)) {
      throw new AgentHostError(
        "not_found",
        "The assistant schedule does not exist.",
        404,
      );
    }
    const cursor = input.cursor
      ? decodeScheduleHistoryCursor(input.cursor, input.scheduleId)
      : undefined;
    const records = this.database.listAssistantScheduleHistory({
      scheduleId: input.scheduleId,
      limit: input.limit,
      beforeVersion: cursor?.beforeVersion,
    }).map((record) => ({
      version: record.aggregateVersion,
      entry: scheduleHistoryEntry(input.scheduleId, record),
    }));
    const hasMore = records.length > input.limit;
    const page = records.slice(0, input.limit);
    const lastRecord = page.at(-1);
    return {
      entries: page.map((record) => record.entry),
      ...(hasMore && lastRecord
        ? {
            nextCursor: encodeScheduleHistoryCursor({
              schemaVersion: 1,
              scheduleId: input.scheduleId,
              beforeVersion: lastRecord.version,
            }),
          }
        : {}),
    };
  }

  replayMutation(raw: AssistantScheduleReplayParams) {
    const input = assistantScheduleReplayParamsSchema.parse(raw);
    const result = this.database.replayCompletedStateTransition(
      input.idempotencyKey,
      scheduleReplayCommandPayload(input),
    );
    if (!result) return { found: false as const };
    const schedule = assistantScheduleSchema.safeParse(result.resultPayload);
    const expectedResultVersion = input.action === "created"
      ? 1
      : input.expectedVersion + 1;
    if (
      !schedule.success ||
      schedule.data.scheduleId !== input.scheduleId ||
      schedule.data.version !== expectedResultVersion
    ) {
      throw new AgentHostIntegrityError(
        "The assistant schedule replay result is invalid.",
      );
    }
    return {
      found: true as const,
      schedule: schedule.data,
      replayed: true as const,
    };
  }

  create(raw: AssistantScheduleCreateParams) {
    const input = assistantScheduleCreateParamsSchema.parse(raw);
    if (!this.get(input.scheduleId)) {
      assertFutureOneOff(input.trigger, input.timestamp);
    }
    if (input.composition && !this.get(input.scheduleId)) {
      validateScheduleComposition(input.composition);
    }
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
      ...(input.scopeCommitment
        ? { scopeCommitment: input.scopeCommitment }
        : {}),
      trigger: input.trigger,
      state: "paused",
      misfirePolicy: input.misfirePolicy,
      overlapPolicy: "skip",
      createdAt: input.timestamp,
      updatedAt: input.timestamp,
    });
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: 0,
      schedule,
      action: "created",
      eventPayload: {},
      commandPayload: scheduleCreateCommandPayload(input),
      requireOpenScope: true,
    });
  }

  update(raw: AssistantScheduleUpdateParams) {
    const input = assistantScheduleUpdateParamsSchema.parse(raw);
    const current = this.requireExisting(input.scheduleId);
    const exact = current.version === input.expectedVersion;
    if (exact && input.trigger) {
      assertFutureOneOff(input.trigger, input.timestamp);
    }
    if (exact && input.composition) {
      validateScheduleComposition(input.composition);
    }
    if (exact && current.state !== "paused") {
      throw scheduleStateConflict();
    }
    const schedule = exact
      ? assistantScheduleSchema.parse({
          ...current,
          version: current.version + 1,
          displayName: input.displayName ?? current.displayName,
          request: input.request ?? current.request,
          ...(input.composition
            ? { composition: input.composition }
            : current.composition
              ? { composition: current.composition }
              : {}),
          ...(input.scopeCommitment
            ? { scopeCommitment: input.scopeCommitment }
            : current.scopeCommitment
              ? { scopeCommitment: current.scopeCommitment }
              : {}),
          trigger: input.trigger ?? current.trigger,
          misfirePolicy: input.misfirePolicy ?? current.misfirePolicy,
          updatedAt: input.timestamp,
        })
      : current;
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      schedule,
      action: "updated",
      eventPayload: {},
      commandPayload: scheduleUpdateCommandPayload(input),
      requireOpenScope: true,
    });
  }

  activate(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.requireExisting(input.scheduleId);
    const exact = current.version === input.expectedVersion;
    if (exact && current.state !== "paused") throw scheduleStateConflict();
    if (exact && (!current.threadId || !current.composition)) {
      throw new AgentHostConflictError(
        "The assistant schedule requires a thread and frozen composition before activation.",
      );
    }
    if (exact) validateScheduleComposition(current.composition!);
    const nextRunAt = exact
      ? nextScheduleOccurrence(current.trigger, input.timestamp)
      : undefined;
    if (exact && !nextRunAt) {
      throw new AgentHostConflictError(
        "The one-off schedule has no future occurrence.",
      );
    }
    const schedule = exact
      ? assistantScheduleSchema.parse({
          ...current,
          version: current.version + 1,
          state: "active",
          ...(input.scopeCommitment
            ? { scopeCommitment: input.scopeCommitment }
            : current.scopeCommitment
              ? { scopeCommitment: current.scopeCommitment }
              : {}),
          nextRunAt,
          updatedAt: input.timestamp,
        })
      : current;
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      schedule,
      action: "activated",
      eventPayload: nextRunAt ? { nextRunAt } : {},
      commandPayload: transitionCommandPayload("activated", input),
      requireOpenScope: true,
    });
  }

  pause(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.requireExisting(input.scheduleId);
    const exact = current.version === input.expectedVersion;
    if (exact && current.state !== "active") throw scheduleStateConflict();
    const schedule = exact
      ? assistantScheduleSchema.parse({
          ...current,
          version: current.version + 1,
          state: "paused",
          nextRunAt: undefined,
          updatedAt: input.timestamp,
        })
      : current;
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      schedule,
      action: "paused",
      eventPayload: {},
      commandPayload: transitionCommandPayload("paused", input),
    });
  }

  archive(raw: AssistantScheduleTransitionParams) {
    const input = assistantScheduleTransitionParamsSchema.parse(raw);
    const current = this.requireExisting(input.scheduleId);
    const exact = current.version === input.expectedVersion;
    if (
      exact &&
      current.state !== "paused" &&
      current.state !== "completed"
    ) {
      throw scheduleStateConflict();
    }
    const schedule = exact
      ? assistantScheduleSchema.parse({
          ...current,
          version: current.version + 1,
          state: "archived",
          nextRunAt: undefined,
          updatedAt: input.timestamp,
        })
      : current;
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      schedule,
      action: "archived",
      eventPayload: {},
      commandPayload: transitionCommandPayload("archived", input),
    });
  }

  restore(raw: AssistantScheduleRestoreParams) {
    const input = assistantScheduleRestoreParamsSchema.parse(raw);
    const current = this.requireExisting(input.scheduleId);
    const exact = current.version === input.expectedVersion;
    if (exact && current.state !== "archived") {
      throw scheduleStateConflict();
    }
    const schedule = exact
      ? assistantScheduleSchema.parse({
          ...current,
          version: current.version + 1,
          state: "paused",
          scopeCommitment: input.scopeCommitment,
          nextRunAt: undefined,
          updatedAt: input.timestamp,
        })
      : current;
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: input.expectedVersion,
      schedule,
      action: "restored",
      eventPayload: {},
      commandPayload: {
        action: "restored",
        scheduleId: input.scheduleId,
        expectedVersion: input.expectedVersion,
      },
      requireOpenScope: true,
    });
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
    return this.commit({
      idempotencyKey: input.idempotencyKey,
      expectedVersion: current.version,
      schedule,
      action: "dispatched",
      eventPayload: {
        scheduledFor: input.scheduledFor,
        nextRunAt: nextRunAt ?? "none",
      },
      commandPayload: {
        action: "dispatched",
        scheduleId: input.scheduleId,
        expectedVersion: input.expectedVersion,
        scheduledFor: input.scheduledFor,
      },
      requireOpenScope: true,
    });
  }

  dispatchDue(raw: AssistantScheduleDueDispatchParams) {
    const input = assistantScheduleDueDispatchParamsSchema.parse(raw);
    const nowMs = Date.parse(input.now);
    const due = this.database.listDueAssistantScheduleAggregateStates({
      now: input.now,
      limit: input.limit,
    }).map((aggregate) => {
      const parsed = assistantScheduleSchema.safeParse(aggregate.payload);
      if (
        !parsed.success ||
        parsed.data.scheduleId !== aggregate.aggregateId ||
        parsed.data.version !== aggregate.version ||
        parsed.data.state !== aggregate.state ||
        parsed.data.state !== "active" ||
        !parsed.data.nextRunAt ||
        Date.parse(parsed.data.nextRunAt) > nowMs
      ) {
        throw new AgentHostIntegrityError(
          "A due assistant Schedule aggregate is invalid.",
        );
      }
      return parsed.data;
    });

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
    let result;
    try {
      result = this.database.transitionAssistantScheduleStateWithQueueJob({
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
      }, scheduleScopeAssertion(current));
    } catch (error) {
      if (error instanceof AgentHostScheduleScopeConflictError) {
        return this.recordScopeBlocked(current, input, scheduledFor);
      }
      throw error;
    }
    return {
      schedule: this.get(current.scheduleId)!,
      outcome: skipOutcome ?? "dispatched" as const,
      ...(result.job ? { job: result.job } : {}),
      replayed: result.transition.replayed,
    };
  }

  private recordScopeBlocked(
    current: AssistantSchedule,
    input: ReturnType<typeof assistantScheduleDueDispatchParamsSchema.parse> & {
      nowMs: number;
    },
    scheduledFor: string,
  ) {
    const blocked = assistantScheduleSchema.parse({
      ...current,
      version: current.version + 1,
      state: "paused",
      nextRunAt: undefined,
      lastEvaluatedFor: scheduledFor,
      lastOutcome: "scope-blocked",
      updatedAt: input.now,
    });
    const schedule = assistantScheduleSchema.parse(
      JSON.parse(JSON.stringify(blocked)),
    );
    const result = this.database
      .transitionAssistantScheduleScopeBlockedState({
        schedulerLeaseName: input.schedulerLeaseName,
        ownerId: input.ownerId,
        schedulerEpoch: input.schedulerEpoch,
        nowMs: input.nowMs,
        transition: {
          aggregateType: TYPE,
          aggregateId: current.scheduleId,
          expectedVersion: current.version,
          nextState: "paused",
          statePayload: schedule,
          eventType: "assistant.schedule.scope-blocked",
          eventPayload: {
            scheduledFor,
            nextRunAt: "none",
          },
          idempotencyKey: `schedule:due-scope-blocked:${sha256(
            `${current.scheduleId}\0${scheduledFor}`,
          ).slice(0, 32)}`,
          commandPayload: {
            action: "scope-blocked",
            scheduleId: current.scheduleId,
            expectedVersion: current.version,
            scheduledFor,
          },
          resultPayload: schedule,
        },
      });
    return {
      schedule: assistantScheduleSchema.parse(result.transition.resultPayload),
      outcome: "scope-blocked" as const,
      job: undefined,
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

  private requireExisting(scheduleId: string) {
    const current = this.get(scheduleId);
    if (!current) throw scheduleStateConflict();
    return current;
  }

  private commit(input: {
    idempotencyKey: string;
    expectedVersion: number;
    schedule: AssistantSchedule;
    action: string;
    eventPayload: Record<string, string>;
    commandPayload: Record<string, unknown>;
    requireOpenScope?: boolean;
  }) {
    const snapshot = assistantScheduleSchema.parse(
      JSON.parse(JSON.stringify(input.schedule)),
    );
    const transition = {
      aggregateType: TYPE,
      aggregateId: input.schedule.scheduleId,
      expectedVersion: input.expectedVersion,
      nextState: input.schedule.state,
      statePayload: snapshot,
      eventType: `assistant.schedule.${input.action}`,
      eventPayload: input.eventPayload,
      idempotencyKey: input.idempotencyKey,
      commandPayload: input.commandPayload,
      resultPayload: snapshot,
    };
    const result = input.requireOpenScope
      ? this.database.transitionAssistantScheduleState(
          transition,
          scheduleScopeAssertion(snapshot),
        )
      : this.database.transitionAssistantScheduleReleaseState(transition);
    return {
      schedule: assistantScheduleSchema.parse(result.resultPayload),
      replayed: result.replayed,
    };
  }
}

function assertFutureOneOff(
  trigger: AssistantScheduleCreateParams["trigger"],
  timestamp: string,
) {
  if (trigger.kind === "once" && !nextScheduleOccurrence(trigger, timestamp)) {
    throw new AgentHostConflictError(
      "The one-off schedule has no future occurrence.",
    );
  }
}

function scheduleCreateCommandPayload(input: AssistantScheduleCreateParams) {
  if (input.operationIntentHash) {
    return {
      action: "created",
      scheduleId: input.scheduleId,
      operationIntentHash: input.operationIntentHash,
    };
  }
  return {
    action: "created",
    scheduleId: input.scheduleId,
    projectId: input.projectId,
    threadId: input.threadId ?? "none",
    displayName: input.displayName,
    request: input.request,
    composition: input.composition ?? "none",
    scopeCommitment: input.scopeCommitment ?? "legacy",
    trigger: input.trigger,
    misfirePolicy: input.misfirePolicy,
  };
}

function scheduleUpdateCommandPayload(input: AssistantScheduleUpdateParams) {
  if (input.operationIntentHash) {
    return {
      action: "updated",
      scheduleId: input.scheduleId,
      expectedVersion: input.expectedVersion,
      operationIntentHash: input.operationIntentHash,
    };
  }
  return {
    action: "updated",
    scheduleId: input.scheduleId,
    expectedVersion: input.expectedVersion,
    displayName: input.displayName ?? "preserve",
    request: input.request ?? "preserve",
    composition: input.composition ?? "preserve",
    scopeCommitment: input.scopeCommitment ?? "preserve",
    trigger: input.trigger ?? "preserve",
    misfirePolicy: input.misfirePolicy ?? "preserve",
  };
}

function validateScheduleComposition(
  composition: AssistantSchedule["composition"],
): void {
  if (!composition || !assistantSchedulePolicySnapshotMatches(composition)) {
    throw new AgentHostConflictError(
      "The assistant schedule policy snapshot commitment does not match.",
    );
  }
  scheduledWorkBindings(composition);
}

function transitionCommandPayload(
  action: "activated" | "paused" | "archived",
  input: AssistantScheduleTransitionParams,
) {
  return {
    action,
    scheduleId: input.scheduleId,
    expectedVersion: input.expectedVersion,
  };
}

function scheduleScopeAssertion(schedule: AssistantSchedule) {
  return {
    projectId: schedule.projectId,
    ...(schedule.threadId ? { threadId: schedule.threadId } : {}),
    ...(schedule.scopeCommitment
      ? { commitment: schedule.scopeCommitment }
      : {}),
  };
}

function scheduleReplayCommandPayload(input: AssistantScheduleReplayParams) {
  return input.action === "created"
    ? {
        action: "created",
        scheduleId: input.scheduleId,
        operationIntentHash: input.operationIntentHash,
      }
    : input.action === "updated"
      ? {
        action: "updated",
        scheduleId: input.scheduleId,
        expectedVersion: input.expectedVersion,
        operationIntentHash: input.operationIntentHash,
      }
      : {
          action: input.action,
          scheduleId: input.scheduleId,
          expectedVersion: input.expectedVersion,
        };
}

function scheduleStateConflict() {
  return new AgentHostConflictError(
    "The assistant schedule changed or is not in the required state.",
  );
}

export function scheduleReadModel(
  schedule: AssistantSchedule,
): AssistantScheduleReadModel {
  const compositionProjection = scheduleCompositionProjection(schedule);
  return assistantScheduleReadModelSchema.parse({
    schemaVersion: schedule.schemaVersion,
    scheduleId: schedule.scheduleId,
    version: schedule.version,
    displayName: schedule.displayName,
    projectId: schedule.projectId,
    ...(schedule.threadId ? { threadId: schedule.threadId } : {}),
    mode: schedule.mode,
    trigger: schedule.trigger,
    state: schedule.state,
    misfirePolicy: schedule.misfirePolicy,
    overlapPolicy: schedule.overlapPolicy,
    ...(schedule.nextRunAt ? { nextRunAt: schedule.nextRunAt } : {}),
    ...(schedule.lastScheduledFor
      ? { lastScheduledFor: schedule.lastScheduledFor }
      : {}),
    ...(schedule.lastDispatchedAt
      ? { lastDispatchedAt: schedule.lastDispatchedAt }
      : {}),
    ...(schedule.lastEvaluatedFor
      ? { lastEvaluatedFor: schedule.lastEvaluatedFor }
      : {}),
    ...(schedule.lastOutcome ? { lastOutcome: schedule.lastOutcome } : {}),
    ...compositionProjection,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  });
}

function scheduleCompositionProjection(
  schedule: AssistantSchedule,
): Pick<
  AssistantScheduleReadModel,
  "compositionStatus" | "compositionSummaryStatus" | "compositionSummary"
> {
  const composition = schedule.composition;
  if (!composition) {
    return {
      compositionStatus: "missing",
      compositionSummaryStatus: "missing",
    };
  }
  if (composition.schemaVersion === 1) {
    return {
      compositionStatus: "captured",
      compositionSummaryStatus: "legacy",
    };
  }
  return {
    compositionStatus: "captured",
    compositionSummaryStatus: "available",
    compositionSummary: {
      schemaVersion: 1,
      capturedAt: composition.capturedAt,
      routingPolicy: composition.routingPolicy,
      ...(composition.schemaVersion === 3
        ? { sensitivity: composition.sensitivity }
        : {}),
      assignments: composition.assignments.map((binding, index) => {
        const identity = composition.publicIdentitySnapshot.assignments[index]!;
        return {
          role: binding.role,
          agentDisplayName: identity.agentDisplayName,
          agentDefinitionRevision: binding.agentDefinitionRevision,
          ownerKind: identity.ownerKind,
          ownerDisplayName: identity.ownerDisplayName,
          ownerRevision: identity.ownerKind === "runtime"
            ? binding.runtimeProfileRevision!
            : binding.providerConnectionRevision,
          modelDisplayName: identity.modelDisplayName,
          modelProfileRevision: binding.modelProfileRevision,
          reasoningEffort: binding.reasoningEffort,
        };
      }),
    },
  };
}

function scheduleHistoryEntry(
  scheduleId: string,
  record: {
    aggregateVersion: number;
    eventType: string;
    payload: unknown;
    createdAt: string;
    activationFacts?: {
      activationOrdinal: number;
      previousActivationVersion?: number;
      versionSequenceValid: boolean;
      cumulativeInvalidSegmentCount: number;
      pauseBoundaryCount: number;
      archiveRestorePairCount: number;
      invalidIntervalEventCount: number;
      createdEventCount: number;
      pauseBoundary?: {
        pauseVersion: number;
        eventType:
          | "assistant.schedule.paused"
          | "assistant.schedule.scope-blocked";
        createdAt: string;
        payload: unknown;
      };
      archiveRestoreBoundary?: {
        archiveVersion: number;
        archivedAt: string;
        restoreVersion: number;
        restoredAt: string;
      };
    };
  },
) {
  const prefix = "assistant.schedule.";
  if (!record.eventType.startsWith(prefix)) {
    throw new AgentHostIntegrityError(
      "An assistant schedule history event type is invalid.",
    );
  }
  const action = assistantScheduleHistoryActionSchema.safeParse(
    record.eventType.slice(prefix.length),
  );
  if (!action.success) {
    throw new AgentHostIntegrityError(
      "An assistant schedule history event is invalid.",
    );
  }
  const payload = safeScheduleHistoryPayload(action.data, record.payload);
  const activation = action.data === "activated"
    ? safeScheduleActivationProvenance(record)
    : undefined;
  return assistantScheduleHistoryEntrySchema.parse({
    schemaVersion:
      action.data === "restored" || activation?.schemaVersion === 2
        ? 3
        : 2,
    scheduleId,
    scheduleVersion: record.aggregateVersion,
    action: action.data,
    occurredAt: record.createdAt,
    ...(payload.scheduledFor
      ? { scheduledFor: payload.scheduledFor }
      : {}),
    ...(payload.nextRunAt && payload.nextRunAt !== "none"
      ? { nextRunAt: payload.nextRunAt }
      : {}),
    ...(activation ? { activation } : {}),
  });
}

function safeScheduleActivationProvenance(record: {
  aggregateVersion: number;
  createdAt: string;
  activationFacts?: {
    activationOrdinal: number;
    previousActivationVersion?: number;
    versionSequenceValid: boolean;
    cumulativeInvalidSegmentCount: number;
    pauseBoundaryCount: number;
    archiveRestorePairCount: number;
    invalidIntervalEventCount: number;
    createdEventCount: number;
    pauseBoundary?: {
      pauseVersion: number;
      eventType:
        | "assistant.schedule.paused"
        | "assistant.schedule.scope-blocked";
      createdAt: string;
      payload: unknown;
    };
    archiveRestoreBoundary?: {
      archiveVersion: number;
      archivedAt: string;
      restoreVersion: number;
      restoredAt: string;
    };
  };
}) {
  const facts = record.activationFacts;
  const integrityError = () => new AgentHostIntegrityError(
    "An assistant schedule activation history boundary is invalid.",
  );
  if (!facts) throw integrityError();
  if (
    !facts.versionSequenceValid ||
    facts.cumulativeInvalidSegmentCount !== 0
  ) {
    throw integrityError();
  }
  const sourceVersion = record.aggregateVersion - 1;
  const archiveRestoreBoundary = facts.archiveRestoreBoundary;
  if (
    facts.archiveRestorePairCount > 0 ||
    archiveRestoreBoundary !== undefined
  ) {
    if (
      !Number.isSafeInteger(facts.activationOrdinal) ||
      facts.activationOrdinal < 1 ||
      facts.archiveRestorePairCount < 1 ||
      archiveRestoreBoundary === undefined ||
      archiveRestoreBoundary.archiveVersion >=
        archiveRestoreBoundary.restoreVersion ||
      archiveRestoreBoundary.restoreVersion > sourceVersion ||
      (facts.activationOrdinal === 1
        ? facts.previousActivationVersion !== undefined
        : facts.previousActivationVersion === undefined ||
          facts.previousActivationVersion >=
            archiveRestoreBoundary.archiveVersion)
    ) {
      throw integrityError();
    }
    if (facts.pauseBoundary) {
      safeScheduleHistoryPayload(
        facts.pauseBoundary.eventType === "assistant.schedule.paused"
          ? "paused"
          : "scope-blocked",
        facts.pauseBoundary.payload,
      );
    }
    const parsed = assistantScheduleActivationProvenanceSchema.safeParse({
      schemaVersion: 2,
      kind: "archive-restore",
      activationOrdinal: facts.activationOrdinal,
      activatedFromVersion: sourceVersion,
      archiveVersion: archiveRestoreBoundary.archiveVersion,
      archivedAt: archiveRestoreBoundary.archivedAt,
      restoreVersion: archiveRestoreBoundary.restoreVersion,
      restoredAt: archiveRestoreBoundary.restoredAt,
    });
    if (!parsed.success) throw integrityError();
    return parsed.data;
  }
  if (facts.archiveRestorePairCount !== 0) throw integrityError();
  if (facts.activationOrdinal === 1) {
    if (
      facts.previousActivationVersion !== undefined ||
      facts.pauseBoundary !== undefined ||
      facts.pauseBoundaryCount !== 0 ||
      facts.invalidIntervalEventCount !== 0 ||
      facts.createdEventCount !== 1
    ) {
      throw integrityError();
    }
    const parsed = assistantScheduleActivationProvenanceSchema.safeParse({
      schemaVersion: 1,
      kind: "initial",
      activationOrdinal: 1,
      startedFromVersion: sourceVersion,
    });
    if (!parsed.success) throw integrityError();
    return parsed.data;
  }

  const previousActivationVersion = facts.previousActivationVersion;
  const pauseBoundary = facts.pauseBoundary;
  if (
    !Number.isSafeInteger(facts.activationOrdinal) ||
    facts.activationOrdinal < 2 ||
    previousActivationVersion === undefined ||
    pauseBoundary === undefined ||
    facts.pauseBoundaryCount !== 1 ||
    facts.invalidIntervalEventCount !== 0 ||
    facts.createdEventCount !== 0 ||
    previousActivationVersion >= pauseBoundary.pauseVersion ||
    pauseBoundary.pauseVersion > sourceVersion
  ) {
    throw integrityError();
  }
  safeScheduleHistoryPayload(
    pauseBoundary.eventType === "assistant.schedule.paused"
      ? "paused"
      : "scope-blocked",
    pauseBoundary.payload,
  );
  const parsed = assistantScheduleActivationProvenanceSchema.safeParse({
    schemaVersion: 1,
    kind: "resume",
    activationOrdinal: facts.activationOrdinal,
    resumedFromVersion: sourceVersion,
    pauseVersion: pauseBoundary.pauseVersion,
    pausedAt: pauseBoundary.createdAt,
    pauseCause: pauseBoundary.eventType === "assistant.schedule.paused"
      ? "manual"
      : "scope-blocked",
  });
  if (!parsed.success) throw integrityError();
  return parsed.data;
}

function safeScheduleHistoryPayload(
  action: z.infer<typeof assistantScheduleHistoryActionSchema>,
  payload: unknown,
): { scheduledFor?: string; nextRunAt?: string } {
  const parsed = (() => {
    switch (action) {
      case "created":
      case "updated":
      case "paused":
      case "archived":
      case "restored":
        return assistantScheduleEmptyHistoryPayloadSchema.safeParse(payload);
      case "activated":
        return assistantScheduleActivatedHistoryPayloadSchema.safeParse(payload);
      case "dispatched":
        return assistantScheduleDispatchedHistoryPayloadSchema.safeParse(payload);
      case "misfire-skipped":
      case "overlap-skipped":
      case "scope-blocked":
        return assistantScheduleSkippedHistoryPayloadSchema.safeParse(payload);
    }
  })();
  if (!parsed?.success) {
    throw new AgentHostIntegrityError(
      "An assistant schedule history event payload is invalid.",
    );
  }
  const data = parsed.data as {
    scheduledFor?: string;
    nextRunAt?: string;
  };
  return {
    ...(data.scheduledFor ? { scheduledFor: data.scheduledFor } : {}),
    ...(data.nextRunAt ? { nextRunAt: data.nextRunAt } : {}),
  };
}

function encodeScheduleListCursor(
  schedule: Pick<AssistantScheduleReadModel, "createdAt" | "scheduleId">,
  filter: Pick<AssistantScheduleListParams, "projectId" | "states">,
): string {
  const core = listCursorCoreSchema.parse({
    schemaVersion: 1,
    createdAt: schedule.createdAt,
    scheduleId: schedule.scheduleId,
    projectId: filter.projectId ?? null,
    states: filter.states ?? ["paused", "active", "completed"],
  });
  const payload = listCursorPayloadSchema.parse({
    ...core,
    integrity: scheduleCursorIntegrity(LIST_CURSOR_DOMAIN, core),
  });
  return Buffer.from(canonicalJson(payload), "utf8").toString("base64url");
}

function decodeScheduleListCursor(
  cursor: string,
  filter: Pick<AssistantScheduleListParams, "projectId" | "states">,
): Pick<ListCursorPosition, "createdAt" | "scheduleId"> {
  const parsed = decodeScheduleCursor(
    cursor,
    listCursorPayloadSchema,
    LIST_CURSOR_DOMAIN,
  );
  if (
    parsed.projectId !== (filter.projectId ?? null) ||
    canonicalJson(parsed.states) !== canonicalJson(
      filter.states ?? ["paused", "active", "completed"],
    )
  ) {
    throw invalidScheduleCursor();
  }
  return {
    createdAt: parsed.createdAt,
    scheduleId: parsed.scheduleId,
  };
}

function encodeScheduleHistoryCursor(core: HistoryCursorPosition): string {
  const payload = historyCursorPayloadSchema.parse({
    ...core,
    integrity: scheduleCursorIntegrity(HISTORY_CURSOR_DOMAIN, core),
  });
  return Buffer.from(canonicalJson(payload), "utf8").toString("base64url");
}

function decodeScheduleHistoryCursor(
  cursor: string,
  scheduleId: string,
): HistoryCursorPosition {
  const parsed = decodeScheduleCursor(
    cursor,
    historyCursorPayloadSchema,
    HISTORY_CURSOR_DOMAIN,
  );
  if (parsed.scheduleId !== scheduleId) throw invalidScheduleCursor();
  return parsed;
}

function decodeScheduleCursor<Output extends { integrity: string }>(
  cursor: string,
  schema: z.ZodType<Output>,
  domain: string,
): Output {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error("non-canonical");
    const parsed = schema.parse(JSON.parse(bytes.toString("utf8")));
    const { integrity, ...core } = parsed;
    if (integrity !== scheduleCursorIntegrity(domain, core)) {
      throw new Error("integrity");
    }
    if (
      Buffer.from(canonicalJson(parsed), "utf8").toString("base64url") !==
      cursor
    ) {
      throw new Error("non-canonical");
    }
    return parsed;
  } catch {
    throw invalidScheduleCursor();
  }
}

function scheduleCursorIntegrity(domain: string, core: unknown): string {
  return sha256(`${domain}\0${canonicalJson(core)}`);
}

function invalidScheduleCursor() {
  return new AgentHostError(
    "invalid_request",
    "The assistant schedule cursor is invalid or does not match its query.",
    400,
  );
}

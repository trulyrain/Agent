import {
  assistantScheduleHistoryEntrySchema,
  type AssistantScheduleReadModel,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import type { z } from "zod";

type AssistantScheduleHistoryEntry = z.infer<
  typeof assistantScheduleHistoryEntrySchema
>;

/**
 * Browser projection for the read-only Schedule surface. Keep this explicit
 * even though the Host already returns a safe model so future Host fields do
 * not silently cross the Web boundary.
 */
export function publicAssistantSchedule(schedule: AssistantScheduleReadModel) {
  return {
    schemaVersion: schedule.schemaVersion,
    scheduleId: schedule.scheduleId,
    version: schedule.version,
    displayName: schedule.displayName,
    projectId: schedule.projectId,
    ...(schedule.threadId ? { threadId: schedule.threadId } : {}),
    mode: schedule.mode,
    trigger: publicTrigger(schedule.trigger),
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
    compositionStatus: schedule.compositionStatus,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
}

/**
 * Detail-only projection of the immutable public identity snapshot. The list
 * and mutation responses intentionally stay compact, while this projection
 * repeats an explicit whitelist so authority IDs, hashes and request refs can
 * never cross the browser boundary with a future Host schema addition.
 */
export function publicAssistantScheduleDetail(
  schedule: AssistantScheduleReadModel,
) {
  return {
    ...publicAssistantSchedule(schedule),
    compositionSummaryStatus: schedule.compositionSummaryStatus,
    ...(schedule.compositionSummary
      ? {
          compositionSummary: {
            schemaVersion: schedule.compositionSummary.schemaVersion,
            capturedAt: schedule.compositionSummary.capturedAt,
            routingPolicy: schedule.compositionSummary.routingPolicy,
            assignments: schedule.compositionSummary.assignments.map(
              (assignment) => ({
                role: assignment.role,
                agentDisplayName: assignment.agentDisplayName,
                agentDefinitionRevision:
                  assignment.agentDefinitionRevision,
                ownerKind: assignment.ownerKind,
                ownerDisplayName: assignment.ownerDisplayName,
                ownerRevision: assignment.ownerRevision,
                modelDisplayName: assignment.modelDisplayName,
                modelProfileRevision: assignment.modelProfileRevision,
                reasoningEffort: assignment.reasoningEffort,
              }),
            ),
          },
        }
      : {}),
  };
}

export function publicAssistantScheduleHistoryEntry(
  entry: AssistantScheduleHistoryEntry,
) {
  const base = {
    schemaVersion: entry.schemaVersion,
    scheduleId: entry.scheduleId,
    scheduleVersion: entry.scheduleVersion,
    occurredAt: entry.occurredAt,
    ...(entry.scheduledFor ? { scheduledFor: entry.scheduledFor } : {}),
    ...(entry.nextRunAt ? { nextRunAt: entry.nextRunAt } : {}),
  };
  if (entry.action === "activated") {
    if (!entry.activation) {
      throw new Error("Activated Schedule history requires provenance.");
    }
    return {
      ...base,
      action: entry.action,
      activation: entry.activation.kind === "initial"
        ? {
            schemaVersion: entry.activation.schemaVersion,
            kind: entry.activation.kind,
            activationOrdinal: entry.activation.activationOrdinal,
            startedFromVersion: entry.activation.startedFromVersion,
          }
        : {
            schemaVersion: entry.activation.schemaVersion,
            kind: entry.activation.kind,
            activationOrdinal: entry.activation.activationOrdinal,
            resumedFromVersion: entry.activation.resumedFromVersion,
            pauseVersion: entry.activation.pauseVersion,
            pausedAt: entry.activation.pausedAt,
            pauseCause: entry.activation.pauseCause,
          },
    };
  }
  return { ...base, action: entry.action };
}

function publicTrigger(trigger: AssistantScheduleReadModel["trigger"]) {
  if (trigger.kind === "once") {
    return { kind: trigger.kind, at: trigger.at } as const;
  }
  if (trigger.kind === "daily") {
    return {
      kind: trigger.kind,
      localTime: trigger.localTime,
      timeZone: trigger.timeZone,
      dstGapPolicy: trigger.dstGapPolicy,
      dstOverlapPolicy: trigger.dstOverlapPolicy,
    } as const;
  }
  return {
    kind: trigger.kind,
    daysOfWeek: [...trigger.daysOfWeek],
    localTime: trigger.localTime,
    timeZone: trigger.timeZone,
    dstGapPolicy: trigger.dstGapPolicy,
    dstOverlapPolicy: trigger.dstOverlapPolicy,
  } as const;
}

export type PublicAssistantSchedule = ReturnType<
  typeof publicAssistantSchedule
>;
export type PublicAssistantScheduleDetail = ReturnType<
  typeof publicAssistantScheduleDetail
>;
export type PublicAssistantScheduleHistoryEntry = ReturnType<
  typeof publicAssistantScheduleHistoryEntry
>;

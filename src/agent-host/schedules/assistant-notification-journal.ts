import { z } from "zod";

import { canonicalJson, sha256 } from "../canonical";
import type { AgentHostDatabase } from "../database";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
} from "../errors";
import {
  ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
  ASSISTANT_NOTIFICATION_DESKTOP_DELIVERY_JOB_TYPE,
  ASSISTANT_NOTIFICATION_POLICY_ID,
  assistantNotificationDeliveryJobSchema,
  assistantNotificationListParamsSchema,
  assistantNotificationPolicySchema,
  assistantNotificationPolicyUpdateParamsSchema,
  assistantNotificationSchema,
  assistantNotificationTransitionParamsSchema,
  type AssistantNotification,
  type AssistantNotificationListParams,
  type AssistantNotificationOutcomeCode,
  type AssistantNotificationPolicy,
  type AssistantNotificationPolicyUpdateParams,
  type AssistantNotificationTransitionParams,
} from "./assistant-notification-protocol";
import { assistantNotificationDeliveryAvailableAt } from "./assistant-notification-quiet-hours";
import type { AssistantScheduleExecutionJob } from "./assistant-schedule-protocol";

const NOTIFICATION_TYPE = "assistant-notification";
const POLICY_TYPE = "assistant-notification-policy";
const DEFAULT_TIMESTAMP = "1970-01-01T00:00:00.000Z";
const LIST_CURSOR_DOMAIN = "ari:assistant-notification-list-cursor:v1";
const listCursorCoreSchema = z.object({
  schemaVersion: z.literal(1),
  createdAt: z.string().datetime(),
  notificationId: z.string().trim().min(2).max(200)
    .regex(/^[a-z0-9][a-z0-9._:-]*$/u),
}).strict();
const listCursorPayloadSchema = listCursorCoreSchema.extend({
  integrity: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

type ListCursorPosition = z.infer<typeof listCursorCoreSchema>;

export interface RecordScheduledNotificationInput {
  schedulerLeaseName: string;
  ownerId: string;
  schedulerEpoch: number;
  nowMs: number;
  executionJobId: string;
  executionAttemptCount: number;
  execution: AssistantScheduleExecutionJob;
  outcomeCode: Exclude<
    AssistantNotificationOutcomeCode,
    "approval-required"
  >;
  failPoint?:
    | "after-transition"
    | "after-first-queue"
    | "after-queue"
    | "before-claim-complete";
}

export interface RecordApprovalRequiredNotificationInput {
  nowMs: number;
  projectId: string;
  threadId: string;
  runId: string;
  planRevision: number;
}

export class AssistantNotificationJournal {
  constructor(private readonly database: AgentHostDatabase) {}

  getPolicy(): AssistantNotificationPolicy {
    const aggregate = this.database.aggregateState(
      POLICY_TYPE,
      ASSISTANT_NOTIFICATION_POLICY_ID,
    );
    if (!aggregate) return defaultAssistantNotificationPolicy();
    const parsed = assistantNotificationPolicySchema.safeParse(aggregate.payload);
    if (
      !parsed.success ||
      parsed.data.version !== aggregate.version ||
      aggregate.state !== "active"
    ) {
      throw new AgentHostIntegrityError(
        "The assistant notification policy aggregate is invalid.",
      );
    }
    return parsed.data;
  }

  updatePolicy(raw: AssistantNotificationPolicyUpdateParams) {
    const input = assistantNotificationPolicyUpdateParamsSchema.parse(raw);
    const current = this.getPolicy();
    const policy = assistantNotificationPolicySchema.parse({
      schemaVersion: 1,
      policyId: ASSISTANT_NOTIFICATION_POLICY_ID,
      version: current.version + 1,
      channels: input.channels,
      quietHours: input.quietHours,
      createdAt: input.expectedVersion === 0
        ? input.timestamp
        : current.createdAt,
      updatedAt: input.timestamp,
    });
    const result = this.database.transitionAssistantNotificationState({
      aggregateType: POLICY_TYPE,
      aggregateId: ASSISTANT_NOTIFICATION_POLICY_ID,
      expectedVersion: input.expectedVersion,
      nextState: "active",
      statePayload: policy,
      eventType: "assistant.notification.policy.updated",
      eventPayload: {
        channels: enabledChannels(policy),
        quietHoursEnabled: policy.quietHours.enabled,
        timeZone: policy.quietHours.timeZone,
      },
      idempotencyKey: input.idempotencyKey,
      commandPayload: {
        action: "update-policy",
        expectedVersion: input.expectedVersion,
        channels: input.channels,
        quietHours: input.quietHours,
      },
      resultPayload: policy,
    });
    return {
      policy: assistantNotificationPolicySchema.parse(result.resultPayload),
      replayed: result.replayed,
    };
  }

  get(notificationId: string): AssistantNotification | undefined {
    const aggregate = this.database.aggregateState(
      NOTIFICATION_TYPE,
      notificationId,
    );
    if (!aggregate) return undefined;
    const parsed = assistantNotificationSchema.safeParse(aggregate.payload);
    if (
      !parsed.success ||
      parsed.data.version !== aggregate.version ||
      parsed.data.state !== aggregate.state
    ) {
      throw new AgentHostIntegrityError(
        "The assistant notification aggregate is invalid.",
      );
    }
    return parsed.data;
  }

  list(raw: AssistantNotificationListParams = {}) {
    return this.listPage(raw).notifications;
  }

  listPage(raw: AssistantNotificationListParams = {}) {
    const input = assistantNotificationListParamsSchema.parse(raw);
    const cursor = input.cursor
      ? decodeAssistantNotificationListCursor(input.cursor)
      : undefined;
    const notifications = this.database.listAssistantNotificationAggregateStates({
      projectId: input.projectId,
      state: input.state,
      limit: input.limit,
      cursor,
    }).map((item) => {
        const parsed = assistantNotificationSchema.safeParse(item.payload);
        if (
          !parsed.success ||
          parsed.data.notificationId !== item.aggregateId ||
          parsed.data.version !== item.version ||
          parsed.data.state !== item.state ||
          parsed.data.createdAt !== item.createdAt
        ) {
          throw new AgentHostIntegrityError(
            "An assistant notification list aggregate is invalid.",
          );
        }
        return parsed.data;
      });
    const hasMore = notifications.length > input.limit;
    const page = notifications.slice(0, input.limit);
    const last = page.at(-1);
    return {
      notifications: page,
      ...(hasMore && last
        ? { nextCursor: encodeAssistantNotificationListCursor(last) }
        : {}),
    };
  }

  recordScheduledExecution(input: RecordScheduledNotificationInput) {
    const timestamp = new Date(input.nowMs).toISOString();
    const notificationId = scheduledNotificationId(
      input.executionJobId,
      input.execution.runId,
    );
    const kind = notificationKind(input.outcomeCode);
    const source = {
      sourceKind: "scheduled-work" as const,
      executionRef: opaqueReference(input.executionJobId),
      dispatchRef: opaqueReference(input.execution.sourceJobId),
      scheduleRef: opaqueReference(input.execution.scheduleId),
      scheduleVersion: input.execution.scheduleVersion,
      projectId: input.execution.projectId,
      threadId: input.execution.threadId,
      runId: input.execution.runId,
    };
    if (this.get(notificationId)) {
      throw new AgentHostIntegrityError(
        "A scheduled notification exists before its execution ACK.",
      );
    }

    const policy = this.getPolicy();
    const channels = enabledChannels(policy);
    const availableAt = assistantNotificationDeliveryAvailableAt(
      policy,
      timestamp,
    );
    const notification = assistantNotificationSchema.parse({
      schemaVersion: 1,
      notificationId,
      version: 1,
      source,
      kind,
      outcomeCode: input.outcomeCode,
      state: "unread",
      deliveries: {
        browser: policy.channels.browser
          ? { state: "pending", availableAt }
          : { state: "disabled" },
        desktop: policy.channels.desktop
          ? { state: "pending", availableAt }
          : { state: "disabled" },
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const deliveries = channels.map((channel) =>
      assistantNotificationDeliveryJobSchema.parse({
          schemaVersion: 1,
          notificationId,
          source,
          kind,
          outcomeCode: input.outcomeCode,
          channel,
          availableAt,
          createdAt: timestamp,
        }));
    const result = this.database.transitionStateWithQueueJobsAndCompleteClaim({
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      nowMs: input.nowMs,
      transition: {
        aggregateType: NOTIFICATION_TYPE,
        aggregateId: notificationId,
        expectedVersion: 0,
        nextState: notification.state,
        statePayload: notification,
        eventType: `assistant.notification.${kind}`,
        eventPayload: {
          kind,
          outcomeCode: input.outcomeCode,
          projectId: source.projectId,
          threadId: source.threadId,
          runId: source.runId,
          channels,
          deliveryAvailableAt: availableAt,
        },
        idempotencyKey: `assistant-notification:record:${sha256(notificationId).slice(0, 32)}`,
        commandPayload: { action: "record-scheduled", notification },
      },
      queueJobs: deliveries.map((delivery) => ({
        jobId: notificationDeliveryJobId(notificationId, delivery.channel),
        jobType: notificationDeliveryJobType(delivery.channel),
        payload: delivery,
        recoveryPolicy: "retry" as const,
        availableAtMs: Date.parse(delivery.availableAt),
      })),
      claimedJob: {
        jobId: input.executionJobId,
        jobType: "assistant.schedule.execute",
        attemptCount: input.executionAttemptCount,
      },
      ...(input.failPoint ? { failPoint: input.failPoint } : {}),
    });
    return {
      notification: this.get(notificationId)!,
      replayed: result.transition.replayed,
    };
  }

  recordApprovalRequired(input: RecordApprovalRequiredNotificationInput) {
    const timestamp = new Date(input.nowMs).toISOString();
    const notificationId = workApprovalNotificationId(
      input.runId,
      input.planRevision,
    );
    const source = {
      sourceKind: "work-run" as const,
      runRef: opaqueReference(input.runId),
      planRevision: input.planRevision,
      projectId: input.projectId,
      threadId: input.threadId,
      runId: input.runId,
    };
    const existing = this.get(notificationId);
    if (existing) {
      const expectedSource = canonicalJson(source);
      if (
        existing.kind !== "approval-required" ||
        existing.outcomeCode !== "approval-required" ||
        canonicalJson(existing.source) !== expectedSource
      ) {
        throw new AgentHostIntegrityError(
          "An approval notification does not match its Work source.",
        );
      }
      return { notification: existing, replayed: true };
    }

    const policy = this.getPolicy();
    const channels = enabledChannels(policy);
    const availableAt = assistantNotificationDeliveryAvailableAt(
      policy,
      timestamp,
    );
    const notification = assistantNotificationSchema.parse({
      schemaVersion: 1,
      notificationId,
      version: 1,
      source,
      kind: "approval-required",
      outcomeCode: "approval-required",
      state: "unread",
      deliveries: {
        browser: policy.channels.browser
          ? { state: "pending", availableAt }
          : { state: "disabled" },
        desktop: policy.channels.desktop
          ? { state: "pending", availableAt }
          : { state: "disabled" },
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    const deliveries = channels.map((channel) =>
      assistantNotificationDeliveryJobSchema.parse({
        schemaVersion: 1,
        notificationId,
        source,
        kind: "approval-required",
        outcomeCode: "approval-required",
        channel,
        availableAt,
        createdAt: timestamp,
      }));
    const result = this.database.transitionStateWithQueueJobs({
      transition: {
        aggregateType: NOTIFICATION_TYPE,
        aggregateId: notificationId,
        expectedVersion: 0,
        nextState: notification.state,
        statePayload: notification,
        eventType: "assistant.notification.approval-required",
        eventPayload: {
          kind: "approval-required",
          outcomeCode: "approval-required",
          projectId: source.projectId,
          threadId: source.threadId,
          runId: source.runId,
          planRevision: source.planRevision,
          channels,
          deliveryAvailableAt: availableAt,
        },
        idempotencyKey:
          `assistant-notification:approval:${sha256(notificationId).slice(0, 32)}`,
        commandPayload: { action: "record-approval-required", notification },
      },
      queueJobs: deliveries.map((delivery) => ({
        jobId: notificationDeliveryJobId(notificationId, delivery.channel),
        jobType: notificationDeliveryJobType(delivery.channel),
        payload: delivery,
        recoveryPolicy: "retry" as const,
        availableAtMs: Date.parse(delivery.availableAt),
      })),
    });
    return {
      notification: this.get(notificationId)!,
      replayed: result.transition.replayed,
    };
  }

  markRead(raw: AssistantNotificationTransitionParams) {
    const input = assistantNotificationTransitionParamsSchema.parse(raw);
    return this.transition(input, "read", "read", "unread");
  }

  archive(raw: AssistantNotificationTransitionParams) {
    const input = assistantNotificationTransitionParamsSchema.parse(raw);
    return this.transition(input, "archived", "archived", "unread", "read");
  }

  validatePendingDelivery(
    deliveryJobId: string,
    delivery: ReturnType<typeof assistantNotificationDeliveryJobSchema.parse>,
  ): AssistantNotification {
    const current = this.get(delivery.notificationId);
    if (
      deliveryJobId !== notificationDeliveryJobId(
        delivery.notificationId,
        delivery.channel,
      ) ||
      !current ||
      !sameDeliveryIdentity(current, delivery) ||
      current.deliveries[delivery.channel].state !== "pending"
    ) {
      throw new AgentHostIntegrityError(
        "A notification delivery job does not match its pending ledger entry.",
      );
    }
    return current;
  }

  recordDelivered(input: {
    delivery: ReturnType<typeof assistantNotificationDeliveryJobSchema.parse>;
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    deliveryJobId: string;
    deliveryAttemptCount: number;
    nowMs: number;
  }) {
    const current = this.validatePendingDelivery(
      input.deliveryJobId,
      input.delivery,
    );
    const currentDelivery = current.deliveries[input.delivery.channel];
    if (currentDelivery.state !== "pending") {
      throw new AgentHostIntegrityError(
        "A validated notification delivery is no longer pending.",
      );
    }
    const timestamp = new Date(input.nowMs).toISOString();
    const notification = assistantNotificationSchema.parse({
      ...current,
      version: current.version + 1,
      deliveries: {
        ...current.deliveries,
        [input.delivery.channel]: {
          state: "delivered",
          availableAt: currentDelivery.availableAt,
          deliveredAt: timestamp,
        },
      },
      updatedAt: timestamp,
    });
    const result = this.database.transitionStateWithQueueJobsAndCompleteClaim({
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      nowMs: input.nowMs,
      transition: {
        aggregateType: NOTIFICATION_TYPE,
        aggregateId: current.notificationId,
        expectedVersion: current.version,
        nextState: current.state,
        statePayload: notification,
        eventType: "assistant.notification.delivered",
        eventPayload: {
          kind: current.kind,
          channel: input.delivery.channel,
          projectId: current.source.projectId,
          runId: current.source.runId,
        },
        idempotencyKey: `assistant-notification:delivered:${input.delivery.channel}:${sha256(current.notificationId).slice(0, 32)}`,
        commandPayload: { action: "delivered", notification },
      },
      claimedJob: {
        jobId: input.deliveryJobId,
        jobType: notificationDeliveryJobType(input.delivery.channel),
        attemptCount: input.deliveryAttemptCount,
      },
    });
    return {
      notification: this.get(current.notificationId)!,
      replayed: result.transition.replayed,
    };
  }

  suppressDelivery(input: {
    delivery: ReturnType<typeof assistantNotificationDeliveryJobSchema.parse>;
    schedulerLeaseName: string;
    ownerId: string;
    schedulerEpoch: number;
    deliveryJobId: string;
    deliveryAttemptCount: number;
    nowMs: number;
  }) {
    const current = this.validatePendingDelivery(
      input.deliveryJobId,
      input.delivery,
    );
    const timestamp = new Date(input.nowMs).toISOString();
    const notification = assistantNotificationSchema.parse({
      ...current,
      version: current.version + 1,
      deliveries: {
        ...current.deliveries,
        [input.delivery.channel]: { state: "disabled" },
      },
      updatedAt: timestamp,
    });
    const result = this.database.transitionStateWithQueueJobsAndCompleteClaim({
      schedulerLeaseName: input.schedulerLeaseName,
      ownerId: input.ownerId,
      schedulerEpoch: input.schedulerEpoch,
      nowMs: input.nowMs,
      transition: {
        aggregateType: NOTIFICATION_TYPE,
        aggregateId: current.notificationId,
        expectedVersion: current.version,
        nextState: current.state,
        statePayload: notification,
        eventType: "assistant.notification.delivery-suppressed",
        eventPayload: {
          channel: input.delivery.channel,
          projectId: current.source.projectId,
          runId: current.source.runId,
        },
        idempotencyKey: `assistant-notification:suppressed:${input.delivery.channel}:${sha256(current.notificationId).slice(0, 32)}`,
        commandPayload: { action: "delivery-suppressed", notification },
      },
      claimedJob: {
        jobId: input.deliveryJobId,
        jobType: notificationDeliveryJobType(input.delivery.channel),
        attemptCount: input.deliveryAttemptCount,
      },
    });
    return {
      notification: this.get(current.notificationId)!,
      replayed: result.transition.replayed,
    };
  }

  private transition(
    input: AssistantNotificationTransitionParams,
    nextState: AssistantNotification["state"],
    action: string,
    ...allowedStates: AssistantNotification["state"][]
  ) {
    const current = this.get(input.notificationId);
    if (!current) {
      throw new AgentHostConflictError(
        "The assistant notification does not exist.",
      );
    }
    if (
      current.version === input.expectedVersion &&
      !allowedStates.includes(current.state)
    ) {
      throw new AgentHostConflictError(
        "The assistant notification is not in the required state.",
      );
    }
    const notification = current.version === input.expectedVersion
      ? assistantNotificationSchema.parse({
          ...current,
          version: input.expectedVersion + 1,
          state: nextState,
          updatedAt: input.timestamp,
        })
      : current;
    const result = this.database.transitionAssistantNotificationState({
      aggregateType: NOTIFICATION_TYPE,
      aggregateId: current.notificationId,
      expectedVersion: input.expectedVersion,
      nextState,
      statePayload: notification,
      eventType: `assistant.notification.${action}`,
      eventPayload: {
        projectId: current.source.projectId,
        runId: current.source.runId,
      },
      idempotencyKey: input.idempotencyKey,
      commandPayload: {
        action,
        notificationId: input.notificationId,
        expectedVersion: input.expectedVersion,
      },
      resultPayload: notification,
    });
    return {
      notification: assistantNotificationSchema.parse(result.resultPayload),
      replayed: result.replayed,
    };
  }

}

export function defaultAssistantNotificationPolicy(): AssistantNotificationPolicy {
  return assistantNotificationPolicySchema.parse({
    schemaVersion: 1,
    policyId: ASSISTANT_NOTIFICATION_POLICY_ID,
    version: 0,
    channels: { browser: false, desktop: false },
    quietHours: {
      enabled: false,
      startLocalTime: "22:00",
      endLocalTime: "07:00",
      timeZone: "UTC",
    },
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
  });
}

export function scheduledNotificationId(
  executionJobId: string,
  runId: string,
): string {
  return `assistant-notification:${sha256(`${executionJobId}\0${runId}`)}`;
}

export function workApprovalNotificationId(
  runId: string,
  planRevision: number,
): string {
  return `assistant-notification:work-approval:${sha256(
    `${runId}\0${planRevision}`,
  )}`;
}

export function notificationDeliveryJobId(
  notificationId: string,
  channel: "browser" | "desktop",
): string {
  return `assistant-notification-delivery:${channel}:${sha256(notificationId)}`;
}

export function notificationDeliveryJobType(channel: "browser" | "desktop") {
  return channel === "browser"
    ? ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE
    : ASSISTANT_NOTIFICATION_DESKTOP_DELIVERY_JOB_TYPE;
}

function encodeAssistantNotificationListCursor(
  notification: Pick<AssistantNotification, "createdAt" | "notificationId">,
): string {
  const core = listCursorCoreSchema.parse({
    schemaVersion: 1,
    createdAt: notification.createdAt,
    notificationId: notification.notificationId,
  });
  const payload = listCursorPayloadSchema.parse({
    ...core,
    integrity: listCursorIntegrity(core),
  });
  return Buffer.from(canonicalJson(payload), "utf8").toString("base64url");
}

function decodeAssistantNotificationListCursor(cursor: string): ListCursorPosition {
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error("non-canonical");
    const parsed = listCursorPayloadSchema.parse(JSON.parse(bytes.toString("utf8")));
    const core = listCursorCoreSchema.parse({
      schemaVersion: parsed.schemaVersion,
      createdAt: parsed.createdAt,
      notificationId: parsed.notificationId,
    });
    if (parsed.integrity !== listCursorIntegrity(core)) throw new Error("integrity");
    if (
      Buffer.from(canonicalJson(parsed), "utf8").toString("base64url") !== cursor
    ) {
      throw new Error("non-canonical");
    }
    return core;
  } catch {
    throw new AgentHostError(
      "invalid_request",
      "The assistant notification cursor is invalid.",
      400,
    );
  }
}

function listCursorIntegrity(cursor: ListCursorPosition): string {
  return sha256(`${LIST_CURSOR_DOMAIN}\0${canonicalJson(cursor)}`);
}

function enabledChannels(policy: AssistantNotificationPolicy) {
  return (["browser", "desktop"] as const)
    .filter((channel) => policy.channels[channel]);
}

function opaqueReference(value: string): string {
  return `sha256:${sha256(value)}`;
}

function notificationKind(outcome: AssistantNotificationOutcomeCode) {
  if (outcome === "completed") return "completed" as const;
  if (outcome === "approval-required") return "approval-required" as const;
  return "failed" as const;
}

function sameDeliveryIdentity(
  notification: AssistantNotification,
  delivery: ReturnType<typeof assistantNotificationDeliveryJobSchema.parse>,
) {
  const channel = notification.deliveries[delivery.channel];
  return notification.notificationId === delivery.notificationId &&
    JSON.stringify(notification.source) === JSON.stringify(delivery.source) &&
    notification.kind === delivery.kind &&
    notification.outcomeCode === delivery.outcomeCode &&
    notification.createdAt === delivery.createdAt &&
    channel.state !== "disabled" &&
    channel.availableAt === delivery.availableAt;
}

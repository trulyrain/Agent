import { z } from "zod";

import { assistantScheduledRunIdSchema } from "./assistant-schedule-protocol";

const idSchema = z.string().trim().min(2).max(200)
  .regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime();
const opaqueReferenceSchema = z.string()
  .regex(/^sha256:[a-f0-9]{64}$/u);
const localTimeSchema = z.string()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const timeZoneSchema = z.string().trim().min(1).max(100)
  .superRefine((value, context) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    } catch {
      context.addIssue({
        code: "custom",
        message: "Notification quiet hours require a supported IANA zone.",
      });
    }
  });

export const ASSISTANT_NOTIFICATION_POLICY_ID =
  "assistant-notification-policy:default" as const;
export const ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE =
  "assistant.notification.deliver.browser" as const;
export const ASSISTANT_NOTIFICATION_DESKTOP_DELIVERY_JOB_TYPE =
  "assistant.notification.deliver.desktop" as const;
export const ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID =
  "ari-web-notification-browser-v1" as const;
export const ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID =
  "ari-desktop-notification-v1" as const;

export const assistantNotificationChannelSchema = z.enum([
  "browser",
  "desktop",
]);
export type AssistantNotificationChannel = z.infer<
  typeof assistantNotificationChannelSchema
>;

const assistantNotificationChannelDeliverySchema = z.discriminatedUnion(
  "state",
  [
    z.object({ state: z.literal("disabled") }).strict(),
    z.object({
      state: z.literal("pending"),
      availableAt: timestampSchema,
    }).strict(),
    z.object({
      state: z.literal("delivered"),
      availableAt: timestampSchema,
      deliveredAt: timestampSchema,
    }).strict(),
  ],
);

export const assistantNotificationKindSchema = z.enum([
  "completed",
  "failed",
  "approval-required",
]);
export type AssistantNotificationKind = z.infer<
  typeof assistantNotificationKindSchema
>;

export const assistantNotificationOutcomeCodeSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "approval-required",
]);
export type AssistantNotificationOutcomeCode = z.infer<
  typeof assistantNotificationOutcomeCodeSchema
>;

export const assistantNotificationQuietHoursSchema = z.object({
  enabled: z.boolean(),
  startLocalTime: localTimeSchema,
  endLocalTime: localTimeSchema,
  timeZone: timeZoneSchema,
}).strict().superRefine((value, context) => {
  if (value.enabled && value.startLocalTime === value.endLocalTime) {
    context.addIssue({
      code: "custom",
      message: "Notification quiet hours must have different start and end times.",
    });
  }
});

export const assistantNotificationPolicySchema = z.object({
  schemaVersion: z.literal(1),
  policyId: z.literal(ASSISTANT_NOTIFICATION_POLICY_ID),
  version: z.number().int().nonnegative().safe(),
  channels: z.object({
    browser: z.boolean(),
    desktop: z.boolean(),
  }).strict(),
  quietHours: assistantNotificationQuietHoursSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

export type AssistantNotificationPolicy = z.infer<
  typeof assistantNotificationPolicySchema
>;

const assistantNotificationSourceSchema = z.discriminatedUnion("sourceKind", [
  z.object({
    sourceKind: z.literal("scheduled-work"),
    executionRef: opaqueReferenceSchema,
    dispatchRef: opaqueReferenceSchema,
    scheduleRef: opaqueReferenceSchema,
    scheduleVersion: z.number().int().positive().safe(),
    projectId: z.string().uuid(),
    threadId: z.string().uuid(),
    runId: assistantScheduledRunIdSchema,
  }).strict(),
  z.object({
    sourceKind: z.literal("work-run"),
    runRef: opaqueReferenceSchema,
    planRevision: z.number().int().positive().safe(),
    projectId: z.string().uuid(),
    threadId: z.string().uuid(),
    runId: z.string().uuid(),
  }).strict(),
]);

export const assistantNotificationSchema = z.object({
  schemaVersion: z.literal(1),
  notificationId: idSchema,
  version: z.number().int().positive().safe(),
  source: assistantNotificationSourceSchema,
  kind: assistantNotificationKindSchema,
  outcomeCode: assistantNotificationOutcomeCodeSchema,
  state: z.enum(["unread", "read", "archived"]),
  deliveries: z.object({
    browser: assistantNotificationChannelDeliverySchema,
    desktop: assistantNotificationChannelDeliverySchema,
  }).strict(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  const kindMatches =
    (value.kind === "completed" && value.outcomeCode === "completed") ||
    (value.kind === "approval-required" &&
      value.outcomeCode === "approval-required") ||
    (value.kind === "failed" &&
      ["failed", "cancelled", "interrupted"].includes(value.outcomeCode));
  if (!kindMatches) {
    context.addIssue({
      code: "custom",
      message: "Notification kind and outcome code do not match.",
    });
  }
});

export type AssistantNotification = z.infer<
  typeof assistantNotificationSchema
>;

export const assistantNotificationDeliveryJobSchema = z.object({
  schemaVersion: z.literal(1),
  notificationId: idSchema,
  source: assistantNotificationSourceSchema,
  kind: assistantNotificationKindSchema,
  outcomeCode: assistantNotificationOutcomeCodeSchema,
  channel: assistantNotificationChannelSchema,
  availableAt: timestampSchema,
  createdAt: timestampSchema,
}).strict();

export type AssistantNotificationDeliveryJob = z.infer<
  typeof assistantNotificationDeliveryJobSchema
>;

const exactScheduledExecutionClaimSchema = z.object({
  consumerId: z.literal("ari-web-scheduled-work-v1"),
  jobId: idSchema,
  attemptCount: z.number().int().positive().safe(),
}).strict();

export const assistantNotificationRecordScheduledParamsSchema =
  exactScheduledExecutionClaimSchema;
export type AssistantNotificationRecordScheduledParams = z.infer<
  typeof assistantNotificationRecordScheduledParamsSchema
>;

export const assistantNotificationRecordResultSchema = z.object({
  notification: assistantNotificationSchema,
  replayed: z.boolean(),
}).strict();

export const assistantNotificationRecordApprovalParamsSchema = z.object({
  idempotencyKey: idSchema,
  operationId: z.string().uuid(),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  runId: z.string().uuid(),
}).strict();
export type AssistantNotificationRecordApprovalParams = z.infer<
  typeof assistantNotificationRecordApprovalParamsSchema
>;
export const assistantNotificationRecordApprovalResultSchema =
  assistantNotificationRecordResultSchema;

export const assistantNotificationPolicyGetParamsSchema = z.object({}).strict();
export const assistantNotificationPolicyGetResultSchema = z.object({
  policy: assistantNotificationPolicySchema,
}).strict();

export const assistantNotificationPolicyUpdateParamsSchema = z.object({
  idempotencyKey: idSchema,
  expectedVersion: z.number().int().nonnegative().safe(),
  channels: z.object({
    browser: z.boolean(),
    desktop: z.boolean(),
  }).strict(),
  quietHours: assistantNotificationQuietHoursSchema,
  timestamp: timestampSchema,
}).strict();
export type AssistantNotificationPolicyUpdateParams = z.infer<
  typeof assistantNotificationPolicyUpdateParamsSchema
>;
export const assistantNotificationPolicyUpdateResultSchema = z.object({
  policy: assistantNotificationPolicySchema,
  replayed: z.boolean(),
}).strict();

export const assistantNotificationGetParamsSchema = z.object({
  notificationId: idSchema,
}).strict();
export const assistantNotificationGetResultSchema = z.object({
  notification: assistantNotificationSchema.optional(),
}).strict();

export const assistantNotificationListCursorSchema = z.string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const assistantNotificationListParamsSchema = z.object({
  projectId: z.string().uuid().optional(),
  state: z.enum(["unread", "read", "archived"]).optional(),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: assistantNotificationListCursorSchema.optional(),
}).strict();
export type AssistantNotificationListParams = z.input<
  typeof assistantNotificationListParamsSchema
>;
export const assistantNotificationListResultSchema = z.object({
  notifications: z.array(assistantNotificationSchema).max(500),
  nextCursor: assistantNotificationListCursorSchema.optional(),
}).strict();

export const assistantNotificationTransitionParamsSchema = z.object({
  idempotencyKey: idSchema,
  notificationId: idSchema,
  expectedVersion: z.number().int().positive().safe(),
  timestamp: timestampSchema,
}).strict();
export type AssistantNotificationTransitionParams = z.infer<
  typeof assistantNotificationTransitionParamsSchema
>;
export const assistantNotificationTransitionResultSchema = z.object({
  notification: assistantNotificationSchema,
  replayed: z.boolean(),
}).strict();

const assistantNotificationDeliveryConsumerIdSchema = z.enum([
  ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
  ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
]);

function matchingDeliveryConsumer(
  channel: AssistantNotificationChannel,
  consumerId: z.infer<typeof assistantNotificationDeliveryConsumerIdSchema>,
) {
  return channel === "browser"
    ? consumerId === ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID
    : consumerId === ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID;
}

export const assistantNotificationDeliveryClaimParamsSchema = z.object({
  consumerId: assistantNotificationDeliveryConsumerIdSchema,
  channel: assistantNotificationChannelSchema,
  limit: z.number().int().min(1).max(10).default(1),
  leaseMs: z.number().int().min(30_000).max(15 * 60_000)
    .default(5 * 60_000),
}).strict().superRefine((value, context) => {
  if (!matchingDeliveryConsumer(value.channel, value.consumerId)) {
    context.addIssue({ code: "custom", message: "Notification channel and consumer do not match." });
  }
});
export type AssistantNotificationDeliveryClaimParams = z.input<
  typeof assistantNotificationDeliveryClaimParamsSchema
>;

export const assistantNotificationDeliveryClaimSchema = z.object({
  jobId: idSchema,
  attemptCount: z.number().int().positive().safe(),
  claimExpiresAt: timestampSchema,
  delivery: assistantNotificationDeliveryJobSchema,
}).strict();
export const assistantNotificationDeliveryClaimResultSchema = z.object({
  consumerId: assistantNotificationDeliveryConsumerIdSchema,
  channel: assistantNotificationChannelSchema,
  deliveries: z.array(assistantNotificationDeliveryClaimSchema).max(10),
}).strict().superRefine((value, context) => {
  if (!matchingDeliveryConsumer(value.channel, value.consumerId)) {
    context.addIssue({ code: "custom", message: "Notification channel and consumer do not match." });
  }
  if (value.deliveries.some((item) => item.delivery.channel !== value.channel)) {
    context.addIssue({ code: "custom", message: "A claimed delivery used the wrong channel." });
  }
});
export type AssistantNotificationDeliveryClaimResult = z.infer<
  typeof assistantNotificationDeliveryClaimResultSchema
>;

const assistantNotificationDeliveryClaimTupleSchema = z.object({
  consumerId: assistantNotificationDeliveryConsumerIdSchema,
  channel: assistantNotificationChannelSchema,
  jobId: idSchema,
  attemptCount: z.number().int().positive().safe(),
}).strict().superRefine((value, context) => {
  if (!matchingDeliveryConsumer(value.channel, value.consumerId)) {
    context.addIssue({ code: "custom", message: "Notification channel and consumer do not match." });
  }
});

export const assistantNotificationDeliveryRenewParamsSchema =
  assistantNotificationDeliveryClaimTupleSchema.extend({
    leaseMs: z.number().int().min(30_000).max(15 * 60_000),
  }).strict();
export type AssistantNotificationDeliveryRenewParams = z.infer<
  typeof assistantNotificationDeliveryRenewParamsSchema
>;
export const assistantNotificationDeliveryRenewResultSchema = z.object({
  renewed: z.literal(true),
  claimExpiresAt: timestampSchema,
}).strict();

export const assistantNotificationDeliveryAckParamsSchema =
  assistantNotificationDeliveryClaimTupleSchema.extend({
    idempotencyKey: idSchema,
  }).strict();
export type AssistantNotificationDeliveryAckParams = z.infer<
  typeof assistantNotificationDeliveryAckParamsSchema
>;
export const assistantNotificationDeliveryAckResultSchema = z.object({
  acknowledged: z.literal(true),
  notification: assistantNotificationSchema,
}).strict();

export const assistantNotificationDeliveryDeferParamsSchema =
  assistantNotificationDeliveryClaimTupleSchema.extend({
    idempotencyKey: idSchema,
    retryDelayMs: z.number().int().min(1_000).max(60 * 60_000),
    failureCode: idSchema,
  }).strict();
export type AssistantNotificationDeliveryDeferParams = z.infer<
  typeof assistantNotificationDeliveryDeferParamsSchema
>;
export const assistantNotificationDeliveryDeferResultSchema = z.object({
  deferred: z.literal(true),
  nextAttemptAt: timestampSchema,
  failureCode: idSchema,
}).strict();

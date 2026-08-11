import { z } from "zod";

import { assistantScheduleScopeCommitmentSchema } from "./assistant-schedule-scope-protocol";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const timestampSchema = z.string().datetime();
export const assistantScheduledRunIdSchema = z.string()
  .regex(/^scheduled-run:[a-f0-9]{48}$/u);
const localTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
const timeZoneSchema = z.string().trim().min(1).max(100).superRefine((value, context) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch {
    context.addIssue({ code: "custom", message: "Schedule timeZone must be a supported IANA zone." });
  }
});

const reasoningEffortSchema = z.enum([
  "auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
]);
const sensitivitySchema = z.enum(["public", "internal", "confidential"]);
const safeDisplayNameSchema = z.string()
  .refine(
    (value) => !/[\u0000-\u001f\u007f-\u009f\p{Cf}]/u.test(value),
    "Schedule display names must not contain control or format characters.",
  )
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(160));

export const assistantScheduleAgentBindingSchema = z.object({
  role: idSchema,
  agentDefinitionId: idSchema,
  agentDefinitionRevision: z.number().int().positive().safe(),
  packageId: idSchema,
  packageCatalogVersion: z.number().int().positive().safe(),
  packageDigestSha256: digestSchema,
  providerConnectionId: idSchema,
  providerConnectionRevision: z.number().int().positive().safe(),
  modelProfileId: idSchema,
  modelProfileRevision: z.number().int().positive().safe(),
  runtimeProfileId: idSchema.optional(),
  runtimeProfileRevision: z.number().int().positive().safe().optional(),
  reasoningEffort: reasoningEffortSchema,
  permissionPolicyId: idSchema,
  permissionPolicyHash: digestSchema,
}).strict().superRefine((value, context) => {
  if ((value.runtimeProfileId === undefined) !== (value.runtimeProfileRevision === undefined)) {
    context.addIssue({ code: "custom", message: "Runtime profile ID and revision must be captured together." });
  }
});

const assistantScheduleCompositionFields = {
  snapshotId: idSchema,
  policySnapshotHash: digestSchema,
  routingPolicy: z.enum(["economy", "balanced", "quality", "fast"]),
  budgetLimitMicrousd: z.number().int().nonnegative().safe().optional(),
  assignments: z.array(assistantScheduleAgentBindingSchema).min(1).max(30),
  capturedAt: timestampSchema,
};

const assistantScheduleCompositionV1Schema =
  z.object({
    schemaVersion: z.literal(1),
    ...assistantScheduleCompositionFields,
  }).strict();

export const assistantSchedulePublicIdentityAssignmentSchema = z.object({
  role: idSchema,
  agentDisplayName: safeDisplayNameSchema,
  ownerKind: z.enum(["provider", "runtime"]),
  ownerDisplayName: safeDisplayNameSchema,
  modelDisplayName: safeDisplayNameSchema,
}).strict();

export const assistantSchedulePublicIdentitySnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  assignments: z.array(assistantSchedulePublicIdentityAssignmentSchema)
    .min(1)
    .max(30),
}).strict();

const assistantScheduleCompositionV2Schema =
  z.object({
    schemaVersion: z.literal(2),
    ...assistantScheduleCompositionFields,
    publicIdentitySnapshot: assistantSchedulePublicIdentitySnapshotSchema,
  }).strict();

const assistantScheduleCompositionV3Schema =
  z.object({
    schemaVersion: z.literal(3),
    ...assistantScheduleCompositionFields,
    sensitivity: sensitivitySchema,
    publicIdentitySnapshot: assistantSchedulePublicIdentitySnapshotSchema,
  }).strict();

export const assistantScheduleCompositionSchema = z.discriminatedUnion(
  "schemaVersion",
  [
    assistantScheduleCompositionV1Schema,
    assistantScheduleCompositionV2Schema,
    assistantScheduleCompositionV3Schema,
  ],
).superRefine((value, context) => {
  if (new Set(value.assignments.map((item) => item.role)).size !== value.assignments.length) {
    context.addIssue({ code: "custom", message: "Scheduled Agent roles must be unique.", path: ["assignments"] });
  }
  if (value.schemaVersion !== 1) {
    const publicAssignments = value.publicIdentitySnapshot.assignments;
    if (
      publicAssignments.length !== value.assignments.length ||
      publicAssignments.some((item, index) =>
        item.role !== value.assignments[index]?.role)
    ) {
      context.addIssue({
        code: "custom",
        message: "Scheduled Agent public identities must match assignment roles and order.",
        path: ["publicIdentitySnapshot", "assignments"],
      });
    }
    publicAssignments.forEach((identity, index) => {
      const binding = value.assignments[index];
      if (
        binding &&
        (identity.ownerKind === "runtime") !==
          (binding.runtimeProfileId !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          message: "Scheduled Agent public owner kind must match its frozen binding.",
          path: ["publicIdentitySnapshot", "assignments", index, "ownerKind"],
        });
      }
    });
  }
});

export type AssistantScheduleComposition = z.infer<typeof assistantScheduleCompositionSchema>;

/** Legacy v1/v2 compositions were valid only for internal Projects. */
export function assistantScheduleSensitivity(
  composition: AssistantScheduleComposition,
) {
  return composition.schemaVersion === 3
    ? composition.sensitivity
    : "internal" as const;
}

export const assistantScheduleTriggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: timestampSchema }).strict(),
  z.object({
    kind: z.literal("daily"),
    localTime: localTimeSchema,
    timeZone: timeZoneSchema,
    dstGapPolicy: z.literal("skip").default("skip"),
    dstOverlapPolicy: z.literal("earlier").default("earlier"),
  }).strict(),
  z.object({
    kind: z.literal("weekly"),
    daysOfWeek: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    localTime: localTimeSchema,
    timeZone: timeZoneSchema,
    dstGapPolicy: z.literal("skip").default("skip"),
    dstOverlapPolicy: z.literal("earlier").default("earlier"),
  }).strict().superRefine((value, context) => {
    if (new Set(value.daysOfWeek).size !== value.daysOfWeek.length) {
      context.addIssue({ code: "custom", message: "Weekly schedule days must be unique.", path: ["daysOfWeek"] });
    }
  }),
]);

export type AssistantScheduleTrigger = z.infer<typeof assistantScheduleTriggerSchema>;

/**
 * Content-free Schedule trigger preview. Evaluation time is owned by the
 * Agent Host so browser clocks cannot influence recurrence calculations.
 */
export const assistantSchedulePreviewParamsSchema = z.object({
  trigger: assistantScheduleTriggerSchema,
}).strict();

export type AssistantSchedulePreviewParams = z.infer<
  typeof assistantSchedulePreviewParamsSchema
>;

export const assistantSchedulePreviewResultSchema = z.object({
  schemaVersion: z.literal(1),
  evaluatedAt: timestampSchema,
  nextRunAt: timestampSchema.optional(),
}).strict().superRefine((value, context) => {
  if (
    value.nextRunAt &&
    Date.parse(value.nextRunAt) <= Date.parse(value.evaluatedAt)
  ) {
    context.addIssue({
      code: "custom",
      path: ["nextRunAt"],
      message: "Schedule preview nextRunAt must be after evaluatedAt.",
    });
  }
});

export type AssistantSchedulePreviewResult = z.infer<
  typeof assistantSchedulePreviewResultSchema
>;

export const assistantScheduleRequestSchema = z.object({
  blobRef: z.string().regex(/^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u),
  sha256: digestSchema,
  byteCount: z.number().int().positive().max(1_048_576),
}).strict();

export const assistantScheduleSchema = z.object({
  schemaVersion: z.literal(1),
  scheduleId: idSchema,
  version: z.number().int().positive().safe(),
  displayName: z.string().trim().min(1).max(160),
  projectId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
  mode: z.literal("work"),
  request: assistantScheduleRequestSchema,
  composition: assistantScheduleCompositionSchema.optional(),
  scopeCommitment: assistantScheduleScopeCommitmentSchema.optional(),
  trigger: assistantScheduleTriggerSchema,
  state: z.enum(["paused", "active", "completed", "archived"]),
  misfirePolicy: z.enum(["skip", "run-once"]).default("skip"),
  overlapPolicy: z.literal("skip").default("skip"),
  nextRunAt: timestampSchema.optional(),
  lastScheduledFor: timestampSchema.optional(),
  lastDispatchedAt: timestampSchema.optional(),
  lastEvaluatedFor: timestampSchema.optional(),
  lastOutcome: z.enum([
    "dispatched",
    "misfire-skipped",
    "overlap-skipped",
    "scope-blocked",
  ]).optional(),
  lastJobId: idSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  if (value.state === "active" && !value.nextRunAt) {
    context.addIssue({ code: "custom", message: "An active schedule requires nextRunAt.", path: ["nextRunAt"] });
  }
  if (value.state !== "active" && value.nextRunAt) {
    context.addIssue({ code: "custom", message: "Only an active schedule may retain nextRunAt.", path: ["nextRunAt"] });
  }
  if ((value.lastScheduledFor && !value.lastDispatchedAt) || (!value.lastScheduledFor && value.lastDispatchedAt)) {
    context.addIssue({ code: "custom", message: "Schedule dispatch timestamps must be recorded together." });
  }
});

export type AssistantSchedule = z.infer<typeof assistantScheduleSchema>;

export const assistantScheduleCompositionSummaryAssignmentSchema = z.object({
  role: idSchema,
  agentDisplayName: safeDisplayNameSchema,
  agentDefinitionRevision: z.number().int().positive().safe(),
  ownerKind: z.enum(["provider", "runtime"]),
  ownerDisplayName: safeDisplayNameSchema,
  ownerRevision: z.number().int().positive().safe(),
  modelDisplayName: safeDisplayNameSchema,
  modelProfileRevision: z.number().int().positive().safe(),
  reasoningEffort: reasoningEffortSchema,
}).strict();

export const assistantScheduleCompositionSummarySchema = z.object({
  schemaVersion: z.literal(1),
  capturedAt: timestampSchema,
  routingPolicy: z.enum(["economy", "balanced", "quality", "fast"]),
  sensitivity: sensitivitySchema.optional(),
  assignments: z.array(assistantScheduleCompositionSummaryAssignmentSchema)
    .min(1)
    .max(30),
}).strict().superRefine((value, context) => {
  if (new Set(value.assignments.map((item) => item.role)).size !== value.assignments.length) {
    context.addIssue({
      code: "custom",
      message: "Schedule composition summary roles must be unique.",
      path: ["assignments"],
    });
  }
});

/**
 * Content-safe Schedule projection used by read-only Host RPCs. Request blob
 * references, composition bindings and queue job identities deliberately stay
 * inside the Agent Host.
 */
export const assistantScheduleReadModelSchema = z.object({
  schemaVersion: z.literal(1),
  scheduleId: idSchema,
  version: z.number().int().positive().safe(),
  displayName: z.string().trim().min(1).max(160),
  projectId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
  mode: z.literal("work"),
  trigger: assistantScheduleTriggerSchema,
  state: z.enum(["paused", "active", "completed", "archived"]),
  misfirePolicy: z.enum(["skip", "run-once"]),
  overlapPolicy: z.literal("skip"),
  nextRunAt: timestampSchema.optional(),
  lastScheduledFor: timestampSchema.optional(),
  lastDispatchedAt: timestampSchema.optional(),
  lastEvaluatedFor: timestampSchema.optional(),
  lastOutcome: z.enum([
    "dispatched",
    "misfire-skipped",
    "overlap-skipped",
    "scope-blocked",
  ]).optional(),
  compositionStatus: z.enum(["captured", "missing"]),
  compositionSummaryStatus: z.enum(["available", "legacy", "missing"]),
  compositionSummary: assistantScheduleCompositionSummarySchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  const summaryAvailable = value.compositionSummaryStatus === "available";
  if (summaryAvailable !== (value.compositionSummary !== undefined)) {
    context.addIssue({
      code: "custom",
      message: "Only available schedule compositions may include a public summary.",
      path: ["compositionSummary"],
    });
  }
  if (
    (value.compositionStatus === "missing") !==
    (value.compositionSummaryStatus === "missing")
  ) {
    context.addIssue({
      code: "custom",
      message: "Schedule composition and summary status must agree.",
      path: ["compositionSummaryStatus"],
    });
  }
});

export type AssistantScheduleReadModel = z.infer<
  typeof assistantScheduleReadModelSchema
>;

export const assistantScheduleReadCursorSchema = z.string()
  .min(1)
  .max(1024)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const assistantScheduleGetParamsSchema = z.object({
  scheduleId: idSchema,
}).strict();

export const assistantScheduleGetResultSchema = z.object({
  schedule: assistantScheduleReadModelSchema.optional(),
}).strict();

const assistantScheduleListStatesSchema = z.array(z.enum([
  "paused",
  "active",
  "completed",
  "archived",
])).min(1).max(4).superRefine((states, context) => {
  const canonicalOrder = ["paused", "active", "completed", "archived"];
  if (
    new Set(states).size !== states.length ||
    states.some((state, index) =>
      canonicalOrder.indexOf(state) <=
      (index === 0 ? -1 : canonicalOrder.indexOf(states[index - 1]!)))
  ) {
    context.addIssue({
      code: "custom",
      message: "Schedule states must be unique and use canonical order.",
    });
  }
});

export const assistantScheduleListParamsSchema = z.object({
  projectId: z.string().uuid().optional(),
  states: assistantScheduleListStatesSchema.default([
    "paused",
    "active",
    "completed",
  ]),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: assistantScheduleReadCursorSchema.optional(),
}).strict();

export type AssistantScheduleListParams = z.input<
  typeof assistantScheduleListParamsSchema
>;

export const assistantScheduleListResultSchema = z.object({
  schedules: z.array(assistantScheduleReadModelSchema).max(500),
  nextCursor: assistantScheduleReadCursorSchema.optional(),
}).strict();

export const assistantScheduleHistoryActionSchema = z.enum([
  "created",
  "updated",
  "activated",
  "paused",
  "archived",
  "restored",
  "dispatched",
  "misfire-skipped",
  "overlap-skipped",
  "scope-blocked",
]);

// These raw payload schemas are also used while reconstructing lifecycle and
// activation provenance from the durable outbox. Keep them strict so older,
// off-page pause/archive/restore segments cannot be accepted merely because
// their public projections omit durable payload fields.
export const assistantScheduleEmptyHistoryPayloadSchema = z.object({}).strict();
export const assistantSchedulePausedHistoryPayloadSchema =
  assistantScheduleEmptyHistoryPayloadSchema;
export const assistantScheduleScopeBlockedHistoryPayloadSchema = z.object({
  scheduledFor: timestampSchema,
  nextRunAt: z.union([timestampSchema, z.literal("none")]),
}).strict();
export const assistantScheduleActivatedHistoryPayloadSchema = z.object({
  nextRunAt: timestampSchema,
}).strict();
export const assistantScheduleDispatchedHistoryPayloadSchema = z.object({
  scheduledFor: timestampSchema,
  nextRunAt: z.union([timestampSchema, z.literal("none")]),
  jobId: idSchema.optional(),
}).strict();
export const assistantScheduleSkippedHistoryPayloadSchema = z.object({
  scheduledFor: timestampSchema,
  nextRunAt: z.union([timestampSchema, z.literal("none")]),
}).strict();

const assistantScheduleInitialActivationProvenanceSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("initial"),
  activationOrdinal: z.literal(1),
  startedFromVersion: z.number().int().positive().safe(),
}).strict();

const assistantScheduleResumeActivationProvenanceSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("resume"),
  activationOrdinal: z.number().int().min(2).safe(),
  resumedFromVersion: z.number().int().positive().safe(),
  pauseVersion: z.number().int().positive().safe(),
  pausedAt: timestampSchema,
  pauseCause: z.enum(["manual", "scope-blocked"]),
}).strict();

const assistantScheduleArchiveRestoreActivationProvenanceSchema = z.object({
  schemaVersion: z.literal(2),
  kind: z.literal("archive-restore"),
  activationOrdinal: z.number().int().positive().safe(),
  activatedFromVersion: z.number().int().positive().safe(),
  archiveVersion: z.number().int().positive().safe(),
  archivedAt: timestampSchema,
  restoreVersion: z.number().int().positive().safe(),
  restoredAt: timestampSchema,
}).strict();

export const assistantScheduleActivationProvenanceSchema =
  z.union([
    assistantScheduleInitialActivationProvenanceSchema,
    assistantScheduleResumeActivationProvenanceSchema,
    assistantScheduleArchiveRestoreActivationProvenanceSchema,
  ]);

const assistantScheduleHistoryEntryFields = {
  scheduleId: idSchema,
  scheduleVersion: z.number().int().positive().safe(),
  action: assistantScheduleHistoryActionSchema,
  occurredAt: timestampSchema,
  scheduledFor: timestampSchema.optional(),
  nextRunAt: timestampSchema.optional(),
  activation: assistantScheduleActivationProvenanceSchema.optional(),
};

const assistantScheduleHistoryEntryV2Schema = z.object({
  schemaVersion: z.literal(2),
  ...assistantScheduleHistoryEntryFields,
}).strict().superRefine((entry, context) => {
  validateAssistantScheduleHistoryEntry(entry, context);
  if (
    entry.action === "restored" ||
    entry.activation?.schemaVersion === 2
  ) {
    context.addIssue({
      code: "custom",
      message: "Archive restore history requires history schema version 3.",
    });
  }
});

const assistantScheduleHistoryEntryV3Schema = z.object({
  schemaVersion: z.literal(3),
  ...assistantScheduleHistoryEntryFields,
}).strict().superRefine((entry, context) => {
  validateAssistantScheduleHistoryEntry(entry, context);
  if (
    entry.action !== "restored" &&
    entry.activation?.schemaVersion !== 2
  ) {
    context.addIssue({
      code: "custom",
      message: "History schema version 3 requires archive restore provenance.",
    });
  }
});

export const assistantScheduleHistoryEntrySchema = z.union([
  assistantScheduleHistoryEntryV2Schema,
  assistantScheduleHistoryEntryV3Schema,
]);

function validateAssistantScheduleHistoryEntry(
  entry: {
    scheduleVersion: number;
    action: z.infer<typeof assistantScheduleHistoryActionSchema>;
    nextRunAt?: string;
    activation?: z.infer<typeof assistantScheduleActivationProvenanceSchema>;
  },
  context: z.RefinementCtx,
): void {
  if (entry.action === "activated" && !entry.activation) {
    context.addIssue({
      code: "custom",
      path: ["activation"],
      message: "Activated Schedule history requires activation provenance.",
    });
    return;
  }
  if (entry.action === "activated" && !entry.nextRunAt) {
    context.addIssue({
      code: "custom",
      path: ["nextRunAt"],
      message: "Activated Schedule history requires nextRunAt.",
    });
  }
  if (entry.action !== "activated" && entry.activation) {
    context.addIssue({
      code: "custom",
      path: ["activation"],
      message: "Only activated Schedule history may include activation provenance.",
    });
    return;
  }
  if (!entry.activation) return;
  const sourceVersion = entry.scheduleVersion - 1;
  if (entry.activation.schemaVersion === 2) {
    if (entry.activation.activatedFromVersion !== sourceVersion) {
      context.addIssue({
        code: "custom",
        path: ["activation", "activatedFromVersion"],
        message: "Archive restore provenance must reference the immediately preceding Schedule version.",
      });
    }
    if (
      entry.activation.archiveVersion >= entry.activation.restoreVersion ||
      entry.activation.restoreVersion > entry.activation.activatedFromVersion
    ) {
      context.addIssue({
        code: "custom",
        path: ["activation", "restoreVersion"],
        message: "Archive restore provenance versions must use durable lifecycle order.",
      });
    }
    return;
  }
  if (
    (entry.activation.kind === "initial" &&
      entry.activation.startedFromVersion !== sourceVersion) ||
    (entry.activation.kind === "resume" &&
      entry.activation.resumedFromVersion !== sourceVersion)
  ) {
    context.addIssue({
      code: "custom",
      path: ["activation"],
      message: "Activation provenance must reference the immediately preceding Schedule version.",
    });
  }
  if (entry.activation.kind === "resume") {
    if (entry.activation.pauseVersion > entry.activation.resumedFromVersion) {
      context.addIssue({
        code: "custom",
        path: ["activation", "pauseVersion"],
        message: "Resume provenance pauseVersion must not exceed resumedFromVersion.",
      });
    }
  }
}

export const assistantScheduleHistoryParamsSchema = z.object({
  scheduleId: idSchema,
  limit: z.number().int().min(1).max(500).default(100),
  cursor: assistantScheduleReadCursorSchema.optional(),
}).strict();

export type AssistantScheduleHistoryParams = z.input<
  typeof assistantScheduleHistoryParamsSchema
>;

export const assistantScheduleHistoryResultSchema = z.object({
  entries: z.array(assistantScheduleHistoryEntrySchema).max(500),
  nextCursor: assistantScheduleReadCursorSchema.optional(),
}).strict();

export const assistantScheduleCreateParamsSchema = z.object({
  idempotencyKey: idSchema,
  operationIntentHash: digestSchema.optional(),
  scheduleId: idSchema,
  displayName: z.string().trim().min(1).max(160),
  projectId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
  request: assistantScheduleRequestSchema,
  composition: assistantScheduleCompositionSchema.optional(),
  scopeCommitment: assistantScheduleScopeCommitmentSchema.optional(),
  trigger: assistantScheduleTriggerSchema,
  misfirePolicy: z.enum(["skip", "run-once"]).default("skip"),
  timestamp: timestampSchema,
}).strict();

export type AssistantScheduleCreateParams = z.input<typeof assistantScheduleCreateParamsSchema>;

export const assistantScheduleUpdateParamsSchema = z.object({
  idempotencyKey: idSchema,
  operationIntentHash: digestSchema.optional(),
  scheduleId: idSchema,
  expectedVersion: z.number().int().positive().safe(),
  displayName: z.string().trim().min(1).max(160).optional(),
  request: assistantScheduleRequestSchema.optional(),
  composition: assistantScheduleCompositionSchema.optional(),
  scopeCommitment: assistantScheduleScopeCommitmentSchema.optional(),
  trigger: assistantScheduleTriggerSchema.optional(),
  misfirePolicy: z.enum(["skip", "run-once"]).optional(),
  timestamp: timestampSchema,
}).strict().superRefine((value, context) => {
  if (
    value.displayName === undefined &&
    value.request === undefined &&
    value.composition === undefined &&
    value.scopeCommitment === undefined &&
    value.trigger === undefined &&
    value.misfirePolicy === undefined
  ) {
    context.addIssue({
      code: "custom",
      message: "A schedule update must change at least one mutable field.",
    });
  }
});

export type AssistantScheduleUpdateParams = z.infer<typeof assistantScheduleUpdateParamsSchema>;

export const assistantScheduleTransitionParamsSchema = z.object({
  idempotencyKey: idSchema,
  scheduleId: idSchema,
  expectedVersion: z.number().int().positive().safe(),
  scopeCommitment: assistantScheduleScopeCommitmentSchema.optional(),
  timestamp: timestampSchema,
}).strict();

export type AssistantScheduleTransitionParams = z.infer<typeof assistantScheduleTransitionParamsSchema>;

/**
 * Private Web -> Host mutation contracts. The Host owns mutation timestamps;
 * callers supply only a stable intent digest so a lost response may replay the
 * original frozen composition even if Registry capture is repeated later.
 */
export const assistantScheduleCreateRpcParamsSchema =
  assistantScheduleCreateParamsSchema.omit({ timestamp: true }).extend({
    operationIntentHash: digestSchema,
    threadId: z.string().uuid(),
    requestStageId: idSchema.optional(),
  }).strict();

export type AssistantScheduleCreateRpcParams = z.infer<
  typeof assistantScheduleCreateRpcParamsSchema
>;

export const assistantScheduleUpdateRpcParamsSchema =
  z.object({
    idempotencyKey: idSchema,
    operationIntentHash: digestSchema,
    scheduleId: idSchema,
    expectedVersion: z.number().int().positive().safe(),
    displayName: z.string().trim().min(1).max(160).optional(),
    request: assistantScheduleRequestSchema.optional(),
    composition: assistantScheduleCompositionSchema.optional(),
    scopeCommitment: assistantScheduleScopeCommitmentSchema.optional(),
    trigger: assistantScheduleTriggerSchema.optional(),
    misfirePolicy: z.enum(["skip", "run-once"]).optional(),
    requestStageId: idSchema.optional(),
  }).strict().superRefine((value, context) => {
    if (
      value.displayName === undefined &&
      value.request === undefined &&
      value.composition === undefined &&
      value.scopeCommitment === undefined &&
      value.trigger === undefined &&
      value.misfirePolicy === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "A schedule update must change at least one mutable field.",
      });
    }
    if (value.requestStageId !== undefined && value.request === undefined) {
      context.addIssue({
        code: "custom",
        message: "A schedule request stage ID requires replacement request metadata.",
      });
    }
  });

export type AssistantScheduleUpdateRpcParams = z.infer<
  typeof assistantScheduleUpdateRpcParamsSchema
>;

export const assistantScheduleTransitionRpcParamsSchema =
  assistantScheduleTransitionParamsSchema.omit({ timestamp: true }).strict();

export type AssistantScheduleTransitionRpcParams = z.infer<
  typeof assistantScheduleTransitionRpcParamsSchema
>;

export const assistantScheduleRestoreParamsSchema = z.object({
  idempotencyKey: idSchema,
  scheduleId: idSchema,
  expectedVersion: z.number().int().positive().safe(),
  scopeCommitment: assistantScheduleScopeCommitmentSchema,
  timestamp: timestampSchema,
}).strict();

export type AssistantScheduleRestoreParams = z.infer<
  typeof assistantScheduleRestoreParamsSchema
>;

export const assistantScheduleRestoreRpcParamsSchema =
  assistantScheduleRestoreParamsSchema.omit({ timestamp: true }).strict();

export type AssistantScheduleRestoreRpcParams = z.infer<
  typeof assistantScheduleRestoreRpcParamsSchema
>;

export const assistantScheduleMutationResultSchema = z.object({
  schedule: assistantScheduleReadModelSchema,
  replayed: z.boolean(),
}).strict();

export const assistantScheduleReplayParamsSchema = z.discriminatedUnion(
  "action",
  [
    z.object({
      action: z.literal("created"),
      idempotencyKey: idSchema,
      scheduleId: idSchema,
      operationIntentHash: digestSchema,
    }).strict(),
    z.object({
      action: z.literal("updated"),
      idempotencyKey: idSchema,
      scheduleId: idSchema,
      expectedVersion: z.number().int().positive().safe(),
      operationIntentHash: digestSchema,
    }).strict(),
    z.object({
      action: z.literal("activated"),
      idempotencyKey: idSchema,
      scheduleId: idSchema,
      expectedVersion: z.number().int().positive().safe(),
    }).strict(),
    z.object({
      action: z.literal("restored"),
      idempotencyKey: idSchema,
      scheduleId: idSchema,
      expectedVersion: z.number().int().positive().safe(),
    }).strict(),
  ],
);

export type AssistantScheduleReplayParams = z.infer<
  typeof assistantScheduleReplayParamsSchema
>;

export const assistantScheduleReplayResultSchema = z.discriminatedUnion(
  "found",
  [
    z.object({ found: z.literal(false) }).strict(),
    z.object({
      found: z.literal(true),
      schedule: assistantScheduleReadModelSchema,
      replayed: z.literal(true),
    }).strict(),
  ],
);

export const assistantScheduleDispatchParamsSchema = assistantScheduleTransitionParamsSchema.extend({
  scheduledFor: timestampSchema,
}).strict();

export type AssistantScheduleDispatchParams = z.infer<typeof assistantScheduleDispatchParamsSchema>;

export const assistantScheduleDueDispatchParamsSchema = z.object({
  schedulerLeaseName: idSchema,
  ownerId: idSchema,
  schedulerEpoch: z.number().int().positive().safe(),
  now: timestampSchema,
  limit: z.number().int().min(1).max(100).default(25),
  misfireGraceMs: z.number().int().min(0).max(24 * 60 * 60 * 1_000).default(5 * 60 * 1_000),
}).strict();

export type AssistantScheduleDueDispatchParams = z.input<
  typeof assistantScheduleDueDispatchParamsSchema
>;

export const assistantScheduleDispatchJobSchema = z.object({
  schemaVersion: z.literal(1),
  scheduleId: idSchema,
  scheduleVersion: z.number().int().positive().safe(),
  projectId: z.string().uuid(),
  threadId: z.string().uuid().optional(),
  mode: z.literal("work"),
  request: assistantScheduleRequestSchema,
  composition: assistantScheduleCompositionSchema.optional(),
  scheduledFor: timestampSchema,
  enqueuedAt: timestampSchema,
}).strict();

export type AssistantScheduleDispatchJob = z.infer<
  typeof assistantScheduleDispatchJobSchema
>;

export const ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE =
  "assistant.schedule.execute" as const;
export const ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID =
  "ari-web-scheduled-work-v1" as const;
export const ASSISTANT_SCHEDULE_REQUEST_ENDPOINT =
  "/internal/assistant-schedule/request" as const;
export const ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT =
  "/internal/assistant-schedule/request-stage" as const;
export const ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE =
  "application/vnd.ari.assistant-schedule-request+utf8" as const;
export const ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES = 1_048_576 as const;

export const assistantScheduleRequestStageResultSchema = z.object({
  request: assistantScheduleRequestSchema,
  stageId: idSchema,
  expiresAt: timestampSchema,
}).strict();

export type AssistantScheduleRequestStageResult = z.infer<
  typeof assistantScheduleRequestStageResultSchema
>;

export const assistantScheduleExecutionJobSchema = z.object({
  schemaVersion: z.literal(1),
  sourceJobId: idSchema,
  runId: assistantScheduledRunIdSchema,
  scheduleId: idSchema,
  scheduleVersion: z.number().int().positive().safe(),
  projectId: z.string().uuid(),
  threadId: z.string().uuid(),
  mode: z.literal("work"),
  request: assistantScheduleRequestSchema,
  composition: assistantScheduleCompositionSchema,
  scheduledFor: timestampSchema,
  composedAt: timestampSchema,
}).strict();

export type AssistantScheduleExecutionJob = z.infer<
  typeof assistantScheduleExecutionJobSchema
>;

export const assistantScheduleExecutionClaimParamsSchema = z.object({
  consumerId: z.literal(ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID),
  limit: z.number().int().min(1).max(10).default(1),
  leaseMs: z.number().int().min(30_000).max(15 * 60_000).default(5 * 60_000),
}).strict();

export type AssistantScheduleExecutionClaimParams = z.input<
  typeof assistantScheduleExecutionClaimParamsSchema
>;

export const assistantScheduleExecutionClaimSchema = z.object({
  jobId: idSchema,
  attemptCount: z.number().int().positive().safe(),
  claimExpiresAt: timestampSchema,
  execution: assistantScheduleExecutionJobSchema,
}).strict();

export const assistantScheduleExecutionClaimResultSchema = z.object({
  consumerId: z.literal(ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID),
  executions: z.array(assistantScheduleExecutionClaimSchema).max(10),
}).strict();

export type AssistantScheduleExecutionClaimResult = z.infer<
  typeof assistantScheduleExecutionClaimResultSchema
>;

const assistantScheduleExecutionClaimTupleSchema = z.object({
  consumerId: z.literal(ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID),
  jobId: idSchema,
  attemptCount: z.number().int().positive().safe(),
}).strict();

export const assistantScheduleExecutionRenewParamsSchema =
  assistantScheduleExecutionClaimTupleSchema.extend({
    leaseMs: z.number().int().min(30_000).max(15 * 60_000),
  }).strict();

export type AssistantScheduleExecutionRenewParams = z.infer<
  typeof assistantScheduleExecutionRenewParamsSchema
>;

export const assistantScheduleExecutionRenewResultSchema = z.object({
  renewed: z.literal(true),
  claimExpiresAt: timestampSchema,
}).strict();

export const assistantScheduleExecutionAckParamsSchema =
  assistantScheduleExecutionClaimTupleSchema;

export type AssistantScheduleExecutionAckParams = z.infer<
  typeof assistantScheduleExecutionAckParamsSchema
>;

export const assistantScheduleExecutionAckResultSchema = z.object({
  acknowledged: z.literal(true),
}).strict();

export const assistantScheduleExecutionRequestParamsSchema =
  assistantScheduleExecutionClaimTupleSchema;

export type AssistantScheduleExecutionRequestParams = z.infer<
  typeof assistantScheduleExecutionRequestParamsSchema
>;

export const assistantScheduleExecutionDeferParamsSchema =
  assistantScheduleExecutionClaimTupleSchema.extend({
    retryDelayMs: z.number().int().min(1_000).max(60 * 60_000),
    failureCode: idSchema,
  }).strict();

export type AssistantScheduleExecutionDeferParams = z.infer<
  typeof assistantScheduleExecutionDeferParamsSchema
>;

export const assistantScheduleExecutionDeferResultSchema = z.object({
  deferred: z.literal(true),
  nextAttemptAt: timestampSchema,
  failureCode: idSchema,
}).strict();

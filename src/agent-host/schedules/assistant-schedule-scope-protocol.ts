import { z } from "zod";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const idempotencyKeySchema = z.string().trim().min(8).max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const operationIdSchema = z.string().uuid();
const timestampSchema = z.string().datetime();
const versionSchema = z.number().int().nonnegative().safe();

/**
 * A private Host-owned lease. Browser callers never choose its name or TTL.
 * It excludes new lifecycle preparations while a Web process is reconciling
 * the complete pending-scope journal.
 */
export const ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME =
  "assistant-schedule-scope-recovery";
export const ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_TTL_MS = 60_000;

const recoveryLeaseCommonSchema = {
  idempotencyKey: idempotencyKeySchema,
  recoveryId: operationIdSchema,
};

export const assistantScheduleScopeRecoveryBeginParamsSchema = z.object({
  ...recoveryLeaseCommonSchema,
}).strict();

export const assistantScheduleScopeRecoveryFenceParamsSchema = z.object({
  ...recoveryLeaseCommonSchema,
  epoch: z.number().int().positive().safe(),
}).strict();

export const assistantScheduleScopeRecoveryLeaseResultSchema = z.object({
  acquired: z.boolean(),
  epoch: z.number().int().positive().safe().optional(),
  expiresAt: timestampSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.acquired !== (value.epoch !== undefined && value.expiresAt !== undefined)) {
    context.addIssue({
      code: "custom",
      message: "An acquired recovery lease requires its epoch and expiry.",
    });
  }
});

export type AssistantScheduleScopeRecoveryBeginParams = z.infer<
  typeof assistantScheduleScopeRecoveryBeginParamsSchema
>;
export type AssistantScheduleScopeRecoveryFenceParams = z.infer<
  typeof assistantScheduleScopeRecoveryFenceParamsSchema
>;

export const assistantScheduleProjectScopeActionSchema = z.enum([
  "archive",
  "restore",
  "delete",
  "eligibility-update",
  "workspace-rebind",
]);

export const assistantScheduleThreadScopeActionSchema = z.enum([
  "archive",
  "restore",
  "move",
  "delete",
  "eligibility-update",
  "expiry-purge",
]);

export const assistantScheduleScopeCommitmentSchema = z.object({
  project: z.object({
    version: versionSchema,
    eligibilityHash: digestSchema,
  }).strict(),
  thread: z.object({
    version: versionSchema,
    eligibilityHash: digestSchema,
    projectId: z.string().uuid(),
  }).strict().optional(),
}).strict();

export type AssistantScheduleScopeCommitment = z.infer<
  typeof assistantScheduleScopeCommitmentSchema
>;

const prepareCommonSchema = {
  idempotencyKey: idempotencyKeySchema,
  operationId: operationIdSchema,
  operationIntentHash: digestSchema,
  expectedStoreUpdatedAt: timestampSchema,
  sourceEligibilityHash: digestSchema,
  sourceEligible: z.boolean(),
  sourceState: z.enum(["active", "archived"]),
  targetEligibilityHash: digestSchema,
  targetEligible: z.boolean(),
};

export const assistantScheduleScopePrepareRpcParamsSchema =
  z.discriminatedUnion("scopeKind", [
    z.object({
      ...prepareCommonSchema,
      scopeKind: z.literal("project"),
      projectId: z.string().uuid(),
      action: assistantScheduleProjectScopeActionSchema,
    }).strict(),
    z.object({
      ...prepareCommonSchema,
      scopeKind: z.literal("thread"),
      threadId: z.string().uuid(),
      sourceProjectId: z.string().uuid(),
      targetProjectId: z.string().uuid().optional(),
      action: assistantScheduleThreadScopeActionSchema,
    }).strict().superRefine((value, context) => {
      if (
        (value.action === "move") !==
        (value.targetProjectId !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          path: ["targetProjectId"],
          message: "Only a Thread move requires a target Project.",
        });
      }
      if (
        value.action === "move" &&
        value.targetProjectId === value.sourceProjectId
      ) {
        context.addIssue({
          code: "custom",
          path: ["targetProjectId"],
          message: "A Thread move target must differ from its source Project.",
        });
      }
    }),
  ]).superRefine((value, context) => {
    if (
      (value.action === "restore" && value.sourceState !== "archived") ||
      (value.action !== "restore" &&
        value.action !== "delete" &&
        value.action !== "expiry-purge" &&
        value.sourceState !== "active")
    ) {
      context.addIssue({
        code: "custom",
        path: ["sourceState"],
        message: "The source lifecycle state does not match the action.",
      });
    }
    if (value.sourceState === "archived" && value.sourceEligible) {
      context.addIssue({
        code: "custom",
        path: ["sourceEligible"],
        message: "An archived source cannot be Schedule eligible.",
      });
    }
    if (
      (value.action === "archive" ||
        value.action === "delete" ||
        value.action === "expiry-purge") &&
      value.targetEligible
    ) {
      context.addIssue({
        code: "custom",
        path: ["targetEligible"],
        message: "An archived or deleted target cannot be Schedule eligible.",
      });
    }
  });

export type AssistantScheduleScopePrepareRpcParams = z.infer<
  typeof assistantScheduleScopePrepareRpcParamsSchema
>;

export type AssistantScheduleScopePrepareParams =
  AssistantScheduleScopePrepareRpcParams & { timestamp: string };

export function parseAssistantScheduleScopePrepareParams(
  value: AssistantScheduleScopePrepareParams,
) {
  const { timestamp, ...rpc } = value;
  return {
    ...assistantScheduleScopePrepareRpcParamsSchema.parse(rpc),
    timestamp: timestampSchema.parse(timestamp),
  };
}

const mutationCommonSchema = {
  idempotencyKey: idempotencyKeySchema,
  operationId: operationIdSchema,
  operationIntentHash: digestSchema,
  expectedVersion: z.number().int().positive().safe(),
};

export const assistantScheduleScopeCommitRpcParamsSchema =
  z.discriminatedUnion("scopeKind", [
    z.object({
      ...mutationCommonSchema,
      scopeKind: z.literal("project"),
      projectId: z.string().uuid(),
      committedStoreUpdatedAt: timestampSchema.optional(),
      committedEligibilityHash: digestSchema,
      committedEligible: z.boolean(),
    }).strict(),
    z.object({
      ...mutationCommonSchema,
      scopeKind: z.literal("thread"),
      threadId: z.string().uuid(),
      committedProjectId: z.string().uuid(),
      committedStoreUpdatedAt: timestampSchema.optional(),
      committedEligibilityHash: digestSchema,
      committedEligible: z.boolean(),
    }).strict(),
  ]);

export type AssistantScheduleScopeCommitRpcParams = z.infer<
  typeof assistantScheduleScopeCommitRpcParamsSchema
>;

export const assistantScheduleScopeAbortRpcParamsSchema =
  z.discriminatedUnion("scopeKind", [
    z.object({
      ...mutationCommonSchema,
      scopeKind: z.literal("project"),
      projectId: z.string().uuid(),
    }).strict(),
    z.object({
      ...mutationCommonSchema,
      scopeKind: z.literal("thread"),
      threadId: z.string().uuid(),
    }).strict(),
  ]);

export type AssistantScheduleScopeAbortRpcParams = z.infer<
  typeof assistantScheduleScopeAbortRpcParamsSchema
>;

export const assistantScheduleScopeEntityStatusParamsSchema =
  z.discriminatedUnion("scopeKind", [
    z.object({
      scopeKind: z.literal("project"),
      projectId: z.string().uuid(),
    }).strict(),
    z.object({
      scopeKind: z.literal("thread"),
      threadId: z.string().uuid(),
    }).strict(),
  ]);

export type AssistantScheduleScopeEntityStatusParams = z.infer<
  typeof assistantScheduleScopeEntityStatusParamsSchema
>;

export const assistantScheduleScopeOperationStatusParamsSchema = z.object({
  operationId: operationIdSchema,
}).strict();

export const assistantScheduleScopeStatusParamsSchema = z.union([
  assistantScheduleScopeEntityStatusParamsSchema,
  assistantScheduleScopeOperationStatusParamsSchema,
]);

export type AssistantScheduleScopeStatusParams = z.infer<
  typeof assistantScheduleScopeStatusParamsSchema
>;

export const assistantScheduleScopePendingParamsSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  afterScopeKey: z.string()
    .regex(/^(?:project|thread):[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu)
    .optional(),
}).strict();

export type AssistantScheduleScopePendingParams = z.input<
  typeof assistantScheduleScopePendingParamsSchema
>;

const stableStateSchema = z.enum(["active", "archived", "deleted"]);
const scopeStateSchema = z.enum([
  "active",
  "preparing",
  "archived",
  "deleted",
]);
const actionSchema = z.union([
  assistantScheduleProjectScopeActionSchema,
  assistantScheduleThreadScopeActionSchema,
]);

const previousScopeSchema = z.object({
  state: stableStateSchema,
  eligibilityHash: digestSchema,
  eligible: z.boolean(),
  storeUpdatedAt: timestampSchema.optional(),
  projectId: z.string().uuid().optional(),
}).strict();

export const assistantScheduleScopePendingIntentSchema = z.object({
  operationId: operationIdSchema,
  operationIntentHash: digestSchema,
  action: actionSchema,
  expectedStoreUpdatedAt: timestampSchema,
  sourceProjectId: z.string().uuid().optional(),
  targetProjectId: z.string().uuid().optional(),
  targetEligibilityHash: digestSchema,
  targetEligible: z.boolean(),
  preparedAt: timestampSchema,
  previous: previousScopeSchema,
}).strict();

export const assistantScheduleScopeSchema = z.object({
  schemaVersion: z.literal(1),
  scopeKind: z.enum(["project", "thread"]),
  scopeId: z.string().uuid(),
  version: z.number().int().positive().safe(),
  state: scopeStateSchema,
  projectId: z.string().uuid().optional(),
  eligibilityHash: digestSchema,
  eligible: z.boolean(),
  storeUpdatedAt: timestampSchema.optional(),
  pending: assistantScheduleScopePendingIntentSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  if ((value.state === "preparing") !== (value.pending !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["pending"],
      message: "Only a preparing Schedule scope may retain a pending intent.",
    });
  }
  if (value.scopeKind === "thread" && !value.projectId) {
    context.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "A Thread Schedule scope requires its current Project.",
    });
  }
  if (value.scopeKind === "project" && value.projectId) {
    context.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "A Project Schedule scope cannot contain a parent Project.",
    });
  }
});

export type AssistantScheduleScope = z.infer<
  typeof assistantScheduleScopeSchema
>;

/** Private Host RPC projection. It contains only lifecycle commitments. */
export const assistantScheduleScopeReadModelSchema =
  assistantScheduleScopeSchema;

export type AssistantScheduleScopeReadModel = AssistantScheduleScope;

export const assistantScheduleScopeMutationResultSchema = z.object({
  scope: assistantScheduleScopeReadModelSchema,
  replayed: z.boolean(),
}).strict();

export const assistantScheduleScopeOperationReadModelSchema = z.object({
  schemaVersion: z.literal(1),
  operationId: operationIdSchema,
  operationIntentHash: digestSchema,
  scopeKind: z.enum(["project", "thread"]),
  scopeId: z.string().uuid(),
  action: actionSchema,
  resolution: z.enum(["preparing", "committed", "aborted"]),
  preparedScope: assistantScheduleScopeReadModelSchema,
  resultingScope: assistantScheduleScopeReadModelSchema.optional(),
}).strict().superRefine((value, context) => {
  if (
    (value.resolution === "preparing") ===
    (value.resultingScope !== undefined)
  ) {
    context.addIssue({
      code: "custom",
      path: ["resultingScope"],
      message: "Only a resolved lifecycle operation has a resulting scope.",
    });
  }
});

export type AssistantScheduleScopeOperationReadModel = z.infer<
  typeof assistantScheduleScopeOperationReadModelSchema
>;

export const assistantScheduleScopeStatusResultSchema = z.object({
  scope: assistantScheduleScopeReadModelSchema.optional(),
  operation: assistantScheduleScopeOperationReadModelSchema.optional(),
}).strict().superRefine((value, context) => {
  if (value.scope && value.operation) {
    context.addIssue({
      code: "custom",
      message: "A status result cannot contain two lookup projections.",
    });
  }
});

export const assistantScheduleScopePendingResultSchema = z.object({
  scopes: z.array(assistantScheduleScopeReadModelSchema).max(500),
  nextCursor: z.string()
    .regex(/^(?:project|thread):[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu)
    .optional(),
}).strict();

export function assistantScheduleScopeAggregateId(
  scopeKind: "project" | "thread",
  scopeId: string,
) {
  return `${scopeKind}:${scopeId}`;
}

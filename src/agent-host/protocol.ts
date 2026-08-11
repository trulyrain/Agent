import { z } from "zod";
import {
  publicRemoteDeviceSchema,
  publicRemoteSessionSchema,
} from "../core/remote-access";
import {
  artifactCaptureParamsSchema,
  repositoryRegisterParamsSchema,
  worktreeCreateParamsSchema,
  worktreeDiffParamsSchema,
  worktreeGetParamsSchema,
  worktreeMaterializeParamsSchema,
} from "./workspace/git-protocol";

import {
  terminalSessionAttachParamsSchema,
  terminalSessionCreateParamsSchema,
  terminalSessionDetachParamsSchema,
  terminalSessionGetParamsSchema,
  terminalSessionListParamsSchema,
  terminalSessionResizeParamsSchema,
  terminalSessionSignalParamsSchema,
  terminalSessionTerminateParamsSchema,
  terminalSessionTransientInputParamsSchema,
  terminalStatusParamsSchema,
} from "./terminal/terminal-protocol";
import {
  orchestrationCommandParamsSchema,
  orchestrationSnapshotParamsSchema,
  orchestrationThreadHistoryParamsSchema,
} from "./orchestration/orchestration-host-protocol";
import {
  forgeActionExecuteParamsSchema,
  forgeActionGetParamsSchema,
  forgeActionListParamsSchema,
} from "./forge/forge-host-protocol";
import {
  remoteAuthenticationBeginParamsSchema,
  remoteAuthenticationCompleteParamsSchema,
  remoteOperationAuthorizeParamsSchema,
  remotePairingBeginParamsSchema,
  remotePairingCompleteParamsSchema,
  remoteSessionInspectParamsSchema,
  remoteSessionRotateParamsSchema,
} from "./remote/remote-auth-protocol";
import {
  agentPackageEvaluationParamsSchema,
  agentPackageGetParamsSchema,
  agentPackageListParamsSchema,
  agentPackagePublishParamsSchema,
  agentPackageSetDefaultParamsSchema,
} from "./custom-agent/package-catalog-protocol";
import {
  capabilityPublisherUpsertParamsSchema,
  capabilityRegistryGetParamsSchema,
  capabilityToolUpsertParamsSchema,
} from "./custom-agent/capability-registry-protocol";
import {
  managedToolRuntimeGetParamsSchema,
  managedToolRuntimeActivateParamsSchema,
  managedToolRuntimeProbeParamsSchema,
  managedToolRuntimeUpsertParamsSchema,
} from "./tools/managed-tool-runtime-protocol";
import {
  managedToolInvocationApproveParamsSchema,
  managedToolInvocationCancelParamsSchema,
  managedToolInvocationExecuteParamsSchema,
  managedToolInvocationGetParamsSchema,
  managedToolInvocationListParamsSchema,
  managedToolInvocationPrepareParamsSchema,
  managedToolInvocationResultParamsSchema,
  managedToolInvocationResultSchema,
} from "./tools/managed-tool-invocation-protocol";
import {
  managedBrowserCaptureParamsSchema,
  managedBrowserCloseParamsSchema,
  managedBrowserCreateParamsSchema,
  managedBrowserGetParamsSchema,
  managedBrowserListParamsSchema,
  managedBrowserNavigateParamsSchema,
} from "./browser/managed-browser-protocol";
import {
  assistantScheduleCreateRpcParamsSchema,
  assistantScheduleGetParamsSchema,
  assistantScheduleHistoryParamsSchema,
  assistantScheduleListParamsSchema,
  assistantSchedulePreviewParamsSchema,
  assistantScheduleReplayParamsSchema,
  assistantScheduleRestoreRpcParamsSchema,
  assistantScheduleTransitionRpcParamsSchema,
  assistantScheduleUpdateRpcParamsSchema,
  assistantScheduleExecutionAckParamsSchema,
  assistantScheduleExecutionClaimParamsSchema,
  assistantScheduleExecutionDeferParamsSchema,
  assistantScheduleExecutionRenewParamsSchema,
} from "./schedules/assistant-schedule-protocol";
import {
  assistantScheduleScopeAbortRpcParamsSchema,
  assistantScheduleScopeCommitRpcParamsSchema,
  assistantScheduleScopePendingParamsSchema,
  assistantScheduleScopePrepareRpcParamsSchema,
  assistantScheduleScopeRecoveryBeginParamsSchema,
  assistantScheduleScopeRecoveryFenceParamsSchema,
  assistantScheduleScopeStatusParamsSchema,
} from "./schedules/assistant-schedule-scope-protocol";
import {
  assistantNotificationDeliveryAckParamsSchema,
  assistantNotificationDeliveryClaimParamsSchema,
  assistantNotificationDeliveryDeferParamsSchema,
  assistantNotificationDeliveryRenewParamsSchema,
  assistantNotificationGetParamsSchema,
  assistantNotificationListParamsSchema,
  assistantNotificationPolicyGetParamsSchema,
  assistantNotificationPolicyUpdateParamsSchema,
  assistantNotificationRecordApprovalParamsSchema,
  assistantNotificationTransitionParamsSchema,
} from "./schedules/assistant-notification-protocol";
import {
  managedToolCredentialGetParamsSchema,
  managedToolCredentialRecordParamsSchema,
} from "./tools/managed-tool-credential-protocol";
import {
  projectTemplateUpsertParamsSchema,
  teamTemplateUpsertParamsSchema,
  templateRegistryGetParamsSchema,
} from "./custom-agent/template-registry-protocol";

export {
  agentPackageCatalogSchema,
  agentPackageEvaluationParamsSchema,
  agentPackageGetParamsSchema,
  agentPackageGetResultSchema,
  agentPackageListParamsSchema,
  agentPackageListResultSchema,
  agentPackageMutationResultSchema,
  agentPackagePublishParamsSchema,
  agentPackageSetDefaultParamsSchema,
  packageEvaluationSchema,
  publishedAgentPackageVersionSchema,
  type AgentPackageCatalog,
  type AgentPackageEvaluationParams,
  type AgentPackageMutationResult,
  type AgentPackagePublishParams,
  type AgentPackageSetDefaultParams,
  type PublishedAgentPackageVersion,
} from "./custom-agent/package-catalog-protocol";
export {
  agentCapabilityRegistrySchema,
  capabilityPublisherUpsertParamsSchema,
  capabilityRegistryGetParamsSchema,
  capabilityRegistryGetResultSchema,
  capabilityRegistryMutationResultSchema,
  capabilityToolUpsertParamsSchema,
  registeredAgentToolSchema,
  trustedPublisherSchema,
  type AgentCapabilityRegistry,
  type CapabilityPublisherUpsertParams,
  type CapabilityToolUpsertParams,
} from "./custom-agent/capability-registry-protocol";
export {
  managedToolRuntimeActivateParamsSchema,
  managedToolRuntimeGetParamsSchema,
  managedToolRuntimeGetResultSchema,
  managedToolRuntimeMutationResultSchema,
  managedToolRuntimeProfileSchema,
  managedToolRuntimeProbeParamsSchema,
  managedToolRuntimeRegistrySchema,
  managedToolRuntimeSchema,
  managedToolRuntimeUpsertParamsSchema,
  type ManagedToolRuntime,
  type ManagedToolRuntimeActivateParams,
  type ManagedToolRuntimeRegistry,
  type ManagedToolRuntimeProbeParams,
  type ManagedToolRuntimeUpsertParams,
} from "./tools/managed-tool-runtime-protocol";
export {
  managedToolInvocationApproveParamsSchema,
  managedToolInvocationCancelParamsSchema,
  managedToolInvocationExecuteParamsSchema,
  managedToolInvocationGetParamsSchema,
  managedToolInvocationGetResultSchema,
  managedToolInvocationListParamsSchema,
  managedToolInvocationListResultSchema,
  managedToolInvocationMutationResultSchema,
  managedToolInvocationPrepareParamsSchema,
  managedToolInvocationResultParamsSchema,
  managedToolInvocationResultSchema,
  managedToolInvocationProvenanceSchema,
  managedToolInvocationSchema,
  type ManagedToolInvocation,
  type ManagedToolInvocationApproveParams,
  type ManagedToolInvocationCancelParams,
  type ManagedToolInvocationExecuteParams,
  type ManagedToolInvocationPrepareParams,
} from "./tools/managed-tool-invocation-protocol";
export {
  managedBrowserArtifactSchema,
  managedBrowserCaptureParamsSchema,
  managedBrowserCloseParamsSchema,
  managedBrowserCreateParamsSchema,
  managedBrowserGetParamsSchema,
  managedBrowserGetResultSchema,
  managedBrowserListParamsSchema,
  managedBrowserListResultSchema,
  managedBrowserMutationResultSchema,
  managedBrowserNavigateParamsSchema,
  managedBrowserProvenanceSchema,
  managedBrowserSessionSchema,
  managedBrowserTabSchema,
  type ManagedBrowserCaptureParams,
  type ManagedBrowserCloseParams,
  type ManagedBrowserCreateParams,
  type ManagedBrowserNavigateParams,
  type ManagedBrowserSession,
} from "./browser/managed-browser-protocol";
export {
  managedToolCredentialGetParamsSchema,
  managedToolCredentialGetResultSchema,
  managedToolCredentialMutationResultSchema,
  managedToolCredentialRecordParamsSchema,
  managedToolCredentialRegistrySchema,
  managedToolCredentialSlotSchema,
  type ManagedToolCredentialRecordParams,
  type ManagedToolCredentialRegistry,
} from "./tools/managed-tool-credential-protocol";
export {
  agentTeamTemplateSchema,
  customAgentTemplateRegistrySchema,
  projectTemplateSchema,
  projectTemplateUpsertParamsSchema,
  teamTemplateUpsertParamsSchema,
  templateRegistryGetParamsSchema,
  templateRegistryGetResultSchema,
  templateRegistryMutationResultSchema,
  type CustomAgentTemplateRegistry,
  type ProjectTemplateUpsertParams,
  type TeamTemplateUpsertParams,
} from "./custom-agent/template-registry-protocol";

export {
  remoteAuthenticationBeginParamsSchema,
  remoteAuthenticationBeginResultSchema,
  remoteAuthenticationCompleteParamsSchema,
  remoteAuthenticationCompleteResultSchema,
  remoteOperationAuthorizeParamsSchema,
  remoteOperationAuthorizeResultSchema,
  remotePairingBeginParamsSchema,
  remotePairingBeginResultSchema,
  remotePairingCompleteParamsSchema,
  remotePairingCompleteResultSchema,
  remoteSessionInspectParamsSchema,
  remoteSessionInspectResultSchema,
  remoteSessionRotateParamsSchema,
  remoteSessionRotateResultSchema,
} from "./remote/remote-auth-protocol";

export const AGENT_HOST_PROTOCOL_VERSION = 9 as const;
export const AGENT_HOST_SCHEMA_VERSION = 11 as const;
// Exact Host version participates in health negotiation. Bump it when an
// existing RPC result shape changes so stale Host/Web pairs fail before use.
export const AGENT_HOST_VERSION = "0.4.12-ac10g12";
export const RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION = 1 as const;

const MAX_RUNTIME_PROMPT_BYTES = 50 * 1024 * 1024;
const MAX_RUNTIME_FRAME_PAYLOAD_BYTES = 1024 * 1024;
const MAX_RUNTIME_FINAL_RESPONSE_BYTES = 256 * 1024;
const MAX_RUNTIME_FAILURE_DETAIL_BYTES = 2_000;
const MAX_RUNTIME_OUTPUT_PAGE_SIZE = 500;
const MAX_OUTBOX_PAGE_SIZE = 500;
const MAX_OUTBOX_PAYLOAD_BYTES = 64 * 1024;
const MAX_OUTBOX_PAYLOAD_DEPTH = 8;
const MAX_OUTBOX_PAYLOAD_NODES = 2_048;
const MAX_OUTBOX_ARRAY_ITEMS = 256;
const MAX_OUTBOX_OBJECT_PROPERTIES = 64;
const MAX_OUTBOX_PROPERTY_NAME_LENGTH = 160;
const MAX_OUTBOX_STRING_BYTES = 16 * 1024;
const MAX_RUNTIME_TERMINAL_CLAIM_PAGE_SIZE = 100;
const MAX_RUNTIME_TERMINAL_CLAIM_LEASE_MS = 5 * 60 * 1_000;

const forbiddenOutboxPropertyNames = new Set([
  "absolutepath",
  "accesstoken",
  "apikey",
  "argv",
  "authorization",
  "command",
  "content",
  "credential",
  "credentials",
  "cwd",
  "env",
  "environment",
  "executable",
  "input",
  "messages",
  "password",
  "path",
  "privatekey",
  "prompt",
  "prompttext",
  "rawprompt",
  "refreshtoken",
  "secret",
  "token",
  "workspacepath",
]);

const runtimeIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const runtimeModelSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);
const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const runtimeToolGrantSchema = z
  .array(z.literal("web-search"))
  .max(1)
  .refine((items) => new Set(items).size === items.length);
const positiveSafeIntegerSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const nonnegativeSafeIntegerSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER);
const timestampSchema = z
  .string()
  .max(64)
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
  )
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    "Timestamp must be a valid ISO-8601 instant.",
  );

export const runtimeResultConsumerSchema = z.enum([
  "ari-runtime-chat-v1",
  "none",
  "legacy-unscoped",
]);

export type RuntimeResultConsumer = z.infer<
  typeof runtimeResultConsumerSchema
>;

export const runtimeStartResultConsumerSchema = z
  .enum(["ari-runtime-chat-v1", "none"]);

export const runtimeTerminalConsumerIdSchema = z.literal(
  "ari-runtime-chat-v1",
);

export type RuntimeTerminalConsumerId = z.infer<
  typeof runtimeTerminalConsumerIdSchema
>;

export const runtimeTerminalDeliveryStateSchema = z.enum([
  "pending",
  "claimed",
  "deferred",
  "acknowledged",
]);

export type RuntimeTerminalDeliveryState = z.infer<
  typeof runtimeTerminalDeliveryStateSchema
>;

export const runtimeTerminalFailureCodeSchema = z.enum([
  "binding_missing",
  "malformed_payload",
  "provenance_mismatch",
  "store_io_transient",
  "version_mismatch",
]);

export type RuntimeTerminalFailureCode = z.infer<
  typeof runtimeTerminalFailureCodeSchema
>;

export type OutboxSafeJson =
  | null
  | boolean
  | number
  | string
  | OutboxSafeJson[]
  | { [key: string]: OutboxSafeJson };

/**
 * A deliberately narrow event payload projection for RPC consumers. Outbox
 * data stays Host-owned; this schema prevents arbitrary persisted structures
 * such as prompts, local paths, process policy or credentials from crossing
 * the RPC boundary.
 */
export const outboxSafeJsonSchema = z.custom<OutboxSafeJson>(
  (value) => isBoundedOutboxJson(value),
  "The outbox payload is not a bounded safe JSON value.",
);

export const outboxListParamsSchema = z
  .object({
    afterSequence: nonnegativeSafeIntegerSchema.default(0),
    limit: z.number().int().min(1).max(MAX_OUTBOX_PAGE_SIZE).default(100),
  })
  .strict();

export type OutboxListParams = z.input<typeof outboxListParamsSchema>;

export const outboxAckParamsSchema = z
  .object({
    sequence: positiveSafeIntegerSchema,
  })
  .strict();

export type OutboxAckParams = z.infer<typeof outboxAckParamsSchema>;

const outboxIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/);

export const outboxEventRecordSchema = z
  .object({
    sequence: positiveSafeIntegerSchema,
    eventId: outboxIdentifierSchema,
    aggregateType: outboxIdentifierSchema,
    aggregateId: outboxIdentifierSchema,
    aggregateVersion: positiveSafeIntegerSchema,
    eventType: outboxIdentifierSchema,
    payload: outboxSafeJsonSchema,
    createdAt: timestampSchema,
    publishedAt: timestampSchema.optional(),
  })
  .strict();

export type OutboxEventRecord = z.infer<typeof outboxEventRecordSchema>;

/**
 * Parsing is intentionally fail-closed for the whole page. If legacy or
 * unrelated aggregate events contain an unsafe payload, callers must not skip
 * them and advance the acknowledgement cursor; the Host service needs an
 * explicit safe projection before those events can be consumed over RPC.
 */
export const outboxListResultSchema = z
  .array(outboxEventRecordSchema)
  .max(MAX_OUTBOX_PAGE_SIZE);

export type OutboxListResult = z.infer<typeof outboxListResultSchema>;

export const outboxAckResultSchema = z
  .object({
    acknowledged: z.boolean(),
  })
  .strict();

export type OutboxAckResult = z.infer<typeof outboxAckResultSchema>;

const runtimeTerminalClaimTupleSchema = z
  .object({
    consumerId: runtimeTerminalConsumerIdSchema,
    outboxSequence: positiveSafeIntegerSchema,
    eventId: outboxIdentifierSchema,
    aggregateId: outboxIdentifierSchema,
    aggregateVersion: positiveSafeIntegerSchema,
    claimOwnerId: runtimeIdentifierSchema,
    claimNonce: runtimeIdentifierSchema,
    deliveryVersion: positiveSafeIntegerSchema,
  })
  .strict();

export const runtimeTerminalClaimDueParamsSchema = z
  .object({
    consumerId: runtimeTerminalConsumerIdSchema,
    workerOwnerId: runtimeIdentifierSchema,
    limit: z
      .number()
      .int()
      .min(2)
      .max(MAX_RUNTIME_TERMINAL_CLAIM_PAGE_SIZE)
      .default(25),
    claimLeaseMs: z
      .number()
      .int()
      .min(1_000)
      .max(MAX_RUNTIME_TERMINAL_CLAIM_LEASE_MS)
      .default(30_000),
  })
  .strict();

export type RuntimeTerminalClaimDueParams = z.input<
  typeof runtimeTerminalClaimDueParamsSchema
>;

const runtimeTerminalExitCodeSchema = z
  .number()
  .int()
  .min(-2_147_483_648)
  .max(2_147_483_647);
const runtimeTerminalFailureIdentifierSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/);
const runtimeTerminalPayloadBase = {
  sessionId: runtimeIdentifierSchema,
  generation: positiveSafeIntegerSchema,
};

export const runtimeTerminalEventPayloadSchema =
  z.discriminatedUnion("state", [
    z
      .object({
        ...runtimeTerminalPayloadBase,
        state: z.literal("completed"),
        exitCode: z.literal(0),
      })
      .strict(),
    z
      .object({
        ...runtimeTerminalPayloadBase,
        state: z.literal("failed"),
        exitCode: runtimeTerminalExitCodeSchema.optional(),
        failureCode: runtimeTerminalFailureIdentifierSchema,
      })
      .strict(),
    z
      .object({
        ...runtimeTerminalPayloadBase,
        state: z.literal("cancelled"),
        exitCode: runtimeTerminalExitCodeSchema.optional(),
        failureCode:
          runtimeTerminalFailureIdentifierSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...runtimeTerminalPayloadBase,
        state: z.literal("interrupted"),
        exitCode: runtimeTerminalExitCodeSchema.optional(),
        failureCode: runtimeTerminalFailureIdentifierSchema,
      })
      .strict(),
  ]);

export type RuntimeTerminalEventPayload = z.infer<
  typeof runtimeTerminalEventPayloadSchema
>;

export const runtimeTerminalDeliveryClaimSchema =
  runtimeTerminalClaimTupleSchema
    .extend({
      protocolVersion: z.literal(
        RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
      ),
      eventType: z.enum([
        "runtime.session.completed",
        "runtime.session.failed",
        "runtime.session.cancelled",
        "runtime.session.interrupted",
      ]),
      payload: runtimeTerminalEventPayloadSchema,
      resultConsumer: z.literal("ari-runtime-chat-v1"),
      claimExpiresAt: timestampSchema,
      attemptCount: positiveSafeIntegerSchema,
    })
    .strict()
    .superRefine((delivery, context) => {
      if (
        delivery.eventType !==
        `runtime.session.${delivery.payload.state}`
      ) {
        context.addIssue({
          code: "custom",
          message:
            "The runtime terminal event type does not match its payload state.",
          path: ["eventType"],
        });
      }
      if (
        delivery.aggregateId !== delivery.payload.sessionId
      ) {
        context.addIssue({
          code: "custom",
          message:
            "The runtime terminal aggregate does not match its payload session.",
          path: ["aggregateId"],
        });
      }
    });

export type RuntimeTerminalDeliveryClaim = z.infer<
  typeof runtimeTerminalDeliveryClaimSchema
>;

export const runtimeTerminalClaimDueResultSchema = z
  .object({
    protocolVersion: z.literal(
      RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
    ),
    consumerId: runtimeTerminalConsumerIdSchema,
    consumerVersion: positiveSafeIntegerSchema,
    deliveries: z
      .array(runtimeTerminalDeliveryClaimSchema)
      .max(MAX_RUNTIME_TERMINAL_CLAIM_PAGE_SIZE),
  })
  .strict();

export type RuntimeTerminalClaimDueResult = z.infer<
  typeof runtimeTerminalClaimDueResultSchema
>;

export const runtimeTerminalAckParamsSchema =
  runtimeTerminalClaimTupleSchema;

export type RuntimeTerminalAckParams = z.infer<
  typeof runtimeTerminalAckParamsSchema
>;

export const runtimeTerminalAckResultSchema = z
  .object({
    acknowledged: z.literal(true),
    replayed: z.boolean(),
    deliveryVersion: positiveSafeIntegerSchema,
  })
  .strict();

export type RuntimeTerminalAckResult = z.infer<
  typeof runtimeTerminalAckResultSchema
>;

export const runtimeTerminalDeferParamsSchema =
  runtimeTerminalClaimTupleSchema
    .extend({
      failureCode: runtimeTerminalFailureCodeSchema,
    })
    .strict();

export type RuntimeTerminalDeferParams = z.infer<
  typeof runtimeTerminalDeferParamsSchema
>;

export const runtimeTerminalDeferResultSchema = z
  .object({
    deferred: z.literal(true),
    replayed: z.boolean(),
    deliveryVersion: positiveSafeIntegerSchema,
    attemptCount: positiveSafeIntegerSchema,
    nextAttemptAt: timestampSchema,
    failureCode: runtimeTerminalFailureCodeSchema,
  })
  .strict();

export type RuntimeTerminalDeferResult = z.infer<
  typeof runtimeTerminalDeferResultSchema
>;

export const runtimeTerminalConsumerStatusParamsSchema = z
  .object({
    consumerId: runtimeTerminalConsumerIdSchema,
  })
  .strict();

export type RuntimeTerminalConsumerStatusParams = z.infer<
  typeof runtimeTerminalConsumerStatusParamsSchema
>;

export const runtimeTerminalConsumerStatusResultSchema = z
  .object({
    protocolVersion: z.literal(
      RUNTIME_TERMINAL_CONSUMER_PROTOCOL_VERSION,
    ),
    consumerId: runtimeTerminalConsumerIdSchema,
    consumerState: z.enum(["active", "paused"]),
    consumerVersion: positiveSafeIntegerSchema,
    counts: z
      .object({
        pending: nonnegativeSafeIntegerSchema,
        claimed: nonnegativeSafeIntegerSchema,
        deferred: nonnegativeSafeIntegerSchema,
        acknowledged: nonnegativeSafeIntegerSchema,
      })
      .strict(),
    failureCounts: z
      .object({
        binding_missing: nonnegativeSafeIntegerSchema,
        malformed_payload: nonnegativeSafeIntegerSchema,
        provenance_mismatch: nonnegativeSafeIntegerSchema,
        store_io_transient: nonnegativeSafeIntegerSchema,
        version_mismatch: nonnegativeSafeIntegerSchema,
      })
      .strict(),
    oldestDueAgeMs: nonnegativeSafeIntegerSchema.optional(),
    nextRetryAt: timestampSchema.optional(),
  })
  .strict();

export type RuntimeTerminalConsumerStatusResult = z.infer<
  typeof runtimeTerminalConsumerStatusResultSchema
>;

export const runtimeReasoningEffortSchema = z.enum([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export type RuntimeReasoningEffort = z.infer<
  typeof runtimeReasoningEffortSchema
>;

export const runtimeSessionStateSchema = z.enum([
  "queued",
  "starting",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export type RuntimeSessionState = z.infer<typeof runtimeSessionStateSchema>;

const runtimeBaseProvenanceSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    runtimeKind: z.literal("codex-cli"),
    projectId: runtimeIdentifierSchema,
    threadId: runtimeIdentifierSchema,
    runId: runtimeIdentifierSchema.optional(),
    taskId: runtimeIdentifierSchema.optional(),
    attemptId: runtimeIdentifierSchema.optional(),
    agentSessionId: runtimeIdentifierSchema.optional(),
    runtimeProfileId: runtimeIdentifierSchema,
    runtimeProfileRevision: positiveSafeIntegerSchema,
    modelProfileId: runtimeIdentifierSchema,
    modelProfileRevision: positiveSafeIntegerSchema,
    requestedModel: runtimeModelSchema,
    resolvedModel: runtimeModelSchema,
    requestedReasoning: runtimeReasoningEffortSchema,
    resolvedReasoning: runtimeReasoningEffortSchema,
    workspaceBindingId: runtimeIdentifierSchema,
    permissionPolicyId: runtimeIdentifierSchema,
    permissionPolicyHash: sha256HexSchema,
    effectiveSandbox: z.literal("read-only"),
    promptHash: sha256HexSchema,
    promptByteCount: nonnegativeSafeIntegerSchema.max(
      MAX_RUNTIME_PROMPT_BYTES,
    ),
  })
  .strict();

/**
 * The only client-controlled launch values accepted by Agent Host. The prompt
 * body, process policy, scheduler ownership, executable, argv, environment and
 * canonical workspace are deliberately absent and rejected by `.strict()`.
 */
export const runtimeSessionStartParamsSchema =
  runtimeBaseProvenanceSchema.extend({
    resultConsumer: runtimeStartResultConsumerSchema,
    toolGrant: runtimeToolGrantSchema.optional(),
  })
    .strict()
    .superRefine((session, context) => {
      if (
        session.resultConsumer === "ari-runtime-chat-v1" &&
        (!session.attemptId || !session.agentSessionId)
      ) {
        context.addIssue({
          code: "custom",
          message:
            "Runtime Chat delivery requires attempt and Agent session provenance.",
          path: ["resultConsumer"],
        });
      }
      if (
        session.resultConsumer === "ari-runtime-chat-v1" &&
        session.toolGrant?.length
      ) {
        context.addIssue({
          code: "custom",
          message: "The current Runtime Chat policy does not grant tools.",
          path: ["toolGrant"],
        });
      }
    });

export type RuntimeSessionStartParams = z.infer<
  typeof runtimeSessionStartParamsSchema
>;

export const runtimeSessionGetParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
  })
  .strict();

export type RuntimeSessionGetParams = z.infer<
  typeof runtimeSessionGetParamsSchema
>;

export const runtimeSessionOutputParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    afterSequence: nonnegativeSafeIntegerSchema.default(0),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_RUNTIME_OUTPUT_PAGE_SIZE)
      .default(100),
  })
  .strict();

export type RuntimeSessionOutputParams = z.infer<
  typeof runtimeSessionOutputParamsSchema
>;

export const runtimeSessionCancelParamsSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    expectedVersion: positiveSafeIntegerSchema,
    expectedAgentSessionId: runtimeIdentifierSchema.optional(),
    expectedPermissionPolicyHash: sha256HexSchema,
    expectedWorkspaceBindingId: runtimeIdentifierSchema,
  })
  .strict();

export type RuntimeSessionCancelParams = z.infer<
  typeof runtimeSessionCancelParamsSchema
>;

const runtimeOutputCheckpointSchema = z
  .object({
    sequence: nonnegativeSafeIntegerSchema,
    hash: sha256HexSchema.optional(),
  })
  .strict()
  .superRefine((checkpoint, context) => {
    if (checkpoint.sequence > 0 && !checkpoint.hash) {
      context.addIssue({
        code: "custom",
        message: "A non-empty output checkpoint requires a SHA-256 hash.",
        path: ["hash"],
      });
    }
  });

const runtimeFinalResponseSchema = z
  .object({
    text: boundedUtf8Text(MAX_RUNTIME_FINAL_RESPONSE_BYTES).refine(
      (value) => value.trim().length > 0,
      "Runtime final response text cannot be blank.",
    ),
    finishReason: z.enum(["stop", "length", "error", "cancelled"]),
  })
  .strict();

const runtimeReportedUsageSchema = z
  .object({
    source: z.enum(["cli_reported", "unavailable"]),
    inputTokens: nonnegativeSafeIntegerSchema.optional(),
    outputTokens: nonnegativeSafeIntegerSchema.optional(),
    totalTokens: nonnegativeSafeIntegerSchema.optional(),
    cachedInputTokens: nonnegativeSafeIntegerSchema.optional(),
    reasoningTokens: nonnegativeSafeIntegerSchema.optional(),
  })
  .strict()
  .superRefine((usage, context) => {
    if (
      usage.totalTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.outputTokens !== undefined &&
      usage.totalTokens < usage.inputTokens + usage.outputTokens
    ) {
      context.addIssue({
        code: "custom",
        message: "Total tokens cannot be smaller than input plus output tokens.",
        path: ["totalTokens"],
      });
    }
    if (
      usage.cachedInputTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.cachedInputTokens > usage.inputTokens
    ) {
      context.addIssue({
        code: "custom",
        message: "Cached input tokens cannot exceed input tokens.",
        path: ["cachedInputTokens"],
      });
    }
  });

/**
 * Safe Agent Host RPC projection. Host owner IDs and scheduler lease epochs are
 * intentionally not part of this client-visible record.
 */
export const runtimeSessionRecordSchema = runtimeBaseProvenanceSchema
  .extend({
    resultConsumer: runtimeResultConsumerSchema,
    generation: positiveSafeIntegerSchema,
    state: runtimeSessionStateSchema,
    version: positiveSafeIntegerSchema,
    processId: positiveSafeIntegerSchema.optional(),
    exitCode: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
    failureCode: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/)
      .optional(),
    sanitizedFailureDetail: boundedUtf8Text(
      MAX_RUNTIME_FAILURE_DETAIL_BYTES,
    ).optional(),
    lastOutputSequence: nonnegativeSafeIntegerSchema,
    outputCheckpoint: runtimeOutputCheckpointSchema,
    sanitizedFinalResponse: runtimeFinalResponseSchema.optional(),
    sanitizedReportedUsage: runtimeReportedUsageSchema.optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    startedAt: timestampSchema.optional(),
    cancelRequestedAt: timestampSchema.optional(),
    cancelledAt: timestampSchema.optional(),
    interruptedAt: timestampSchema.optional(),
    completedAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((session, context) => {
    if (session.outputCheckpoint.sequence > session.lastOutputSequence) {
      context.addIssue({
        code: "custom",
        message: "The output checkpoint cannot exceed the last output sequence.",
        path: ["outputCheckpoint", "sequence"],
      });
    }
    if (session.state === "completed" && session.exitCode !== 0) {
      context.addIssue({
        code: "custom",
        message: "A completed runtime session must have exit code 0.",
        path: ["exitCode"],
      });
    }
    if (
      session.state === "completed" &&
      !session.sanitizedFinalResponse
    ) {
      context.addIssue({
        code: "custom",
        message: "A completed runtime session requires a final response.",
        path: ["sanitizedFinalResponse"],
      });
    }
    if (
      session.state !== "completed" &&
      session.sanitizedFinalResponse
    ) {
      context.addIssue({
        code: "custom",
        message: "Only a completed runtime session can include a final response.",
        path: ["sanitizedFinalResponse"],
      });
    }
    if (
      (session.state === "failed" || session.state === "interrupted") &&
      !session.failureCode
    ) {
      context.addIssue({
        code: "custom",
        message: "Failed and interrupted runtime sessions require a failure code.",
        path: ["failureCode"],
      });
    }
  });

export type RuntimeSessionRecordDto = z.infer<
  typeof runtimeSessionRecordSchema
>;

export const runtimeSessionStartResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
    replayed: z.boolean(),
  })
  .strict();

export type RuntimeSessionStartResultDto = z.infer<
  typeof runtimeSessionStartResultSchema
>;

export const runtimeSessionGetResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
  })
  .strict();

export type RuntimeSessionGetResult = z.infer<
  typeof runtimeSessionGetResultSchema
>;

export const framedLogKindSchema = z.enum([
  "status",
  "stdout",
  "stderr",
  "message",
  "usage",
  "web-search",
  "terminal",
]);

export type FramedLogKindDto = z.infer<typeof framedLogKindSchema>;

const framedLogCursorSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    sequence: nonnegativeSafeIntegerSchema,
  })
  .strict();

const framedLogFrameSchema = framedLogCursorSchema
  .extend({
    sequence: positiveSafeIntegerSchema,
    kind: framedLogKindSchema,
    byteLength: nonnegativeSafeIntegerSchema.max(
      MAX_RUNTIME_FRAME_PAYLOAD_BYTES,
    ),
    sha256: sha256HexSchema,
    payload: boundedUtf8Text(MAX_RUNTIME_FRAME_PAYLOAD_BYTES),
  })
  .strict()
  .superRefine((frame, context) => {
    if (Buffer.byteLength(frame.payload, "utf8") !== frame.byteLength) {
      context.addIssue({
        code: "custom",
        message: "The frame byte length does not match its payload.",
        path: ["byteLength"],
      });
    }
  });

const framedLogGapSchema = z
  .object({
    reason: z.enum([
      "checkpoint-hash-mismatch",
      "checkpoint-missing",
      "cursor-ahead",
      "generation-gap",
      "generation-mismatch",
      "generation-regression",
      "hash-mismatch",
      "length-mismatch",
      "malformed-frame",
      "payload-too-large",
      "sequence-gap",
      "session-mismatch",
    ]),
    expectedGeneration: positiveSafeIntegerSchema.optional(),
    actualGeneration: positiveSafeIntegerSchema.optional(),
    expectedSequence: nonnegativeSafeIntegerSchema.optional(),
    actualSequence: nonnegativeSafeIntegerSchema.optional(),
    expectedHash: sha256HexSchema.optional(),
    actualHash: sha256HexSchema.optional(),
    byteOffset: nonnegativeSafeIntegerSchema,
  })
  .strict();

export const framedLogPageSchema = z
  .object({
    sessionId: runtimeIdentifierSchema,
    generation: positiveSafeIntegerSchema,
    frames: z.array(framedLogFrameSchema).max(MAX_RUNTIME_OUTPUT_PAGE_SIZE),
    cursor: framedLogCursorSchema,
    nextSequence: positiveSafeIntegerSchema,
    hasMore: z.boolean(),
    tornTail: z.boolean(),
    gap: framedLogGapSchema.optional(),
  })
  .strict()
  .superRefine((page, context) => {
    if (
      page.cursor.sessionId !== page.sessionId ||
      page.cursor.generation !== page.generation
    ) {
      context.addIssue({
        code: "custom",
        message: "The output cursor must identify the enclosing session generation.",
        path: ["cursor"],
      });
    }
    for (const [index, frame] of page.frames.entries()) {
      if (
        frame.sessionId !== page.sessionId ||
        frame.generation !== page.generation
      ) {
        context.addIssue({
          code: "custom",
          message: "Every output frame must identify the enclosing session generation.",
          path: ["frames", index],
        });
      }
    }
    const lastFrame = page.frames.at(-1);
    if (lastFrame && lastFrame.sequence !== page.cursor.sequence) {
      context.addIssue({
        code: "custom",
        message: "The output cursor must end at the final returned frame.",
        path: ["cursor", "sequence"],
      });
    }
    if (page.nextSequence !== page.cursor.sequence + 1) {
      context.addIssue({
        code: "custom",
        message: "The next output sequence must immediately follow the cursor.",
        path: ["nextSequence"],
      });
    }
  });

export type FramedLogPageDto = z.infer<typeof framedLogPageSchema>;

export const runtimeSessionOutputResultSchema = framedLogPageSchema;

export type RuntimeSessionOutputResult = z.infer<
  typeof runtimeSessionOutputResultSchema
>;

export const runtimeSessionCancelResultSchema = z
  .object({
    session: runtimeSessionRecordSchema,
    cancellationRequested: z.boolean(),
  })
  .strict();

export type RuntimeSessionCancelResult = z.infer<
  typeof runtimeSessionCancelResultSchema
>;

export const remoteDeviceListParamsSchema = z.object({}).strict();
export const remoteDeviceAdminRecordSchema = z
  .object({
    device: publicRemoteDeviceSchema,
    version: z.number().int().positive().safe(),
  })
  .strict();
export const remoteDeviceListResultSchema = z
  .object({
    devices: z.array(remoteDeviceAdminRecordSchema).max(256),
  })
  .strict();
export const remoteSessionListParamsSchema = z
  .object({ deviceId: z.string().uuid() })
  .strict();
export const remoteSessionListResultSchema = z
  .object({ sessions: z.array(publicRemoteSessionSchema).max(1_000) })
  .strict();
export const remoteDeviceRevokeParamsSchema = z
  .object({
    deviceId: z.string().uuid(),
    expectedVersion: z.number().int().positive(),
    timestamp: z.string().datetime(),
    auditEventId: z.string().uuid(),
    correlationHash: z.string().regex(/^[a-f0-9]{64}$/),
    idempotencyKey: z.string().trim().min(8).max(160),
  })
  .strict();
export const remoteDeviceRevokeResultSchema = z
  .object({ device: publicRemoteDeviceSchema })
  .strict();

export const rpcMethodSchema = z.enum([
  "host.status",
  "lease.acquire",
  "lease.renew",
  "lease.release",
  "state.transition",
  "outbox.list",
  "outbox.ack",
  "migration.dryRun",
  "migration.commit",
  "migration.rollback",
  "runtime.session.start",
  "runtime.session.get",
  "runtime.session.output",
  "runtime.session.cancel",
  "runtime.outbox.listTerminal",
  "runtime.terminal.claimDue",
  "runtime.terminal.ack",
  "runtime.terminal.defer",
  "runtime.terminal.consumerStatus",
  "terminal.status",
  "terminal.session.create",
  "terminal.session.get",
  "terminal.session.list",
  "terminal.session.attach",
  "terminal.session.detach",
  "terminal.session.input",
  "terminal.session.resize",
  "terminal.session.signal",
  "terminal.session.terminate",
  "git.repository.register",
  "git.worktree.create",
  "git.worktree.get",
  "git.worktree.diff",
  "git.worktree.materialize",
  "git.artifact.capture",
  "forge.action.execute",
  "forge.action.get",
  "forge.action.list",
  "orchestration.command",
  "orchestration.snapshot",
  "orchestration.threadHistory",
  "remote.device.list",
  "remote.session.list",
  "remote.device.revoke",
  "remote.pairing.begin",
  "remote.pairing.complete",
  "remote.authentication.begin",
  "remote.authentication.complete",
  "remote.session.inspect",
  "remote.session.rotate",
  "remote.operation.authorize",
  "agent.package.publish",
  "agent.package.recordEvaluation",
  "agent.package.setDefault",
  "agent.package.get",
  "agent.package.list",
  "agent.capability.get",
  "agent.capability.upsertPublisher",
  "agent.capability.upsertTool",
  "tool.runtime.get",
  "tool.runtime.configure",
  "tool.runtime.probe",
  "tool.runtime.activate",
  "tool.credential.get",
  "tool.credential.record",
  "tool.invocation.prepare",
  "tool.invocation.approve",
  "tool.invocation.execute",
  "tool.invocation.cancel",
  "tool.invocation.get",
  "tool.invocation.list",
  "tool.invocation.result",
  "browser.session.create",
  "browser.session.navigate",
  "browser.session.capture",
  "browser.session.close",
  "browser.session.get",
  "browser.session.list",
  "agent.template.get",
  "agent.template.upsertTeam",
  "agent.template.upsertProject",
  "assistant.schedule.get",
  "assistant.schedule.list",
  "assistant.schedule.history",
  "assistant.schedule.preview",
  "assistant.schedule.create",
  "assistant.schedule.update",
  "assistant.schedule.activate",
  "assistant.schedule.pause",
  "assistant.schedule.archive",
  "assistant.schedule.restore",
  "assistant.schedule.replay",
  "assistant.schedule.scope.prepare",
  "assistant.schedule.scope.commit",
  "assistant.schedule.scope.abort",
  "assistant.schedule.scope.status",
  "assistant.schedule.scope.pending",
  "assistant.schedule.scope.recovery.begin",
  "assistant.schedule.scope.recovery.renew",
  "assistant.schedule.scope.recovery.end",
  "assistant.schedule.execution.claim",
  "assistant.schedule.execution.renew",
  "assistant.schedule.execution.ack",
  "assistant.schedule.execution.defer",
  "assistant.notification.policy.get",
  "assistant.notification.policy.update",
  "assistant.notification.recordApprovalRequired",
  "assistant.notification.get",
  "assistant.notification.list",
  "assistant.notification.markRead",
  "assistant.notification.archive",
  "assistant.notification.delivery.claim",
  "assistant.notification.delivery.renew",
  "assistant.notification.delivery.ack",
  "assistant.notification.delivery.defer",
]);

export type RpcMethod = z.infer<typeof rpcMethodSchema>;

export const rpcRequestSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    method: rpcMethodSchema,
    idempotencyKey: z
      .string()
      .regex(
        /^(?!((?:sk|api[-_]?key|token|bearer|password|secret)[._:-]))[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/i,
        "The idempotency key must be an opaque identifier.",
      )
      .optional(),
    params: z.unknown().default({}),
  })
  .strict()
  .superRefine((request, context) => {
    if (
      (
        request.method === "runtime.session.start" ||
        request.method === "runtime.session.cancel" ||
        terminalMutationMethod(request.method) ||
        gitMutationMethod(request.method) ||
        request.method === "forge.action.execute" ||
        request.method === "orchestration.command" ||
        request.method === "remote.device.revoke" ||
        packageMutationMethod(request.method) ||
        notificationMutationMethod(request.method) ||
        scheduleMutationMethod(request.method)
      ) &&
      !request.idempotencyKey
    ) {
      context.addIssue({
        code: "custom",
        message: `${request.method} requires an idempotency key.`,
        path: ["idempotencyKey"],
      });
    }
    if (
      (terminalMutationMethod(request.method) ||
        gitMutationMethod(request.method) ||
        request.method === "forge.action.execute" ||
        request.method === "orchestration.command" ||
        request.method === "remote.device.revoke" ||
        packageMutationMethod(request.method) ||
        notificationMutationMethod(request.method) ||
        scheduleMutationMethod(request.method)) &&
      request.idempotencyKey &&
      (!isRecord(request.params) ||
        request.params.idempotencyKey !== request.idempotencyKey)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "The mutation request and RPC idempotency keys must match.",
        path: ["idempotencyKey"],
      });
    }

    const runtimeParamsSchema = runtimeParamsSchemaFor(request.method);
    if (!runtimeParamsSchema) return;
    const parsed = runtimeParamsSchema.safeParse(request.params);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      context.addIssue({
        code: "custom",
        message: issue.message,
        path: ["params", ...issue.path],
      });
    }
  });

export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export const rpcSuccessSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    ok: z.literal(true),
    result: z.unknown(),
  })
  .strict();

export type RpcSuccess = z.infer<typeof rpcSuccessSchema>;

export const rpcFailureSchema = z
  .object({
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    requestId: z.string().trim().min(1).max(160),
    ok: z.literal(false),
    error: z
      .object({
        code: z.string().trim().min(1).max(160),
        message: z.string().min(1).max(2_000),
      })
      .strict(),
  })
  .strict();

export type RpcFailure = z.infer<typeof rpcFailureSchema>;

export const rpcResponseSchema = z.discriminatedUnion("ok", [
  rpcSuccessSchema,
  rpcFailureSchema,
]);

export type RpcResponse = z.infer<typeof rpcResponseSchema>;

export interface AgentHostSafeHealth {
  status: "ok" | "degraded";
  hostVersion: string;
  protocolVersion: number;
  schemaVersion: number;
  hostId: string;
  pid: number;
  startedAt: string;
  database: "ready" | "degraded";
  lease: { held: boolean; epoch?: number; expiresAt?: string };
}

/**
 * Exact Gateway/Host compatibility contract.
 *
 * Health is a browser-visible projection, so accepting it through a
 * TypeScript assertion is not sufficient. Both the unauthenticated /health
 * endpoint and authenticated host.status RPC must match the current Host
 * implementation, protocol and SQLite schema before the Gateway can report
 * the Host as ready.
 */
export const agentHostSafeHealthSchema = z
  .object({
    status: z.enum(["ok", "degraded"]),
    hostVersion: z.literal(AGENT_HOST_VERSION),
    protocolVersion: z.literal(AGENT_HOST_PROTOCOL_VERSION),
    schemaVersion: z.literal(AGENT_HOST_SCHEMA_VERSION),
    hostId: runtimeIdentifierSchema,
    pid: positiveSafeIntegerSchema,
    startedAt: timestampSchema,
    database: z.enum(["ready", "degraded"]),
    lease: z
      .object({
        held: z.boolean(),
        epoch: positiveSafeIntegerSchema.optional(),
        expiresAt: timestampSchema.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((health, context) => {
    if (
      (health.status === "ok") !==
      (health.database === "ready")
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Agent Host status and database readiness must agree.",
        path: ["database"],
      });
    }
    if (health.status === "ok" && !health.lease.held) {
      context.addIssue({
        code: "custom",
        message: "A ready Agent Host must hold its scheduler lease.",
        path: ["lease", "held"],
      });
    }
    if (
      health.lease.held &&
      (
        health.lease.epoch === undefined ||
        health.lease.expiresAt === undefined
      )
    ) {
      context.addIssue({
        code: "custom",
        message:
          "A held Agent Host lease must include its epoch and expiry.",
        path: ["lease"],
      });
    }
    if (
      !health.lease.held &&
      (health.lease.epoch !== undefined ||
        health.lease.expiresAt !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "An unheld Agent Host lease cannot expose an epoch or expiry.",
        path: ["lease"],
      });
    }
  });

function runtimeParamsSchemaFor(method: RpcMethod): z.ZodType | undefined {
  switch (method) {
    case "outbox.list":
      return outboxListParamsSchema;
    case "agent.package.publish":
      return agentPackagePublishParamsSchema;
    case "agent.package.recordEvaluation":
      return agentPackageEvaluationParamsSchema;
    case "agent.package.setDefault":
      return agentPackageSetDefaultParamsSchema;
    case "agent.package.get":
      return agentPackageGetParamsSchema;
    case "agent.package.list":
      return agentPackageListParamsSchema;
    case "agent.capability.get":
      return capabilityRegistryGetParamsSchema;
    case "agent.capability.upsertPublisher":
      return capabilityPublisherUpsertParamsSchema;
    case "agent.capability.upsertTool":
      return capabilityToolUpsertParamsSchema;
    case "tool.runtime.get":
      return managedToolRuntimeGetParamsSchema;
    case "tool.runtime.configure":
      return managedToolRuntimeUpsertParamsSchema;
    case "tool.runtime.probe":
      return managedToolRuntimeProbeParamsSchema;
    case "tool.runtime.activate":
      return managedToolRuntimeActivateParamsSchema;
    case "tool.credential.get":
      return managedToolCredentialGetParamsSchema;
    case "tool.credential.record":
      return managedToolCredentialRecordParamsSchema;
    case "tool.invocation.prepare":
      return managedToolInvocationPrepareParamsSchema;
    case "tool.invocation.approve":
      return managedToolInvocationApproveParamsSchema;
    case "tool.invocation.execute":
      return managedToolInvocationExecuteParamsSchema;
    case "tool.invocation.cancel":
      return managedToolInvocationCancelParamsSchema;
    case "tool.invocation.get":
      return managedToolInvocationGetParamsSchema;
    case "tool.invocation.list":
      return managedToolInvocationListParamsSchema;
    case "tool.invocation.result":
      return managedToolInvocationResultParamsSchema;
    case "browser.session.create":
      return managedBrowserCreateParamsSchema;
    case "browser.session.navigate":
      return managedBrowserNavigateParamsSchema;
    case "browser.session.capture":
      return managedBrowserCaptureParamsSchema;
    case "browser.session.close":
      return managedBrowserCloseParamsSchema;
    case "browser.session.get":
      return managedBrowserGetParamsSchema;
    case "browser.session.list":
      return managedBrowserListParamsSchema;
    case "agent.template.get":
      return templateRegistryGetParamsSchema;
    case "agent.template.upsertTeam":
      return teamTemplateUpsertParamsSchema;
    case "agent.template.upsertProject":
      return projectTemplateUpsertParamsSchema;
    case "assistant.schedule.get":
      return assistantScheduleGetParamsSchema;
    case "assistant.schedule.list":
      return assistantScheduleListParamsSchema;
    case "assistant.schedule.history":
      return assistantScheduleHistoryParamsSchema;
    case "assistant.schedule.preview":
      return assistantSchedulePreviewParamsSchema;
    case "assistant.schedule.create":
      return assistantScheduleCreateRpcParamsSchema;
    case "assistant.schedule.update":
      return assistantScheduleUpdateRpcParamsSchema;
    case "assistant.schedule.activate":
    case "assistant.schedule.pause":
    case "assistant.schedule.archive":
      return assistantScheduleTransitionRpcParamsSchema;
    case "assistant.schedule.restore":
      return assistantScheduleRestoreRpcParamsSchema;
    case "assistant.schedule.replay":
      return assistantScheduleReplayParamsSchema;
    case "assistant.schedule.scope.prepare":
      return assistantScheduleScopePrepareRpcParamsSchema;
    case "assistant.schedule.scope.commit":
      return assistantScheduleScopeCommitRpcParamsSchema;
    case "assistant.schedule.scope.abort":
      return assistantScheduleScopeAbortRpcParamsSchema;
    case "assistant.schedule.scope.status":
      return assistantScheduleScopeStatusParamsSchema;
    case "assistant.schedule.scope.pending":
      return assistantScheduleScopePendingParamsSchema;
    case "assistant.schedule.scope.recovery.begin":
      return assistantScheduleScopeRecoveryBeginParamsSchema;
    case "assistant.schedule.scope.recovery.renew":
    case "assistant.schedule.scope.recovery.end":
      return assistantScheduleScopeRecoveryFenceParamsSchema;
    case "assistant.schedule.execution.claim":
      return assistantScheduleExecutionClaimParamsSchema;
    case "assistant.schedule.execution.renew":
      return assistantScheduleExecutionRenewParamsSchema;
    case "assistant.schedule.execution.ack":
      return assistantScheduleExecutionAckParamsSchema;
    case "assistant.schedule.execution.defer":
      return assistantScheduleExecutionDeferParamsSchema;
    case "assistant.notification.policy.get":
      return assistantNotificationPolicyGetParamsSchema;
    case "assistant.notification.policy.update":
      return assistantNotificationPolicyUpdateParamsSchema;
    case "assistant.notification.recordApprovalRequired":
      return assistantNotificationRecordApprovalParamsSchema;
    case "assistant.notification.get":
      return assistantNotificationGetParamsSchema;
    case "assistant.notification.list":
      return assistantNotificationListParamsSchema;
    case "assistant.notification.markRead":
    case "assistant.notification.archive":
      return assistantNotificationTransitionParamsSchema;
    case "assistant.notification.delivery.claim":
      return assistantNotificationDeliveryClaimParamsSchema;
    case "assistant.notification.delivery.renew":
      return assistantNotificationDeliveryRenewParamsSchema;
    case "assistant.notification.delivery.ack":
      return assistantNotificationDeliveryAckParamsSchema;
    case "assistant.notification.delivery.defer":
      return assistantNotificationDeliveryDeferParamsSchema;
    case "outbox.ack":
      return outboxAckParamsSchema;
    case "runtime.outbox.listTerminal":
      return outboxListParamsSchema;
    case "runtime.session.start":
      return runtimeSessionStartParamsSchema;
    case "runtime.session.get":
      return runtimeSessionGetParamsSchema;
    case "runtime.session.output":
      return runtimeSessionOutputParamsSchema;
    case "runtime.session.cancel":
      return runtimeSessionCancelParamsSchema;
    case "runtime.terminal.claimDue":
      return runtimeTerminalClaimDueParamsSchema;
    case "runtime.terminal.ack":
      return runtimeTerminalAckParamsSchema;
    case "runtime.terminal.defer":
      return runtimeTerminalDeferParamsSchema;
    case "runtime.terminal.consumerStatus":
      return runtimeTerminalConsumerStatusParamsSchema;
    case "terminal.status":
      return terminalStatusParamsSchema;
    case "terminal.session.create":
      return terminalSessionCreateParamsSchema;
    case "terminal.session.get":
      return terminalSessionGetParamsSchema;
    case "terminal.session.list":
      return terminalSessionListParamsSchema;
    case "terminal.session.attach":
      return terminalSessionAttachParamsSchema;
    case "terminal.session.detach":
      return terminalSessionDetachParamsSchema;
    case "terminal.session.input":
      return terminalSessionTransientInputParamsSchema;
    case "terminal.session.resize":
      return terminalSessionResizeParamsSchema;
    case "terminal.session.signal":
      return terminalSessionSignalParamsSchema;
    case "terminal.session.terminate":
      return terminalSessionTerminateParamsSchema;
    case "git.repository.register":
      return repositoryRegisterParamsSchema;
    case "git.worktree.create":
      return worktreeCreateParamsSchema;
    case "git.worktree.get":
      return worktreeGetParamsSchema;
    case "git.worktree.diff":
      return worktreeDiffParamsSchema;
    case "git.worktree.materialize":
      return worktreeMaterializeParamsSchema;
    case "git.artifact.capture":
      return artifactCaptureParamsSchema;
    case "forge.action.execute":
      return forgeActionExecuteParamsSchema;
    case "forge.action.get":
      return forgeActionGetParamsSchema;
    case "forge.action.list":
      return forgeActionListParamsSchema;
    case "orchestration.command":
      return orchestrationCommandParamsSchema;
    case "orchestration.snapshot":
      return orchestrationSnapshotParamsSchema;
    case "orchestration.threadHistory":
      return orchestrationThreadHistoryParamsSchema;
    case "remote.device.list":
      return remoteDeviceListParamsSchema;
    case "remote.session.list":
      return remoteSessionListParamsSchema;
    case "remote.device.revoke":
      return remoteDeviceRevokeParamsSchema;
    case "remote.pairing.begin":
      return remotePairingBeginParamsSchema;
    case "remote.pairing.complete":
      return remotePairingCompleteParamsSchema;
    case "remote.authentication.begin":
      return remoteAuthenticationBeginParamsSchema;
    case "remote.authentication.complete":
      return remoteAuthenticationCompleteParamsSchema;
    case "remote.session.inspect":
      return remoteSessionInspectParamsSchema;
    case "remote.session.rotate":
      return remoteSessionRotateParamsSchema;
    case "remote.operation.authorize":
      return remoteOperationAuthorizeParamsSchema;
    default:
      return undefined;
  }
}

function packageMutationMethod(method: RpcMethod): boolean {
  return method === "agent.package.publish" ||
    method === "agent.package.recordEvaluation" ||
    method === "agent.package.setDefault" ||
    method === "agent.capability.upsertPublisher" ||
    method === "agent.capability.upsertTool" ||
    method === "tool.runtime.configure" ||
    method === "tool.runtime.probe" ||
    method === "tool.runtime.activate" ||
    method === "tool.credential.record" ||
    method === "tool.invocation.prepare" ||
    method === "tool.invocation.approve" ||
    method === "tool.invocation.execute" ||
    method === "tool.invocation.cancel" ||
    method === "browser.session.create" ||
    method === "browser.session.navigate" ||
    method === "browser.session.capture" ||
    method === "browser.session.close" ||
    method === "agent.template.upsertTeam" ||
    method === "agent.template.upsertProject";
}

function notificationMutationMethod(method: RpcMethod): boolean {
  return method === "assistant.notification.policy.update" ||
    method === "assistant.notification.recordApprovalRequired" ||
    method === "assistant.notification.markRead" ||
    method === "assistant.notification.archive";
}

function scheduleMutationMethod(method: RpcMethod): boolean {
  return method === "assistant.schedule.create" ||
    method === "assistant.schedule.update" ||
    method === "assistant.schedule.activate" ||
    method === "assistant.schedule.pause" ||
    method === "assistant.schedule.archive" ||
    method === "assistant.schedule.restore" ||
    method === "assistant.schedule.replay" ||
    method === "assistant.schedule.scope.prepare" ||
    method === "assistant.schedule.scope.commit" ||
    method === "assistant.schedule.scope.abort" ||
    method === "assistant.schedule.scope.recovery.begin" ||
    method === "assistant.schedule.scope.recovery.renew" ||
    method === "assistant.schedule.scope.recovery.end";
}

function terminalMutationMethod(method: RpcMethod): boolean {
  return (
    method === "terminal.session.create" ||
    method === "terminal.session.input" ||
    method === "terminal.session.resize" ||
    method === "terminal.session.signal" ||
    method === "terminal.session.terminate"
  );
}

function gitMutationMethod(method: RpcMethod): boolean {
  return (
    method === "git.repository.register" ||
    method === "git.worktree.create" ||
    method === "git.worktree.materialize" ||
    method === "git.artifact.capture"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function boundedUtf8Text(maximumBytes: number) {
  return z
    .string()
    .refine((value) => !value.includes("\0"), "Text cannot contain NUL bytes.")
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= maximumBytes,
      `Text cannot exceed ${maximumBytes} UTF-8 bytes.`,
    );
}

function isBoundedOutboxJson(value: unknown): value is OutboxSafeJson {
  let nodes = 0;
  const visited = new WeakSet<object>();

  const visit = (candidate: unknown, depth: number): boolean => {
    nodes += 1;
    if (
      nodes > MAX_OUTBOX_PAYLOAD_NODES ||
      depth > MAX_OUTBOX_PAYLOAD_DEPTH
    ) {
      return false;
    }

    if (
      candidate === null ||
      typeof candidate === "boolean" ||
      (typeof candidate === "number" && Number.isFinite(candidate))
    ) {
      return true;
    }

    if (typeof candidate === "string") {
      return (
        !candidate.includes("\0") &&
        Buffer.byteLength(candidate, "utf8") <= MAX_OUTBOX_STRING_BYTES &&
        !looksLikeAbsolutePath(candidate) &&
        !looksLikeCredential(candidate)
      );
    }

    if (typeof candidate !== "object" || visited.has(candidate)) {
      return false;
    }
    visited.add(candidate);

    if (Array.isArray(candidate)) {
      return (
        candidate.length <= MAX_OUTBOX_ARRAY_ITEMS &&
        candidate.every((item) => visit(item, depth + 1))
      );
    }

    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }

    const entries = Object.entries(candidate);
    if (entries.length > MAX_OUTBOX_OBJECT_PROPERTIES) {
      return false;
    }
    return entries.every(([key, item]) => {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      return (
        key.length > 0 &&
        key.length <= MAX_OUTBOX_PROPERTY_NAME_LENGTH &&
        !forbiddenOutboxPropertyNames.has(normalizedKey) &&
        visit(item, depth + 1)
      );
    });
  };

  if (!visit(value, 0)) return false;
  try {
    const encoded = JSON.stringify(value);
    return (
      typeof encoded === "string" &&
      Buffer.byteLength(encoded, "utf8") <= MAX_OUTBOX_PAYLOAD_BYTES
    );
  } catch {
    return false;
  }
}

function looksLikeAbsolutePath(value: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(value) ||
    /^\\\\/.test(value) ||
    /^\/(?:[^/]|$)/.test(value)
  );
}

function looksLikeCredential(value: string): boolean {
  return (
    /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}\b/i.test(value) ||
    /\bsk-[A-Za-z0-9_-]{8,}\b/i.test(value) ||
    /\bAIza[0-9A-Za-z_-]{20,}\b/.test(value) ||
    /\b(?:api[-_]?key|access[-_]?token|password|secret)\s*[:=]\s*\S{6,}/i.test(
      value,
    )
  );
}

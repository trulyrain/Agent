import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  agentHostSafeHealthSchema,
  outboxAckParamsSchema,
  outboxAckResultSchema,
  outboxListParamsSchema,
  outboxListResultSchema,
  remoteDeviceListParamsSchema,
  remoteDeviceListResultSchema,
  remoteDeviceRevokeParamsSchema,
  remoteDeviceRevokeResultSchema,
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
  remoteSessionListParamsSchema,
  remoteSessionListResultSchema,
  remoteSessionRotateParamsSchema,
  remoteSessionRotateResultSchema,
  rpcResponseSchema,
  runtimeSessionCancelParamsSchema,
  runtimeSessionCancelResultSchema,
  runtimeSessionGetParamsSchema,
  runtimeSessionGetResultSchema,
  runtimeSessionOutputParamsSchema,
  runtimeSessionOutputResultSchema,
  runtimeSessionStartParamsSchema,
  runtimeSessionStartResultSchema,
  runtimeTerminalAckParamsSchema,
  runtimeTerminalAckResultSchema,
  runtimeTerminalClaimDueParamsSchema,
  runtimeTerminalClaimDueResultSchema,
  runtimeTerminalConsumerStatusParamsSchema,
  runtimeTerminalConsumerStatusResultSchema,
  runtimeTerminalDeferParamsSchema,
  runtimeTerminalDeferResultSchema,
  type AgentHostSafeHealth,
  agentPackageGetResultSchema,
  agentPackageListResultSchema,
  agentPackageMutationResultSchema,
  agentPackagePublishParamsSchema,
  agentPackageEvaluationParamsSchema,
  agentPackageSetDefaultParamsSchema,
  agentPackageGetParamsSchema,
  agentPackageListParamsSchema,
  type AgentPackagePublishParams,
  type AgentPackageEvaluationParams,
  type AgentPackageSetDefaultParams,
  capabilityPublisherUpsertParamsSchema,
  capabilityRegistryGetParamsSchema,
  capabilityRegistryGetResultSchema,
  capabilityRegistryMutationResultSchema,
  capabilityToolUpsertParamsSchema,
  type CapabilityPublisherUpsertParams,
  type CapabilityToolUpsertParams,
  managedToolRuntimeGetParamsSchema,
  managedToolRuntimeGetResultSchema,
  managedToolRuntimeMutationResultSchema,
  managedToolRuntimeUpsertParamsSchema,
  type ManagedToolRuntimeUpsertParams,
  managedToolRuntimeProbeParamsSchema,
  type ManagedToolRuntimeProbeParams,
  managedToolRuntimeActivateParamsSchema,
  type ManagedToolRuntimeActivateParams,
  managedToolCredentialGetParamsSchema,
  managedToolCredentialGetResultSchema,
  managedToolCredentialMutationResultSchema,
  managedToolCredentialRecordParamsSchema,
  type ManagedToolCredentialRecordParams,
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
  type ManagedToolInvocationApproveParams,
  type ManagedToolInvocationCancelParams,
  type ManagedToolInvocationExecuteParams,
  type ManagedToolInvocationPrepareParams,
  managedBrowserCaptureParamsSchema,
  managedBrowserCloseParamsSchema,
  managedBrowserCreateParamsSchema,
  managedBrowserGetParamsSchema,
  managedBrowserGetResultSchema,
  managedBrowserListParamsSchema,
  managedBrowserListResultSchema,
  managedBrowserMutationResultSchema,
  managedBrowserNavigateParamsSchema,
  type ManagedBrowserCaptureParams,
  type ManagedBrowserCloseParams,
  type ManagedBrowserCreateParams,
  type ManagedBrowserNavigateParams,
  projectTemplateUpsertParamsSchema,
  teamTemplateUpsertParamsSchema,
  templateRegistryGetParamsSchema,
  templateRegistryGetResultSchema,
  templateRegistryMutationResultSchema,
  type ProjectTemplateUpsertParams,
  type TeamTemplateUpsertParams,
  type OutboxAckParams,
  type OutboxAckResult,
  type OutboxListParams,
  type OutboxListResult,
  type RpcMethod,
  type RuntimeSessionCancelParams,
  type RuntimeSessionCancelResult,
  type RuntimeSessionGetParams,
  type RuntimeSessionGetResult,
  type RuntimeSessionOutputParams,
  type RuntimeSessionOutputResult,
  type RuntimeSessionStartParams,
  type RuntimeSessionStartResultDto,
  type RuntimeTerminalAckParams,
  type RuntimeTerminalAckResult,
  type RuntimeTerminalClaimDueParams,
  type RuntimeTerminalClaimDueResult,
  type RuntimeTerminalConsumerStatusParams,
  type RuntimeTerminalConsumerStatusResult,
  type RuntimeTerminalDeferParams,
  type RuntimeTerminalDeferResult,
} from "@/agent-host/protocol";
import { payloadHash, sha256 } from "@/agent-host/canonical";
import {
  encodeRuntimeStageEnvelope,
  RUNTIME_STAGE_CONTENT_TYPE,
  RUNTIME_STAGE_ENDPOINT,
} from "@/agent-host/runtime/stage-envelope";
import {
  runtimeStageDiscardParamsSchema,
  runtimeStageDiscardResultSchema,
  runtimeStageMetadataSchema,
  runtimeStageResultSchema,
  type RuntimeStageDiscardParams,
  type RuntimeStageDiscardResult,
  type RuntimeStageMetadata,
  type RuntimeStageResult,
} from "@/agent-host/runtime/stage-coordinator";
import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalSessionAttachParamsSchema,
  terminalSessionAttachResultSchema,
  terminalSessionCreateParamsSchema,
  terminalSessionCreateResultSchema,
  terminalSessionDetachParamsSchema,
  terminalSessionDetachResultSchema,
  terminalSessionGetParamsSchema,
  terminalSessionGetResultSchema,
  terminalSessionInputResultSchema,
  terminalSessionListParamsSchema,
  terminalSessionListResultSchema,
  terminalSessionResizeParamsSchema,
  terminalSessionResizeResultSchema,
  terminalSessionSignalParamsSchema,
  terminalSessionSignalResultSchema,
  terminalSessionTerminateParamsSchema,
  terminalSessionTerminateResultSchema,
  terminalSessionTransientInputParamsSchema,
  terminalStatusParamsSchema,
  terminalStatusResultSchema,
  type TerminalSessionAttachResult,
  type TerminalSessionCreateParams,
  type TerminalSessionResizeParams,
  type TerminalSessionSignalParams,
  type TerminalSessionTerminateParams,
  type TerminalSessionTransientInputParams,
} from "@/agent-host/terminal/terminal-protocol";
import {
  encodeTerminalStageEnvelope,
  TERMINAL_STAGE_CONTENT_TYPE,
  TERMINAL_STAGE_ENDPOINT,
  terminalStageDiscardParamsSchema,
  terminalStageDiscardResultSchema,
  terminalStageResultSchema,
  type TerminalStageDiscardParams,
  type TerminalStageDiscardResult,
  type TerminalStageResult,
} from "@/agent-host/terminal/terminal-stage-envelope";
import type { SafeTerminalLaunchSpec } from "@/agent-host/terminal/terminal-supervisor";
import {
  artifactCaptureParamsSchema,
  artifactCaptureResultSchema,
  repositoryRegisterParamsSchema,
  repositoryRegisterResultSchema,
  worktreeCreateParamsSchema,
  worktreeCreateResultSchema,
  worktreeDiffParamsSchema,
  worktreeDiffResultSchema,
  worktreeGetParamsSchema,
  worktreeGetResultSchema,
  worktreeMaterializeParamsSchema,
  worktreeMaterializeResultSchema,
  type ArtifactCaptureParams,
  type ArtifactCaptureResult,
  type RepositoryRegisterParams,
  type RepositoryRegisterResult,
  type WorktreeCreateParams,
  type WorktreeCreateResult,
  type WorktreeDiffParams,
  type WorktreeDiffResult,
  type WorktreeGetParams,
  type WorktreeGetResult,
  type WorktreeMaterializeParams,
  type WorktreeMaterializeResult,
} from "@/agent-host/workspace/git-protocol";
import {
  GIT_EDIT_STAGE_CONTENT_TYPE,
  GIT_EDIT_STAGE_ENDPOINT,
  gitEditStageParamsSchema,
  gitEditStageResultSchema,
  type GitEditStageParams,
  type GitEditStageResult,
} from "@/agent-host/workspace/git-edit-stage";
import {
  GIT_REPOSITORY_STAGE_CONTENT_TYPE,
  GIT_REPOSITORY_STAGE_ENDPOINT,
  gitRepositoryStageParamsSchema,
  gitRepositoryStageResultSchema,
  type GitRepositoryStageResult,
} from "@/agent-host/workspace/git-repository-stage";
import {
  orchestrationCommandParamsSchema,
  orchestrationSnapshotParamsSchema,
  orchestrationThreadHistoryParamsSchema,
  type OrchestrationHostCommand,
} from "@/agent-host/orchestration/orchestration-host-protocol";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@/agent-host/orchestration/orchestration-protocol-v1";
import {
  assistantScheduleCreateRpcParamsSchema,
  assistantScheduleGetParamsSchema,
  assistantScheduleGetResultSchema,
  assistantScheduleHistoryParamsSchema,
  assistantScheduleHistoryResultSchema,
  assistantScheduleListParamsSchema,
  assistantScheduleListResultSchema,
  assistantScheduleMutationResultSchema,
  assistantSchedulePreviewParamsSchema,
  assistantSchedulePreviewResultSchema,
  assistantScheduleRequestStageResultSchema,
  assistantScheduleReplayParamsSchema,
  assistantScheduleReplayResultSchema,
  assistantScheduleRestoreRpcParamsSchema,
  assistantScheduleTransitionRpcParamsSchema,
  assistantScheduleUpdateRpcParamsSchema,
  assistantScheduleExecutionAckParamsSchema,
  assistantScheduleExecutionAckResultSchema,
  assistantScheduleExecutionClaimParamsSchema,
  assistantScheduleExecutionClaimResultSchema,
  assistantScheduleExecutionDeferParamsSchema,
  assistantScheduleExecutionDeferResultSchema,
  assistantScheduleExecutionRenewParamsSchema,
  assistantScheduleExecutionRenewResultSchema,
  ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
  ASSISTANT_SCHEDULE_REQUEST_ENDPOINT,
  ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES,
  ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT,
  assistantScheduleExecutionRequestParamsSchema,
  type AssistantScheduleCreateRpcParams,
  type AssistantScheduleExecutionAckParams,
  type AssistantScheduleExecutionClaimParams,
  type AssistantScheduleExecutionDeferParams,
  type AssistantScheduleExecutionRenewParams,
  type AssistantScheduleExecutionRequestParams,
  type AssistantScheduleHistoryParams,
  type AssistantScheduleListParams,
  type AssistantSchedulePreviewParams,
  type AssistantScheduleReplayParams,
  type AssistantScheduleRestoreRpcParams,
  type AssistantScheduleTransitionRpcParams,
  type AssistantScheduleUpdateRpcParams,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import {
  assistantScheduleScopeAbortRpcParamsSchema,
  assistantScheduleScopeCommitRpcParamsSchema,
  assistantScheduleScopeMutationResultSchema,
  assistantScheduleScopePendingParamsSchema,
  assistantScheduleScopePendingResultSchema,
  assistantScheduleScopePrepareRpcParamsSchema,
  assistantScheduleScopeRecoveryBeginParamsSchema,
  assistantScheduleScopeRecoveryFenceParamsSchema,
  assistantScheduleScopeRecoveryLeaseResultSchema,
  assistantScheduleScopeStatusParamsSchema,
  assistantScheduleScopeStatusResultSchema,
  type AssistantScheduleScopeAbortRpcParams,
  type AssistantScheduleScopeCommitRpcParams,
  type AssistantScheduleScopePendingParams,
  type AssistantScheduleScopePrepareRpcParams,
  type AssistantScheduleScopeRecoveryBeginParams,
  type AssistantScheduleScopeRecoveryFenceParams,
  type AssistantScheduleScopeStatusParams,
} from "@/agent-host/schedules/assistant-schedule-scope-protocol";
import {
  assistantNotificationDeliveryAckParamsSchema,
  assistantNotificationDeliveryAckResultSchema,
  assistantNotificationDeliveryClaimParamsSchema,
  assistantNotificationDeliveryClaimResultSchema,
  assistantNotificationDeliveryDeferParamsSchema,
  assistantNotificationDeliveryDeferResultSchema,
  assistantNotificationDeliveryRenewParamsSchema,
  assistantNotificationDeliveryRenewResultSchema,
  assistantNotificationGetParamsSchema,
  assistantNotificationGetResultSchema,
  assistantNotificationListParamsSchema,
  assistantNotificationListResultSchema,
  assistantNotificationPolicyGetParamsSchema,
  assistantNotificationPolicyGetResultSchema,
  assistantNotificationPolicyUpdateParamsSchema,
  assistantNotificationPolicyUpdateResultSchema,
  assistantNotificationRecordApprovalParamsSchema,
  assistantNotificationRecordApprovalResultSchema,
  assistantNotificationTransitionParamsSchema,
  assistantNotificationTransitionResultSchema,
  type AssistantNotificationDeliveryAckParams,
  type AssistantNotificationDeliveryClaimParams,
  type AssistantNotificationDeliveryDeferParams,
  type AssistantNotificationDeliveryRenewParams,
  type AssistantNotificationListParams,
  type AssistantNotificationPolicyUpdateParams,
  type AssistantNotificationRecordApprovalParams,
  type AssistantNotificationTransitionParams,
} from "@/agent-host/schedules/assistant-notification-protocol";
import {
  forgeActionExecuteParamsSchema,
  forgeActionExecuteResultSchema,
  forgeActionGetParamsSchema,
  forgeActionGetResultSchema,
  forgeActionListParamsSchema,
  forgeActionListResultSchema,
  type ForgeActionExecuteParams,
  type ForgeActionExecuteResult,
  type ForgeActionGetParams,
  type ForgeActionGetResult,
  type ForgeActionListParams,
  type ForgeActionListResult,
} from "@/agent-host/forge/forge-host-protocol";
import {
  GIT_PUSH_STAGE_CONTENT_TYPE,
  GIT_PUSH_STAGE_ENDPOINT,
  gitPushStageParamsSchema,
  gitPushStageResultSchema,
  type GitPushStageParams,
  type GitPushStageResult,
} from "@/agent-host/forge/git-push-stage";

const DEFAULT_TIMEOUT_MS = 5_000;
const internalStageResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: runtimeStageResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalGitStageResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: gitRepositoryStageResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalGitEditStageResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: gitEditStageResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalGitPushStageResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: gitPushStageResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalStageDiscardResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: runtimeStageDiscardResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalTerminalStageResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: terminalStageResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalTerminalStageDiscardResponseSchema = z.discriminatedUnion("ok", [
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: terminalStageDiscardResultSchema,
    })
    .strict(),
  z
    .object({
      schemaVersion: z.literal(1),
      ok: z.literal(false),
      error: z
        .object({
          code: z.string().trim().min(1).max(160),
          message: z.string().trim().min(1).max(1_000),
        })
        .strict(),
    })
    .strict(),
]);
const internalPrivateFailureSchema = z.object({
  schemaVersion: z.literal(1),
  ok: z.literal(false),
  error: z.object({
    code: z.string().trim().min(1).max(160),
    message: z.string().trim().min(1).max(1_000),
  }).strict(),
}).strict();
const internalAssistantScheduleRequestStageResponseSchema =
  z.discriminatedUnion("ok", [
    z.object({
      schemaVersion: z.literal(1),
      ok: z.literal(true),
      result: assistantScheduleRequestStageResultSchema,
    }).strict(),
    internalPrivateFailureSchema,
  ]);

export class AgentHostClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentHostClientError";
  }
}

export interface AgentHostClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class AgentHostClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AgentHostClientOptions) {
    this.baseUrl = validateLoopbackUrl(options.baseUrl);
    if (Buffer.byteLength(options.token, "utf8") < 32) {
      throw new AgentHostClientError(
        "invalid_configuration",
        "Agent Host token must contain at least 32 bytes.",
      );
    }
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async health(): Promise<AgentHostSafeHealth> {
    const response = await this.request("/health", { method: "GET" });
    let candidate: unknown;
    try {
      candidate = await response.json();
    } catch (error) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a non-JSON health response.",
        502,
        { cause: error },
      );
    }
    return parseHostResult(agentHostSafeHealthSchema, candidate);
  }

  async rpc<T>(
    method: RpcMethod,
    params: unknown = {},
    idempotencyKey?: string,
  ): Promise<T> {
    const requestId = randomUUID();
    const response = await this.request("/rpc", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId,
        method,
        params,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
    });
    let candidate: unknown;
    try {
      candidate = await response.json();
    } catch (error) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a non-JSON RPC response.",
        response.status,
        { cause: error },
      );
    }
    const parsed = rpcResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid RPC response envelope.",
        response.status,
      );
    }
    const payload = parsed.data;
    if (payload.requestId !== requestId) {
      throw new AgentHostClientError("protocol_error", "Agent Host response request ID did not match.");
    }
    if (payload.ok !== response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host HTTP status did not match its RPC response envelope.",
        502,
      );
    }
    if (!payload.ok) {
      throw new AgentHostClientError(payload.error.code, payload.error.message, response.status);
    }
    const result =
      method === "host.status"
        ? parseHostResult(agentHostSafeHealthSchema, payload.result)
        : payload.result;
    return result as T;
  }

  async startRuntimeSession(
    params: RuntimeSessionStartParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionStartResultDto> {
    const input = parseClientInput(runtimeSessionStartParamsSchema, params);
    const result = await this.rpc<unknown>(
      "runtime.session.start",
      input,
      idempotencyKey,
    );
    return parseHostResult(runtimeSessionStartResultSchema, result);
  }

  async publishAgentPackage(params: AgentPackagePublishParams) {
    const input = parseClientInput(agentPackagePublishParamsSchema, params);
    const result = await this.rpc<unknown>(
      "agent.package.publish",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(agentPackageMutationResultSchema, result);
  }

  async recordAgentPackageEvaluation(params: AgentPackageEvaluationParams) {
    const input = parseClientInput(agentPackageEvaluationParamsSchema, params);
    const result = await this.rpc<unknown>(
      "agent.package.recordEvaluation",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(agentPackageMutationResultSchema, result);
  }

  async setDefaultAgentPackage(params: AgentPackageSetDefaultParams) {
    const input = parseClientInput(agentPackageSetDefaultParamsSchema, params);
    const result = await this.rpc<unknown>(
      "agent.package.setDefault",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(agentPackageMutationResultSchema, result);
  }

  async getAgentPackage(packageId: string) {
    const input = parseClientInput(agentPackageGetParamsSchema, { packageId });
    const result = await this.rpc<unknown>("agent.package.get", input);
    return parseHostResult(agentPackageGetResultSchema, result);
  }

  async listAgentPackages() {
    const input = parseClientInput(agentPackageListParamsSchema, {});
    const result = await this.rpc<unknown>("agent.package.list", input);
    return parseHostResult(agentPackageListResultSchema, result);
  }

  async getAgentCapabilityRegistry() {
    const input = parseClientInput(capabilityRegistryGetParamsSchema, {});
    const result = await this.rpc<unknown>("agent.capability.get", input);
    return parseHostResult(capabilityRegistryGetResultSchema, result);
  }

  async upsertTrustedPublisher(params: CapabilityPublisherUpsertParams) {
    const input = parseClientInput(capabilityPublisherUpsertParamsSchema, params);
    const result = await this.rpc<unknown>(
      "agent.capability.upsertPublisher",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(capabilityRegistryMutationResultSchema, result);
  }

  async upsertAgentTool(params: CapabilityToolUpsertParams) {
    const input = parseClientInput(capabilityToolUpsertParamsSchema, params);
    const result = await this.rpc<unknown>(
      "agent.capability.upsertTool",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(capabilityRegistryMutationResultSchema, result);
  }

  async getManagedToolRuntimes() {
    const input = parseClientInput(managedToolRuntimeGetParamsSchema, {});
    const result = await this.rpc<unknown>("tool.runtime.get", input);
    return parseHostResult(managedToolRuntimeGetResultSchema, result);
  }

  async configureManagedToolRuntime(params: ManagedToolRuntimeUpsertParams) {
    const input = parseClientInput(managedToolRuntimeUpsertParamsSchema, params);
    const result = await this.rpc<unknown>("tool.runtime.configure", input, input.idempotencyKey);
    return parseHostResult(managedToolRuntimeMutationResultSchema, result);
  }

  async probeManagedToolRuntime(params: ManagedToolRuntimeProbeParams) {
    const input = parseClientInput(managedToolRuntimeProbeParamsSchema, params);
    const result = await this.rpc<unknown>("tool.runtime.probe", input, input.idempotencyKey);
    return parseHostResult(managedToolRuntimeMutationResultSchema, result);
  }

  async activateManagedToolRuntime(params: ManagedToolRuntimeActivateParams) {
    const input = parseClientInput(managedToolRuntimeActivateParamsSchema, params);
    const result = await this.rpc<unknown>("tool.runtime.activate", input, input.idempotencyKey);
    return parseHostResult(managedToolRuntimeMutationResultSchema, result);
  }

  async getManagedToolCredentials() {
    const input = parseClientInput(managedToolCredentialGetParamsSchema, {});
    const result = await this.rpc<unknown>("tool.credential.get", input);
    return parseHostResult(managedToolCredentialGetResultSchema, result);
  }

  async recordManagedToolCredential(params: ManagedToolCredentialRecordParams) {
    const input = parseClientInput(managedToolCredentialRecordParamsSchema, params);
    const result = await this.rpc<unknown>("tool.credential.record", input, input.idempotencyKey);
    return parseHostResult(managedToolCredentialMutationResultSchema, result);
  }

  async prepareManagedToolInvocation(params: ManagedToolInvocationPrepareParams) {
    const input = parseClientInput(managedToolInvocationPrepareParamsSchema, params);
    const result = await this.rpc<unknown>("tool.invocation.prepare", input, input.idempotencyKey);
    return parseHostResult(managedToolInvocationMutationResultSchema, result);
  }

  async approveManagedToolInvocation(params: ManagedToolInvocationApproveParams) {
    const input = parseClientInput(managedToolInvocationApproveParamsSchema, params);
    const result = await this.rpc<unknown>("tool.invocation.approve", input, input.idempotencyKey);
    return parseHostResult(managedToolInvocationMutationResultSchema, result);
  }

  async executeManagedToolInvocation(params: ManagedToolInvocationExecuteParams) {
    const input = parseClientInput(managedToolInvocationExecuteParamsSchema, params);
    const result = await this.rpc<unknown>("tool.invocation.execute", input, input.idempotencyKey);
    return parseHostResult(managedToolInvocationMutationResultSchema, result);
  }

  async cancelManagedToolInvocation(params: ManagedToolInvocationCancelParams) {
    const input = parseClientInput(managedToolInvocationCancelParamsSchema, params);
    const result = await this.rpc<unknown>("tool.invocation.cancel", input, input.idempotencyKey);
    return parseHostResult(managedToolInvocationMutationResultSchema, result);
  }

  async getManagedToolInvocation(invocationId: string) {
    const input = parseClientInput(managedToolInvocationGetParamsSchema, { invocationId });
    const result = await this.rpc<unknown>("tool.invocation.get", input);
    return parseHostResult(managedToolInvocationGetResultSchema, result);
  }

  async listManagedToolInvocations(runId?: string) {
    const input = parseClientInput(managedToolInvocationListParamsSchema, { runId });
    const result = await this.rpc<unknown>("tool.invocation.list", input);
    return parseHostResult(managedToolInvocationListResultSchema, result);
  }

  async getManagedToolInvocationResult(invocationId: string, expectedResultHashSha256: string) {
    const input = parseClientInput(managedToolInvocationResultParamsSchema, { invocationId, expectedResultHashSha256 });
    const result = await this.rpc<unknown>("tool.invocation.result", input);
    return parseHostResult(managedToolInvocationResultSchema, result);
  }

  async createManagedBrowserSession(params: ManagedBrowserCreateParams) {
    const input = parseClientInput(managedBrowserCreateParamsSchema, params);
    const result = await this.rpc<unknown>("browser.session.create", input, input.idempotencyKey);
    return parseHostResult(managedBrowserMutationResultSchema, result);
  }

  async navigateManagedBrowser(params: ManagedBrowserNavigateParams) {
    const input = parseClientInput(managedBrowserNavigateParamsSchema, params);
    const result = await this.rpc<unknown>("browser.session.navigate", input, input.idempotencyKey);
    return parseHostResult(managedBrowserMutationResultSchema, result);
  }

  async captureManagedBrowser(params: ManagedBrowserCaptureParams) {
    const input = parseClientInput(managedBrowserCaptureParamsSchema, params);
    const result = await this.rpc<unknown>("browser.session.capture", input, input.idempotencyKey);
    return parseHostResult(managedBrowserMutationResultSchema, result);
  }

  async closeManagedBrowser(params: ManagedBrowserCloseParams) {
    const input = parseClientInput(managedBrowserCloseParamsSchema, params);
    const result = await this.rpc<unknown>("browser.session.close", input, input.idempotencyKey);
    return parseHostResult(managedBrowserMutationResultSchema, result);
  }

  async getManagedBrowserSession(sessionId: string) {
    const input = parseClientInput(managedBrowserGetParamsSchema, { sessionId });
    return parseHostResult(managedBrowserGetResultSchema, await this.rpc<unknown>("browser.session.get", input));
  }

  async listManagedBrowserSessions(runId?: string) {
    const input = parseClientInput(managedBrowserListParamsSchema, { runId });
    return parseHostResult(managedBrowserListResultSchema, await this.rpc<unknown>("browser.session.list", input));
  }

  async getCustomAgentTemplates() {
    const input = parseClientInput(templateRegistryGetParamsSchema, {});
    const result = await this.rpc<unknown>("agent.template.get", input);
    return parseHostResult(templateRegistryGetResultSchema, result);
  }

  async upsertAgentTeamTemplate(params: TeamTemplateUpsertParams) {
    const input = parseClientInput(teamTemplateUpsertParamsSchema, params);
    const result = await this.rpc<unknown>("agent.template.upsertTeam", input, input.idempotencyKey);
    return parseHostResult(templateRegistryMutationResultSchema, result);
  }

  async upsertProjectTemplate(params: ProjectTemplateUpsertParams) {
    const input = parseClientInput(projectTemplateUpsertParamsSchema, params);
    const result = await this.rpc<unknown>("agent.template.upsertProject", input, input.idempotencyKey);
    return parseHostResult(templateRegistryMutationResultSchema, result);
  }

  async stageAssistantScheduleRequest(bytes: Uint8Array) {
    if (
      bytes.byteLength < 1 ||
      bytes.byteLength > ASSISTANT_SCHEDULE_REQUEST_MAX_BYTES
    ) {
      throw new AgentHostClientError(
        "invalid_request",
        "The assistant schedule request must contain 1 to 1048576 bytes.",
        400,
      );
    }
    const owned = Buffer.from(bytes);
    try {
      const response = await this.request(
        ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
            "Content-Length": String(owned.byteLength),
          },
          body: runtimeStageRequestBody(owned),
        },
      );
      const candidate = await readInternalJsonResponse(
        response,
        "assistant schedule request stage",
      );
      const parsed = internalAssistantScheduleRequestStageResponseSchema
        .safeParse(candidate);
      if (!parsed.success) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned an invalid assistant schedule request stage response.",
          response.status,
        );
      }
      if (!parsed.data.ok) {
        throw new AgentHostClientError(
          parsed.data.error.code,
          parsed.data.error.message,
          response.status,
        );
      }
      if (!response.ok) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned an assistant schedule stage success payload with an error status.",
          response.status,
        );
      }
      return parsed.data.result;
    } finally {
      owned.fill(0);
    }
  }

  async getAssistantSchedule(scheduleId: string) {
    const input = parseClientInput(assistantScheduleGetParamsSchema, {
      scheduleId,
    });
    return parseHostResult(
      assistantScheduleGetResultSchema,
      await this.rpc<unknown>("assistant.schedule.get", input),
    );
  }

  async previewAssistantSchedule(params: AssistantSchedulePreviewParams) {
    const input = parseClientInput(
      assistantSchedulePreviewParamsSchema,
      params,
    );
    return parseHostResult(
      assistantSchedulePreviewResultSchema,
      await this.rpc<unknown>("assistant.schedule.preview", input),
    );
  }

  async createAssistantSchedule(params: AssistantScheduleCreateRpcParams) {
    const input = parseClientInput(
      assistantScheduleCreateRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.create",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async replayAssistantScheduleMutation(
    params: AssistantScheduleReplayParams,
  ) {
    const input = parseClientInput(assistantScheduleReplayParamsSchema, params);
    return parseHostResult(
      assistantScheduleReplayResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.replay",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async prepareAssistantScheduleScope(
    params: AssistantScheduleScopePrepareRpcParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopePrepareRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.prepare",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async commitAssistantScheduleScope(
    params: AssistantScheduleScopeCommitRpcParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeCommitRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.commit",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async abortAssistantScheduleScope(
    params: AssistantScheduleScopeAbortRpcParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeAbortRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.abort",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async getAssistantScheduleScopeStatus(
    params: AssistantScheduleScopeStatusParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeStatusParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeStatusResultSchema,
      await this.rpc<unknown>("assistant.schedule.scope.status", input),
    );
  }

  async listPendingAssistantScheduleScopes(
    params: AssistantScheduleScopePendingParams = {},
  ) {
    const input = parseClientInput(
      assistantScheduleScopePendingParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopePendingResultSchema,
      await this.rpc<unknown>("assistant.schedule.scope.pending", input),
    );
  }

  async beginAssistantScheduleScopeRecovery(
    params: AssistantScheduleScopeRecoveryBeginParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeRecoveryBeginParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeRecoveryLeaseResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.recovery.begin",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async renewAssistantScheduleScopeRecovery(
    params: AssistantScheduleScopeRecoveryFenceParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeRecoveryFenceParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeRecoveryLeaseResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.recovery.renew",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async endAssistantScheduleScopeRecovery(
    params: AssistantScheduleScopeRecoveryFenceParams,
  ) {
    const input = parseClientInput(
      assistantScheduleScopeRecoveryFenceParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleScopeRecoveryLeaseResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.scope.recovery.end",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async updateAssistantSchedule(params: AssistantScheduleUpdateRpcParams) {
    const input = parseClientInput(
      assistantScheduleUpdateRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.update",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async activateAssistantSchedule(
    params: AssistantScheduleTransitionRpcParams,
  ) {
    return this.transitionAssistantSchedule(
      "assistant.schedule.activate",
      params,
    );
  }

  async pauseAssistantSchedule(params: AssistantScheduleTransitionRpcParams) {
    return this.transitionAssistantSchedule(
      "assistant.schedule.pause",
      params,
    );
  }

  async archiveAssistantSchedule(
    params: AssistantScheduleTransitionRpcParams,
  ) {
    return this.transitionAssistantSchedule(
      "assistant.schedule.archive",
      params,
    );
  }

  async restoreAssistantSchedule(params: AssistantScheduleRestoreRpcParams) {
    const input = parseClientInput(
      assistantScheduleRestoreRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleMutationResultSchema,
      await this.rpc<unknown>(
        "assistant.schedule.restore",
        input,
        input.idempotencyKey,
      ),
    );
  }

  private async transitionAssistantSchedule(
    method:
      | "assistant.schedule.activate"
      | "assistant.schedule.pause"
      | "assistant.schedule.archive",
    params: AssistantScheduleTransitionRpcParams,
  ) {
    const input = parseClientInput(
      assistantScheduleTransitionRpcParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleMutationResultSchema,
      await this.rpc<unknown>(method, input, input.idempotencyKey),
    );
  }

  async listAssistantSchedules(params: AssistantScheduleListParams = {}) {
    const input = parseClientInput(assistantScheduleListParamsSchema, params);
    return parseHostResult(
      assistantScheduleListResultSchema,
      await this.rpc<unknown>("assistant.schedule.list", input),
    );
  }

  async listAssistantScheduleHistory(
    params: AssistantScheduleHistoryParams,
  ) {
    const input = parseClientInput(
      assistantScheduleHistoryParamsSchema,
      params,
    );
    return parseHostResult(
      assistantScheduleHistoryResultSchema,
      await this.rpc<unknown>("assistant.schedule.history", input),
    );
  }

  async claimScheduledExecutions(
    params: AssistantScheduleExecutionClaimParams,
  ) {
    const input = parseClientInput(
      assistantScheduleExecutionClaimParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "assistant.schedule.execution.claim",
      input,
    );
    return parseHostResult(
      assistantScheduleExecutionClaimResultSchema,
      result,
    );
  }

  async renewScheduledExecution(
    params: AssistantScheduleExecutionRenewParams,
  ) {
    const input = parseClientInput(
      assistantScheduleExecutionRenewParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "assistant.schedule.execution.renew",
      input,
    );
    return parseHostResult(
      assistantScheduleExecutionRenewResultSchema,
      result,
    );
  }

  async acknowledgeScheduledExecution(
    params: AssistantScheduleExecutionAckParams,
  ) {
    const input = parseClientInput(
      assistantScheduleExecutionAckParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "assistant.schedule.execution.ack",
      input,
    );
    return parseHostResult(
      assistantScheduleExecutionAckResultSchema,
      result,
    );
  }

  async readScheduledExecutionRequest(
    params: AssistantScheduleExecutionRequestParams & {
      expectedSha256: string;
      expectedByteCount: number;
    },
  ): Promise<Buffer> {
    const {
      expectedSha256,
      expectedByteCount,
      ...claim
    } = params;
    const input = parseClientInput(
      assistantScheduleExecutionRequestParamsSchema,
      claim,
    );
    const response = await this.request(ASSISTANT_SCHEDULE_REQUEST_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      const failure = internalPrivateFailureSchema.safeParse(
        await readInternalJsonResponse(response, "scheduled request"),
      );
      if (!failure.success) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned an invalid scheduled request error.",
          response.status,
        );
      }
      throw new AgentHostClientError(
        failure.data.error.code,
        failure.data.error.message,
        response.status,
      );
    }
    if (
      response.headers.get("content-type") !==
      ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE
    ) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid scheduled request content type.",
        502,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    const matches =
      bytes.byteLength === expectedByteCount &&
      createHash("sha256").update(bytes).digest("hex") ===
        expectedSha256;
    if (!matches) {
      bytes.fill(0);
      throw new AgentHostClientError(
        "integrity_error",
        "The scheduled request bytes did not match the claimed reference.",
        502,
      );
    }
    return bytes;
  }

  async deferScheduledExecution(
    params: AssistantScheduleExecutionDeferParams,
  ) {
    const input = parseClientInput(
      assistantScheduleExecutionDeferParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "assistant.schedule.execution.defer",
      input,
    );
    return parseHostResult(
      assistantScheduleExecutionDeferResultSchema,
      result,
    );
  }

  async getAssistantNotificationPolicy() {
    const input = parseClientInput(
      assistantNotificationPolicyGetParamsSchema,
      {},
    );
    return parseHostResult(
      assistantNotificationPolicyGetResultSchema,
      await this.rpc<unknown>("assistant.notification.policy.get", input),
    );
  }

  async updateAssistantNotificationPolicy(
    params: AssistantNotificationPolicyUpdateParams,
  ) {
    const input = parseClientInput(
      assistantNotificationPolicyUpdateParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationPolicyUpdateResultSchema,
      await this.rpc<unknown>(
        "assistant.notification.policy.update",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async recordApprovalRequiredNotification(
    params: Omit<AssistantNotificationRecordApprovalParams, "idempotencyKey">,
  ) {
    const idempotencyKey =
      `assistant-notification:approval-operation:${params.operationId}`;
    const input = parseClientInput(
      assistantNotificationRecordApprovalParamsSchema,
      { ...params, idempotencyKey },
    );
    return parseHostResult(
      assistantNotificationRecordApprovalResultSchema,
      await this.rpc<unknown>(
        "assistant.notification.recordApprovalRequired",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async getAssistantNotification(notificationId: string) {
    const input = parseClientInput(
      assistantNotificationGetParamsSchema,
      { notificationId },
    );
    return parseHostResult(
      assistantNotificationGetResultSchema,
      await this.rpc<unknown>("assistant.notification.get", input),
    );
  }

  async listAssistantNotifications(params: AssistantNotificationListParams = {}) {
    const input = parseClientInput(assistantNotificationListParamsSchema, params);
    return parseHostResult(
      assistantNotificationListResultSchema,
      await this.rpc<unknown>("assistant.notification.list", input),
    );
  }

  async markAssistantNotificationRead(
    params: AssistantNotificationTransitionParams,
  ) {
    return this.transitionAssistantNotification(
      "assistant.notification.markRead",
      params,
    );
  }

  async archiveAssistantNotification(
    params: AssistantNotificationTransitionParams,
  ) {
    return this.transitionAssistantNotification(
      "assistant.notification.archive",
      params,
    );
  }

  async claimAssistantNotificationDeliveries(
    params: AssistantNotificationDeliveryClaimParams,
  ) {
    const input = parseClientInput(
      assistantNotificationDeliveryClaimParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationDeliveryClaimResultSchema,
      await this.rpc<unknown>("assistant.notification.delivery.claim", input),
    );
  }

  async renewAssistantNotificationDelivery(
    params: AssistantNotificationDeliveryRenewParams,
  ) {
    const input = parseClientInput(
      assistantNotificationDeliveryRenewParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationDeliveryRenewResultSchema,
      await this.rpc<unknown>("assistant.notification.delivery.renew", input),
    );
  }

  async acknowledgeAssistantNotificationDelivery(
    params: AssistantNotificationDeliveryAckParams,
  ) {
    const input = parseClientInput(
      assistantNotificationDeliveryAckParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationDeliveryAckResultSchema,
      await this.rpc<unknown>(
        "assistant.notification.delivery.ack",
        input,
        input.idempotencyKey,
      ),
    );
  }

  async deferAssistantNotificationDelivery(
    params: AssistantNotificationDeliveryDeferParams,
  ) {
    const input = parseClientInput(
      assistantNotificationDeliveryDeferParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationDeliveryDeferResultSchema,
      await this.rpc<unknown>(
        "assistant.notification.delivery.defer",
        input,
        input.idempotencyKey,
      ),
    );
  }

  private async transitionAssistantNotification(
    method: "assistant.notification.markRead" | "assistant.notification.archive",
    params: AssistantNotificationTransitionParams,
  ) {
    const input = parseClientInput(
      assistantNotificationTransitionParamsSchema,
      params,
    );
    return parseHostResult(
      assistantNotificationTransitionResultSchema,
      await this.rpc<unknown>(method, input, input.idempotencyKey),
    );
  }

  /**
   * Sends a private, bounded binary hand-off directly to Agent Host.
   *
   * The returned wire Buffer is zeroized on every path. The caller retains
   * ownership of promptBytes and should zeroize its own buffer after the
   * complete Store → stage → start control-plane operation settles.
   */
  async stageRuntimeSession(
    metadata: RuntimeStageMetadata,
    promptBytes: Uint8Array,
  ): Promise<RuntimeStageResult> {
    const metadataSnapshot = runtimeStageMetadataSnapshot(metadata);
    const envelope = encodeRuntimeStageEnvelope(
      metadataSnapshot,
      promptBytes,
    );
    try {
      const body = runtimeStageRequestBody(envelope);
      const response = await this.request(RUNTIME_STAGE_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": RUNTIME_STAGE_CONTENT_TYPE,
          "Content-Length": String(envelope.byteLength),
        },
        body,
      });
      let candidate: unknown;
      try {
        candidate = await response.json();
      } catch (error) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned a non-JSON Runtime stage response.",
          response.status,
          { cause: error },
        );
      }
      const parsed = internalStageResponseSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned an invalid Runtime stage response.",
          response.status,
        );
      }
      if (!parsed.data.ok) {
        if (response.ok) {
          throw new AgentHostClientError(
            "protocol_error",
            "Agent Host returned a Runtime stage error with a success status.",
            response.status,
          );
        }
        throw new AgentHostClientError(
          parsed.data.error.code,
          parsed.data.error.message,
          response.status,
        );
      }
      if (!response.ok) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned a successful Runtime stage payload with an error status.",
          response.status,
        );
      }
      assertRuntimeStageReceiptMatches(
        parsed.data.result,
        metadataSnapshot,
      );
      return parsed.data.result;
    } finally {
      envelope.fill(0);
    }
  }

  async discardRuntimeStage(
    params: RuntimeStageDiscardParams,
  ): Promise<RuntimeStageDiscardResult> {
    const input = parseClientInput(runtimeStageDiscardParamsSchema, params);
    const response = await this.request(RUNTIME_STAGE_ENDPOINT, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    let candidate: unknown;
    try {
      candidate = await response.json();
    } catch (error) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a non-JSON Runtime stage response.",
        response.status,
        { cause: error },
      );
    }
    const parsed = internalStageDiscardResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid Runtime stage response.",
        response.status,
      );
    }
    if (!parsed.data.ok) {
      if (response.ok) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned a Runtime stage error with a success status.",
          response.status,
        );
      }
      throw new AgentHostClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        response.status,
      );
    }
    if (!response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a successful Runtime stage payload with an error status.",
        response.status,
      );
    }
    return parsed.data.result;
  }

  async stageTerminalWorkspace(
    launch: SafeTerminalLaunchSpec,
    workspacePath: string,
  ): Promise<TerminalStageResult> {
    const envelope = encodeTerminalStageEnvelope(launch, workspacePath);
    try {
      const response = await this.request(TERMINAL_STAGE_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": TERMINAL_STAGE_CONTENT_TYPE,
          "Content-Length": String(envelope.byteLength),
        },
        body: runtimeStageRequestBody(envelope),
      });
      const candidate = await readInternalJsonResponse(
        response,
        "terminal stage",
      );
      const parsed =
        internalTerminalStageResponseSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned an invalid terminal stage response.",
          response.status,
        );
      }
      if (!parsed.data.ok) {
        if (response.ok) {
          throw new AgentHostClientError(
            "protocol_error",
            "Agent Host returned a terminal stage error with a success status.",
            response.status,
          );
        }
        throw new AgentHostClientError(
          parsed.data.error.code,
          parsed.data.error.message,
          response.status,
        );
      }
      if (!response.ok) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned a successful terminal stage payload with an error status.",
          response.status,
        );
      }
      assertTerminalStageReceiptMatches(
        parsed.data.result,
        launch,
        workspacePath,
      );
      return parsed.data.result;
    } finally {
      envelope.fill(0);
    }
  }

  async discardTerminalStage(
    params: TerminalStageDiscardParams,
  ): Promise<TerminalStageDiscardResult> {
    const input = parseClientInput(
      terminalStageDiscardParamsSchema,
      params,
    );
    const response = await this.request(TERMINAL_STAGE_ENDPOINT, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    const candidate = await readInternalJsonResponse(
      response,
      "terminal stage",
    );
    const parsed =
      internalTerminalStageDiscardResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid terminal stage response.",
        response.status,
      );
    }
    if (!parsed.data.ok) {
      if (response.ok) {
        throw new AgentHostClientError(
          "protocol_error",
          "Agent Host returned a terminal stage error with a success status.",
          response.status,
        );
      }
      throw new AgentHostClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        response.status,
      );
    }
    if (!response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a successful terminal stage payload with an error status.",
        response.status,
      );
    }
    return parsed.data.result;
  }

  async stageGitRepository(input: {
    registration: RepositoryRegisterParams;
    repositoryPath: string;
  }): Promise<GitRepositoryStageResult> {
    const body = gitRepositoryStageParamsSchema.parse({
      protocolVersion: input.registration.protocolVersion,
      registration: input.registration,
      repositoryPath: input.repositoryPath,
    });
    const response = await this.request(GIT_REPOSITORY_STAGE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": GIT_REPOSITORY_STAGE_CONTENT_TYPE,
      },
      body: JSON.stringify(body),
    });
    const candidate = await readInternalJsonResponse(
      response,
      "Git repository stage",
    );
    const parsed = internalGitStageResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid Git repository stage response.",
        response.status,
      );
    }
    if (!parsed.data.ok) {
      throw new AgentHostClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        response.status,
      );
    }
    if (!response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a Git stage success payload with an error status.",
        response.status,
      );
    }
    return parsed.data.result;
  }

  async stageGitEdit(
    input: GitEditStageParams,
  ): Promise<GitEditStageResult> {
    const body = gitEditStageParamsSchema.parse(input);
    const response = await this.request(GIT_EDIT_STAGE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": GIT_EDIT_STAGE_CONTENT_TYPE,
      },
      body: JSON.stringify(body),
    });
    const candidate = await readInternalJsonResponse(
      response,
      "Git edit stage",
    );
    const parsed =
      internalGitEditStageResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid Git edit stage response.",
        response.status,
      );
    }
    if (!parsed.data.ok) {
      throw new AgentHostClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        response.status,
      );
    }
    if (!response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a Git edit stage success payload with an error status.",
        response.status,
      );
    }
    return parsed.data.result;
  }

  async stageForgeGitPush(
    input: GitPushStageParams,
  ): Promise<GitPushStageResult> {
    const body = gitPushStageParamsSchema.parse(input);
    const response = await this.request(GIT_PUSH_STAGE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": GIT_PUSH_STAGE_CONTENT_TYPE,
      },
      body: JSON.stringify(body),
    });
    const candidate = await readInternalJsonResponse(
      response,
      "Forge Git push stage",
    );
    const parsed =
      internalGitPushStageResponseSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned an invalid Forge Git push stage response.",
        response.status,
      );
    }
    if (!parsed.data.ok) {
      throw new AgentHostClientError(
        parsed.data.error.code,
        parsed.data.error.message,
        response.status,
      );
    }
    if (!response.ok) {
      throw new AgentHostClientError(
        "protocol_error",
        "Agent Host returned a Forge Git push stage success payload with an error status.",
        response.status,
      );
    }
    return parsed.data.result;
  }

  async registerGitRepository(
    params: RepositoryRegisterParams,
  ): Promise<RepositoryRegisterResult> {
    const input = parseClientInput(
      repositoryRegisterParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "git.repository.register",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(repositoryRegisterResultSchema, result);
  }

  async createGitWorktree(
    params: WorktreeCreateParams,
  ): Promise<WorktreeCreateResult> {
    const input = parseClientInput(worktreeCreateParamsSchema, params);
    const result = await this.rpc<unknown>(
      "git.worktree.create",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(worktreeCreateResultSchema, result);
  }

  async getGitWorktree(
    params: WorktreeGetParams,
  ): Promise<WorktreeGetResult> {
    const input = parseClientInput(worktreeGetParamsSchema, params);
    const result = await this.rpc<unknown>("git.worktree.get", input);
    return parseHostResult(worktreeGetResultSchema, result);
  }

  async getGitWorktreeDiff(
    params: WorktreeDiffParams,
  ): Promise<WorktreeDiffResult> {
    const input = parseClientInput(worktreeDiffParamsSchema, params);
    const result = await this.rpc<unknown>("git.worktree.diff", input);
    return parseHostResult(worktreeDiffResultSchema, result);
  }

  async materializeGitWorktree(
    params: WorktreeMaterializeParams,
  ): Promise<WorktreeMaterializeResult> {
    const input = parseClientInput(
      worktreeMaterializeParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "git.worktree.materialize",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(
      worktreeMaterializeResultSchema,
      result,
    );
  }

  async captureGitArtifact(
    params: ArtifactCaptureParams,
  ): Promise<ArtifactCaptureResult> {
    const input = parseClientInput(artifactCaptureParamsSchema, params);
    const result = await this.rpc<unknown>(
      "git.artifact.capture",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(artifactCaptureResultSchema, result);
  }

  async executeForgeAction(
    params: ForgeActionExecuteParams,
  ): Promise<ForgeActionExecuteResult> {
    const input = parseClientInput(
      forgeActionExecuteParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "forge.action.execute",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(
      forgeActionExecuteResultSchema,
      result,
    );
  }

  async getForgeAction(
    params: ForgeActionGetParams,
  ): Promise<ForgeActionGetResult> {
    const input = parseClientInput(
      forgeActionGetParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "forge.action.get",
      input,
    );
    return parseHostResult(forgeActionGetResultSchema, result);
  }

  async listForgeActions(
    params: ForgeActionListParams,
  ): Promise<ForgeActionListResult> {
    const input = parseClientInput(forgeActionListParamsSchema, params);
    const result = await this.rpc<unknown>("forge.action.list", input);
    return parseHostResult(forgeActionListResultSchema, result);
  }

  async orchestrationCommand(
    command: OrchestrationHostCommand,
    idempotencyKey: string,
  ): Promise<unknown> {
    const input = parseClientInput(orchestrationCommandParamsSchema, {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      idempotencyKey,
      command,
    });
    return this.rpc(
      "orchestration.command",
      input,
      idempotencyKey,
    );
  }

  async orchestrationSnapshot(runId: string): Promise<unknown> {
    const input = parseClientInput(orchestrationSnapshotParamsSchema, {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      runId,
    });
    return this.rpc("orchestration.snapshot", input);
  }

  async orchestrationThreadHistory(threadId: string): Promise<unknown> {
    const input = parseClientInput(
      orchestrationThreadHistoryParamsSchema,
      {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        threadId,
      },
    );
    return this.rpc("orchestration.threadHistory", input);
  }

  async listRemoteDevices() {
    const input = parseClientInput(remoteDeviceListParamsSchema, {});
    const result = await this.rpc<unknown>("remote.device.list", input);
    return parseHostResult(remoteDeviceListResultSchema, result);
  }

  async listRemoteSessions(deviceId: string) {
    const input = parseClientInput(remoteSessionListParamsSchema, {
      deviceId,
    });
    const result = await this.rpc<unknown>("remote.session.list", input);
    return parseHostResult(remoteSessionListResultSchema, result);
  }

  async revokeRemoteDevice(
    params: z.input<typeof remoteDeviceRevokeParamsSchema>,
    idempotencyKey: string,
  ) {
    const input = parseClientInput(remoteDeviceRevokeParamsSchema, params);
    const result = await this.rpc<unknown>(
      "remote.device.revoke",
      input,
      idempotencyKey,
    );
    return parseHostResult(remoteDeviceRevokeResultSchema, result);
  }

  async beginRemotePairing(
    params: z.input<typeof remotePairingBeginParamsSchema>,
  ) {
    const input = parseClientInput(remotePairingBeginParamsSchema, params);
    const result = await this.rpc<unknown>("remote.pairing.begin", input);
    return parseHostResult(remotePairingBeginResultSchema, result);
  }

  async completeRemotePairing(
    params: z.input<typeof remotePairingCompleteParamsSchema>,
  ) {
    const input = parseClientInput(
      remotePairingCompleteParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "remote.pairing.complete",
      input,
    );
    return parseHostResult(remotePairingCompleteResultSchema, result);
  }

  async beginRemoteAuthentication(
    params: z.input<typeof remoteAuthenticationBeginParamsSchema>,
  ) {
    const input = parseClientInput(
      remoteAuthenticationBeginParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "remote.authentication.begin",
      input,
    );
    return parseHostResult(remoteAuthenticationBeginResultSchema, result);
  }

  async completeRemoteAuthentication(
    params: z.input<typeof remoteAuthenticationCompleteParamsSchema>,
  ) {
    const input = parseClientInput(
      remoteAuthenticationCompleteParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "remote.authentication.complete",
      input,
    );
    return parseHostResult(
      remoteAuthenticationCompleteResultSchema,
      result,
    );
  }

  async inspectRemoteSession(
    params: z.input<typeof remoteSessionInspectParamsSchema>,
  ) {
    const input = parseClientInput(remoteSessionInspectParamsSchema, params);
    const result = await this.rpc<unknown>("remote.session.inspect", input);
    return parseHostResult(remoteSessionInspectResultSchema, result);
  }

  async rotateRemoteSession(
    params: z.input<typeof remoteSessionRotateParamsSchema>,
  ) {
    const input = parseClientInput(remoteSessionRotateParamsSchema, params);
    const result = await this.rpc<unknown>("remote.session.rotate", input);
    return parseHostResult(remoteSessionRotateResultSchema, result);
  }

  async authorizeRemoteOperation(
    params: z.input<typeof remoteOperationAuthorizeParamsSchema>,
  ) {
    const input = parseClientInput(
      remoteOperationAuthorizeParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "remote.operation.authorize",
      input,
    );
    return parseHostResult(remoteOperationAuthorizeResultSchema, result);
  }

  async getRuntimeSession(
    params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult> {
    const input = parseClientInput(runtimeSessionGetParamsSchema, params);
    const result = await this.rpc<unknown>("runtime.session.get", input);
    return parseHostResult(runtimeSessionGetResultSchema, result);
  }

  async readRuntimeOutput(
    params: RuntimeSessionOutputParams,
  ): Promise<RuntimeSessionOutputResult> {
    const input = parseClientInput(runtimeSessionOutputParamsSchema, params);
    const result = await this.rpc<unknown>("runtime.session.output", input);
    return parseHostResult(runtimeSessionOutputResultSchema, result);
  }

  async cancelRuntimeSession(
    params: RuntimeSessionCancelParams,
    idempotencyKey: string,
  ): Promise<RuntimeSessionCancelResult> {
    const input = parseClientInput(runtimeSessionCancelParamsSchema, params);
    const result = await this.rpc<unknown>(
      "runtime.session.cancel",
      input,
      idempotencyKey,
    );
    return parseHostResult(runtimeSessionCancelResultSchema, result);
  }

  async createTerminalSession(params: TerminalSessionCreateParams) {
    const input = parseClientInput(terminalSessionCreateParamsSchema, params);
    const result = await this.rpc<unknown>(
      "terminal.session.create",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(terminalSessionCreateResultSchema, result);
  }

  async getTerminalSession(terminalSessionId: string) {
    const input = parseClientInput(terminalSessionGetParamsSchema, {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId,
    });
    const result = await this.rpc<unknown>("terminal.session.get", input);
    return parseHostResult(terminalSessionGetResultSchema, result);
  }

  async listTerminalSessions(projectId: string, limit = 100) {
    const input = parseClientInput(terminalSessionListParamsSchema, {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      projectId,
      limit,
    });
    const result = await this.rpc<unknown>("terminal.session.list", input);
    return parseHostResult(terminalSessionListResultSchema, result);
  }

  async terminalStatus() {
    const input = parseClientInput(terminalStatusParamsSchema, {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    });
    const result = await this.rpc<unknown>("terminal.status", input);
    return parseHostResult(terminalStatusResultSchema, result);
  }

  async attachTerminalSession(
    params: unknown,
  ): Promise<TerminalSessionAttachResult> {
    const input = parseClientInput(terminalSessionAttachParamsSchema, params);
    const result = await this.rpc<unknown>("terminal.session.attach", input);
    return parseHostResult(terminalSessionAttachResultSchema, result);
  }

  async detachTerminalSession(params: unknown) {
    const input = parseClientInput(terminalSessionDetachParamsSchema, params);
    const result = await this.rpc<unknown>("terminal.session.detach", input);
    return parseHostResult(terminalSessionDetachResultSchema, result);
  }

  async sendTerminalInput(params: TerminalSessionTransientInputParams) {
    const input = parseClientInput(
      terminalSessionTransientInputParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "terminal.session.input",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(terminalSessionInputResultSchema, result);
  }

  async resizeTerminalSession(params: TerminalSessionResizeParams) {
    const input = parseClientInput(terminalSessionResizeParamsSchema, params);
    const result = await this.rpc<unknown>(
      "terminal.session.resize",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(terminalSessionResizeResultSchema, result);
  }

  async signalTerminalSession(params: TerminalSessionSignalParams) {
    const input = parseClientInput(terminalSessionSignalParamsSchema, params);
    const result = await this.rpc<unknown>(
      "terminal.session.signal",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(terminalSessionSignalResultSchema, result);
  }

  async terminateTerminalSession(params: TerminalSessionTerminateParams) {
    const input = parseClientInput(
      terminalSessionTerminateParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "terminal.session.terminate",
      input,
      input.idempotencyKey,
    );
    return parseHostResult(terminalSessionTerminateResultSchema, result);
  }

  async listOutbox(
    params: OutboxListParams = {},
  ): Promise<OutboxListResult> {
    const input = parseClientInput(outboxListParamsSchema, params);
    const result = await this.rpc<unknown>("outbox.list", input);
    return parseHostResult(outboxListResultSchema, result);
  }

  async listTerminalRuntimeOutbox(
    params: OutboxListParams = {},
  ): Promise<OutboxListResult> {
    const input = parseClientInput(outboxListParamsSchema, params);
    const result = await this.rpc<unknown>(
      "runtime.outbox.listTerminal",
      input,
    );
    return parseHostResult(outboxListResultSchema, result);
  }

  async claimDueRuntimeTerminalDeliveries(
    params: RuntimeTerminalClaimDueParams,
  ): Promise<RuntimeTerminalClaimDueResult> {
    const input = parseClientInput(
      runtimeTerminalClaimDueParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "runtime.terminal.claimDue",
      input,
    );
    return parseHostResult(
      runtimeTerminalClaimDueResultSchema,
      result,
    );
  }

  async acknowledgeRuntimeTerminalDelivery(
    params: RuntimeTerminalAckParams,
  ): Promise<RuntimeTerminalAckResult> {
    const input = parseClientInput(
      runtimeTerminalAckParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "runtime.terminal.ack",
      input,
    );
    return parseHostResult(runtimeTerminalAckResultSchema, result);
  }

  async deferRuntimeTerminalDelivery(
    params: RuntimeTerminalDeferParams,
  ): Promise<RuntimeTerminalDeferResult> {
    const input = parseClientInput(
      runtimeTerminalDeferParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "runtime.terminal.defer",
      input,
    );
    return parseHostResult(
      runtimeTerminalDeferResultSchema,
      result,
    );
  }

  async getRuntimeTerminalConsumerStatus(
    params: RuntimeTerminalConsumerStatusParams,
  ): Promise<RuntimeTerminalConsumerStatusResult> {
    const input = parseClientInput(
      runtimeTerminalConsumerStatusParamsSchema,
      params,
    );
    const result = await this.rpc<unknown>(
      "runtime.terminal.consumerStatus",
      input,
    );
    return parseHostResult(
      runtimeTerminalConsumerStatusResultSchema,
      result,
    );
  }

  async ackOutbox(params: OutboxAckParams): Promise<OutboxAckResult> {
    const input = parseClientInput(outboxAckParamsSchema, params);
    const result = await this.rpc<unknown>("outbox.ack", input);
    return parseHostResult(outboxAckResultSchema, result);
  }

  private async request(pathname: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new AgentHostClientError(
        "unavailable",
        "Agent Host is unavailable on the configured loopback endpoint.",
        503,
        { cause: error },
      );
    }
    if (!response.ok && pathname === "/health") {
      throw new AgentHostClientError(
        "unavailable",
        `Agent Host health returned HTTP ${response.status}.`,
        response.status,
      );
    }
    return response;
  }
}

function parseClientInput<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AgentHostClientError(
      "invalid_request",
      "Agent Host runtime input did not match the safe RPC contract.",
      400,
    );
  }
  return parsed.data;
}

function parseHostResult<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AgentHostClientError(
      "protocol_error",
      "Agent Host returned an invalid RPC result.",
      502,
    );
  }
  return parsed.data;
}

export function createAgentHostClient(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentHostClient | undefined {
  const token = env.ARI_AGENT_HOST_TOKEN?.trim();
  const baseUrl = env.ARI_AGENT_HOST_URL?.trim();
  if (!token || !baseUrl) return undefined;
  return new AgentHostClient({
    baseUrl,
    token,
    timeoutMs: positiveInteger(env.ARI_AGENT_HOST_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
  });
}

export function requireAgentHostClient(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentHostClient {
  const client = createAgentHostClient(env);
  if (!client) {
    throw new AgentHostClientError(
      "not_configured",
      "Agent Host is not configured for this Ari server.",
      503,
    );
  }
  return client;
}

export async function safeAgentHostStatus(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<
  | { configured: false; status: "disabled" }
  | { configured: true; status: "ready" | "degraded" | "unavailable"; health?: AgentHostSafeHealth; reason?: string }
> {
  let client: AgentHostClient | undefined;
  try {
    client = createAgentHostClient(env);
    if (!client) return { configured: false, status: "disabled" };
    const health = await client.rpc<AgentHostSafeHealth>("host.status");
    return {
      configured: true,
      status: health.status === "ok" ? "ready" : "degraded",
      health,
    };
  } catch (error) {
    return {
      configured: true,
      status: "unavailable",
      reason: safeAgentHostUnavailableReason(error),
    };
  }
}

export async function safeAgentHostTerminalStatus(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<
  | {
      protocolVersion: typeof TERMINAL_SESSION_PROTOCOL_VERSION;
      status: "ready";
    }
  | {
      protocolVersion: typeof TERMINAL_SESSION_PROTOCOL_VERSION;
      status: "disabled";
      reasonCode:
        | "agent_host_not_configured"
        | "agent_host_unavailable"
        | "runtime_not_activated"
        | "process_supervisor_unavailable";
    }
> {
  try {
    const client = createAgentHostClient(env);
    if (!client) {
      return {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        status: "disabled",
        reasonCode: "agent_host_not_configured",
      };
    }
    const status = await client.terminalStatus();
    if (status.status === "ready") {
      return {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        status: "ready",
      };
    }
    return {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode:
        status.reasonCode ?? "runtime_not_activated",
    };
  } catch {
    return {
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode: "agent_host_unavailable",
    };
  }
}

function safeAgentHostUnavailableReason(error: unknown): string {
  if (!(error instanceof AgentHostClientError)) {
    return "Agent Host status could not be checked.";
  }
  switch (error.code) {
    case "invalid_configuration":
      return "Agent Host configuration is invalid.";
    case "unavailable":
      return "Agent Host is unavailable on the configured loopback endpoint.";
    case "protocol_error":
      return "Agent Host protocol or schema is incompatible with this Ari server.";
    default:
      return "Agent Host status could not be checked.";
  }
}

function validateLoopbackUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new AgentHostClientError("invalid_configuration", "Agent Host URL is invalid.", undefined, { cause: error });
  }
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]", "::1"].includes(hostname) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new AgentHostClientError(
      "invalid_configuration",
      "Agent Host URL must be an uncredentialed loopback HTTP origin.",
    );
  }
  return url.origin;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function runtimeStageRequestBody(
  envelope: Buffer,
): Uint8Array<ArrayBuffer> {
  const backing = envelope.buffer;
  if (!(backing instanceof ArrayBuffer)) {
    throw new AgentHostClientError(
      "protocol_error",
      "The Runtime stage request buffer is not supported.",
      500,
    );
  }
  return new Uint8Array(
    backing,
    envelope.byteOffset,
    envelope.byteLength,
  );
}

function runtimeStageMetadataSnapshot(
  metadata: RuntimeStageMetadata,
): RuntimeStageMetadata {
  const parsed = parseClientInput(runtimeStageMetadataSchema, metadata);
  const snapshot = structuredClone(parsed);
  delete snapshot.start.runId;
  delete snapshot.start.taskId;
  delete snapshot.start.attemptId;
  delete snapshot.start.agentSessionId;
  if (parsed.start.runId !== undefined) {
    snapshot.start.runId = parsed.start.runId;
  }
  if (parsed.start.taskId !== undefined) {
    snapshot.start.taskId = parsed.start.taskId;
  }
  if (parsed.start.attemptId !== undefined) {
    snapshot.start.attemptId = parsed.start.attemptId;
  }
  if (parsed.start.agentSessionId !== undefined) {
    snapshot.start.agentSessionId = parsed.start.agentSessionId;
  }
  Object.freeze(snapshot.start);
  return Object.freeze(snapshot);
}

function assertRuntimeStageReceiptMatches(
  result: RuntimeStageResult,
  metadata: RuntimeStageMetadata,
): void {
  const receipt = result.receipt;
  if (
    receipt.sessionId !== metadata.start.sessionId ||
    receipt.responseId !== metadata.responseId ||
    receipt.generation !== metadata.generation ||
    receipt.agentDefinitionId !== metadata.agentDefinitionId ||
    receipt.agentDefinitionRevision !==
      metadata.agentDefinitionRevision ||
    receipt.workspaceBindingId !==
      metadata.start.workspaceBindingId ||
    receipt.workspaceBindingRevision !==
      metadata.workspaceBindingRevision ||
    receipt.metadataHash !== payloadHash(metadata) ||
    receipt.promptHash !== metadata.start.promptHash ||
    receipt.promptByteCount !== metadata.start.promptByteCount ||
    receipt.canonicalWorkspaceHash !== sha256(metadata.workspacePath) ||
    receipt.canonicalWorkspaceByteCount !==
      Buffer.byteLength(metadata.workspacePath, "utf8")
  ) {
    throw new AgentHostClientError(
      "protocol_error",
      "Agent Host Runtime stage receipt did not match the request.",
      502,
    );
  }
}

async function readInternalJsonResponse(
  response: Response,
  boundary: string,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw new AgentHostClientError(
      "protocol_error",
      `Agent Host returned a non-JSON ${boundary} response.`,
      response.status,
      { cause: error },
    );
  }
}

function assertTerminalStageReceiptMatches(
  result: TerminalStageResult,
  launch: SafeTerminalLaunchSpec,
  workspacePath: string,
): void {
  const receipt = result.receipt;
  if (
    receipt.terminalSessionId !== launch.terminalSessionId ||
    receipt.generation !== launch.generation ||
    receipt.workspaceBindingId !== launch.workspaceBindingId ||
    receipt.workspaceBindingRevision !==
      launch.workspaceBindingRevision ||
    receipt.canonicalWorkspaceHash !== sha256(workspacePath) ||
    receipt.canonicalWorkspaceByteCount !==
      Buffer.byteLength(workspacePath, "utf8")
  ) {
    throw new AgentHostClientError(
      "protocol_error",
      "Agent Host terminal stage receipt did not match the request.",
      502,
    );
  }
}

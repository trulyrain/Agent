import path from "node:path";
import { z } from "zod";

import { canonicalJson, sha256 } from "./canonical";
import {
  AgentHostDatabase,
  type RuntimeSessionRecord,
} from "./database";
import { AgentHostError } from "./errors";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_VERSION,
  outboxListParamsSchema,
  outboxListResultSchema,
  runtimeSessionCancelParamsSchema,
  runtimeSessionCancelResultSchema,
  runtimeSessionGetParamsSchema,
  runtimeSessionGetResultSchema,
  runtimeSessionOutputParamsSchema,
  runtimeSessionOutputResultSchema,
  runtimeSessionRecordSchema,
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
  type AgentHostSafeHealth,
  type RpcRequest,
  type RuntimeSessionRecordDto,
} from "./protocol";
import {
  agentPackageEvaluationParamsSchema,
  agentPackageGetParamsSchema,
  agentPackageGetResultSchema,
  agentPackageListParamsSchema,
  agentPackageListResultSchema,
  agentPackageMutationResultSchema,
  agentPackagePublishParamsSchema,
  agentPackageSetDefaultParamsSchema,
} from "./custom-agent/package-catalog-protocol";
import { AgentPackageCatalogJournal } from "./custom-agent/package-catalog-journal";
import {
  capabilityPublisherUpsertParamsSchema,
  capabilityRegistryGetParamsSchema,
  capabilityRegistryGetResultSchema,
  capabilityRegistryMutationResultSchema,
  capabilityToolUpsertParamsSchema,
} from "./custom-agent/capability-registry-protocol";
import { AgentCapabilityRegistryJournal } from "./custom-agent/capability-registry-journal";
import {
  managedToolRuntimeGetParamsSchema,
  managedToolRuntimeGetResultSchema,
  managedToolRuntimeMutationResultSchema,
  managedToolRuntimeProbeParamsSchema,
  managedToolRuntimeActivateParamsSchema,
  managedToolRuntimeUpsertParamsSchema,
} from "./tools/managed-tool-runtime-protocol";
import { ManagedToolRuntimeJournal } from "./tools/managed-tool-runtime-journal";
import {
  managedToolCredentialGetParamsSchema,
  managedToolCredentialGetResultSchema,
  managedToolCredentialMutationResultSchema,
  managedToolCredentialRecordParamsSchema,
} from "./tools/managed-tool-credential-protocol";
import { ManagedToolCredentialJournal } from "./tools/managed-tool-credential-journal";
import { ManagedToolEngine } from "./tools/managed-tool-engine";
import type { ManagedToolAdapterRegistry, ManagedToolCredentialResolver } from "./tools/managed-tool-adapter";
import {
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
} from "./tools/managed-tool-invocation-protocol";
import { ManagedToolInvocationJournal } from "./tools/managed-tool-invocation-journal";
import { ManagedToolArtifactStore } from "./tools/managed-tool-artifact-store";
import type { ManagedBrowserAdapter, ManagedBrowserCredentialResolver } from "./browser/managed-browser-adapter";
import { ManagedBrowserArtifactStore } from "./browser/managed-browser-artifact-store";
import { ManagedBrowserEngine } from "./browser/managed-browser-engine";
import { ManagedBrowserJournal } from "./browser/managed-browser-journal";
import {
  managedBrowserCaptureParamsSchema,
  managedBrowserCloseParamsSchema,
  managedBrowserCreateParamsSchema,
  managedBrowserGetParamsSchema,
  managedBrowserGetResultSchema,
  managedBrowserListParamsSchema,
  managedBrowserListResultSchema,
  managedBrowserMutationResultSchema,
  managedBrowserNavigateParamsSchema,
} from "./browser/managed-browser-protocol";
import {
  projectTemplateUpsertParamsSchema,
  teamTemplateUpsertParamsSchema,
  templateRegistryGetParamsSchema,
  templateRegistryGetResultSchema,
  templateRegistryMutationResultSchema,
} from "./custom-agent/template-registry-protocol";
import { CustomAgentTemplateRegistryJournal } from "./custom-agent/template-registry-journal";
import { RuntimeSessionRuntime } from "./runtime/session-runtime";
import type { RuntimeStageCoordinator } from "./runtime/stage-coordinator";
import type { RuntimeProcessSupervisor } from "./runtime/supervisor";
import {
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
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalStatusParamsSchema,
  terminalStatusResultSchema,
} from "./terminal/terminal-protocol";
import type { TerminalSessionRuntime } from "./terminal/terminal-runtime";
import type {
  TerminalRuntimeFence,
} from "./terminal/terminal-runtime";
import type { TerminalWorkspaceClaimRegistry } from "./terminal/terminal-workspace-claim";
import {
  artifactCaptureParamsSchema,
  repositoryRegisterParamsSchema,
  worktreeCreateParamsSchema,
  worktreeDiffParamsSchema,
  worktreeGetParamsSchema,
  worktreeMaterializeParamsSchema,
} from "./workspace/git-protocol";
import type { GitWorkspaceRuntime } from "./workspace/git-workspace-runtime";
import {
  orchestrationCommandParamsSchema,
  orchestrationSnapshotParamsSchema,
  orchestrationThreadHistoryParamsSchema,
} from "./orchestration/orchestration-host-protocol";
import { OrchestrationHostRuntime } from "./orchestration/orchestration-host-runtime";
import {
  forgeActionExecuteParamsSchema,
  forgeActionGetParamsSchema,
  forgeActionListParamsSchema,
} from "./forge/forge-host-protocol";
import type { ForgeHostRuntime } from "./forge/forge-host-runtime";
import { RemoteAuthRuntime } from "./remote/remote-auth-runtime";
import {
  AssistantScheduleJournal,
  scheduleReadModel,
} from "./schedules/assistant-schedule-journal";
import { AssistantScheduleScopeJournal } from "./schedules/assistant-schedule-scope-journal";
import {
  ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
  ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_TTL_MS,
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
} from "./schedules/assistant-schedule-scope-protocol";
import { AssistantScheduleWorkComposer } from "./schedules/assistant-schedule-work-composer";
import { AssistantScheduleRequestStore } from "./schedules/assistant-schedule-request-store";
import { AssistantNotificationJournal, notificationDeliveryJobType } from "./schedules/assistant-notification-journal";
import { assistantNotificationDeliveryAvailableAt } from "./schedules/assistant-notification-quiet-hours";
import {
  assistantNotificationDeliveryAckParamsSchema,
  assistantNotificationDeliveryAckResultSchema,
  assistantNotificationDeliveryClaimParamsSchema,
  assistantNotificationDeliveryClaimResultSchema,
  assistantNotificationDeliveryDeferParamsSchema,
  assistantNotificationDeliveryDeferResultSchema,
  assistantNotificationDeliveryJobSchema,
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
} from "./schedules/assistant-notification-protocol";
import {
  ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
  assistantScheduleCreateRpcParamsSchema,
  assistantScheduleDispatchJobSchema,
  assistantScheduleGetParamsSchema,
  assistantScheduleGetResultSchema,
  assistantScheduleHistoryParamsSchema,
  assistantScheduleHistoryResultSchema,
  assistantScheduleListParamsSchema,
  assistantScheduleListResultSchema,
  assistantScheduleMutationResultSchema,
  assistantSchedulePreviewParamsSchema,
  assistantSchedulePreviewResultSchema,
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
  assistantScheduleExecutionJobSchema,
  assistantScheduleExecutionRenewParamsSchema,
  assistantScheduleExecutionRenewResultSchema,
  type AssistantScheduleExecutionRequestParams,
} from "./schedules/assistant-schedule-protocol";
import { nextScheduleOccurrence } from "./schedules/assistant-schedule-recurrence";

const idSchema = z.string().trim().min(1).max(160);
const leaseAcquireSchema = z.object({ leaseName: idSchema, ttlMs: z.number().int().min(1_000).max(86_400_000) }).strict();
const leaseEpochSchema = z.object({ leaseName: idSchema, epoch: z.number().int().positive() }).strict();
const leaseRenewSchema = leaseEpochSchema.extend({ ttlMs: z.number().int().min(1_000).max(86_400_000) }).strict();
const transitionSchema = z
  .object({
    aggregateType: idSchema,
    aggregateId: idSchema,
    expectedVersion: z.number().int().nonnegative().optional(),
    nextState: idSchema,
    statePayload: z.unknown().optional(),
    eventType: idSchema,
    eventPayload: z.unknown().optional(),
  })
  .strict();
const outboxListSchema = z.object({ afterSequence: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(500).default(100) }).strict();
const outboxAckSchema = z.object({ sequence: z.number().int().positive() }).strict();
const migrationSourceSchema = z.object({ sourceText: z.string().min(2).max(50 * 1024 * 1024) }).strict();
const migrationRollbackSchema = z.object({ runId: idSchema }).strict();

export interface AgentHostServiceOptions {
  hostId: string;
  processId?: number;
  schedulerLeaseName?: string;
  schedulerLeaseTtlMs?: number;
  runtimeDirectory?: string;
  runtimeSupervisor?: RuntimeProcessSupervisor;
  runtimeStaging?: RuntimeStageCoordinator;
  terminalRuntime?: TerminalRuntimePort;
  terminalRuntimeFactory?: TerminalRuntimeFactory;
  gitWorkspaceRuntime?: GitWorkspaceRuntime;
  gitWorkspaceRuntimeFactory?: GitWorkspaceRuntimeFactory;
  forgeRuntime?: ForgeHostRuntime;
  managedToolCredentialResolver?: ManagedToolCredentialResolver;
  managedToolAdapters?: ManagedToolAdapterRegistry;
  managedToolArtifactDirectory?: string;
  managedBrowserAdapter?: ManagedBrowserAdapter;
  managedBrowserCredentialResolver?: ManagedBrowserCredentialResolver;
  managedBrowserArtifactDirectory?: string;
  assistantScheduleMisfireGraceMs?: number;
  assistantScheduleRequestDirectory?: string;
  now?: () => number;
}

export type TerminalRuntimePort = Pick<
  TerminalSessionRuntime,
  | "recover"
  | "available"
  | "stop"
  | "create"
  | "get"
  | "list"
  | "attach"
  | "detach"
  | "input"
  | "resize"
  | "signal"
  | "terminate"
>;

export interface TerminalRuntimeAssembly {
  runtime: TerminalRuntimePort;
  workspaceClaims: TerminalWorkspaceClaimRegistry;
}

export interface TerminalRuntimeFactoryContext {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  fence(): TerminalRuntimeFence | undefined;
}

export type TerminalRuntimeFactory = (
  context: TerminalRuntimeFactoryContext,
) => TerminalRuntimeAssembly;

export type GitWorkspaceRuntimeFactory = (
  context: TerminalRuntimeFactoryContext,
) => GitWorkspaceRuntime;

export class AgentHostService {
  readonly hostId: string;
  readonly startedAt: string;
  readonly runtime: RuntimeSessionRuntime;
  readonly terminal?: TerminalRuntimePort;
  readonly terminalWorkspaceClaims?: TerminalWorkspaceClaimRegistry;
  readonly gitWorkspaceRuntime?: GitWorkspaceRuntime;
  readonly forgeRuntime?: ForgeHostRuntime;
  readonly orchestration: OrchestrationHostRuntime;
  readonly remoteAuth: RemoteAuthRuntime;
  readonly agentPackages: AgentPackageCatalogJournal;
  readonly agentCapabilities: AgentCapabilityRegistryJournal;
  readonly managedToolRuntimes: ManagedToolRuntimeJournal;
  readonly managedToolCredentials: ManagedToolCredentialJournal;
  readonly managedTools: ManagedToolEngine;
  readonly managedToolInvocations: ManagedToolInvocationJournal;
  readonly managedBrowserJournal: ManagedBrowserJournal;
  readonly managedBrowser: ManagedBrowserEngine;
  readonly agentTemplates: CustomAgentTemplateRegistryJournal;
  readonly assistantSchedules: AssistantScheduleJournal;
  readonly assistantScheduleScopes: AssistantScheduleScopeJournal;
  readonly assistantScheduleWorkComposer: AssistantScheduleWorkComposer;
  readonly assistantNotifications: AssistantNotificationJournal;
  private readonly assistantScheduleRequests?: AssistantScheduleRequestStore;
  private readonly processId: number;
  private readonly leaseName: string;
  private readonly leaseTtlMs: number;
  private readonly now: () => number;
  private readonly assistantScheduleMisfireGraceMs: number;
  private readonly runtimeStaging?: RuntimeStageCoordinator;
  private heartbeat?: NodeJS.Timeout;
  private leaseEpoch?: number;
  private lostLeaseEpoch?: number;
  private tickPromise?: Promise<void>;
  private schedulerLifecycleTail: Promise<void> = Promise.resolve();
  private nextAssistantScheduleRequestSweepAtMs = 0;
  private stopping = false;

  constructor(
    readonly database: AgentHostDatabase,
    options: AgentHostServiceOptions,
  ) {
    this.hostId = options.hostId;
    this.processId = options.processId ?? process.pid;
    this.leaseName = options.schedulerLeaseName ?? "scheduler";
    this.leaseTtlMs = options.schedulerLeaseTtlMs ?? 15_000;
    this.now = options.now ?? Date.now;
    this.assistantScheduleMisfireGraceMs =
      options.assistantScheduleMisfireGraceMs ?? 5 * 60 * 1_000;
    if (
      !Number.isSafeInteger(this.assistantScheduleMisfireGraceMs) ||
      this.assistantScheduleMisfireGraceMs < 0 ||
      this.assistantScheduleMisfireGraceMs > 24 * 60 * 60 * 1_000
    ) {
      throw new AgentHostError(
        "invalid_configuration",
        "The assistant schedule misfire grace must be between zero and 24 hours.",
        500,
      );
    }
    this.runtimeStaging = options.runtimeStaging;
    this.startedAt = new Date(this.now()).toISOString();
    if (
      options.gitWorkspaceRuntime &&
      options.gitWorkspaceRuntimeFactory
    ) {
      throw new AgentHostError(
        "invalid_configuration",
        "The Git workspace runtime cannot be configured twice.",
        500,
      );
    }
    if (options.terminalRuntime && options.terminalRuntimeFactory) {
      throw new AgentHostError(
        "invalid_configuration",
        "The terminal runtime cannot be configured twice.",
        500,
      );
    }
    const terminalAssembly = options.terminalRuntimeFactory?.({
      hostId: this.hostId,
      hostCreationTime: this.startedAt,
      schedulerLeaseName: this.leaseName,
      fence: () =>
        this.leaseEpoch === undefined
          ? undefined
          : {
              hostId: this.hostId,
              hostCreationTime: this.startedAt,
              schedulerLeaseName: this.leaseName,
              schedulerEpoch: this.leaseEpoch,
            },
    });
    this.terminal =
      options.terminalRuntime ?? terminalAssembly?.runtime;
    this.terminalWorkspaceClaims =
      terminalAssembly?.workspaceClaims;
    this.gitWorkspaceRuntime =
      options.gitWorkspaceRuntime ??
      options.gitWorkspaceRuntimeFactory?.({
        hostId: this.hostId,
        hostCreationTime: this.startedAt,
        schedulerLeaseName: this.leaseName,
        fence: () =>
          this.leaseEpoch === undefined
            ? undefined
            : {
                hostId: this.hostId,
                hostCreationTime: this.startedAt,
                schedulerLeaseName: this.leaseName,
              schedulerEpoch: this.leaseEpoch,
            },
      });
    this.forgeRuntime = options.forgeRuntime;
    this.agentPackages = new AgentPackageCatalogJournal(database);
    this.agentCapabilities = new AgentCapabilityRegistryJournal(database);
    this.managedToolRuntimes = new ManagedToolRuntimeJournal(database);
    this.managedToolCredentials = new ManagedToolCredentialJournal(database);
    this.managedToolInvocations = new ManagedToolInvocationJournal(database);
    this.managedTools = new ManagedToolEngine({
      runtimes: this.managedToolRuntimes,
      credentials: this.managedToolCredentials,
      credentialResolver: options.managedToolCredentialResolver,
      adapters: options.managedToolAdapters,
      invocations: this.managedToolInvocations,
      capabilities: this.agentCapabilities,
      artifacts: options.managedToolArtifactDirectory ? new ManagedToolArtifactStore(options.managedToolArtifactDirectory) : undefined,
    });
    this.managedBrowserJournal = new ManagedBrowserJournal(database);
    this.managedBrowser = new ManagedBrowserEngine({
      journal: this.managedBrowserJournal,
      adapter: options.managedBrowserAdapter,
      credentialResolver: options.managedBrowserCredentialResolver,
      artifacts: options.managedBrowserArtifactDirectory ? new ManagedBrowserArtifactStore(options.managedBrowserArtifactDirectory) : undefined,
    });
    this.agentTemplates = new CustomAgentTemplateRegistryJournal(database);
    this.assistantSchedules = new AssistantScheduleJournal(database);
    this.assistantScheduleScopes = new AssistantScheduleScopeJournal(database);
    this.assistantScheduleWorkComposer = new AssistantScheduleWorkComposer(database);
    this.assistantNotifications = new AssistantNotificationJournal(database);
    if (options.assistantScheduleRequestDirectory) {
      const binding = database.assistantScheduleRequestNamespaceBinding();
      this.assistantScheduleRequests = new AssistantScheduleRequestStore(
        path.join(
          options.assistantScheduleRequestDirectory,
          "databases",
          binding.namespaceId,
        ),
        undefined,
        undefined,
        {
          ownerId: binding.namespaceId,
          legacyRoot: options.assistantScheduleRequestDirectory,
          migrationRoots: [{
            root: path.join(
              options.assistantScheduleRequestDirectory,
              "databases",
              binding.legacyPathNamespaceId,
            ),
            ownerId: binding.legacyPathNamespaceId,
          }],
        },
      );
    }
    this.runtime = new RuntimeSessionRuntime({
      database,
      hostId: this.hostId,
      hostCreationTime: this.startedAt,
      schedulerLeaseName: this.leaseName,
      runtimeDirectory: options.runtimeDirectory,
      supervisor: options.runtimeSupervisor,
      now: this.now,
      leaseEpoch: () => this.leaseEpoch,
    });
    this.orchestration = new OrchestrationHostRuntime(database);
    this.remoteAuth = new RemoteAuthRuntime(database, this.now);
  }

  async start(): Promise<void> {
    this.database.assertDatabaseLineageExecutionAllowed();
    this.stopping = false;
    this.lostLeaseEpoch = undefined;
    this.orchestration.recover(this.startedAt);
    this.managedTools.recover(this.startedAt);
    this.managedBrowser.recover(this.startedAt);
    await this.sweepAssistantScheduleRequests(true);
    this.database.registerHost(this.hostId, this.processId, this.startedAt);
    const lease = this.database.acquireLease(
      this.leaseName,
      this.hostId,
      this.leaseTtlMs,
      this.now(),
    );
    this.leaseEpoch = undefined;
    const startEpoch =
      lease.acquired ? lease.epoch : undefined;
    if (startEpoch !== undefined) {
      try {
        await this.runtime.reconcile(startEpoch);
        const readyNow = this.now();
        const ready = this.database.renewLease(
          this.leaseName,
          this.hostId,
          startEpoch,
          this.leaseTtlMs,
          readyNow,
        );
        if (!ready.acquired) {
          await this.runtime.suspend();
          throw new AgentHostError(
            "scheduler_unavailable",
            "The scheduler lease expired during startup recovery.",
            503,
          );
        }
        this.database.recoverExpiredJobs({
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: startEpoch,
          nowMs: readyNow,
        });
        this.leaseEpoch = startEpoch;
        this.dispatchDueSchedules(startEpoch, readyNow);
        await this.terminal?.recover();
      } catch (error) {
        this.database.releaseLease(
          this.leaseName,
          this.hostId,
          startEpoch,
        );
        this.leaseEpoch = undefined;
        throw error;
      }
    }
    this.heartbeat = setInterval(
      () => this.scheduleTick(),
      Math.max(100, Math.floor(this.leaseTtlMs / 3)),
    );
    this.heartbeat.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.tickPromise;
    await this.withSchedulerLifecycle(async () => {
      let shutdownComplete = false;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          if (this.leaseEpoch === undefined) {
            await this.acquireSchedulerLease(
              this.leaseTtlMs,
              this.now(),
            );
          } else {
            const epoch = this.leaseEpoch;
            const renewed = this.database.renewLease(
              this.leaseName,
              this.hostId,
              epoch,
              this.leaseTtlMs,
              this.now(),
            );
            if (!renewed.acquired) {
              await this.markSchedulerLeaseLost(epoch);
              await this.acquireSchedulerLease(
                this.leaseTtlMs,
                this.now(),
              );
            }
          }
          await this.managedBrowser.shutdown();
          await this.terminal?.stop();
          await this.runtime.shutdown();
          shutdownComplete = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!shutdownComplete) {
        this.stopping = false;
        throw new AgentHostError(
          "runtime_shutdown_incomplete",
          "The Agent Host retained runtime ownership after bounded shutdown retries.",
          503,
          { cause: lastError },
        );
      }
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      if (this.leaseEpoch !== undefined) {
        this.database.releaseLease(
          this.leaseName,
          this.hostId,
          this.leaseEpoch,
        );
      }
      this.leaseEpoch = undefined;
      this.lostLeaseEpoch = undefined;
    });
  }

  health(): AgentHostSafeHealth {
    const lease = this.database.currentLease(this.leaseName, this.now());
    const held = lease.acquired && lease.ownerId === this.hostId;
    const schedulerReady =
      held &&
      !this.stopping &&
      this.leaseEpoch !== undefined &&
      lease.epoch === this.leaseEpoch &&
      this.lostLeaseEpoch === undefined;
    const pendingCancellationRecovery =
      held && lease.epoch
        ? this.database.staleUnsafeRuntimeSessionCount(
            this.hostId,
            lease.epoch,
          )
        : 0;
    const runtimeRecoveryPending =
      this.runtime.ownershipRecoveryPending();
    return {
      status:
        schedulerReady &&
        pendingCancellationRecovery === 0 &&
        !runtimeRecoveryPending
          ? "ok"
          : "degraded",
      hostVersion: AGENT_HOST_VERSION,
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      schemaVersion: this.database.schemaVersion,
      hostId: this.hostId,
      pid: this.processId,
      startedAt: this.startedAt,
      database:
        schedulerReady &&
        pendingCancellationRecovery === 0 &&
        !runtimeRecoveryPending
          ? "ready"
          : "degraded",
      lease: {
        held,
        ...(held && lease.epoch ? { epoch: lease.epoch } : {}),
        ...(held && lease.expiresAt ? { expiresAt: lease.expiresAt } : {}),
      },
    };
  }

  async handle(request: RpcRequest): Promise<unknown> {
    switch (request.method) {
      case "host.status":
        return this.health();
      case "lease.acquire": {
        const input = leaseAcquireSchema.parse(request.params);
        return this.withSchedulerLifecycle(async () => {
          const now = this.now();
          if (input.leaseName === this.leaseName) {
            this.assertSchedulerRpcAvailable();
            const current = this.database.currentLease(
              this.leaseName,
              now,
            );
            if (
              current.acquired &&
              current.ownerId === this.hostId &&
              current.epoch === this.leaseEpoch
            ) {
              return publicLease(current, this.hostId);
            }
            if (this.leaseEpoch !== undefined) {
              await this.markSchedulerLeaseLost(
                this.leaseEpoch,
              );
            }
            const result = await this.acquireSchedulerLease(
              input.ttlMs,
              now,
            );
            return publicLease(result, this.hostId);
          }
          const result = this.database.acquireLease(
            input.leaseName,
            this.hostId,
            input.ttlMs,
            now,
          );
          return publicLease(result, this.hostId);
        });
      }
      case "lease.renew": {
        const input = leaseRenewSchema.parse(request.params);
        return this.withSchedulerLifecycle(async () => {
          if (input.leaseName === this.leaseName) {
            this.assertSchedulerRpcAvailable();
          }
          const result = this.database.renewLease(
            input.leaseName,
            this.hostId,
            input.epoch,
            input.ttlMs,
            this.now(),
          );
          if (
            input.leaseName === this.leaseName &&
            !result.acquired &&
            this.leaseEpoch === input.epoch
          ) {
            await this.markSchedulerLeaseLost(input.epoch);
          } else if (
            input.leaseName === this.leaseName &&
            result.acquired &&
            this.leaseEpoch === input.epoch
          ) {
            await this.runtime.reconcile(input.epoch);
          }
          return publicLease(result, this.hostId);
        });
      }
      case "lease.release": {
        const input = leaseEpochSchema.parse(request.params);
        return this.withSchedulerLifecycle(async () => {
          if (input.leaseName === this.leaseName) {
            this.assertSchedulerRpcAvailable();
          }
          if (
            input.leaseName === this.leaseName &&
            this.leaseEpoch === input.epoch
          ) {
            // Drain owned processes and durable terminal commits while the
            // execution fence is still valid. Releasing first would strand a
            // child whose terminal envelope can no longer be sealed.
            await this.runtime.suspend();
            await this.runtime.reconcile(
              input.epoch,
              [],
              false,
            );
          }
          const released = this.database.releaseLease(
            input.leaseName,
            this.hostId,
            input.epoch,
          );
          if (
            released &&
            input.leaseName === this.leaseName &&
            this.leaseEpoch === input.epoch
          ) {
            this.leaseEpoch = undefined;
          }
          return { released };
        });
      }
      case "state.transition": {
        const input = transitionSchema.parse(request.params);
        const idempotencyKey = requiredIdempotencyKey(request);
        return this.database.transitionState({
          ...input,
          idempotencyKey,
          commandPayload: input,
        });
      }
      case "outbox.list": {
        const input = outboxListSchema.parse(request.params);
        return outboxListResultSchema.parse(
          this.database.listOutbox(
            input.afterSequence,
            input.limit,
          ),
        );
      }
      case "outbox.ack": {
        const input = outboxAckSchema.parse(request.params);
        return { acknowledged: this.database.acknowledgeOutbox(input.sequence) };
      }
      case "runtime.outbox.listTerminal": {
        const input = outboxListParamsSchema.parse(request.params);
        return outboxListResultSchema.parse(
          this.database.listTerminalRuntimeOutbox(
            input.afterSequence,
            input.limit,
          ),
        );
      }
      case "runtime.terminal.claimDue": {
        const input = runtimeTerminalClaimDueParamsSchema.parse(
          request.params,
        );
        return runtimeTerminalClaimDueResultSchema.parse(
          this.database.claimRuntimeTerminalDeliveries({
            ...input,
            nowMs: this.now(),
          }),
        );
      }
      case "runtime.terminal.ack": {
        const input = runtimeTerminalAckParamsSchema.parse(
          request.params,
        );
        return runtimeTerminalAckResultSchema.parse(
          this.database.acknowledgeRuntimeTerminalDelivery({
            ...input,
            nowMs: this.now(),
          }),
        );
      }
      case "runtime.terminal.defer": {
        const input = runtimeTerminalDeferParamsSchema.parse(
          request.params,
        );
        return runtimeTerminalDeferResultSchema.parse(
          this.database.deferRuntimeTerminalDelivery({
            ...input,
            nowMs: this.now(),
          }),
        );
      }
      case "runtime.terminal.consumerStatus": {
        const input =
          runtimeTerminalConsumerStatusParamsSchema.parse(
            request.params,
          );
        return runtimeTerminalConsumerStatusResultSchema.parse(
          this.database.runtimeTerminalConsumerStatus({
            ...input,
            nowMs: this.now(),
          }),
        );
      }
      case "assistant.schedule.get": {
        const input = assistantScheduleGetParamsSchema.parse(request.params);
        return assistantScheduleGetResultSchema.parse({
          schedule: this.assistantSchedules.getReadModel(input.scheduleId),
        });
      }
      case "assistant.schedule.list": {
        const input = assistantScheduleListParamsSchema.parse(request.params);
        return assistantScheduleListResultSchema.parse(
          this.assistantSchedules.listReadPage(input),
        );
      }
      case "assistant.schedule.history": {
        const input = assistantScheduleHistoryParamsSchema.parse(
          request.params,
        );
        return assistantScheduleHistoryResultSchema.parse(
          this.assistantSchedules.historyPage(input),
        );
      }
      case "assistant.schedule.preview": {
        const input = assistantSchedulePreviewParamsSchema.parse(
          request.params,
        );
        const evaluatedAt = new Date(this.now()).toISOString();
        const nextRunAt = nextScheduleOccurrence(
          input.trigger,
          evaluatedAt,
        );
        return assistantSchedulePreviewResultSchema.parse({
          schemaVersion: 1,
          evaluatedAt,
          ...(nextRunAt ? { nextRunAt } : {}),
        });
      }
      case "assistant.schedule.replay": {
        const input = assistantScheduleReplayParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredMatchingIdempotencyKey(
          request,
          input.idempotencyKey,
        );
        const result = this.assistantSchedules.replayMutation({
          ...input,
          idempotencyKey,
        });
        return assistantScheduleReplayResultSchema.parse(
          result.found
            ? {
                found: true,
                schedule: scheduleReadModel(result.schedule),
                replayed: true,
              }
            : { found: false },
        );
      }
      case "assistant.schedule.scope.status": {
        const input = assistantScheduleScopeStatusParamsSchema.parse(
          request.params,
        );
        return assistantScheduleScopeStatusResultSchema.parse(
          this.assistantScheduleScopes.status(input),
        );
      }
      case "assistant.schedule.scope.pending": {
        const input = assistantScheduleScopePendingParamsSchema.parse(
          request.params,
        );
        return assistantScheduleScopePendingResultSchema.parse(
          this.assistantScheduleScopes.pending(input),
        );
      }
      case "assistant.schedule.scope.recovery.begin": {
        const input = assistantScheduleScopeRecoveryBeginParamsSchema.parse(
          request.params,
        );
        requiredMatchingIdempotencyKey(request, input.idempotencyKey);
        const lease = this.database.acquireStableLease(
          ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
          input.recoveryId,
          ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_TTL_MS,
          this.now(),
        );
        return assistantScheduleScopeRecoveryLeaseResultSchema.parse(
          lease.acquired
            ? {
                acquired: true,
                epoch: lease.epoch,
                expiresAt: lease.expiresAt,
              }
            : { acquired: false },
        );
      }
      case "assistant.schedule.scope.recovery.renew": {
        const input = assistantScheduleScopeRecoveryFenceParamsSchema.parse(
          request.params,
        );
        requiredMatchingIdempotencyKey(request, input.idempotencyKey);
        const lease = this.database.renewLease(
          ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
          input.recoveryId,
          input.epoch,
          ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_TTL_MS,
          this.now(),
        );
        return assistantScheduleScopeRecoveryLeaseResultSchema.parse(
          lease.acquired
            ? {
                acquired: true,
                epoch: lease.epoch,
                expiresAt: lease.expiresAt,
              }
            : { acquired: false },
        );
      }
      case "assistant.schedule.scope.recovery.end": {
        const input = assistantScheduleScopeRecoveryFenceParamsSchema.parse(
          request.params,
        );
        requiredMatchingIdempotencyKey(request, input.idempotencyKey);
        const released = this.database.releaseLease(
          ASSISTANT_SCHEDULE_SCOPE_RECOVERY_LEASE_NAME,
          input.recoveryId,
          input.epoch,
        );
        if (!released) {
          throw new AgentHostError(
            "assistant_schedule_scope_recovery_fence_lost",
            "The Schedule lifecycle recovery fence was lost.",
            503,
          );
        }
        return assistantScheduleScopeRecoveryLeaseResultSchema.parse({
          acquired: false,
        });
      }
      case "assistant.schedule.scope.prepare": {
        const input = assistantScheduleScopePrepareRpcParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredMatchingIdempotencyKey(
          request,
          input.idempotencyKey,
        );
        return assistantScheduleScopeMutationResultSchema.parse(
          this.assistantScheduleScopes.prepare({
            ...input,
            idempotencyKey,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.schedule.scope.commit": {
        const input = assistantScheduleScopeCommitRpcParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredMatchingIdempotencyKey(
          request,
          input.idempotencyKey,
        );
        return assistantScheduleScopeMutationResultSchema.parse(
          this.assistantScheduleScopes.commit({
            ...input,
            idempotencyKey,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.schedule.scope.abort": {
        const input = assistantScheduleScopeAbortRpcParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredMatchingIdempotencyKey(
          request,
          input.idempotencyKey,
        );
        return assistantScheduleScopeMutationResultSchema.parse(
          this.assistantScheduleScopes.abort({
            ...input,
            idempotencyKey,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.schedule.create": {
        const input = assistantScheduleCreateRpcParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredIdempotencyKey(request);
        const replay = this.assistantSchedules.replayMutation({
          action: "created",
          idempotencyKey,
          scheduleId: input.scheduleId,
          operationIntentHash: input.operationIntentHash,
        });
        if (replay.found) {
          return assistantScheduleMutationResultSchema.parse({
            schedule: scheduleReadModel(replay.schedule),
            replayed: true,
          });
        }
        if (!input.requestStageId) throw scheduleRequestStageRequired();
        const { requestStageId, ...mutation } = input;
        const result = await this.withVerifiedAssistantScheduleRequestStage(
          requestStageId,
          input.request,
          () => this.assistantSchedules.create({
            ...mutation,
            idempotencyKey,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
        return assistantScheduleMutationResultSchema.parse({
          schedule: scheduleReadModel(result.schedule),
          replayed: result.replayed,
        });
      }
      case "assistant.schedule.update": {
        const input = assistantScheduleUpdateRpcParamsSchema.parse(
          request.params,
        );
        const idempotencyKey = requiredIdempotencyKey(request);
        const replay = this.assistantSchedules.replayMutation({
          action: "updated",
          idempotencyKey,
          scheduleId: input.scheduleId,
          expectedVersion: input.expectedVersion,
          operationIntentHash: input.operationIntentHash,
        });
        if (replay.found) {
          return assistantScheduleMutationResultSchema.parse({
            schedule: scheduleReadModel(replay.schedule),
            replayed: true,
          });
        }
        const current = this.assistantSchedules.get(input.scheduleId);
        const { requestStageId, ...mutation } = input;
        const perform = () => this.assistantSchedules.update({
          ...mutation,
          idempotencyKey,
          timestamp: new Date(this.now()).toISOString(),
        });
        let result;
        if (input.request && current?.version === input.expectedVersion) {
          if (!requestStageId) throw scheduleRequestStageRequired();
          result = await this.withVerifiedAssistantScheduleRequestStage(
            requestStageId,
            input.request,
            perform,
          );
        } else {
          result = perform();
        }
        return assistantScheduleMutationResultSchema.parse({
          schedule: scheduleReadModel(result.schedule),
          replayed: result.replayed,
        });
      }
      case "assistant.schedule.activate":
      case "assistant.schedule.pause":
      case "assistant.schedule.archive": {
        const input = assistantScheduleTransitionRpcParamsSchema.parse(
          request.params,
        );
        const command = {
          ...input,
          idempotencyKey: requiredIdempotencyKey(request),
          timestamp: new Date(this.now()).toISOString(),
        };
        const result = request.method === "assistant.schedule.activate"
          ? this.assistantSchedules.activate(command)
          : request.method === "assistant.schedule.pause"
            ? this.assistantSchedules.pause(command)
            : this.assistantSchedules.archive(command);
        return assistantScheduleMutationResultSchema.parse({
          schedule: scheduleReadModel(result.schedule),
          replayed: result.replayed,
        });
      }
      case "assistant.schedule.restore": {
        const input = assistantScheduleRestoreRpcParamsSchema.parse(
          request.params,
        );
        const result = this.assistantSchedules.restore({
          ...input,
          idempotencyKey: requiredMatchingIdempotencyKey(
            request,
            input.idempotencyKey,
          ),
          timestamp: new Date(this.now()).toISOString(),
        });
        return assistantScheduleMutationResultSchema.parse({
          schedule: scheduleReadModel(result.schedule),
          replayed: result.replayed,
        });
      }
      case "assistant.schedule.execution.claim": {
        const input = assistantScheduleExecutionClaimParamsSchema.parse(
          request.params,
        );
        const fence = this.requiredSchedulerFence();
        const nowMs = this.now();
        const executions = this.database.claimJobsByType({
          jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: fence,
          limit: input.limit,
          jobLeaseMs: input.leaseMs,
          nowMs,
        }).map((job) => {
          const execution = assistantScheduleExecutionJobSchema.parse(
            job.payload,
          );
          validateScheduledExecutionProvenance(
            execution,
            job.jobId,
            this.database.getJob(execution.sourceJobId),
          );
          return {
            jobId: job.jobId,
            attemptCount: job.attemptCount,
            claimExpiresAt: job.leaseExpiresAt!,
            execution,
          };
        });
        return assistantScheduleExecutionClaimResultSchema.parse({
          consumerId: input.consumerId,
          executions,
        });
      }
      case "assistant.schedule.execution.renew": {
        const input = assistantScheduleExecutionRenewParamsSchema.parse(
          request.params,
        );
        const fence = this.requiredSchedulerFence();
        const renewed = this.database.renewClaimedJob({
          jobId: input.jobId,
          jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: fence,
          attemptCount: input.attemptCount,
          jobLeaseMs: input.leaseMs,
          nowMs: this.now(),
        });
        if (!renewed?.leaseExpiresAt) {
          throw new AgentHostError(
            "schedule_execution_claim_changed",
            "The scheduled execution claim is no longer current.",
            409,
          );
        }
        return assistantScheduleExecutionRenewResultSchema.parse({
          renewed: true,
          claimExpiresAt: renewed.leaseExpiresAt,
        });
      }
      case "assistant.schedule.execution.ack": {
        const input = assistantScheduleExecutionAckParamsSchema.parse(
          request.params,
        );
        const nowMs = this.now();
        const epoch = this.requiredSchedulerFence();
        const execution = this.requiredScheduledExecutionClaim(input, nowMs, epoch);
        const outcomeCode = scheduledNotificationOutcome(
          this.orchestration.snapshot(execution.runId),
          execution,
          input.jobId,
          this.database.getJob(execution.sourceJobId),
        );
        this.assistantNotifications.recordScheduledExecution({
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          schedulerEpoch: epoch,
          nowMs,
          executionJobId: input.jobId,
          executionAttemptCount: input.attemptCount,
          execution,
          outcomeCode,
        });
        return assistantScheduleExecutionAckResultSchema.parse({
          acknowledged: true,
        });
      }
      case "assistant.schedule.execution.defer": {
        const input = assistantScheduleExecutionDeferParamsSchema.parse(
          request.params,
        );
        const nowMs = this.now();
        const deferred = this.database.deferClaimedJob({
          jobId: input.jobId,
          jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: this.requiredSchedulerFence(),
          attemptCount: input.attemptCount,
          retryDelayMs: input.retryDelayMs,
          nowMs,
        });
        if (!deferred) {
          throw new AgentHostError(
            "schedule_execution_claim_changed",
            "The scheduled execution claim is no longer current.",
            409,
          );
        }
        return assistantScheduleExecutionDeferResultSchema.parse({
          deferred: true,
          nextAttemptAt: new Date(nowMs + input.retryDelayMs).toISOString(),
          failureCode: input.failureCode,
        });
      }
      case "assistant.notification.policy.get": {
        assistantNotificationPolicyGetParamsSchema.parse(request.params);
        return assistantNotificationPolicyGetResultSchema.parse({
          policy: this.assistantNotifications.getPolicy(),
        });
      }
      case "assistant.notification.recordApprovalRequired": {
        const input = assistantNotificationRecordApprovalParamsSchema.parse(
          request.params,
        );
        return assistantNotificationRecordApprovalResultSchema.parse(
          this.database.executeIdempotentHostCommand(
            "assistant.notification.recordApprovalRequired",
            requiredIdempotencyKey(request),
            input,
            () => {
              const snapshot = this.orchestration.snapshot(input.runId);
              const run = snapshot?.run as Record<string, unknown> | undefined;
              const planRevision = run?.current_plan_revision;
              if (
                !run ||
                run.state !== "awaiting-approval" ||
                run.project_id !== input.projectId ||
                run.thread_id !== input.threadId ||
                typeof planRevision !== "number" ||
                !Number.isSafeInteger(planRevision) ||
                planRevision <= 0
              ) {
                throw new AgentHostError(
                  "conflict",
                  "The Work run is not awaiting approval in the requested scope.",
                  409,
                );
              }
              return this.assistantNotifications.recordApprovalRequired({
                nowMs: this.now(),
                projectId: input.projectId,
                threadId: input.threadId,
                runId: input.runId,
                planRevision,
              });
            },
          ),
        );
      }
      case "assistant.notification.policy.update": {
        const input = assistantNotificationPolicyUpdateParamsSchema.parse(
          request.params,
        );
        return assistantNotificationPolicyUpdateResultSchema.parse(
          this.assistantNotifications.updatePolicy({
            ...input,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.notification.get": {
        const input = assistantNotificationGetParamsSchema.parse(request.params);
        return assistantNotificationGetResultSchema.parse({
          notification: this.assistantNotifications.get(input.notificationId),
        });
      }
      case "assistant.notification.list": {
        const input = assistantNotificationListParamsSchema.parse(request.params);
        return assistantNotificationListResultSchema.parse(
          this.assistantNotifications.listPage(input),
        );
      }
      case "assistant.notification.markRead": {
        const input = assistantNotificationTransitionParamsSchema.parse(
          request.params,
        );
        return assistantNotificationTransitionResultSchema.parse(
          this.assistantNotifications.markRead({
            ...input,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.notification.archive": {
        const input = assistantNotificationTransitionParamsSchema.parse(
          request.params,
        );
        return assistantNotificationTransitionResultSchema.parse(
          this.assistantNotifications.archive({
            ...input,
            timestamp: new Date(this.now()).toISOString(),
          }),
        );
      }
      case "assistant.notification.delivery.claim": {
        const input = assistantNotificationDeliveryClaimParamsSchema.parse(
          request.params,
        );
        const nowMs = this.now();
        const jobs = this.database.claimJobsByType({
          jobType: notificationDeliveryJobType(input.channel),
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: this.requiredSchedulerFence(),
          limit: input.limit,
          jobLeaseMs: input.leaseMs,
          nowMs,
        });
        const policy = this.assistantNotifications.getPolicy();
        const deliveries = [];
        for (const job of jobs) {
          const delivery = assistantNotificationDeliveryJobSchema.parse(job.payload);
          if (delivery.channel !== input.channel) {
            throw new AgentHostError(
              "notification_delivery_integrity_error",
              "A notification delivery job used the wrong channel.",
              500,
            );
          }
          this.assistantNotifications.validatePendingDelivery(
            job.jobId,
            delivery,
          );
          if (!policy.channels[input.channel]) {
            this.assistantNotifications.suppressDelivery({
              delivery,
              schedulerLeaseName: this.leaseName,
              ownerId: this.hostId,
              schedulerEpoch: this.requiredSchedulerFence(),
              deliveryJobId: job.jobId,
              deliveryAttemptCount: job.attemptCount,
              nowMs,
            });
            continue;
          }
          const policyAvailableAt = assistantNotificationDeliveryAvailableAt(
            policy,
            new Date(nowMs).toISOString(),
          );
          const retryDelayMs = Date.parse(policyAvailableAt) - nowMs;
          if (retryDelayMs > 0) {
            const deferred = this.database.deferClaimedJob({
              jobId: job.jobId,
              jobType: notificationDeliveryJobType(input.channel),
              schedulerLeaseName: this.leaseName,
              ownerId: this.hostId,
              epoch: this.requiredSchedulerFence(),
              attemptCount: job.attemptCount,
              retryDelayMs,
              nowMs,
            });
            if (!deferred) throw notificationClaimChanged();
            continue;
          }
          deliveries.push({
            jobId: job.jobId,
            attemptCount: job.attemptCount,
            claimExpiresAt: job.leaseExpiresAt!,
            delivery,
          });
        }
        return assistantNotificationDeliveryClaimResultSchema.parse({
          consumerId: input.consumerId,
          channel: input.channel,
          deliveries,
        });
      }
      case "assistant.notification.delivery.renew": {
        const input = assistantNotificationDeliveryRenewParamsSchema.parse(
          request.params,
        );
        const renewed = this.database.renewClaimedJob({
          jobId: input.jobId,
          jobType: notificationDeliveryJobType(input.channel),
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          epoch: this.requiredSchedulerFence(),
          attemptCount: input.attemptCount,
          jobLeaseMs: input.leaseMs,
          nowMs: this.now(),
        });
        if (!renewed?.leaseExpiresAt) throw notificationClaimChanged();
        return assistantNotificationDeliveryRenewResultSchema.parse({
          renewed: true,
          claimExpiresAt: renewed.leaseExpiresAt,
        });
      }
      case "assistant.notification.delivery.ack": {
        const input = assistantNotificationDeliveryAckParamsSchema.parse(
          request.params,
        );
        return assistantNotificationDeliveryAckResultSchema.parse({
          ...this.database.executeIdempotentHostCommand(
            "assistant.notification.delivery.ack",
            requiredIdempotencyKey(request),
            input,
            () => {
              const nowMs = this.now();
              const epoch = this.requiredSchedulerFence();
              const job = this.requiredNotificationDeliveryClaim(
                input,
                nowMs,
                epoch,
              );
              const delivery = assistantNotificationDeliveryJobSchema.parse(
                job.payload,
              );
              const result = this.assistantNotifications.recordDelivered({
                delivery,
                schedulerLeaseName: this.leaseName,
                ownerId: this.hostId,
                schedulerEpoch: epoch,
                deliveryJobId: input.jobId,
                deliveryAttemptCount: input.attemptCount,
                nowMs,
              });
              return {
                acknowledged: true as const,
                notification: result.notification,
              };
            },
          ),
        });
      }
      case "assistant.notification.delivery.defer": {
        const input = assistantNotificationDeliveryDeferParamsSchema.parse(
          request.params,
        );
        return assistantNotificationDeliveryDeferResultSchema.parse({
          ...this.database.executeIdempotentHostCommand(
            "assistant.notification.delivery.defer",
            requiredIdempotencyKey(request),
            input,
            () => {
              const nowMs = this.now();
              const deferred = this.database.deferClaimedJob({
                jobId: input.jobId,
                jobType: notificationDeliveryJobType(input.channel),
                schedulerLeaseName: this.leaseName,
                ownerId: this.hostId,
                epoch: this.requiredSchedulerFence(),
                attemptCount: input.attemptCount,
                retryDelayMs: input.retryDelayMs,
                nowMs,
              });
              if (!deferred) throw notificationClaimChanged();
              return {
                deferred: true as const,
                nextAttemptAt: new Date(nowMs + input.retryDelayMs)
                  .toISOString(),
                failureCode: input.failureCode,
              };
            },
          ),
        });
      }
      case "migration.dryRun": {
        const input = migrationSourceSchema.parse(request.params);
        return this.database.migrateJson(input.sourceText, "dry-run");
      }
      case "migration.commit": {
        const idempotencyKey = requiredIdempotencyKey(request);
        const input = migrationSourceSchema.parse(request.params);
        return this.database.migrateJson(input.sourceText, "commit", idempotencyKey);
      }
      case "migration.rollback": {
        const input = migrationRollbackSchema.parse(request.params);
        return { rolledBack: this.database.rollbackMigration(input.runId) };
      }
      case "runtime.session.start": {
        if (
          this.stopping ||
          this.leaseEpoch === undefined ||
          this.lostLeaseEpoch !== undefined
        ) {
          throw new AgentHostError(
            "runtime_unavailable",
            "The scheduler lease is not available for a new runtime session.",
            503,
          );
        }
        const input = runtimeSessionStartParamsSchema.parse(request.params);
        let workspaceProof:
          | {
              sessionId: string;
              generation: number;
              canonicalWorkspaceHash: string;
              canonicalWorkspaceByteCount: number;
            }
          | undefined;
        if (this.runtimeStaging) {
          const existing = this.database.getRuntimeSession(input.sessionId);
          try {
            const receipt =
              this.runtimeStaging.assertStartAuthorized(input);
            workspaceProof = {
              sessionId: receipt.sessionId,
              generation: receipt.generation,
              canonicalWorkspaceHash:
                receipt.canonicalWorkspaceHash,
              canonicalWorkspaceByteCount:
                receipt.canonicalWorkspaceByteCount,
            };
          } catch (error) {
            if (
              !existing ||
              !(error instanceof AgentHostError) ||
              error.code !== "runtime_stage_unavailable"
            ) {
              throw error;
            }
            // Host restart clears memory-only staging. An existing durable
            // session may still replay; createRuntimeSession revalidates its
            // exact idempotency key and payload hash below.
          }
        }
        const result = await this.runtime.start(
          input,
          requiredIdempotencyKey(request),
          workspaceProof,
        );
        return runtimeSessionStartResultSchema.parse({
          session: publicRuntimeSession(result.session),
          replayed: result.replayed,
        });
      }
      case "runtime.session.get": {
        const input = runtimeSessionGetParamsSchema.parse(request.params);
        return runtimeSessionGetResultSchema.parse({
          session: publicRuntimeSession(this.runtime.get(input.sessionId)),
        });
      }
      case "runtime.session.output": {
        const input = runtimeSessionOutputParamsSchema.parse(request.params);
        return runtimeSessionOutputResultSchema.parse(
          await this.runtime.output(input),
        );
      }
      case "runtime.session.cancel": {
        const input = runtimeSessionCancelParamsSchema.parse(request.params);
        const result = await this.runtime.cancel({
          ...input,
          idempotencyKey: requiredIdempotencyKey(request),
        });
        return runtimeSessionCancelResultSchema.parse({
          session: publicRuntimeSession(result.session),
          cancellationRequested: result.cancellationRequested,
        });
      }
      case "terminal.status": {
        terminalStatusParamsSchema.parse(request.params);
        return terminalStatusResultSchema.parse(
          this.terminal?.available()
            ? {
                protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
                status: "ready",
              }
            : {
                protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
                status: "disabled",
                reasonCode: this.terminal
                  ? "process_supervisor_unavailable"
                  : "runtime_not_activated",
              },
        );
      }
      case "terminal.session.create": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionCreateParamsSchema.parse(
          request.params,
        );
        return terminalSessionCreateResultSchema.parse(
          await terminal.create(input),
        );
      }
      case "terminal.session.get": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionGetParamsSchema.parse(request.params);
        return terminalSessionGetResultSchema.parse({
          session: terminal.get(input.terminalSessionId),
        });
      }
      case "terminal.session.list": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionListParamsSchema.parse(request.params);
        return terminalSessionListResultSchema.parse({
          sessions: terminal.list(input.projectId, input.limit),
        });
      }
      case "terminal.session.attach": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionAttachParamsSchema.parse(
          request.params,
        );
        return terminalSessionAttachResultSchema.parse(
          await terminal.attach(input),
        );
      }
      case "terminal.session.detach": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionDetachParamsSchema.parse(
          request.params,
        );
        return terminalSessionDetachResultSchema.parse(
          terminal.detach(input),
        );
      }
      case "terminal.session.input": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionTransientInputParamsSchema.parse(
          request.params,
        );
        return terminalSessionInputResultSchema.parse(
          await terminal.input(input),
        );
      }
      case "terminal.session.resize": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionResizeParamsSchema.parse(
          request.params,
        );
        return terminalSessionResizeResultSchema.parse(
          await terminal.resize(input),
        );
      }
      case "terminal.session.signal": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionSignalParamsSchema.parse(
          request.params,
        );
        return terminalSessionSignalResultSchema.parse(
          await terminal.signal(input),
        );
      }
      case "terminal.session.terminate": {
        const terminal = this.requiredTerminalRuntime();
        const input = terminalSessionTerminateParamsSchema.parse(
          request.params,
        );
        return terminalSessionTerminateResultSchema.parse(
          await terminal.terminate(input),
        );
      }
      case "git.repository.register": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = repositoryRegisterParamsSchema.parse(request.params);
        return runtime.registerRepository(input);
      }
      case "git.worktree.create": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = worktreeCreateParamsSchema.parse(request.params);
        return runtime.createWorktree(input);
      }
      case "git.worktree.get": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = worktreeGetParamsSchema.parse(request.params);
        return runtime.getWorktree(input);
      }
      case "git.worktree.diff": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = worktreeDiffParamsSchema.parse(request.params);
        return runtime.diffWorktree(input);
      }
      case "git.worktree.materialize": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = worktreeMaterializeParamsSchema.parse(
          request.params,
        );
        return runtime.materializeWorktree(input);
      }
      case "git.artifact.capture": {
        const runtime = this.requiredGitWorkspaceRuntime();
        const input = artifactCaptureParamsSchema.parse(request.params);
        return runtime.captureArtifact(input);
      }
      case "forge.action.execute": {
        const runtime = this.requiredForgeRuntime();
        const input = forgeActionExecuteParamsSchema.parse(
          request.params,
        );
        return runtime.execute(input);
      }
      case "forge.action.get": {
        const runtime = this.requiredForgeRuntime();
        const input = forgeActionGetParamsSchema.parse(request.params);
        return runtime.get(input);
      }
      case "forge.action.list": {
        const runtime = this.requiredForgeRuntime();
        const input = forgeActionListParamsSchema.parse(request.params);
        return runtime.list(input);
      }
      case "orchestration.command": {
        const input = orchestrationCommandParamsSchema.parse(
          request.params,
        );
        return this.orchestration.command(
          input.command,
          requiredIdempotencyKey(request),
        );
      }
      case "orchestration.snapshot": {
        const input = orchestrationSnapshotParamsSchema.parse(
          request.params,
        );
        return this.orchestration.snapshot(input.runId);
      }
      case "orchestration.threadHistory": {
        const input = orchestrationThreadHistoryParamsSchema.parse(
          request.params,
        );
        return this.orchestration.threadHistory(input.threadId);
      }
      case "agent.package.publish": {
        const input = agentPackagePublishParamsSchema.parse(request.params);
        return agentPackageMutationResultSchema.parse(
          this.agentPackages.publish(input),
        );
      }
      case "agent.package.recordEvaluation": {
        const input = agentPackageEvaluationParamsSchema.parse(request.params);
        return agentPackageMutationResultSchema.parse(
          this.agentPackages.recordEvaluation(input),
        );
      }
      case "agent.package.setDefault": {
        const input = agentPackageSetDefaultParamsSchema.parse(request.params);
        return agentPackageMutationResultSchema.parse(
          this.agentPackages.setDefault(input),
        );
      }
      case "agent.package.get": {
        const input = agentPackageGetParamsSchema.parse(request.params);
        return agentPackageGetResultSchema.parse({
          catalog: this.agentPackages.get(input.packageId),
        });
      }
      case "agent.package.list": {
        agentPackageListParamsSchema.parse(request.params);
        return agentPackageListResultSchema.parse({
          catalogs: this.agentPackages.list(),
        });
      }
      case "agent.capability.get": {
        capabilityRegistryGetParamsSchema.parse(request.params);
        return capabilityRegistryGetResultSchema.parse({
          registry: this.agentCapabilities.get(),
        });
      }
      case "agent.capability.upsertPublisher": {
        const input = capabilityPublisherUpsertParamsSchema.parse(request.params);
        return capabilityRegistryMutationResultSchema.parse(
          this.agentCapabilities.upsertPublisher(input),
        );
      }
      case "agent.capability.upsertTool": {
        const input = capabilityToolUpsertParamsSchema.parse(request.params);
        return capabilityRegistryMutationResultSchema.parse(
          this.agentCapabilities.upsertTool(input),
        );
      }
      case "tool.runtime.get": {
        managedToolRuntimeGetParamsSchema.parse(request.params);
        return managedToolRuntimeGetResultSchema.parse({ registry: this.managedToolRuntimes.get() });
      }
      case "tool.runtime.configure": {
        const input = managedToolRuntimeUpsertParamsSchema.parse(request.params);
        return managedToolRuntimeMutationResultSchema.parse(
          this.managedToolRuntimes.upsert(input, this.agentCapabilities.get()),
        );
      }
      case "tool.runtime.probe": {
        const input = managedToolRuntimeProbeParamsSchema.parse(request.params);
        return managedToolRuntimeMutationResultSchema.parse(await this.managedTools.probe(input));
      }
      case "tool.runtime.activate": {
        const input = managedToolRuntimeActivateParamsSchema.parse(request.params);
        return managedToolRuntimeMutationResultSchema.parse(this.managedTools.activate(input));
      }
      case "tool.credential.get": {
        managedToolCredentialGetParamsSchema.parse(request.params);
        return managedToolCredentialGetResultSchema.parse({ registry: this.managedToolCredentials.get() });
      }
      case "tool.credential.record": {
        const input = managedToolCredentialRecordParamsSchema.parse(request.params);
        return managedToolCredentialMutationResultSchema.parse(
          this.managedToolCredentials.record(input, this.managedToolRuntimes.get()),
        );
      }
      case "tool.invocation.prepare": {
        const input = managedToolInvocationPrepareParamsSchema.parse(request.params);
        return managedToolInvocationMutationResultSchema.parse(this.managedTools.prepare(input));
      }
      case "tool.invocation.approve": {
        const input = managedToolInvocationApproveParamsSchema.parse(request.params);
        return managedToolInvocationMutationResultSchema.parse(this.managedTools.approve(input));
      }
      case "tool.invocation.execute": {
        const input = managedToolInvocationExecuteParamsSchema.parse(request.params);
        return managedToolInvocationMutationResultSchema.parse(await this.managedTools.execute(input));
      }
      case "tool.invocation.cancel": {
        const input = managedToolInvocationCancelParamsSchema.parse(request.params);
        return managedToolInvocationMutationResultSchema.parse(this.managedTools.cancel(input));
      }
      case "tool.invocation.get": {
        const input = managedToolInvocationGetParamsSchema.parse(request.params);
        return managedToolInvocationGetResultSchema.parse({ invocation: this.managedToolInvocations.get(input.invocationId) });
      }
      case "tool.invocation.list": {
        const input = managedToolInvocationListParamsSchema.parse(request.params);
        return managedToolInvocationListResultSchema.parse({ invocations: this.managedToolInvocations.list(input.runId) });
      }
      case "tool.invocation.result": {
        const input = managedToolInvocationResultParamsSchema.parse(request.params);
        return managedToolInvocationResultSchema.parse(await this.managedTools.result(input.invocationId, input.expectedResultHashSha256));
      }
      case "browser.session.create": {
        const input = managedBrowserCreateParamsSchema.parse(request.params);
        return managedBrowserMutationResultSchema.parse(await this.managedBrowser.create(input));
      }
      case "browser.session.navigate": {
        const input = managedBrowserNavigateParamsSchema.parse(request.params);
        return managedBrowserMutationResultSchema.parse(await this.managedBrowser.navigate(input));
      }
      case "browser.session.capture": {
        const input = managedBrowserCaptureParamsSchema.parse(request.params);
        return managedBrowserMutationResultSchema.parse(await this.managedBrowser.capture(input));
      }
      case "browser.session.close": {
        const input = managedBrowserCloseParamsSchema.parse(request.params);
        return managedBrowserMutationResultSchema.parse(await this.managedBrowser.close(input));
      }
      case "browser.session.get": {
        const input = managedBrowserGetParamsSchema.parse(request.params);
        return managedBrowserGetResultSchema.parse({ session: this.managedBrowserJournal.get(input.sessionId) });
      }
      case "browser.session.list": {
        const input = managedBrowserListParamsSchema.parse(request.params);
        return managedBrowserListResultSchema.parse({ sessions: this.managedBrowserJournal.list(input.runId) });
      }
      case "agent.template.get": {
        templateRegistryGetParamsSchema.parse(request.params);
        return templateRegistryGetResultSchema.parse({ registry: this.agentTemplates.get() });
      }
      case "agent.template.upsertTeam": {
        const input = teamTemplateUpsertParamsSchema.parse(request.params);
        return templateRegistryMutationResultSchema.parse(this.agentTemplates.upsertTeam(input));
      }
      case "agent.template.upsertProject": {
        const input = projectTemplateUpsertParamsSchema.parse(request.params);
        return templateRegistryMutationResultSchema.parse(this.agentTemplates.upsertProject(input));
      }
      case "remote.device.list": {
        remoteDeviceListParamsSchema.parse(request.params);
        return remoteDeviceListResultSchema.parse({
          devices: this.database
            .remoteAccessJournalV9()
            .listDeviceInventory(),
        });
      }
      case "remote.session.list": {
        const input = remoteSessionListParamsSchema.parse(request.params);
        return remoteSessionListResultSchema.parse({
          sessions: this.database
            .remoteAccessJournalV9()
            .listSessions(input.deviceId),
        });
      }
      case "remote.device.revoke": {
        const input = remoteDeviceRevokeParamsSchema.parse(request.params);
        const idempotencyKey = requiredIdempotencyKey(request);
        return remoteDeviceRevokeResultSchema.parse(
          this.database.executeIdempotentHostCommand(
            "remote.device.revoke",
            idempotencyKey,
            input,
            () => ({
              device: this.database.remoteAccessJournalV9().revokeDevice({
                deviceId: input.deviceId,
                expectedVersion: input.expectedVersion,
                timestamp: input.timestamp,
                auditEventId: input.auditEventId,
                correlationHash: input.correlationHash,
              }),
            }),
          ),
        );
      }
      case "remote.pairing.begin": {
        const input = remotePairingBeginParamsSchema.parse(request.params);
        return remotePairingBeginResultSchema.parse(
          this.remoteAuth.beginPairing(input),
        );
      }
      case "remote.pairing.complete": {
        const input = remotePairingCompleteParamsSchema.parse(
          request.params,
        );
        return remotePairingCompleteResultSchema.parse(
          this.remoteAuth.completePairing(input),
        );
      }
      case "remote.authentication.begin": {
        const input = remoteAuthenticationBeginParamsSchema.parse(
          request.params,
        );
        return remoteAuthenticationBeginResultSchema.parse(
          this.remoteAuth.beginAuthentication(input),
        );
      }
      case "remote.authentication.complete": {
        const input = remoteAuthenticationCompleteParamsSchema.parse(
          request.params,
        );
        return remoteAuthenticationCompleteResultSchema.parse(
          this.remoteAuth.completeAuthentication(input),
        );
      }
      case "remote.session.inspect": {
        const input = remoteSessionInspectParamsSchema.parse(request.params);
        return remoteSessionInspectResultSchema.parse(
          this.remoteAuth.inspectSession(input),
        );
      }
      case "remote.session.rotate": {
        const input = remoteSessionRotateParamsSchema.parse(request.params);
        return remoteSessionRotateResultSchema.parse(
          this.remoteAuth.rotateSession(input),
        );
      }
      case "remote.operation.authorize": {
        const input = remoteOperationAuthorizeParamsSchema.parse(
          request.params,
        );
        return remoteOperationAuthorizeResultSchema.parse(
          this.remoteAuth.authorizeOperation(input),
        );
      }
    }
  }

  async readScheduledExecutionRequest(
    input: AssistantScheduleExecutionRequestParams,
  ): Promise<Buffer> {
    const requestStore = this.assistantScheduleRequests;
    if (!requestStore) {
      throw new AgentHostError(
        "schedule_request_store_unavailable",
        "The scheduled request store is not configured.",
        503,
      );
    }
    const epoch = this.requiredSchedulerFence();
    const nowMs = this.now();
    const execution = this.requiredScheduledExecutionClaim(input, nowMs, epoch);
    validateScheduledExecutionProvenance(
      execution,
      input.jobId,
      this.database.getJob(execution.sourceJobId),
    );
    return requestStore.get(
      execution.request.blobRef,
      execution.request.sha256,
      execution.request.byteCount,
    );
  }

  async stageAssistantScheduleRequest(bytes: Uint8Array) {
    const requestStore = this.requiredAssistantScheduleRequestStore();
    try {
      const staged = await requestStore.stage(bytes, this.now());
      await this.sweepAssistantScheduleRequests(true);
      return staged;
    } catch (error) {
      throw new AgentHostError(
        "schedule_request_stage_failed",
        "The assistant schedule request could not be stored safely.",
        409,
        { cause: error },
      );
    }
  }

  private async withVerifiedAssistantScheduleRequestStage<T>(
    stageId: string,
    request: { blobRef: string; sha256: string; byteCount: number },
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const requestStore = this.requiredAssistantScheduleRequestStore();
    try {
      return await requestStore.withVerifiedStageLease(
        stageId,
        request,
        this.now(),
        operation,
      );
    } catch (error) {
      if (error instanceof AgentHostError) throw error;
      throw new AgentHostError(
        "schedule_request_stage_invalid",
        "The assistant schedule request stage is missing, expired, or invalid.",
        409,
        { cause: error },
      );
    }
  }

  private async sweepAssistantScheduleRequests(force = false): Promise<void> {
    if (!this.assistantScheduleRequests) return;
    const nowMs = this.now();
    if (!force && nowMs < this.nextAssistantScheduleRequestSweepAtMs) return;
    this.nextAssistantScheduleRequestSweepAtMs = Math.min(
      Number.MAX_SAFE_INTEGER,
      nowMs + 15 * 60 * 1_000,
    );
    try {
      await this.assistantScheduleRequests.sweep(
        nowMs,
        () => this.database.assistantScheduleRequestBlobReferences(),
      );
    } catch (error) {
      if (error instanceof AgentHostError) throw error;
      throw new AgentHostError(
        "schedule_request_gc_failed",
        "The assistant schedule request retention boundary failed closed.",
        503,
        { cause: error },
      );
    }
  }

  private requiredAssistantScheduleRequestStore() {
    if (!this.assistantScheduleRequests) {
      throw new AgentHostError(
        "schedule_request_store_unavailable",
        "The scheduled request store is not configured.",
        503,
      );
    }
    return this.assistantScheduleRequests;
  }

  private requiredScheduledExecutionClaim(
    input: { jobId: string; attemptCount: number },
    nowMs: number,
    epoch: number,
  ) {
    const job = this.database.getJob(input.jobId);
    if (
      !job ||
      job.jobType !== ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE ||
      job.state !== "running" ||
      job.leaseOwnerId !== this.hostId ||
      job.leaseEpoch !== epoch ||
      job.attemptCount !== input.attemptCount ||
      !job.leaseExpiresAt ||
      Date.parse(job.leaseExpiresAt) <= nowMs
    ) {
      throw new AgentHostError(
        "schedule_execution_claim_changed",
        "The scheduled execution claim is no longer current.",
        409,
      );
    }
    return assistantScheduleExecutionJobSchema.parse(job.payload);
  }

  private requiredNotificationDeliveryClaim(
    input: { jobId: string; attemptCount: number; channel: "browser" | "desktop" },
    nowMs: number,
    epoch: number,
  ) {
    const job = this.database.getJob(input.jobId);
    if (
      !job ||
      job.jobType !== notificationDeliveryJobType(input.channel) ||
      job.state !== "running" ||
      job.leaseOwnerId !== this.hostId ||
      job.leaseEpoch !== epoch ||
      job.attemptCount !== input.attemptCount ||
      !job.leaseExpiresAt ||
      Date.parse(job.leaseExpiresAt) <= nowMs
    ) {
      throw notificationClaimChanged();
    }
    return job;
  }

  private requiredTerminalRuntime(): TerminalRuntimePort {
    if (!this.terminal) {
      throw new AgentHostError(
        "terminal_unavailable",
        "The Host-owned terminal runtime is not activated.",
        503,
      );
    }
    return this.terminal;
  }

  private requiredGitWorkspaceRuntime(): GitWorkspaceRuntime {
    if (!this.gitWorkspaceRuntime) {
      throw new AgentHostError(
        "git_runtime_unavailable",
        "The Host-owned Git workspace runtime is not activated.",
        503,
      );
    }
    return this.gitWorkspaceRuntime;
  }

  private requiredForgeRuntime(): ForgeHostRuntime {
    if (!this.forgeRuntime) {
      throw new AgentHostError(
        "forge_runtime_unavailable",
        "The Host-owned Forge runtime is not activated.",
        503,
      );
    }
    return this.forgeRuntime;
  }

  private async markSchedulerLeaseLost(
    epoch: number,
  ): Promise<void> {
    if (
      this.lostLeaseEpoch !== undefined &&
      this.lostLeaseEpoch !== epoch
    ) {
      throw new AgentHostError(
        "runtime_process_recovery_required",
        "Multiple unresolved scheduler fences require manual recovery.",
        503,
      );
    }
    this.lostLeaseEpoch = epoch;
    this.leaseEpoch = undefined;
    await this.runtime.quiesceLostLease(epoch);
  }

  private async acquireSchedulerLease(
    ttlMs: number,
    _requestedAt: number,
  ): Promise<ReturnType<AgentHostDatabase["acquireLease"]>> {
    let receipts = [] as Awaited<
      ReturnType<RuntimeSessionRuntime["quiesceLostLease"]>
    >["receipts"];
    const lostEpoch = this.lostLeaseEpoch;
    if (lostEpoch !== undefined) {
      const quiesced =
        await this.runtime.quiesceLostLease(lostEpoch);
      if (!quiesced.complete) {
        throw new AgentHostError(
          "runtime_process_recovery_required",
          "The prior scheduler fence still owns a runtime process tree.",
          503,
        );
      }
      receipts = quiesced.receipts;
    }

    const acquireNow = this.now();
    const acquired = this.database.acquireLease(
      this.leaseName,
      this.hostId,
      ttlMs,
      acquireNow,
    );
    if (!acquired.acquired || acquired.epoch === undefined) {
      return acquired;
    }
    try {
      await this.runtime.reconcile(acquired.epoch, receipts);
      const readyNow = this.now();
      const ready = this.database.renewLease(
        this.leaseName,
        this.hostId,
        acquired.epoch,
        ttlMs,
        readyNow,
      );
      if (!ready.acquired) {
        await this.runtime.suspend();
        throw new AgentHostError(
          "scheduler_unavailable",
          "The scheduler lease expired during runtime recovery.",
          503,
        );
      }
      this.database.recoverExpiredJobs({
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        epoch: acquired.epoch,
        nowMs: readyNow,
      });
      this.leaseEpoch = acquired.epoch;
      this.lostLeaseEpoch = undefined;
      return ready;
    } catch (error) {
      this.database.releaseLease(
        this.leaseName,
        this.hostId,
        acquired.epoch,
      );
      this.leaseEpoch = undefined;
      throw error;
    }
  }

  private scheduleTick(): void {
    if (this.stopping || this.tickPromise) return;
    this.tickPromise = this.tick().then(
      () => {
        this.tickPromise = undefined;
      },
      () => {
        this.tickPromise = undefined;
      },
    );
  }

  private async tick(): Promise<void> {
    return this.withSchedulerLifecycle(() => this.tickLocked());
  }

  private async tickLocked(): Promise<void> {
    if (this.stopping) return;
    const now = this.now();
    this.database.heartbeatHost(this.hostId, new Date(now).toISOString());
    if (this.leaseEpoch === undefined) {
      const acquired = await this.acquireSchedulerLease(
        this.leaseTtlMs,
        now,
      );
      if (acquired.acquired && acquired.epoch !== undefined) {
        if (this.stopping) {
          this.database.releaseLease(
            this.leaseName,
            this.hostId,
            acquired.epoch,
          );
          this.leaseEpoch = undefined;
          return;
        }
      }
      return;
    }
    const currentEpoch = this.leaseEpoch;
    const renewed = this.database.renewLease(
      this.leaseName,
      this.hostId,
      currentEpoch,
      this.leaseTtlMs,
      now,
    );
    if (!renewed.acquired) {
      await this.markSchedulerLeaseLost(currentEpoch);
      return;
    }
    await this.runtime.reconcile(currentEpoch);
    this.database.recoverExpiredJobs({
      schedulerLeaseName: this.leaseName,
      ownerId: this.hostId,
      epoch: currentEpoch,
      nowMs: now,
    });
    this.dispatchDueSchedules(currentEpoch, now);
    await this.sweepAssistantScheduleRequests();
  }

  private dispatchDueSchedules(epoch: number, nowMs: number): void {
    this.assistantSchedules.dispatchDue({
      schedulerLeaseName: this.leaseName,
      ownerId: this.hostId,
      schedulerEpoch: epoch,
      now: new Date(nowMs).toISOString(),
      misfireGraceMs: this.assistantScheduleMisfireGraceMs,
    });
    this.assistantScheduleWorkComposer.composeDue({
      schedulerLeaseName: this.leaseName,
      ownerId: this.hostId,
      schedulerEpoch: epoch,
      nowMs,
    });
  }

  private async withSchedulerLifecycle<T>(
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.schedulerLifecycleTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.schedulerLifecycleTail = tail;
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.schedulerLifecycleTail === tail) {
        this.schedulerLifecycleTail = Promise.resolve();
      }
    }
  }

  private assertSchedulerRpcAvailable(): void {
    if (this.stopping) {
      throw new AgentHostError(
        "host_stopping",
        "The Agent Host is draining and cannot change the scheduler lease.",
        503,
      );
    }
  }

  private requiredSchedulerFence(): number {
    this.assertSchedulerRpcAvailable();
    if (
      this.leaseEpoch === undefined ||
      this.lostLeaseEpoch !== undefined
    ) {
      throw new AgentHostError(
        "scheduler_unavailable",
        "The scheduler lease is unavailable for scheduled execution.",
        503,
      );
    }
    return this.leaseEpoch;
  }
}

function publicRuntimeSession(
  session: RuntimeSessionRecord,
): RuntimeSessionRecordDto {
  const candidate: Record<string, unknown> = { ...session };
  delete candidate.ownerId;
  delete candidate.schedulerEpoch;
  return runtimeSessionRecordSchema.parse(candidate);
}

function requiredIdempotencyKey(request: RpcRequest): string {
  if (!request.idempotencyKey) {
    throw new AgentHostError(
      "idempotency_key_required",
      "This mutation requires an idempotency key.",
      400,
    );
  }
  return request.idempotencyKey;
}

function requiredMatchingIdempotencyKey(
  request: RpcRequest,
  paramsIdempotencyKey: string,
): string {
  const idempotencyKey = requiredIdempotencyKey(request);
  if (paramsIdempotencyKey !== idempotencyKey) {
    throw new AgentHostError(
      "idempotency_key_mismatch",
      "The mutation request and RPC idempotency keys must match.",
      400,
    );
  }
  return idempotencyKey;
}

function publicLease(
  lease: ReturnType<AgentHostDatabase["acquireLease"]>,
  hostId: string,
) {
  return {
    acquired: lease.acquired && lease.ownerId === hostId,
    leaseName: lease.leaseName,
    ...(lease.acquired && lease.ownerId === hostId && lease.epoch
      ? { epoch: lease.epoch, expiresAt: lease.expiresAt }
      : {}),
  };
}

function scheduledNotificationOutcome(
  snapshot: unknown,
  execution: ReturnType<typeof assistantScheduleExecutionJobSchema.parse>,
  executionJobId: string,
  sourceJob: ReturnType<AgentHostDatabase["getJob"]>,
) {
  validateScheduledExecutionProvenance(
    execution,
    executionJobId,
    sourceJob,
  );
  const parsed = z.object({
    run: z.object({
      run_id: z.string(),
      project_id: z.string(),
      thread_id: z.string(),
      request_hash: z.string(),
      policy_snapshot_hash: z.string(),
      state: z.enum(["completed", "failed", "cancelled", "interrupted"]),
    }).passthrough(),
  }).passthrough().safeParse(snapshot);
  if (
    !parsed.success ||
    parsed.data.run.run_id !== execution.runId ||
    parsed.data.run.project_id !== execution.projectId ||
    parsed.data.run.thread_id !== execution.threadId ||
    parsed.data.run.request_hash !== execution.request.sha256 ||
    parsed.data.run.policy_snapshot_hash !==
      execution.composition.policySnapshotHash
  ) {
    throw scheduledExecutionProvenanceError();
  }
  return parsed.data.run.state;
}

function validateScheduledExecutionProvenance(
  execution: ReturnType<typeof assistantScheduleExecutionJobSchema.parse>,
  executionJobId: string,
  sourceJob: ReturnType<AgentHostDatabase["getJob"]>,
) {
  const deterministicSuffix = sha256(execution.sourceJobId).slice(0, 48);
  const dispatch = sourceJob?.jobType === "assistant.schedule.dispatch" &&
      sourceJob.state === "completed"
    ? assistantScheduleDispatchJobSchema.safeParse(sourceJob.payload)
    : undefined;
  const dispatchProjection = dispatch?.success && dispatch.data.threadId &&
      dispatch.data.composition
    ? {
        scheduleId: dispatch.data.scheduleId,
        scheduleVersion: dispatch.data.scheduleVersion,
        projectId: dispatch.data.projectId,
        threadId: dispatch.data.threadId,
        mode: dispatch.data.mode,
        request: dispatch.data.request,
        composition: dispatch.data.composition,
        scheduledFor: dispatch.data.scheduledFor,
      }
    : undefined;
  const executionProjection = {
    scheduleId: execution.scheduleId,
    scheduleVersion: execution.scheduleVersion,
    projectId: execution.projectId,
    threadId: execution.threadId,
    mode: execution.mode,
    request: execution.request,
    composition: execution.composition,
    scheduledFor: execution.scheduledFor,
  };
  if (
    executionJobId !== `schedule-execution:${deterministicSuffix}` ||
    execution.runId !== `scheduled-run:${deterministicSuffix}` ||
    !dispatchProjection ||
    canonicalJson(dispatchProjection) !== canonicalJson(executionProjection)
  ) {
    throw scheduledExecutionProvenanceError();
  }
}

function scheduledExecutionProvenanceError() {
  return new AgentHostError(
    "schedule_execution_not_terminal",
    "The scheduled Work execution provenance is not sealed or terminal.",
    409,
  );
}

function scheduleRequestStageRequired() {
  return new AgentHostError(
    "schedule_request_stage_required",
    "A fresh assistant schedule request stage lease is required.",
    409,
  );
}

function notificationClaimChanged() {
  return new AgentHostError(
    "notification_delivery_claim_changed",
    "The notification delivery claim is no longer current.",
    409,
  );
}

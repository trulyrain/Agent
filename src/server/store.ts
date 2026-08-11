import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";

import {
  acquireOfflineMaintenanceLock,
  authorizeOfflineMaintenanceReplacement,
  cancelOfflineMaintenanceReplacement,
  commitOfflineMaintenanceReplacement,
  releaseOfflineMaintenanceLock,
  type OfflineMaintenanceLock,
  type OfflineMaintenanceReplacementClaim,
} from "@/offline-maintenance-lock";
import {
  runtimeSessionRecordSchema,
  type RuntimeSessionRecordDto,
} from "@/agent-host/protocol";
import { payloadHash, sha256 } from "@/agent-host/canonical";
import {
  SCHEDULED_WORK_SPECIALIST_ROLES,
  type ScheduledWorkSpecialistRole,
} from "@/agent-host/orchestration/scheduled-work-contract";
import {
  assistantScheduleAgentBindingSchema,
  assistantScheduleCompositionSchema,
  type AssistantScheduleComposition,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import { assistantSchedulePolicySnapshotMatches } from "@/agent-host/schedules/assistant-schedule-policy";
import type {
  AriSettings,
  AriStoreData,
  JsonValue,
  Message,
  Project,
  ProviderStatus,
  Role,
  RunEvent,
  RunTask,
  RuntimeChatCancellationIntent,
  RuntimeChatExecutionBinding,
  RuntimeChatMessageBinding,
  RuntimeChatReportedUsage,
  RuntimeChatUsageBinding,
  Sensitivity,
  Thread,
  UsageAttemptInput,
  UsageEntry,
  WorkPlan,
  WorkRun,
} from "@/core/types";
import type {
  ChatAgentSessionV2,
  ExecutionSnapshot,
  RegistryCollections,
  WorkspaceBinding,
} from "@/core/registry";
import {
  chatAgentSessionV2Schema,
  createUnresolvedExecutionSnapshot,
  executionSnapshotSchema,
} from "@/core/registry";
import { createReadOnlyChatRuntimePolicy } from "./agent-host/runtime-policy";
import { runtimeSessionMatchesBinding } from "./agent-host/runtime-session-provenance";
import {
  exportProject,
  exportThread,
  materializeImport,
  type AriExportBundle,
} from "./data-transfer";
import {
  createRegistrySeed,
  reconcileRegistryCollections,
} from "./registry/environment";
import {
  resolveExecutionSnapshot as resolveRegistryExecutionSnapshot,
  type ExecutionResolutionInput,
} from "./registry/resolution";
import {
  RUNTIME_CHAT_FAILURE_CODE,
  RUNTIME_CHAT_HASH,
  RUNTIME_CHAT_IDENTIFIER,
  RUNTIME_CHAT_REASONING,
  StoreConflictError,
  StoreCorruptError,
  USAGE_CREATE_KEYS,
  authorizedAgentSessionMatchesBinding,
  completeRuntimeUsage,
  hasExactKeys,
  hasOnlyKeys,
  isNonNegativeFiniteNumber,
  isPositiveSafeInteger,
  isRecord,
  isRuntimeTokenCount,
  isUsageAgentRole,
  isUsageIdentity,
  isValidEstimateMetadata,
  isValidRuntimeChatExecutionBinding,
  isValidRuntimeChatReportedUsage,
  requiredArray,
  requiredRecord,
  runtimeCancellationIntentId,
  runtimeCancellationPolicyProofHash,
  runtimeChatMessages,
  runtimeProviderId,
  runtimeUsageEntryMatches,
  sameRuntimeChatExecution,
  validateAriStoreData,
  validateSettings,
} from "./store-validator";
import {
  pendingWorkClarification,
  withPendingWorkClarification,
  withoutPendingWorkClarification,
} from "./work-clarification";

export { StoreConflictError, StoreCorruptError };

type ProjectCreate = Partial<Pick<Project, "description" | "instructions" | "sensitivity" | "agentTemplateBinding">> &
  Pick<Project, "name">;
type ProjectUpdate = Partial<
  Pick<Project, "name" | "description" | "instructions" | "sensitivity" | "status" | "pinnedAt">
>;
type ThreadCreate = Pick<Thread, "projectId" | "mode"> &
  Partial<Pick<Thread, "title" | "status" | "temporary" | "expiresAt">>;
type ThreadUpdate = Partial<
  Pick<
    Thread,
    "projectId" | "title" | "mode" | "status" | "pinnedAt" | "temporary" | "expiresAt" | "lastMessageAt"
  >
>;

/**
 * Optional optimistic-concurrency fence for legacy-compatible Store methods.
 *
 * Omitting this argument preserves the existing internal call contract. New
 * lifecycle coordination code must pass the exact `updatedAt` read from the
 * same source snapshot that was committed to Agent Host.
 */
export interface UpdatedAtCas {
  expectedUpdatedAt: string;
}

export interface ThreadUpdatedAtCas extends UpdatedAtCas {
  /** Required when the patch moves the Thread to another Project. */
  targetProjectExpectedUpdatedAt?: string;
}

export interface ProjectWorkspaceBindingCas {
  expectedProjectUpdatedAt: string;
  operationId: string;
}

export type AriSettingsUpdate = Partial<{
  theme: AriSettings["theme"];
  language: AriSettings["language"];
  timezone: string;
  accessibility: Partial<AriSettings["accessibility"]>;
  routing: Partial<AriSettings["routing"]>;
  usage: Partial<AriSettings["usage"]>;
  dataControls: Partial<AriSettings["dataControls"]>;
  localTools: Partial<NonNullable<AriSettings["localTools"]>>;
  modelSelection: Partial<NonNullable<AriSettings["modelSelection"]>>;
  ui: Partial<NonNullable<AriSettings["ui"]>>;
}>;
type MessageCreate = Pick<Message, "threadId" | "role" | "content"> &
  Partial<
    Omit<
      Message,
      | "id"
      | "threadId"
      | "role"
      | "content"
      | "runtimeChat"
      | "createdAt"
      | "updatedAt"
    >
  >;
type MessageUpdate = Partial<
  Omit<Message, "id" | "threadId" | "runtimeChat" | "createdAt">
>;
type RunCreate = Pick<WorkRun, "projectId" | "threadId" | "objective"> &
  Partial<Omit<WorkRun, "id" | "projectId" | "threadId" | "objective" | "createdAt" | "updatedAt">>;
type RunUpdate = Partial<Omit<WorkRun, "id" | "projectId" | "threadId" | "createdAt">>;
type RunTaskCreate = Pick<RunTask, "runId" | "title" | "description" | "role"> &
  Partial<Pick<RunTask, "id">> &
  Partial<Omit<RunTask, "id" | "runId" | "title" | "description" | "role" | "createdAt" | "updatedAt">>;
type RunTaskUpdate = Partial<Omit<RunTask, "id" | "runId" | "createdAt">>;
type RunEventCreate = Pick<RunEvent, "runId" | "type"> &
  Partial<Omit<RunEvent, "id" | "runId" | "type" | "createdAt">>;
type UsageCreate = UsageAttemptInput;
type ProviderStatusInput = Omit<ProviderStatus, "checkedAt"> & { checkedAt?: string };

export interface BeginRuntimeChatInput {
  threadId: string;
  responseId: string;
  userContent: string;
  binding: RuntimeChatExecutionBinding;
}

export interface BeginAuthorizedRuntimeChatInput {
  threadId: string;
  responseId: string;
  userContent: string;
  authorization: {
    agentDefinitionId: string;
    agentDefinitionRevision: number;
    runtimeProfileId: string;
    runtimeProfileRevision: number;
    modelProfileId: string;
    modelProfileRevision: number;
    workspaceBindingId: string;
    workspaceBindingRevision: number;
  };
  execution: {
    runtimeSessionId: string;
    generation: number;
    requestedReasoning: RuntimeChatExecutionBinding["requestedReasoning"];
    resolvedReasoning: RuntimeChatExecutionBinding["resolvedReasoning"];
    promptHash: string;
    promptByteCount: number;
  };
}

export interface BeginChatInput {
  threadId: string;
  userContent: string;
  responseId?: string;
  assistantMetadata?: Message["metadata"];
}

export interface BeginChatResult {
  userMessage: Message;
  assistantMessage: Message;
}

/**
 * System-only projection input for an exact Host-owned scheduled assignment.
 *
 * This is deliberately not shared with a browser API. The Host run/task IDs
 * and frozen composition cross only the authenticated loopback worker.
 */
export interface ScheduledWorkProjectionTaskInput {
  id: string;
  planTaskId: string;
  title: string;
  description: string;
  role: Role;
  dependsOn: string[];
  agent: string;
  provider: string;
  model: string;
  binding: AssistantScheduleComposition["assignments"][number];
}

export interface BeginScheduledWorkProjectionInput {
  runId: string;
  sourceJobId: string;
  scheduleId: string;
  scheduleVersion: number;
  projectId: string;
  threadId: string;
  request: {
    content: string;
    sha256: string;
    byteCount: number;
  };
  composition: AssistantScheduleComposition;
  scheduledFor: string;
  composedAt: string;
  plan: WorkPlan;
  tasks: ScheduledWorkProjectionTaskInput[];
  executionSnapshot?: ExecutionSnapshot;
}

export interface BeginScheduledWorkProjectionResult {
  run: WorkRun;
  userMessage: Message;
  tasks: RunTask[];
  events: RunEvent[];
  planHash: string;
  projectionHash: string;
  replayed: boolean;
}

export type ScheduledWorkTerminalStatus = Extract<
  WorkRun["status"],
  "completed" | "failed" | "cancelled" | "interrupted"
>;

/**
 * System-only terminal projection for a Host-owned scheduled Work run.
 *
 * The plaintext result/error is written only to the normal Run/Message fields;
 * the scheduled provenance stores hashes and opaque identifiers only.
 */
export interface FinalizeScheduledWorkProjectionInput {
  runId: string;
  sourceJobId: string;
  projectionHash: string;
  status: ScheduledWorkTerminalStatus;
  result?: string;
  error?: string;
  assistantContent?: string;
  provider?: string;
  model?: string;
  completionAssessment?: JsonValue;
}

export interface FinalizeScheduledWorkProjectionResult {
  run: WorkRun;
  assistantMessage?: Message;
  tasks: RunTask[];
  event: RunEvent;
  terminalHash: string;
  taskTerminalHash: string;
  completionAssessment?: JsonValue;
  replayed: boolean;
}

export interface SettleChatResponseInput {
  messageId: string;
  responseId?: string;
  status: "completed" | "failed";
  content: string;
  provider?: string;
  model?: string;
  error?: string;
  metadata?: Message["metadata"];
}

export interface BeginRuntimeChatResult {
  userMessage: Message;
  assistantMessage: Message;
  replayed: boolean;
}

export interface BeginAuthorizedRuntimeChatResult
  extends BeginRuntimeChatResult {
  agentSession: ChatAgentSessionV2;
  binding: Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }>;
}

export interface RollbackAuthorizedRuntimeChatInput {
  threadId: string;
  responseId: string;
  binding: Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }>;
}

export interface RollbackAuthorizedRuntimeChatResult {
  rolledBack: boolean;
}

export type RuntimeChatTerminal =
  | {
      schemaVersion: 1;
      state: "completed";
      sanitizedFinalText: string;
      usage: RuntimeChatReportedUsage;
    }
  | {
      schemaVersion: 1;
      state: "failed";
      failureCode: string;
      usage: RuntimeChatReportedUsage;
    }
  | {
      schemaVersion: 1;
      state: "cancelled" | "interrupted";
      usage: RuntimeChatReportedUsage;
    };

export interface ReconcileRuntimeChatTerminalInput {
  schemaVersion: 1;
  binding: RuntimeChatExecutionBinding;
  outboxEventId: string;
  terminalSessionVersion: number;
  terminal: RuntimeChatTerminal;
}

export interface ReconcileRuntimeChatTerminalResult {
  assistantMessage: Message;
  usage?: UsageEntry;
  replayed: boolean;
}

export interface RuntimeCancellationPolicySelection {
  currentAgentDefinitionId: string;
  currentAgentDefinitionRevision: number;
}

export interface RuntimeCancellationReservationResult {
  intent: RuntimeChatCancellationIntent;
  binding: RuntimeChatExecutionBinding;
  threadId: string;
  projectId: string;
  responseId: string;
  replayed: boolean;
}

export interface RuntimeCancellationIntentMutationInput {
  intentId: string;
  runtimeSessionId: string;
  generation: number;
  policyProofHash: string;
}

export interface RuntimeCancellationIntentMutationResult {
  intent?: RuntimeChatCancellationIntent;
  replayed: boolean;
  rolledBack?: boolean;
}

export interface PendingRuntimeCancellation {
  intent: RuntimeChatCancellationIntent;
  binding: RuntimeChatExecutionBinding;
  threadId: string;
  projectId: string;
  responseId: string;
}

export interface RuntimeCancellationRecoveryCursor {
  reservedAt: string;
  intentId: string;
}

export interface StoreOptions {
  dataDir?: string;
  filePath?: string;
  defaultProjectName?: string;
  registryEnvironment?: Readonly<Record<string, string | undefined>>;
}

interface StoreMutationOptions {
  compatibilityBackup?: {
    label: string;
    when: (data: AriStoreData) => boolean;
  };
  runtimeCancellationIntentId?: string;
  runtimeCancellationTerminal?: {
    runtimeSessionId: string;
    generation: number;
  };
}

export const DEFAULT_ARI_SETTINGS: AriSettings = {
  theme: "system",
  language: "ko-KR",
  timezone: "UTC",
  accessibility: {
    reducedMotion: false,
    highContrast: false,
    fontScale: "normal",
  },
  routing: {
    profile: "auto",
    localOnly: false,
  },
  usage: {
    monthlyCostWarningUsd: 20,
  },
  dataControls: {
    temporaryChatRetentionHours: 24,
  },
  localTools: { systemInfo: "ask" },
  modelSelection: {},
  ui: {},
};

export interface RecoveryNormalizationResult {
  interruptedRunIds: string[];
  cancelledRunIds: string[];
  interruptedTaskIds: string[];
  cancelledTaskIds: string[];
}

export interface ReserveWorkClarificationAnswerInput {
  runId: string;
  gateId: string;
  requestHash: string;
  expectedVersion: number;
  answerHash: string;
}

const RESTART_ACTIVE_RUN_STATUSES = new Set<WorkRun["status"]>([
  "planning",
  "queued",
  "running",
  "verifying",
  "synthesizing",
]);

const RESTART_ACTIVE_TASK_STATUSES = new Set<RunTask["status"]>([
  "pending",
  "queued",
  "running",
]);

const EMPTY_DATA: AriStoreData = {
  version: 4,
  projects: [],
  threads: [],
  messages: [],
  runs: [],
  runTasks: [],
  runEvents: [],
  usageEntries: [],
  providerStatuses: [],
  providerConnections: [],
  forgeConnections: [],
  modelProfiles: [],
  runtimeProfiles: [],
  agentDefinitions: [],
  agentSessions: [],
  workspaceBindings: [],
  registryEvents: [],
  settings: structuredClone(DEFAULT_ARI_SETTINGS),
};

export class AriJsonStore {
  readonly filePath: string;
  lastMigrationBackupPath?: string;
  lastCompatibilityBackupPath?: string;
  private readonly dataDir: string;
  private readonly defaultProjectName: string;
  private readonly registryEnvironment: Readonly<Record<string, string | undefined>>;
  private initialized = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: StoreOptions = {}) {
    const configuredDataDir = options.dataDir ?? process.env.ARI_DATA_DIR ?? "./data";
    this.dataDir = path.resolve(/*turbopackIgnore: true*/ configuredDataDir);
    const configuredFilePath = options.filePath ?? path.join(this.dataDir, "ari.json");
    this.filePath = path.resolve(/*turbopackIgnore: true*/ configuredFilePath);
    this.defaultProjectName =
      options.defaultProjectName ?? process.env.ARI_DEFAULT_PROJECT_NAME ?? "My workspace";
    this.registryEnvironment = options.registryEnvironment ?? process.env;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.serial(() => this.withWriteLock(async (lock) => {
      if (this.initialized) return;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      try {
        const loaded = await this.loadFromDisk();
        const cancellationGuards =
          activeRuntimeCancellationGuards(loaded.data);
        const registryMigrationRequired = hasLegacyConnectionPolicies(loaded.data);
        const registryChanged = reconcileRegistryCollections(
          loaded.data,
          createRegistrySeed(this.registryEnvironment),
        );
        assertRuntimeCancellationGuards(
          loaded.data,
          cancellationGuards,
        );
        validateAriStoreData(loaded.data);
        if (loaded.migrated || registryMigrationRequired) {
          const sourceLabel = loaded.migrated
            ? `v${loaded.sourceVersion}`
            : "registry-connection-v1";
          const backupPath = `${this.filePath}.${sourceLabel}-backup-${backupTimestamp()}-${randomUUID()}.json`;
          await writeFile(backupPath, loaded.source, { encoding: "utf8", flag: "wx" });
          this.lastMigrationBackupPath = backupPath;
        }
        if (loaded.migrated || registryChanged) {
          await this.writeAtomic(loaded.data, lock);
        }
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        const now = isoNow();
        const seeded: AriStoreData = {
          ...structuredClone(EMPTY_DATA),
          projects: [
            {
              id: randomUUID(),
              name: this.defaultProjectName,
              description: "Ari의 기본 로컬 프로젝트",
              instructions: "중요한 외부 작업 전에는 승인을 요청하고, 민감한 정보는 로컬에서 처리합니다.",
              sensitivity: "internal",
              status: "active",
              createdAt: now,
              updatedAt: now,
            },
          ],
        };
        reconcileRegistryCollections(
          seeded,
          createRegistrySeed(this.registryEnvironment, now),
          now,
        );
        await this.writeAtomic(seeded, lock);
      }
      this.initialized = true;
    }));
  }

  async snapshot(): Promise<AriStoreData> {
    await this.initialize();
    const loaded = await this.loadFromDisk();
    if (loaded.migrated) {
      throw new StoreCorruptError("Ari data requires migration. Reinitialize before reading it.");
    }
    return loaded.data;
  }

  /**
   * Reconciles work that lost its in-memory executor during an application restart.
   * This is intentionally terminal and never retries a possibly side-effectful task.
   */
  async normalizeInterruptedRuns(): Promise<RecoveryNormalizationResult> {
    return this.mutate((data) => {
      const now = isoNow();
      const result: RecoveryNormalizationResult = {
        interruptedRunIds: [],
        cancelledRunIds: [],
        interruptedTaskIds: [],
        cancelledTaskIds: [],
      };

      for (const run of data.runs) {
        if (!RESTART_ACTIVE_RUN_STATUSES.has(run.status)) continue;

        const clarification = pendingWorkClarification(run.metadata);
        if (run.status === "planning" && clarification && !run.cancelRequestedAt) {
          if (clarification.state === "answering") {
            const reopened = {
              ...clarification,
              state: "open" as const,
              version: clarification.version + 1,
            };
            delete reopened.reservedAt;
            delete reopened.answerHash;
            run.metadata = withPendingWorkClarification(run.metadata, reopened);
            run.updatedAt = now;
            data.runEvents.push({
              id: randomUUID(),
              runId: run.id,
              type: "run.updated",
              label: "Clarification response reopened after restart",
              data: { gateId: clarification.gateId, version: reopened.version },
              createdAt: now,
            });
          }
          continue;
        }

        const previousRunStatus = run.status;
        const cancellationWon = Boolean(run.cancelRequestedAt);
        run.status = cancellationWon ? "cancelled" : "interrupted";
        run.error ??= cancellationWon
          ? "Cancellation was finalized after Ari restarted."
          : "Ari restarted before this Work finished. Review its artifacts before retrying.";
        run.completedAt ??= now;
        run.updatedAt = now;
        run.metadata = {
          ...(run.metadata ?? {}),
          restartPreviousStatus: previousRunStatus,
          restartNormalizedAt: now,
        };

        const affectedTaskIds: string[] = [];
        for (const task of data.runTasks) {
          if (task.runId !== run.id || !RESTART_ACTIVE_TASK_STATUSES.has(task.status)) {
            continue;
          }
          const previousTaskStatus = task.status;
          task.status = cancellationWon ? "cancelled" : "interrupted";
          task.error ??= cancellationWon
            ? "Cancelled while Ari was restarting."
            : "Execution outcome is unknown because Ari restarted.";
          task.completedAt ??= now;
          task.updatedAt = now;
          task.metadata = {
            ...(task.metadata ?? {}),
            restartPreviousStatus: previousTaskStatus,
            restartNormalizedAt: now,
          };
          affectedTaskIds.push(task.id);
          if (cancellationWon) result.cancelledTaskIds.push(task.id);
          else result.interruptedTaskIds.push(task.id);
        }

        if (cancellationWon) result.cancelledRunIds.push(run.id);
        else result.interruptedRunIds.push(run.id);
        data.runEvents.push({
          id: randomUUID(),
          runId: run.id,
          type: cancellationWon ? "run.cancelled" : "run.interrupted",
          label: cancellationWon
            ? "Restart recovery finalized cancellation"
            : "Work interrupted by application restart",
          message: run.error,
          data: {
            previousStatus: previousRunStatus,
            affectedTaskCount: affectedTaskIds.length,
          },
          createdAt: now,
        });
      }

      return result;
    });
  }

  async normalizeInterruptedMessages(): Promise<string[]> {
    return this.mutate((data) => {
      const now = isoNow();
      const interruptedMessageIds: string[] = [];
      for (const message of data.messages) {
        if (
          message.role !== "assistant" ||
          (message.status !== "pending" && message.status !== "streaming") ||
          message.runtimeChat?.messageKind === "response"
        ) {
          continue;
        }
        const previousStatus = message.status;
        message.status = "failed";
        message.content = "서버 재시작으로 응답 생성이 중단되었습니다.";
        message.error = "서버 재시작으로 응답 생성이 중단되었습니다.";
        message.updatedAt = now;
        message.metadata = {
          ...(message.metadata ?? {}),
          interrupted: true,
          interruptedAt: now,
          restartPreviousStatus: previousStatus,
        };
        interruptedMessageIds.push(message.id);
      }
      return interruptedMessageIds;
    });
  }

  async createProject(input: ProjectCreate): Promise<Project> {
    const now = isoNow();
    const project: Project = {
      id: randomUUID(),
      name: requiredText(input.name, "Project name"),
      description: input.description?.trim() ?? "",
      instructions: input.instructions?.trim() ?? "",
      sensitivity: input.sensitivity ?? "internal",
      status: "active",
      ...(input.agentTemplateBinding
        ? { agentTemplateBinding: structuredClone(input.agentTemplateBinding) }
        : {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.mutate((data) => {
      data.projects.push(project);
      return project;
    });
  }

  async listProjects(): Promise<Project[]> {
    return (await this.snapshot()).projects.sort(byUpdatedDesc);
  }

  async getProject(id: string): Promise<Project | undefined> {
    return (await this.snapshot()).projects.find((project) => project.id === id);
  }

  async updateProject(
    id: string,
    patch: ProjectUpdate,
    cas?: UpdatedAtCas,
  ): Promise<Project> {
    const detachedPatch = structuredClone(patch);
    const detachedCas = cas ? structuredClone(cas) : undefined;
    return this.mutate((data) => {
      const project = required(data.projects.find((item) => item.id === id), "Project", id);
      assertUpdatedAtCas(project, detachedCas, "Project");
      if (detachedPatch.name !== undefined) project.name = requiredText(detachedPatch.name, "Project name");
      if (detachedPatch.description !== undefined) project.description = detachedPatch.description.trim();
      if (detachedPatch.instructions !== undefined) project.instructions = detachedPatch.instructions.trim();
      if (detachedPatch.sensitivity !== undefined) project.sensitivity = detachedPatch.sensitivity;
      if (detachedPatch.status !== undefined) {
        if (
          detachedPatch.status === "archived" &&
          project.status === "active" &&
          data.projects.filter((item) => item.status === "active" && item.id !== id).length === 0
        ) {
          throw new StoreConflictError("At least one active project must remain.");
        }
        project.status = detachedPatch.status;
      }
      if (detachedPatch.pinnedAt !== undefined) project.pinnedAt = detachedPatch.pinnedAt || undefined;
      project.updatedAt = nextUpdatedAt(project.updatedAt);
      return project;
    });
  }

  async deleteProject(id: string, cas?: UpdatedAtCas): Promise<void> {
    const detachedCas = cas ? structuredClone(cas) : undefined;
    await this.mutate((data) => {
      const index = data.projects.findIndex((project) => project.id === id);
      if (index < 0) throw new StoreNotFoundError("Project", id);
      assertUpdatedAtCas(data.projects[index], detachedCas, "Project");
      if (data.projects.filter((project) => project.status === "active" && project.id !== id).length === 0) {
        throw new StoreConflictError("At least one active project must remain.");
      }
      if (
        data.agentSessions.some(
          (session) =>
            session.schemaVersion === 2 &&
            session.executionProjectId === id &&
            session.projectId !== id,
        )
      ) {
        throw new StoreConflictError(
          "A project that owns moved Runtime Chat provenance cannot be deleted while that conversation exists.",
        );
      }
      const threadIds = new Set(
        data.threads.filter((thread) => thread.projectId === id).map((thread) => thread.id),
      );
      const runIds = new Set(
        data.runs
          .filter((run) => run.projectId === id || threadIds.has(run.threadId))
          .map((run) => run.id),
      );
      const taskIds = new Set(
        data.runTasks.filter((task) => runIds.has(task.runId)).map((task) => task.id),
      );
      assertNoActiveRuns(data, runIds, "A project with active Work cannot be deleted.");
      assertNoActiveRuntimeChats(
        data,
        threadIds,
        "A project with an active Runtime Chat cannot be deleted.",
      );
      data.projects.splice(index, 1);
      data.threads = data.threads.filter((thread) => thread.projectId !== id);
      data.messages = data.messages.filter((message) => !threadIds.has(message.threadId));
      data.runs = data.runs.filter((run) => !runIds.has(run.id));
      data.runTasks = data.runTasks.filter((task) => !runIds.has(task.runId));
      data.runEvents = data.runEvents.filter((event) => !runIds.has(event.runId));
      data.agentSessions = data.agentSessions.filter((session) =>
        session.schemaVersion === 1
          ? session.projectId !== id && !runIds.has(session.runId)
          : session.projectId !== id && !threadIds.has(session.threadId),
      );
      data.workspaceBindings = data.workspaceBindings.filter((binding) => binding.projectId !== id);
      anonymizeUsage(data, threadIds, runIds, taskIds);
      return undefined;
    });
  }

  async createThread(input: ThreadCreate): Promise<Thread> {
    const now = isoNow();
    return this.mutate((data) => {
      const project = required(data.projects.find((item) => item.id === input.projectId), "Project", input.projectId);
      if (project.status !== "active") {
        throw new StoreConflictError("Threads can only be created in an active project.");
      }
      const temporary = input.temporary ?? false;
      const thread: Thread = {
        id: randomUUID(),
        projectId: input.projectId,
        title: input.title?.trim() || (input.mode === "work" ? "새 업무" : "새 대화"),
        mode: input.mode,
        status: input.status ?? "active",
        temporary,
        ...(temporary
          ? {
              expiresAt:
                input.expiresAt ??
                addHours(now, data.settings.dataControls.temporaryChatRetentionHours),
            }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      data.threads.push(thread);
      touchProject(data, thread.projectId, now);
      return thread;
    });
  }

  async listThreads(filter: { projectId?: string; status?: Thread["status"] } = {}): Promise<Thread[]> {
    return (await this.snapshot()).threads
      .filter((thread) => !filter.projectId || thread.projectId === filter.projectId)
      .filter((thread) => !filter.status || thread.status === filter.status)
      .sort(byUpdatedDesc);
  }

  async getThread(id: string): Promise<Thread | undefined> {
    return (await this.snapshot()).threads.find((thread) => thread.id === id);
  }

  async updateThread(
    id: string,
    patch: ThreadUpdate,
    cas?: ThreadUpdatedAtCas,
  ): Promise<Thread> {
    const detachedPatch = structuredClone(patch);
    const detachedCas = cas ? structuredClone(cas) : undefined;
    return this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === id), "Thread", id);
      const now = isoNow();
      const previousProjectId = thread.projectId;
      assertUpdatedAtCas(thread, detachedCas, "Thread");
      if (detachedPatch.projectId !== undefined && detachedPatch.projectId !== previousProjectId) {
        if (detachedCas && !detachedCas.targetProjectExpectedUpdatedAt) {
          throw new StoreValidationError(
            "A strict Thread move requires the target Project updatedAt value.",
          );
        }
        const targetProject = required(
          data.projects.find((item) => item.id === detachedPatch.projectId),
          "Project",
          detachedPatch.projectId,
        );
        assertExpectedUpdatedAt(
          targetProject,
          detachedCas?.targetProjectExpectedUpdatedAt,
          "Target Project",
        );
        if (targetProject.status !== "active") {
          throw new StoreConflictError("Threads can only be moved to an active project.");
        }
        const runIds = new Set(data.runs.filter((run) => run.threadId === id).map((run) => run.id));
        assertNoActiveRuns(data, runIds, "A thread with active Work cannot be moved.");
        assertNoActiveRuntimeChats(
          data,
          new Set([id]),
          "A thread with an active Runtime Chat cannot be moved.",
        );
        thread.projectId = detachedPatch.projectId;
        for (const run of data.runs) {
          if (run.threadId === id) {
            run.projectId = detachedPatch.projectId;
            run.updatedAt = now;
          }
        }
        for (const session of data.agentSessions) {
          if (
            session.schemaVersion === 2 &&
            session.threadId === id
          ) {
            session.projectId = detachedPatch.projectId;
            session.revision += 1;
            session.updatedAt = now;
          }
        }
        touchProject(data, previousProjectId, now);
      }
      if (detachedPatch.title !== undefined) thread.title = requiredText(detachedPatch.title, "Thread title");
      if (detachedPatch.mode !== undefined && detachedPatch.mode !== thread.mode) {
        if (
          data.messages.some((message) => message.threadId === thread.id) ||
          data.runs.some((run) => run.threadId === thread.id) ||
          data.agentSessions.some(
            (session) =>
              session.schemaVersion === 2 &&
              session.threadId === thread.id,
          )
        ) {
          throw new StoreConflictError(
            "Chat and Work mode cannot change after a conversation starts.",
          );
        }
        thread.mode = detachedPatch.mode;
      }
      if (detachedPatch.status !== undefined) thread.status = detachedPatch.status;
      if (detachedPatch.pinnedAt !== undefined) thread.pinnedAt = detachedPatch.pinnedAt || undefined;
      if (detachedPatch.lastMessageAt !== undefined) thread.lastMessageAt = detachedPatch.lastMessageAt;
      if (detachedPatch.temporary !== undefined) {
        thread.temporary = detachedPatch.temporary;
        if (!detachedPatch.temporary) thread.expiresAt = undefined;
      }
      if (detachedPatch.expiresAt !== undefined) thread.expiresAt = detachedPatch.expiresAt || undefined;
      thread.updatedAt = nextUpdatedAt(thread.updatedAt, now);
      touchProject(data, thread.projectId, thread.updatedAt);
      return thread;
    });
  }

  async deleteThread(id: string, cas?: UpdatedAtCas): Promise<void> {
    const detachedCas = cas ? structuredClone(cas) : undefined;
    await this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === id), "Thread", id);
      assertUpdatedAtCas(thread, detachedCas, "Thread");
      deleteThreadMutation(data, thread);
      return undefined;
    });
  }

  async closeTemporaryThread(id: string, cas?: UpdatedAtCas): Promise<void> {
    const detachedCas = cas ? structuredClone(cas) : undefined;
    await this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === id), "Thread", id);
      assertUpdatedAtCas(thread, detachedCas, "Thread");
      if (!thread.temporary) {
        throw new StoreConflictError("Only a temporary chat can be closed this way.");
      }
      deleteThreadMutation(data, thread);
      return undefined;
    });
  }

  async purgeExpiredTemporaryThread(
    id: string,
    input: UpdatedAtCas & { now?: string },
  ): Promise<boolean> {
    const detachedInput = structuredClone(input);
    return this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === id), "Thread", id);
      assertUpdatedAtCas(thread, detachedInput, "Thread");
      const now = detachedInput.now ?? isoNow();
      if (
        !thread.temporary ||
        !thread.expiresAt ||
        thread.expiresAt > now ||
        hasActiveRuntimeChat(data, thread.id)
      ) {
        return false;
      }
      deleteThreadMutation(
        data,
        thread,
        "An expired temporary chat still has active Work.",
      );
      return true;
    });
  }

  async purgeExpiredTemporaryThreads(now = isoNow()): Promise<string[]> {
    return this.mutate((data) => {
      const expired = data.threads.filter(
        (thread) =>
          thread.temporary &&
          Boolean(thread.expiresAt) &&
          (thread.expiresAt ?? "") <= now &&
          !hasActiveRuntimeChat(data, thread.id),
      );
      const expiredIds: string[] = [];
      for (const thread of expired) {
        const runIds = new Set(data.runs.filter((run) => run.threadId === thread.id).map((run) => run.id));
        assertNoActiveRuns(data, runIds, "An expired temporary chat still has active Work.");
        removeThreadCascade(data, thread.id, runIds);
        expiredIds.push(thread.id);
      }
      return expiredIds;
    });
  }

  async beginRuntimeChat(
    input: BeginRuntimeChatInput,
  ): Promise<BeginRuntimeChatResult> {
    assertRuntimeChatResponseId(input.responseId);
    if (input.binding.schemaVersion !== 1) {
      throw new StoreConflictError(
        "Authorized Runtime Chat v2 must use beginAuthorizedRuntimeChat.",
      );
    }
    assertRuntimeChatExecutionBinding(input.binding, "input");
    if (
      typeof input.userContent !== "string" ||
      !input.userContent.trim() ||
      Buffer.byteLength(input.userContent, "utf8") > 4 * 1024 * 1024
    ) {
      throw new StoreValidationError("Runtime Chat user content is invalid.");
    }

    return this.mutate((data) => beginRuntimeChatMutation(data, input));
  }

  /**
   * Production-only preparation boundary for Host-owned Chat execution.
   *
   * The caller selects immutable Registry revisions and supplies safe Runtime
   * attempt facts, but it cannot choose the AgentSession ID, provider alias or
   * permission-policy proof. Those values are derived and committed together
   * with the pending message pair in one Store mutation.
   */
  async beginAuthorizedRuntimeChat(
    input: BeginAuthorizedRuntimeChatInput,
  ): Promise<BeginAuthorizedRuntimeChatResult> {
    assertBeginAuthorizedRuntimeChatInput(input);
    const request = structuredClone(input);

    return this.mutate((data) => {
      // Store mutations may wait behind another atomic write. Use the
      // validated detached snapshot so a caller cannot change authorization
      // or prompt provenance while this request is queued.
      const input = request;
      const existing = runtimeChatMessages(data, input.responseId);
      if (existing.length) {
        return replayedAuthorizedRuntimeChatStart(data, existing, input);
      }

      const thread = required(
        data.threads.find((item) => item.id === input.threadId),
        "Thread",
        input.threadId,
      );
      const project = required(
        data.projects.find((item) => item.id === thread.projectId),
        "Project",
        thread.projectId,
      );
      if (
        project.status !== "active" ||
        thread.mode !== "chat" ||
        thread.status !== "active"
      ) {
        throw new StoreConflictError(
          "Authorized Runtime Chat requires an active Project and Chat thread.",
        );
      }

      const selection = resolveAuthorizedRuntimeChatSelection(
        data,
        project,
        input,
      );
      let policy: ReturnType<typeof createReadOnlyChatRuntimePolicy>;
      try {
        policy = createReadOnlyChatRuntimePolicy(selection.agent);
      } catch {
        throw new StoreConflictError(
          "The selected Agent permission policy is not approved for read-only Runtime Chat.",
        );
      }
      const now = isoNow();
      const agentSessionId = `agent-session:chat:${randomUUID()}`;
      const agentSession = chatAgentSessionV2Schema.parse({
        schemaVersion: 2,
        id: agentSessionId,
        revision: 1,
        displayName: selection.agent.displayName,
        enabled: true,
        managedBy: "system",
        projectId: project.id,
        scope: "chat",
        executionProjectId: project.id,
        threadId: thread.id,
        responseId: input.responseId,
        agentFamilyId: selection.agent.familyId,
        agentDefinitionId: selection.agent.id,
        agentDefinitionRevision: selection.agent.revision,
        runtimeProfileId: selection.runtime.id,
        runtimeProfileRevision: selection.runtime.revision,
        modelProfileId: selection.model.id,
        modelProfileRevision: selection.model.revision,
        workspaceBindingId: selection.workspace.id,
        workspaceBindingRevision: selection.workspace.revision,
        permissionPolicyId: policy.snapshot.permissionPolicyId,
        permissionPolicySnapshot: structuredClone(policy.snapshot),
        permissionPolicyHash: policy.permissionPolicyHash,
        state: "created",
        createdAt: now,
        updatedAt: now,
      });
      const binding = authorizedRuntimeChatBinding(
        input,
        agentSession,
        runtimeProviderId(selection.runtime.id),
        selection.model.modelId,
      );
      assertRuntimeChatExecutionBinding(binding, "input");

      if (
        data.agentSessions.some((session) => session.id === agentSession.id)
      ) {
        throw new StoreConflictError(
          "Authorized Runtime Chat Agent session already exists.",
        );
      }
      const started = beginRuntimeChatMutation(data, {
        threadId: input.threadId,
        responseId: input.responseId,
        userContent: input.userContent,
        binding,
      });
      if (started.replayed) {
        throw new StoreConflictError(
          "Authorized Runtime Chat start replay is ambiguous.",
        );
      }
      data.agentSessions.push(agentSession);
      return {
        ...started,
        agentSession,
        binding,
      };
    }, {
      compatibilityBackup: {
        label: "pre-chat-agent-session-v2",
        when: (data) =>
          !data.agentSessions.some(
            (session) => session.schemaVersion === 2,
          ),
      },
    });
  }

  /**
   * Removes a prepared v2 start only while Host ownership has not begun.
   * Ambiguous transport outcomes must not call this method: a later Host
   * terminal event remains authoritative once start may have been accepted.
   */
  async rollbackAuthorizedRuntimeChatStart(
    input: RollbackAuthorizedRuntimeChatInput,
  ): Promise<RollbackAuthorizedRuntimeChatResult> {
    if (
      !isRecord(input) ||
      !hasExactKeys(input, AUTHORIZED_RUNTIME_CHAT_ROLLBACK_KEYS)
    ) {
      throw new StoreValidationError(
        "Authorized Runtime Chat rollback input is invalid.",
      );
    }
    assertRuntimeChatResponseId(input.responseId);
    assertRuntimeChatExecutionBinding(input.binding, "input");
    if (
      input.binding.schemaVersion !== 2 ||
      !RUNTIME_CHAT_IDENTIFIER.test(input.threadId)
    ) {
      throw new StoreValidationError(
        "Authorized Runtime Chat rollback input is invalid.",
      );
    }
    const request = structuredClone(input);

    return this.mutate((data) => {
      const input = request;
      const messages = runtimeChatMessages(data, input.responseId);
      const sessions = data.agentSessions.filter(
        (session): session is ChatAgentSessionV2 =>
          session.schemaVersion === 2 &&
          session.id === input.binding.agentSessionId,
      );
      if (!messages.length && !sessions.length) {
        return { rolledBack: false };
      }
      if (messages.length !== 2 || sessions.length !== 1) {
        throw new StoreConflictError(
          "Authorized Runtime Chat rollback ownership is ambiguous.",
        );
      }
      const pair = replayedRuntimeChatStart(messages, {
        threadId: input.threadId,
        responseId: input.responseId,
        userContent:
          messages.find((message) => message.role === "user")?.content ?? "",
        binding: input.binding,
      });
      const session = sessions[0];
      if (
        !authorizedAgentSessionMatchesBinding(
          session,
          input.binding,
          input.threadId,
          input.responseId,
        ) ||
        session.state !== "created" ||
        session.revision !== 1 ||
        session.startedAt !== undefined ||
        session.completedAt !== undefined ||
        pair.userMessage.status !== "completed" ||
        pair.assistantMessage.status !== "pending" ||
        pair.assistantMessage.runtimeChat?.terminal !== undefined ||
        data.usageEntries.some(
          (entry) => entry.runtimeChat?.responseId === input.responseId,
        )
      ) {
        throw new StoreConflictError(
          "Authorized Runtime Chat can no longer be rolled back.",
        );
      }
      const messageIds = new Set([
        pair.userMessage.id,
        pair.assistantMessage.id,
      ]);
      data.messages = data.messages.filter(
        (message) => !messageIds.has(message.id),
      );
      data.agentSessions = data.agentSessions.filter(
        (item) => item.id !== session.id,
      );
      const now = isoNow();
      const thread = required(
        data.threads.find((item) => item.id === input.threadId),
        "Thread",
        input.threadId,
      );
      const latest = data.messages
        .filter((message) => message.threadId === thread.id)
        .sort((left, right) =>
          right.createdAt.localeCompare(left.createdAt),
        )[0];
      thread.lastMessageAt = latest?.createdAt;
      thread.updatedAt = now;
      touchProject(data, thread.projectId, now);
      return { rolledBack: true };
    });
  }

  /**
   * Atomically proves the current Ari policy/conversation join and reserves
   * one Host cancellation. The policy callback receives the exact Store
   * snapshot held by this mutation, so Registry or message drift cannot occur
   * between validation and the durable reservation. This relies on Ari's
   * existing single-Web-writer contract; the JSON compatibility Store is not
   * a cross-process consensus system.
   */
  async reserveRuntimeCancellation(
    input: {
      session: RuntimeSessionRecordDto;
      expectedThreadId?: string;
      expectedResponseId?: string;
    },
    assertPolicy: (
      snapshot: AriStoreData,
      binding: RuntimeChatExecutionBinding,
    ) => RuntimeCancellationPolicySelection,
  ): Promise<RuntimeCancellationReservationResult> {
    const session = runtimeSessionRecordSchema.parse(
      structuredClone(input.session),
    );
    const expectedThreadId = input.expectedThreadId;
    const expectedResponseId = input.expectedResponseId;
    if (
      (expectedThreadId !== undefined &&
        !RUNTIME_CHAT_IDENTIFIER.test(expectedThreadId)) ||
      (expectedResponseId !== undefined &&
        !RUNTIME_CHAT_IDENTIFIER.test(expectedResponseId))
    ) {
      throw new StoreValidationError(
        "Runtime cancellation reservation scope is invalid.",
      );
    }

    return this.mutate((data) => {
      const matches = data.messages.filter(
        (message) =>
          message.role === "assistant" &&
          message.runtimeChat?.messageKind === "response" &&
          message.runtimeChat.execution.runtimeSessionId ===
            session.sessionId &&
          message.runtimeChat.execution.generation === session.generation,
      );
      if (matches.length !== 1) {
        throw new StoreConflictError(
          "Runtime session is not uniquely bound to this Ari conversation.",
        );
      }
      const assistant = matches[0];
      const runtimeChat = assistant.runtimeChat;
      if (!runtimeChat || runtimeChat.messageKind !== "response") {
        throw new StoreConflictError(
          "Runtime cancellation response binding is invalid.",
        );
      }
      const thread = required(
        data.threads.find((item) => item.id === assistant.threadId),
        "Thread",
        assistant.threadId,
      );
      if (
        (expectedThreadId !== undefined &&
          thread.id !== expectedThreadId) ||
        (expectedResponseId !== undefined &&
          runtimeChat.responseId !== expectedResponseId) ||
        !runtimeSessionMatchesBinding(session, runtimeChat.execution, {
          projectId: thread.projectId,
          threadId: thread.id,
        })
      ) {
        throw new StoreConflictError(
          "Runtime cancellation provenance does not match the Ari conversation.",
        );
      }

      const existing = runtimeChat.cancellation;
      if (existing) {
        if (
          existing.runtimeSessionId !== session.sessionId ||
          existing.generation !== session.generation ||
          existing.assistantMessageId !== assistant.id ||
          existing.agentSessionId !== session.agentSessionId
        ) {
          throw new StoreConflictError(
            "Runtime cancellation reservation ownership is ambiguous.",
          );
        }
        return {
          intent: existing,
          binding: runtimeChat.execution,
          threadId: thread.id,
          projectId: thread.projectId,
          responseId: runtimeChat.responseId,
          replayed: true,
        };
      }
      if (!session.agentSessionId) {
        throw new StoreConflictError(
          "Runtime cancellation Agent session provenance is missing.",
        );
      }
      if (
        assistant.status !== "pending" &&
        assistant.status !== "streaming"
      ) {
        throw new StoreConflictError(
          "Runtime cancellation requires an active Ari response.",
        );
      }

      // The callback sees a detached value but executes while the Store's
      // serial mutation is held. It cannot mutate the value that will commit.
      const selection = assertPolicy(
        structuredClone(data),
        structuredClone(runtimeChat.execution),
      );
      if (
        selection.currentAgentDefinitionId !==
          data.agentSessions.find(
            (item) => item.id === session.agentSessionId,
          )?.agentDefinitionId ||
        selection.currentAgentDefinitionRevision !==
          data.agentSessions.find(
            (item) => item.id === session.agentSessionId,
          )?.agentDefinitionRevision
      ) {
        throw new StoreConflictError(
          "Runtime cancellation captured Agent revision changed before reservation.",
        );
      }
      const reservedAt = isoNow();
      const intentBase = {
        schemaVersion: 1 as const,
        intentId: runtimeCancellationIntentId(
          session.sessionId,
          session.generation,
        ),
        runtimeSessionId: session.sessionId,
        generation: session.generation,
        expectedHostSessionVersion: session.version,
        agentSessionId: session.agentSessionId,
        assistantMessageId: assistant.id,
        currentAgentDefinitionId:
          selection.currentAgentDefinitionId,
        currentAgentDefinitionRevision:
          selection.currentAgentDefinitionRevision,
        state: "reserved" as const,
        reservedAt,
      };
      const intent: RuntimeChatCancellationIntent = {
        ...intentBase,
        policyProofHash: runtimeCancellationPolicyProofHash(
          data,
          assistant,
          intentBase,
        ),
      };
      assistant.runtimeChat = {
        ...runtimeChat,
        cancellation: intent,
      };
      assistant.updatedAt = reservedAt;
      return {
        intent,
        binding: runtimeChat.execution,
        threadId: thread.id,
        projectId: thread.projectId,
        responseId: runtimeChat.responseId,
        replayed: false,
      };
    });
  }

  /**
   * Records that the next side effect may have reached Agent Host. From this
   * point an ambiguous transport error must retain the policy freeze and retry
   * the same Host idempotency key.
   */
  async markRuntimeCancellationDispatched(
    input: RuntimeCancellationIntentMutationInput,
  ): Promise<RuntimeCancellationIntentMutationResult> {
    assertRuntimeCancellationIntentMutationInput(input);
    const request = structuredClone(input);
    return this.mutate((data) => {
      const { assistant, intent } = requiredRuntimeCancellationIntent(
        data,
        request,
      );
      if (intent.state === "applied" || intent.state === "dispatched") {
        return { intent, replayed: true };
      }
      const dispatchedAt = isoNow();
      const dispatched: RuntimeChatCancellationIntent = {
        ...intent,
        state: "dispatched",
        dispatchedAt,
      };
      assistant.runtimeChat = {
        ...assistant.runtimeChat!,
        cancellation: dispatched,
      };
      assistant.updatedAt = dispatchedAt;
      return { intent: dispatched, replayed: false };
    }, {
      runtimeCancellationIntentId: request.intentId,
    });
  }

  /**
   * Completes the Ari half only after the exact Host result has been rejoined
   * to the reserved conversation. Replays are no-ops.
   */
  async finalizeRuntimeCancellation(
    input: RuntimeCancellationIntentMutationInput & {
      hostSession: RuntimeSessionRecordDto;
    },
  ): Promise<RuntimeCancellationIntentMutationResult> {
    assertRuntimeCancellationIntentMutationInput(input);
    const hostSession = runtimeSessionRecordSchema.parse(
      structuredClone(input.hostSession),
    );
    const request = structuredClone(input);
    return this.mutate((data) => {
      const { assistant, intent } = requiredRuntimeCancellationIntent(
        data,
        request,
      );
      const runtimeChat = assistant.runtimeChat!;
      const thread = required(
        data.threads.find((item) => item.id === assistant.threadId),
        "Thread",
        assistant.threadId,
      );
      if (
        hostSession.version < intent.expectedHostSessionVersion ||
        (
          hostSession.state !== "cancelling" &&
          hostSession.state !== "cancelled" &&
          hostSession.state !== "completed" &&
          hostSession.state !== "failed" &&
          hostSession.state !== "interrupted"
        ) ||
        !runtimeSessionMatchesBinding(hostSession, runtimeChat.execution, {
          projectId: thread.projectId,
          threadId: thread.id,
        })
      ) {
        throw new StoreConflictError(
          "Agent Host cancellation result does not match the reserved conversation.",
        );
      }
      if (intent.state === "applied") {
        return { intent, replayed: true };
      }
      if (intent.state !== "dispatched") {
        throw new StoreConflictError(
          "Runtime cancellation was not durably marked as dispatched.",
        );
      }
      const appliedAt = isoNow();
      const applied: RuntimeChatCancellationIntent = {
        ...intent,
        state: "applied",
        appliedAt,
      };
      assistant.runtimeChat = {
        ...runtimeChat,
        cancellation: applied,
      };
      assistant.updatedAt = appliedAt;
      return { intent: applied, replayed: false };
    }, {
      runtimeCancellationIntentId: request.intentId,
    });
  }

  /**
   * Releases a reservation only before a Host call could have started.
   * Once dispatched, even a Host conflict is ambiguous with a concurrent or
   * replayed command and must retain the durable fence.
   */
  async rollbackRuntimeCancellation(
    input: RuntimeCancellationIntentMutationInput & {
      reason: "pre-dispatch";
    },
  ): Promise<RuntimeCancellationIntentMutationResult> {
    assertRuntimeCancellationIntentMutationInput(input);
    if (input.reason !== "pre-dispatch") {
      throw new StoreValidationError(
        "Runtime cancellation rollback reason is invalid.",
      );
    }
    const request = structuredClone(input);
    return this.mutate((data) => {
      const located = findRuntimeCancellationIntent(data, request);
      if (!located) {
        return { replayed: true, rolledBack: false };
      }
      const { assistant, intent } = located;
      if (intent.state === "applied" || intent.state === "dispatched") {
        throw new StoreConflictError(
          "Runtime cancellation can no longer be rolled back safely.",
        );
      }
      const runtimeChat = { ...assistant.runtimeChat! };
      delete runtimeChat.cancellation;
      assistant.runtimeChat = runtimeChat;
      assistant.updatedAt = isoNow();
      return { replayed: false, rolledBack: true };
    }, {
      runtimeCancellationIntentId: request.intentId,
    });
  }

  /**
   * Returns bounded, non-secret recovery work for Runtime cancellations whose
   * Web-side CAS has not yet joined an exact Host or terminal result.
   *
   * The returned values are detached snapshots. Prompt text, absolute
   * workspace paths, credentials and Host lease ownership are never included.
   * The optional exclusive cursor rotates after its sort key and wraps once,
   * allowing a bounded worker to advance past a permanently failing item.
   */
  async listPendingRuntimeCancellations(
    limit = 100,
    after?: RuntimeCancellationRecoveryCursor,
  ): Promise<PendingRuntimeCancellation[]> {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1_000 ||
      (after !== undefined &&
        (!isRecord(after) ||
          !hasExactKeys(after, new Set(["reservedAt", "intentId"])) ||
          typeof after.reservedAt !== "string" ||
          after.reservedAt.length < 20 ||
          after.reservedAt.length > 40 ||
          !Number.isFinite(Date.parse(after.reservedAt)) ||
          typeof after.intentId !== "string" ||
          !RUNTIME_CHAT_IDENTIFIER.test(after.intentId)))
    ) {
      throw new StoreValidationError(
        "Runtime cancellation recovery page is invalid.",
      );
    }
    const data = await this.snapshot();
    const pending = data.messages
      .flatMap((assistant): PendingRuntimeCancellation[] => {
        const runtimeChat = assistant.runtimeChat;
        const intent = runtimeChat?.cancellation;
        if (
          assistant.role !== "assistant" ||
          runtimeChat?.messageKind !== "response" ||
          !intent ||
          intent.state === "applied"
        ) {
          return [];
        }
        const thread = data.threads.find(
          (item) => item.id === assistant.threadId,
        );
        if (!thread) {
          throw new StoreCorruptError(
            "Runtime cancellation recovery scope is missing.",
          );
        }
        return [{
          intent: structuredClone(intent),
          binding: structuredClone(runtimeChat.execution),
          threadId: thread.id,
          projectId: thread.projectId,
          responseId: runtimeChat.responseId,
        }];
      })
      .sort(
        (left, right) =>
          left.intent.reservedAt.localeCompare(right.intent.reservedAt) ||
          left.intent.intentId.localeCompare(right.intent.intentId),
        );
    if (!after || pending.length === 0) {
      return pending.slice(0, limit);
    }

    const startIndex = pending.findIndex(
      (item) =>
        item.intent.reservedAt.localeCompare(after.reservedAt) > 0 ||
        (item.intent.reservedAt === after.reservedAt &&
          item.intent.intentId.localeCompare(after.intentId) > 0),
    );
    const wrappedStart = startIndex === -1 ? 0 : startIndex;
    return [
      ...pending.slice(wrappedStart),
      ...pending.slice(0, wrappedStart),
    ].slice(0, limit);
  }

  async beginChat(input: BeginChatInput): Promise<BeginChatResult> {
    if (
      typeof input.userContent !== "string" ||
      !input.userContent.trim() ||
      Buffer.byteLength(input.userContent, "utf8") > 4 * 1024 * 1024 ||
      (input.responseId !== undefined &&
        !RUNTIME_CHAT_IDENTIFIER.test(input.responseId))
    ) {
      throw new StoreValidationError("Chat request is invalid.");
    }
    return this.mutate((data) => {
      const thread = required(
        data.threads.find((item) => item.id === input.threadId),
        "Thread",
        input.threadId,
      );
      if (thread.mode !== "chat" || thread.status !== "active") {
        throw new StoreConflictError(
          "Chat can only start in an active Chat thread.",
        );
      }
      if (
        data.messages.some(
          (message) =>
            message.threadId === thread.id &&
            message.role === "assistant" &&
            (message.status === "pending" ||
              message.status === "streaming"),
        )
      ) {
        throw new StoreConflictError(
          "This Chat thread already has an active response.",
        );
      }
      const now = isoNow();
      const userMessage: Message = {
        id: randomUUID(),
        threadId: thread.id,
        role: "user",
        content: input.userContent,
        status: "completed",
        createdAt: now,
        updatedAt: now,
      };
      const assistantMessage: Message = {
        id: randomUUID(),
        threadId: thread.id,
        role: "assistant",
        content: "",
        status: "pending",
        ...((input.assistantMetadata || input.responseId)
          ? {
              metadata: {
                ...(input.assistantMetadata ?? {}),
                ...(input.responseId
                  ? { responseId: input.responseId }
                  : {}),
              },
            }
          : {}),
        createdAt: now,
        updatedAt: now,
      };
      data.messages.push(userMessage, assistantMessage);
      thread.updatedAt = now;
      thread.lastMessageAt = now;
      touchProject(data, thread.projectId, now);
      return { userMessage, assistantMessage };
    });
  }

  async reconcileRuntimeChatTerminal(
    input: ReconcileRuntimeChatTerminalInput,
  ): Promise<ReconcileRuntimeChatTerminalResult> {
    if (
      input.schemaVersion !== 1 ||
      (input.binding.schemaVersion !== 1 &&
        input.binding.schemaVersion !== 2) ||
      input.terminal.schemaVersion !== 1
    ) {
      throw new StoreConflictError(
        "Runtime Chat reconciliation version does not match.",
      );
    }
    if (
      !RUNTIME_CHAT_IDENTIFIER.test(input.outboxEventId) ||
      !isPositiveSafeInteger(input.terminalSessionVersion)
    ) {
      throw new StoreValidationError(
        "Runtime Chat terminal event binding is invalid.",
      );
    }
    assertRuntimeChatExecutionBinding(input.binding, "input");
    assertRuntimeChatTerminalInput(input.terminal);

    return this.mutate((data) => {
      const eventOwner = data.messages.find(
        (message) =>
          message.runtimeChat?.messageKind === "response" &&
          message.runtimeChat.terminal?.outboxEventId === input.outboxEventId,
      );
      if (
        eventOwner?.runtimeChat &&
        (eventOwner.runtimeChat.execution.runtimeSessionId !==
          input.binding.runtimeSessionId ||
          eventOwner.runtimeChat.execution.generation !==
            input.binding.generation)
      ) {
        throw new StoreConflictError(
          "Runtime Chat terminal event is already bound to another session.",
        );
      }
      const matchingResponses = data.messages.filter(
        (message) =>
          message.runtimeChat?.messageKind === "response" &&
          message.runtimeChat.execution.runtimeSessionId ===
            input.binding.runtimeSessionId &&
          message.runtimeChat.execution.generation ===
            input.binding.generation,
      );
      if (!matchingResponses.length) {
        throw new StoreNotFoundError(
          "Runtime Chat session",
          `${input.binding.runtimeSessionId}:${input.binding.generation}`,
        );
      }
      if (matchingResponses.length !== 1) {
        throw new StoreConflictError(
          "Runtime Chat session generation binding is ambiguous.",
        );
      }
      const responseId = matchingResponses[0].runtimeChat!.responseId;
      const messages = runtimeChatMessages(data, responseId);
      const pair = replayedRuntimeChatStart(messages, {
        threadId: messages[0]?.threadId ?? "",
        responseId,
        userContent:
          messages.find((message) => message.role === "user")?.content ?? "",
        binding: input.binding,
      });
      const assistant = pair.assistantMessage;
      const runtimeChat = assistant.runtimeChat;
      if (!runtimeChat || runtimeChat.messageKind !== "response") {
        throw new StoreConflictError(
          "Runtime Chat response binding does not match.",
        );
      }
      if (
        runtimeChat.cancellation &&
        input.terminalSessionVersion <
          runtimeChat.cancellation.expectedHostSessionVersion
      ) {
        throw new StoreConflictError(
          "Runtime Chat terminal version precedes the dispatched cancellation.",
        );
      }
      const authorizedSession =
        input.binding.schemaVersion === 2
          ? requiredAuthorizedAgentSession(
              data,
              input.binding,
              assistant.threadId,
              responseId,
            )
          : undefined;

      const existingUsage = runtimeChatUsage(
        data,
        responseId,
        assistant.id,
      );
      if (runtimeChat.terminal) {
        if (
          !sameRuntimeChatTerminal(
            assistant,
            runtimeChat.terminal,
            existingUsage,
            input.terminal,
            input.outboxEventId,
            input.terminalSessionVersion,
          )
        ) {
          throw new StoreConflictError(
            "Runtime Chat terminal replay does not match.",
          );
        }
        if (
          authorizedSession &&
          (authorizedSession.state !== input.terminal.state ||
            authorizedSession.completedAt === undefined)
        ) {
          throw new StoreConflictError(
            "Authorized Runtime Chat Agent session terminal replay does not match.",
          );
        }
        const terminalObservedAt = isoNow();
        const cancellation = runtimeCancellationAppliedAtTerminal(
          runtimeChat.cancellation,
          terminalObservedAt,
        );
        if (
          cancellation &&
          cancellation !== runtimeChat.cancellation
        ) {
          assistant.runtimeChat = {
            ...runtimeChat,
            cancellation,
          };
          assistant.updatedAt = terminalObservedAt;
        }
        return {
          assistantMessage: assistant,
          ...(existingUsage ? { usage: existingUsage } : {}),
          replayed: true,
        };
      }
      if (
        assistant.status !== "pending" &&
        assistant.status !== "streaming"
      ) {
        throw new StoreConflictError(
          "Runtime Chat response is not pending reconciliation.",
        );
      }
      if (
        authorizedSession &&
        authorizedSession.state !== "created" &&
        authorizedSession.state !== "running" &&
        authorizedSession.state !== "waiting"
      ) {
        throw new StoreConflictError(
          "Authorized Runtime Chat Agent session is not active.",
        );
      }

      const now = isoNow();
      const usage = completeRuntimeUsage(input.terminal.usage);
      const usageRuntimeChat: RuntimeChatUsageBinding = {
        schemaVersion: 1,
        responseId,
        runtimeSessionId: input.binding.runtimeSessionId,
        generation: input.binding.generation,
        assistantMessageId: assistant.id,
      };
      const usageEntry: UsageEntry = {
        id: randomUUID(),
        provider: input.binding.providerId,
        model: input.binding.resolvedModel,
        threadId: assistant.threadId,
        ...(usage
          ? {
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              totalTokens: usage.totalTokens,
            }
          : {}),
        source: usage ? "cli_reported" : "unavailable",
        costSource: "unavailable",
        runtimeChat: usageRuntimeChat,
        createdAt: now,
      };
      data.usageEntries.push(usageEntry);

      const terminalRecord = {
        schemaVersion: 1 as const,
        outboxEventId: input.outboxEventId,
        terminalSessionVersion: input.terminalSessionVersion,
        state: input.terminal.state,
        usage: structuredClone(input.terminal.usage),
        usageRecorded: true as const,
        ...(input.terminal.state === "failed"
          ? { failureCode: input.terminal.failureCode }
          : {}),
      };
      assistant.runtimeChat = {
        ...runtimeChat,
        ...(runtimeChat.cancellation
          ? {
              cancellation: runtimeCancellationAppliedAtTerminal(
                runtimeChat.cancellation,
                now,
              ),
            }
          : {}),
        terminal: terminalRecord,
      };
      assistant.updatedAt = now;
      assistant.provider = input.binding.providerId;
      assistant.model = input.binding.resolvedModel;
      applyRuntimeTerminalMessage(assistant, input.terminal);
      if (authorizedSession) {
        authorizedSession.state = input.terminal.state;
        authorizedSession.completedAt = now;
        authorizedSession.updatedAt = now;
        authorizedSession.revision += 1;
      }
      const thread = required(
        data.threads.find((item) => item.id === assistant.threadId),
        "Thread",
        assistant.threadId,
      );
      thread.updatedAt = now;
      thread.lastMessageAt = now;
      touchProject(data, thread.projectId, now);

      return {
        assistantMessage: assistant,
        usage: usageEntry,
        replayed: false,
      };
    }, {
      runtimeCancellationTerminal: {
        runtimeSessionId: input.binding.runtimeSessionId,
        generation: input.binding.generation,
      },
    });
  }

  async appendMessage(input: MessageCreate): Promise<Message> {
    if (Object.hasOwn(input, "runtimeChat")) {
      throw new StoreValidationError(
        "Runtime Chat bindings can only be created by beginRuntimeChat.",
      );
    }
    const now = isoNow();
    return this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === input.threadId), "Thread", input.threadId);
      if (
        input.role === "assistant" &&
        (input.status === "pending" ||
          input.status === "streaming") &&
        data.messages.some(
          (message) =>
            message.threadId === thread.id &&
            message.role === "assistant" &&
            (message.status === "pending" ||
              message.status === "streaming"),
        )
      ) {
        throw new StoreConflictError(
          "This Chat thread already has an active response.",
        );
      }
      const message: Message = {
        id: randomUUID(),
        threadId: input.threadId,
        role: input.role,
        content: input.content,
        status: input.status ?? "completed",
        ...(input.name ? { name: input.name } : {}),
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.error ? { error: input.error } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
        createdAt: now,
        updatedAt: now,
      };
      data.messages.push(message);
      thread.updatedAt = now;
      thread.lastMessageAt = now;
      touchProject(data, thread.projectId, now);
      return message;
    });
  }

  async listMessages(threadId?: string): Promise<Message[]> {
    return (await this.snapshot()).messages
      .filter((message) => !threadId || message.threadId === threadId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async getMessage(id: string): Promise<Message | undefined> {
    return (await this.snapshot()).messages.find((message) => message.id === id);
  }

  async updateMessage(id: string, patch: MessageUpdate): Promise<Message> {
    return this.mutate((data) => {
      const message = required(data.messages.find((item) => item.id === id), "Message", id);
      if (message.runtimeChat) {
        throw new StoreConflictError(
          "A Runtime Chat message can only be changed by its dedicated runtime contract.",
        );
      }
      Object.assign(message, patch, { updatedAt: isoNow() });
      return message;
    });
  }

  async settleChatResponse(
    input: SettleChatResponseInput,
  ): Promise<Message> {
    if (
      input.responseId !== undefined &&
      !RUNTIME_CHAT_IDENTIFIER.test(input.responseId)
    ) {
      throw new StoreValidationError("Chat response identity is invalid.");
    }
    return this.mutate((data) => {
      const message = required(
        data.messages.find((item) => item.id === input.messageId),
        "Message",
        input.messageId,
      );
      if (
        message.metadata &&
        Object.hasOwn(message.metadata, "responseId") &&
        (typeof message.metadata.responseId !== "string" ||
          !RUNTIME_CHAT_IDENTIFIER.test(message.metadata.responseId))
      ) {
        throw new StoreConflictError(
          "Chat response identity is not valid for settlement.",
        );
      }
      const storedResponseId = legacyChatResponseId(message);
      if (
        message.role !== "assistant" ||
        message.runtimeChat ||
        (message.status !== "pending" && message.status !== "streaming") ||
        storedResponseId !== input.responseId
      ) {
        throw new StoreConflictError(
          "Chat response state or identity changed before settlement.",
        );
      }
      const now = isoNow();
      message.content = input.content;
      message.status = input.status;
      message.provider = input.provider;
      message.model = input.model;
      message.error = input.error;
      message.metadata = input.metadata
        ? structuredClone(input.metadata)
        : undefined;
      message.updatedAt = now;
      const thread = required(
        data.threads.find((item) => item.id === message.threadId),
        "Thread",
        message.threadId,
      );
      thread.updatedAt = now;
      thread.lastMessageAt = now;
      touchProject(data, thread.projectId, now);
      return message;
    });
  }

  async deleteMessage(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.messages.findIndex((message) => message.id === id);
      if (index < 0) throw new StoreNotFoundError("Message", id);
      if (data.messages[index].runtimeChat) {
        throw new StoreConflictError(
          "A Runtime Chat message cannot be deleted independently.",
        );
      }
      data.messages.splice(index, 1);
      return undefined;
    });
  }

  /**
   * Atomically adopts a Host-owned scheduled Work graph into the Web
   * compatibility projection. Exact replays are read-only and never reset an
   * interrupted/terminal Run; a changed commitment fails closed.
   */
  async beginScheduledWorkProjection(
    input: BeginScheduledWorkProjectionInput,
  ): Promise<BeginScheduledWorkProjectionResult> {
    const prepared = prepareScheduledWorkProjection(input);
    return this.mutate((data) => {
      const sourceOwner = data.runs.find((candidate) =>
        scheduledProjectionMarker(candidate)?.sourceJobId ===
        prepared.marker.sourceJobId
      );
      if (sourceOwner && sourceOwner.id !== prepared.runId) {
        throw new StoreConflictError(
          "The scheduled source job is already bound to another Work run.",
        );
      }
      const existing = data.runs.find((candidate) => candidate.id === prepared.runId);
      if (existing) {
        return replayScheduledWorkProjection(data, existing, prepared);
      }

      const project = required(
        data.projects.find((item) => item.id === prepared.projectId),
        "Project",
        prepared.projectId,
      );
      const thread = required(
        data.threads.find((item) => item.id === prepared.threadId),
        "Thread",
        prepared.threadId,
      );
      if (project.status !== "active") {
        throw new StoreConflictError(
          "Scheduled Work requires an active project.",
        );
      }
      if (thread.status !== "active" || thread.mode !== "work") {
        throw new StoreConflictError(
          "Scheduled Work requires an active Work thread.",
        );
      }
      if (thread.projectId !== project.id) {
        throw new StoreConflictError(
          "Scheduled Work project and thread do not match.",
        );
      }

      const now = isoNow();
      const message: Message = {
        id: randomUUID(),
        threadId: prepared.threadId,
        role: "user",
        content: prepared.requestContent,
        status: "completed",
        runId: prepared.runId,
        createdAt: now,
        updatedAt: now,
      };
      const main = prepared.composition.assignments.find(
        (binding) => binding.role === "main",
      )!;
      const run: WorkRun = {
        id: prepared.runId,
        projectId: prepared.projectId,
        threadId: prepared.threadId,
        mode: "work",
        sensitivity: project.sensitivity,
        objective: prepared.requestContent,
        status: "queued",
        plan: structuredClone(prepared.plan),
        provider: main.providerConnectionId,
        model: main.modelProfileId,
        executionSnapshot:
          prepared.executionSnapshot ??
          createUnresolvedExecutionSnapshot({
            provider: main.providerConnectionId,
            model: main.modelProfileId,
            reasoning: main.reasoningEffort,
            capturedAt: prepared.composition.capturedAt,
          }),
        requestedByMessageId: message.id,
        approvalRequired: false,
        metadata: {
          scheduledWorkProjection: prepared.marker,
          scheduledWorkPolicy: scheduledWorkPolicyMetadata(
            prepared.composition,
          ),
        },
        createdAt: now,
        updatedAt: now,
        approvedAt: now,
      };
      const tasks = prepared.tasks.map((task): RunTask => ({
        id: task.id,
        runId: run.id,
        title: task.title,
        description: task.description,
        role: task.role,
        agent: task.agent,
        agentDefinitionId: task.binding.agentDefinitionId,
        agentDefinitionRevision: task.binding.agentDefinitionRevision,
        dependsOn: [...task.dependsOn],
        status: "pending",
        attempt: 0,
        provider: task.provider,
        model: task.model,
        reasoningEffort: task.binding.reasoningEffort,
        metadata: scheduledTaskMetadata(
          task,
          prepared.projectionHash,
        ),
        createdAt: now,
        updatedAt: now,
      }));
      const events: RunEvent[] = [
        {
          id: randomUUID(),
          runId: run.id,
          type: "run.created",
          label: "Scheduled Work projected from Agent Host",
          data: {
            scheduleId: prepared.marker.scheduleId,
            scheduleVersion: prepared.marker.scheduleVersion,
            snapshotId: prepared.marker.snapshotId,
            projectionHash: prepared.projectionHash,
          },
          createdAt: now,
        },
        ...tasks.map((task): RunEvent => ({
          id: randomUUID(),
          runId: run.id,
          taskId: task.id,
          type: "task.assigned",
          label: `Scheduled ${task.role} Agent assigned`,
          data: scheduledTaskAssignedEventData(task, prepared.projectionHash),
          createdAt: now,
        })),
      ];

      data.messages.push(message);
      data.runs.push(run);
      data.runTasks.push(...tasks);
      data.runEvents.push(...events);
      thread.updatedAt = now;
      thread.lastMessageAt = now;
      touchProject(data, project.id, now);
      return {
        run,
        userMessage: message,
        tasks,
        events,
        planHash: prepared.planHash,
        projectionHash: prepared.projectionHash,
        replayed: false,
      };
    });
  }

  /**
   * Atomically settles only an exact scheduled Work projection. The terminal
   * Run, its single assistant response, and its completion event share one
   * commitment so a worker retry can observe an exact replay without writing
   * duplicates or re-running a Provider.
   */
  async finalizeScheduledWorkProjection(
    input: FinalizeScheduledWorkProjectionInput,
  ): Promise<FinalizeScheduledWorkProjectionResult> {
    const prepared = prepareScheduledWorkTerminal(input);
    return this.mutate((data) => {
      const run = required(
        data.runs.find((candidate) => candidate.id === prepared.runId),
        "Run",
        prepared.runId,
      );
      const projection = scheduledProjectionMarker(run);
      if (
        !projection ||
        projection.sourceJobId !== prepared.sourceJobId ||
        projection.projectionHash !== prepared.projectionHash ||
        projection.projectId !== run.projectId ||
        projection.threadId !== run.threadId ||
        run.mode !== "work" ||
        run.approvalRequired !== false
      ) {
        throw new StoreConflictError(
          "Scheduled Work terminal input does not match the existing projection commitment.",
        );
      }

      const userMessage = data.messages.find(
        (message) => message.id === run.requestedByMessageId,
      );
      const projectedUserMessages = data.messages.filter(
        (message) => message.runId === run.id && message.role === "user",
      );
      if (
        !userMessage ||
        projectedUserMessages.length !== 1 ||
        userMessage.threadId !== run.threadId ||
        userMessage.role !== "user" ||
        userMessage.status !== "completed" ||
        userMessage.runId !== run.id ||
        run.objective !== userMessage.content ||
        sha256(userMessage.content) !== projection.requestSha256 ||
        Buffer.byteLength(userMessage.content, "utf8") !==
          projection.requestByteCount ||
        run.plan === undefined ||
        payloadHash(run.plan) !== projection.planHash
      ) {
        throw new StoreConflictError(
          "Scheduled Work terminal input does not match the exact projected Run.",
        );
      }

      const existingTerminal = scheduledWorkTerminalMarker(run);
      if (existingTerminal) {
        return replayScheduledWorkTerminal(data, run, prepared, existingTerminal);
      }
      if (isScheduledTerminalStatus(run.status)) {
        throw new StoreConflictError(
          "Scheduled Work is terminal without an atomic terminal projection.",
        );
      }
      if (
        run.status !== "queued" &&
        run.status !== "running" &&
        run.status !== "verifying" &&
        run.status !== "synthesizing"
      ) {
        throw new StoreConflictError(
          `Scheduled Work cannot be finalized from status '${run.status}'.`,
        );
      }

      const existingAssistantMessages = data.messages.filter(
        (message) => message.runId === run.id && message.role === "assistant",
      );
      const existingTerminalEvents = data.runEvents.filter(
        (event) =>
          event.runId === run.id &&
          event.data?.scheduledProjectionHash === prepared.projectionHash &&
          event.data?.scheduledTerminalHash !== undefined,
      );
      if (
        existingAssistantMessages.length !== 0 ||
        existingTerminalEvents.length !== 0
      ) {
        throw new StoreConflictError(
          "Scheduled Work terminal projection has conflicting message or event state.",
        );
      }

      const provider = prepared.provider ?? run.provider;
      const model = prepared.model ?? run.model;
      if (!provider || !model) {
        throw new StoreConflictError(
          "Scheduled Work terminal projection requires exact Provider and model provenance.",
        );
      }
      const now = isoNow();
      const tasks = data.runTasks.filter((task) => task.runId === run.id);
      if (
        tasks.length < 1 ||
        tasks.some(
          (task) =>
            task.metadata?.scheduledProjectionHash !== prepared.projectionHash,
        )
      ) {
        throw new StoreConflictError(
          "Scheduled Work terminal projection has an incomplete task commitment.",
        );
      }
      const activeTasks = tasks.filter((task) =>
        isActiveScheduledTaskStatus(task.status)
      );
      if (prepared.status === "completed" && activeTasks.length > 0) {
        throw new StoreConflictError(
          "Completed scheduled Work cannot retain active tasks.",
        );
      }
      if (prepared.status !== "completed") {
        for (const task of activeTasks) {
          const terminal = scheduledTaskTerminal(prepared.status);
          task.status = terminal.status;
          task.error = terminal.error;
          task.completedAt = now;
          task.updatedAt = now;
        }
      }
      const taskTerminalHash = scheduledTerminalTaskHash(tasks);
      const terminalHash = scheduledWorkTerminalHash(
        prepared,
        provider,
        model,
        taskTerminalHash,
      );
      const assistantMessageId = prepared.assistantContent === undefined
        ? undefined
        : randomUUID();
      const eventId = randomUUID();
      const terminalMarker: ScheduledWorkTerminalMarker = {
        schemaVersion: 1,
        sourceJobId: prepared.sourceJobId,
        projectionHash: prepared.projectionHash,
        taskTerminalHash,
        terminalHash,
        eventId,
        ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
      };

      run.status = prepared.status;
      if (prepared.result === undefined) delete run.result;
      else run.result = prepared.result;
      if (prepared.error === undefined) delete run.error;
      else run.error = prepared.error;
      run.provider = provider;
      run.model = model;
      run.completedAt = now;
      run.updatedAt = now;
      const terminalMetadata = { ...(run.metadata ?? {}) };
      if (prepared.completionAssessment === undefined) {
        delete terminalMetadata.completionAssessment;
      } else {
        terminalMetadata.completionAssessment = prepared.completionAssessment;
      }
      run.metadata = {
        ...terminalMetadata,
        scheduledWorkTerminal: terminalMarker,
      };

      const assistantMessage: Message | undefined =
        assistantMessageId === undefined
          ? undefined
          : {
              id: assistantMessageId,
              threadId: run.threadId,
              role: "assistant",
              content: prepared.assistantContent!,
              status: prepared.result === undefined ? "failed" : "completed",
              provider,
              model,
              runId: run.id,
              ...(prepared.result === undefined && prepared.error !== undefined
                ? { error: prepared.error }
                : {}),
              metadata: {
                scheduledWorkTerminal: {
                  schemaVersion: 1,
                  sourceJobId: prepared.sourceJobId,
                  projectionHash: prepared.projectionHash,
                  taskTerminalHash,
                  terminalHash,
                },
              },
              createdAt: now,
              updatedAt: now,
            };
      const event: RunEvent = {
        id: eventId,
        runId: run.id,
        type: scheduledTerminalEventType(prepared.status),
        label: scheduledTerminalEventLabel(prepared.status),
        data: {
          status: prepared.status,
          sourceJobId: prepared.sourceJobId,
          scheduledProjectionHash: prepared.projectionHash,
          scheduledTaskTerminalHash: taskTerminalHash,
          scheduledTerminalHash: terminalHash,
          ...(assistantMessageId === undefined ? {} : { assistantMessageId }),
        },
        createdAt: now,
      };
      if (assistantMessage) data.messages.push(assistantMessage);
      data.runEvents.push(event);
      const thread = required(
        data.threads.find((candidate) => candidate.id === run.threadId),
        "Thread",
        run.threadId,
      );
      thread.updatedAt = now;
      if (assistantMessage) thread.lastMessageAt = now;
      touchProject(data, run.projectId, now);
      return {
        run,
        ...(assistantMessage === undefined ? {} : { assistantMessage }),
        tasks,
        event,
        terminalHash,
        taskTerminalHash,
        ...(prepared.completionAssessment === undefined
          ? {}
          : { completionAssessment: prepared.completionAssessment }),
        replayed: false,
      };
    });
  }

  async createRun(input: RunCreate): Promise<WorkRun> {
    const thread = required(await this.getThread(input.threadId), "Thread", input.threadId);
    if (thread.projectId !== input.projectId) throw new Error("Run project and thread do not match.");
    const now = isoNow();
    const run: WorkRun = {
      id: randomUUID(),
      projectId: input.projectId,
      threadId: input.threadId,
      mode: input.mode ?? "work",
      sensitivity: input.sensitivity ?? "internal",
      objective: requiredText(input.objective, "Run objective"),
      status: input.status ?? "planning",
      approvalRequired: input.approvalRequired ?? true,
      ...(input.plan ? { plan: input.plan } : {}),
      ...(input.result ? { result: input.result } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      executionSnapshot:
        input.executionSnapshot ??
        createUnresolvedExecutionSnapshot({
          provider: input.provider,
          model: input.model,
          capturedAt: now,
        }),
      ...(input.requestedByMessageId ? { requestedByMessageId: input.requestedByMessageId } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.mutate((data) => {
      data.runs.push(run);
      return run;
    });
  }

  async listRuns(filter: { projectId?: string; threadId?: string } = {}): Promise<WorkRun[]> {
    return (await this.snapshot()).runs
      .filter((run) => !filter.projectId || run.projectId === filter.projectId)
      .filter((run) => !filter.threadId || run.threadId === filter.threadId)
      .sort(byUpdatedDesc);
  }

  async getRun(id: string): Promise<WorkRun | undefined> {
    return (await this.snapshot()).runs.find((run) => run.id === id);
  }

  async resolveExecutionSnapshot(input: ExecutionResolutionInput) {
    const data = await this.snapshot();
    return resolveRegistryExecutionSnapshot(data, input);
  }

  async updateRun(id: string, patch: RunUpdate): Promise<WorkRun> {
    return this.mutate((data) => {
      const run = required(data.runs.find((item) => item.id === id), "Run", id);
      Object.assign(run, patch, { updatedAt: isoNow() });
      return run;
    });
  }

  async reserveWorkClarificationAnswer(
    input: ReserveWorkClarificationAnswerInput,
  ): Promise<WorkRun> {
    return this.mutate((data) => {
      const run = required(data.runs.find((item) => item.id === input.runId), "Run", input.runId);
      const clarification = pendingWorkClarification(run.metadata);
      if (
        run.status !== "planning" ||
        !clarification ||
        clarification.gateId !== input.gateId ||
        clarification.requestHash !== input.requestHash ||
        clarification.version !== input.expectedVersion ||
        clarification.state !== "open"
      ) {
        throw new StoreConflictError("The clarification response is stale or already reserved.");
      }
      if (!/^[a-f0-9]{64}$/u.test(input.answerHash)) {
        throw new StoreConflictError("The clarification answer commitment is invalid.");
      }
      const now = isoNow();
      run.metadata = withPendingWorkClarification(run.metadata, {
        ...clarification,
        state: "answering",
        version: clarification.version + 1,
        answerHash: input.answerHash,
        reservedAt: now,
      });
      run.updatedAt = now;
      return run;
    });
  }

  async reopenWorkClarification(input: {
    runId: string;
    gateId: string;
    expectedVersion: number;
  }): Promise<WorkRun> {
    return this.mutate((data) => {
      const run = required(data.runs.find((item) => item.id === input.runId), "Run", input.runId);
      const clarification = pendingWorkClarification(run.metadata);
      if (
        run.status !== "planning" ||
        !clarification ||
        clarification.gateId !== input.gateId ||
        clarification.version !== input.expectedVersion ||
        clarification.state !== "answering"
      ) {
        throw new StoreConflictError("The clarification reservation is no longer current.");
      }
      const reopened = {
        ...clarification,
        state: "open" as const,
        version: clarification.version + 1,
      };
      delete reopened.answerHash;
      delete reopened.reservedAt;
      run.metadata = withPendingWorkClarification(run.metadata, reopened);
      run.updatedAt = isoNow();
      return run;
    });
  }

  async settleWorkClarification(input: {
    runId: string;
    gateId: string;
    expectedVersion: number;
    patch: RunUpdate;
  }): Promise<WorkRun> {
    return this.mutate((data) => {
      const run = required(data.runs.find((item) => item.id === input.runId), "Run", input.runId);
      const clarification = pendingWorkClarification(run.metadata);
      if (
        run.status !== "planning" ||
        !clarification ||
        clarification.gateId !== input.gateId ||
        clarification.version !== input.expectedVersion ||
        clarification.state !== "answering"
      ) {
        throw new StoreConflictError("The clarification reservation is no longer current.");
      }
      const metadata = withoutPendingWorkClarification(input.patch.metadata ?? run.metadata);
      Object.assign(run, input.patch, {
        ...(metadata ? { metadata } : { metadata: undefined }),
        updatedAt: isoNow(),
      });
      return run;
    });
  }

  async deleteRun(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.runs.findIndex((run) => run.id === id);
      if (index < 0) throw new StoreNotFoundError("Run", id);
      const taskIds = new Set(data.runTasks.filter((task) => task.runId === id).map((task) => task.id));
      data.runs.splice(index, 1);
      data.runTasks = data.runTasks.filter((task) => task.runId !== id);
      data.runEvents = data.runEvents.filter((event) => event.runId !== id);
      anonymizeUsage(data, new Set(), new Set([id]), taskIds);
      return undefined;
    });
  }

  async createRunTask(input: RunTaskCreate): Promise<RunTask> {
    await this.requireRun(input.runId);
    const now = isoNow();
    const task: RunTask = {
      id: input.id ?? randomUUID(),
      runId: input.runId,
      title: requiredText(input.title, "Task title"),
      description: input.description.trim(),
      role: input.role,
      dependsOn: input.dependsOn ?? [],
      status: input.status ?? "pending",
      attempt: input.attempt ?? 0,
      ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(input.agentDefinitionId
        ? { agentDefinitionId: input.agentDefinitionId }
        : {}),
      ...(input.agentDefinitionRevision !== undefined
        ? { agentDefinitionRevision: input.agentDefinitionRevision }
        : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.reasoningEffort
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      ...(input.result ? { result: input.result } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: now,
      updatedAt: now,
    };
    return this.mutate((data) => {
      if (data.runTasks.some((item) => item.id === task.id)) {
        throw new Error(`Run task '${task.id}' already exists.`);
      }
      data.runTasks.push(task);
      return task;
    });
  }

  async updateRunTask(id: string, patch: RunTaskUpdate): Promise<RunTask> {
    return this.mutate((data) => {
      const task = required(data.runTasks.find((item) => item.id === id), "Run task", id);
      Object.assign(task, patch, { updatedAt: isoNow() });
      return task;
    });
  }

  async listRunTasks(runId: string): Promise<RunTask[]> {
    return (await this.snapshot()).runTasks
      .filter((task) => task.runId === runId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async appendRunEvent(input: RunEventCreate): Promise<RunEvent> {
    await this.requireRun(input.runId);
    const event: RunEvent = { id: randomUUID(), createdAt: isoNow(), ...input };
    return this.mutate((data) => {
      data.runEvents.push(event);
      return event;
    });
  }

  async listRunEvents(runId: string): Promise<RunEvent[]> {
    return (await this.snapshot()).runEvents
      .filter((event) => event.runId === runId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async appendUsage(input: UsageCreate): Promise<UsageEntry> {
    if (!isRecord(input)) {
      throw new StoreValidationError("Usage input must be an object.");
    }
    if (Object.hasOwn(input, "runtimeChat")) {
      throw new StoreValidationError(
        "Runtime Chat usage can only be created by terminal reconciliation.",
      );
    }
    if (!hasOnlyKeys(input, USAGE_CREATE_KEYS)) {
      throw new StoreValidationError("Usage input contains unsupported fields.");
    }
    assertUsageCreate(input);
    const entry: UsageEntry = { ...input, id: randomUUID(), createdAt: isoNow() };
    return this.mutate((data) => {
      data.usageEntries.push(entry);
      return entry;
    });
  }

  async listUsage(filter: { threadId?: string; runId?: string } = {}): Promise<UsageEntry[]> {
    return (await this.snapshot()).usageEntries
      .filter((entry) => !filter.threadId || entry.threadId === filter.threadId)
      .filter((entry) => !filter.runId || entry.runId === filter.runId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  async getSettings(): Promise<AriSettings> {
    return structuredClone((await this.snapshot()).settings);
  }

  async registrySnapshot(): Promise<RegistryCollections> {
    const data = await this.snapshot();
    return structuredClone({
      providerConnections: data.providerConnections,
      forgeConnections: data.forgeConnections,
      modelProfiles: data.modelProfiles,
      runtimeProfiles: data.runtimeProfiles,
      agentDefinitions: data.agentDefinitions,
      agentSessions: data.agentSessions,
      workspaceBindings: data.workspaceBindings,
      registryEvents: data.registryEvents,
    });
  }

  async mutateRegistry<T>(mutation: (registry: RegistryCollections) => T): Promise<T> {
    return this.mutate((data) => mutation(data));
  }

  async bindProjectWorkspace(input: {
    binding: WorkspaceBinding;
    replace: boolean;
    cas?: ProjectWorkspaceBindingCas;
  }): Promise<WorkspaceBinding> {
    const detachedInput = structuredClone(input);
    return this.mutate((data) => {
      assertWorkspaceBindingCas(detachedInput.cas);
      const binding = detachedInput.cas
        ? {
            ...detachedInput.binding,
            id: workspaceBindingIdForOperation(detachedInput.cas.operationId),
          }
        : detachedInput.binding;
      const existingOperation = detachedInput.cas
        ? data.workspaceBindings.find((item) => item.id === binding.id)
        : undefined;
      if (existingOperation) {
        if (!sameWorkspaceBindingOperation(existingOperation, binding)) {
          throw new StoreConflictError(
            "The workspace binding operation ID was already used for another mutation.",
          );
        }
        return existingOperation;
      }
      const project = required(
        data.projects.find((item) => item.id === binding.projectId),
        "Project",
        binding.projectId,
      );
      assertExpectedUpdatedAt(
        project,
        detachedInput.cas?.expectedProjectUpdatedAt,
        "Project",
      );
      if (project.status !== "active") {
        throw new StoreConflictError("A workspace can only be connected to an active project.");
      }
      const current = data.workspaceBindings.filter(
        (item) => item.projectId === project.id && item.enabled,
      );
      const sameKind = current.filter(
        (item) => item.kind === binding.kind,
      );
      if (sameKind.length && !detachedInput.replace) {
        throw new StoreConflictError(
          `This project already has an active '${binding.kind}' workspace binding.`,
        );
      }
      const projectRunIds = new Set(
        data.runs.filter((run) => run.projectId === project.id).map((run) => run.id),
      );
      assertNoActiveRuns(
        data,
        projectRunIds,
        "A project with active Work cannot change its workspace binding.",
      );
      assertNoActiveRuntimeChats(
        data,
        new Set(
          data.threads
            .filter((thread) => thread.projectId === project.id)
            .map((thread) => thread.id),
        ),
        "A project with an active Runtime Chat cannot change its workspace binding.",
      );
      for (const existing of sameKind) {
        const fromRevision = existing.revision;
        existing.enabled = false;
        existing.revision += 1;
        existing.updatedAt = nextUpdatedAt(existing.updatedAt, binding.createdAt);
        data.registryEvents.push({
          schemaVersion: 1,
          id: `registry-event:${randomUUID()}`,
          entityType: "workspace",
          entityId: existing.id,
          action: "disabled",
          fromRevision,
          toRevision: existing.revision,
          changedFields: ["enabled"],
          createdAt: binding.createdAt,
        });
      }
      data.workspaceBindings.push(binding);
      data.registryEvents.push({
        schemaVersion: 1,
        id: `registry-event:${randomUUID()}`,
        entityType: "workspace",
        entityId: binding.id,
        action: "created",
        toRevision: binding.revision,
        changedFields: ["projectId", "kind", "rootPath", "access", "status"],
        createdAt: binding.createdAt,
      });
      project.updatedAt = nextUpdatedAt(project.updatedAt, binding.updatedAt);
      return binding;
    });
  }

  async exportProject(projectId: string): Promise<AriExportBundle> {
    return exportProject(await this.snapshot(), projectId);
  }

  async exportThread(threadId: string): Promise<AriExportBundle> {
    return exportThread(await this.snapshot(), threadId);
  }

  async importBundle(bundle: AriExportBundle) {
    return this.mutate((data) => materializeImport(data, bundle));
  }

  async updateSettings(patch: AriSettingsUpdate): Promise<AriSettings> {
    return this.mutate((data) => {
      data.settings = mergeSettings(data.settings, patch);
      return data.settings;
    });
  }

  async upsertProviderStatus(input: ProviderStatusInput): Promise<ProviderStatus> {
    const status: ProviderStatus = { ...input, checkedAt: input.checkedAt ?? isoNow() };
    return this.mutate((data) => {
      const index = data.providerStatuses.findIndex((item) => item.id === status.id);
      if (index >= 0) data.providerStatuses[index] = status;
      else data.providerStatuses.push(status);
      return status;
    });
  }

  private async requireProject(id: string): Promise<Project> {
    return required(await this.getProject(id), "Project", id);
  }

  private async requireRun(id: string): Promise<WorkRun> {
    return required(await this.getRun(id), "Run", id);
  }

  private async removeById<T extends { id: string }>(
    label: string,
    id: string,
    select: (data: AriStoreData) => T[],
  ): Promise<void> {
    await this.mutate((data) => {
      const collection = select(data);
      const index = collection.findIndex((item) => item.id === id);
      if (index < 0) throw new StoreNotFoundError(label, id);
      collection.splice(index, 1);
      return undefined;
    });
  }

  private async mutate<T>(
    mutation: (data: AriStoreData) => T | Promise<T>,
    options: StoreMutationOptions = {},
  ): Promise<T> {
    await this.initialize();
    return this.serial(() => this.withWriteLock(async (lock) => {
      const loaded = await this.loadFromDisk();
      if (loaded.migrated) {
        throw new StoreCorruptError(
          "Ari data requires migration. Reinitialize before writing it.",
        );
      }
      const data = loaded.data;
      const cancellationGuards =
        activeRuntimeCancellationGuards(data);
      const compatibilityBackupRequired =
        options.compatibilityBackup?.when(data) ?? false;
      const result = await mutation(data);
      assertRuntimeCancellationGuards(
        data,
        cancellationGuards,
        options.runtimeCancellationIntentId,
        options.runtimeCancellationTerminal,
      );
      validateAriStoreData(data);
      if (compatibilityBackupRequired && options.compatibilityBackup) {
        const backupPath =
          `${this.filePath}.${options.compatibilityBackup.label}-backup-` +
          `${backupTimestamp()}-${randomUUID()}.json`;
        await writeFile(backupPath, loaded.source, {
          encoding: "utf8",
          flag: "wx",
        });
        this.lastCompatibilityBackupPath = backupPath;
      }
      await this.writeAtomic(data, lock);
      return structuredClone(result);
    }));
  }

  private async withWriteLock<T>(
    operation: (lock: OfflineMaintenanceLock) => Promise<T>,
  ): Promise<T> {
    const lock = acquireOfflineMaintenanceLock(this.filePath);
    try {
      return await operation(lock);
    } finally {
      releaseOfflineMaintenanceLock(lock);
    }
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async loadFromDisk(): Promise<LoadedStoreData> {
    const source = await readFile(this.filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (cause) {
      throw new StoreCorruptError(`Ari data at '${this.filePath}' is not valid JSON.`, cause);
    }
    const migrated = migrateStoreData(parsed);
    validateAriStoreData(migrated.data);
    return { ...migrated, source };
  }

  private async writeAtomic(
    data: AriStoreData,
    lock?: OfflineMaintenanceLock,
  ): Promise<void> {
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    let replacementClaim: OfflineMaintenanceReplacementClaim | undefined;
    try {
      if (lock) {
        replacementClaim = authorizeOfflineMaintenanceReplacement(
          lock,
          this.filePath,
          tempPath,
        );
      }
      await renameWithRetry(tempPath, this.filePath);
      if (replacementClaim) {
        const claimToCommit = replacementClaim;
        // commit is deliberately one-shot even when its final validation
        // fails, so it must never be cancelled or reused afterward.
        replacementClaim = undefined;
        commitOfflineMaintenanceReplacement(
          claimToCommit,
          this.filePath,
        );
      }
    } catch (cause) {
      if (replacementClaim) {
        try {
          cancelOfflineMaintenanceReplacement(
            replacementClaim,
            this.filePath,
          );
          replacementClaim = undefined;
        } catch (cancelCause) {
          throw new Error(
            `Could not safely cancel Ari data replacement for '${this.filePath}'.`,
            { cause: cancelCause },
          );
        }
      }
      await unlink(tempPath).catch(() => undefined);
      throw new Error(`Could not atomically replace Ari data file '${this.filePath}'.`, { cause });
    }
  }
}

export class StoreNotFoundError extends Error {
  constructor(readonly entity: string, readonly entityId: string) {
    super(`${entity} '${entityId}' was not found.`);
    this.name = "StoreNotFoundError";
  }
}


export class StoreValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreValidationError";
  }
}


export const store = new AriJsonStore();

interface MigratedStoreData {
  data: AriStoreData;
  migrated: boolean;
  sourceVersion: 1 | 2 | 3 | 4;
}

interface LoadedStoreData extends MigratedStoreData {
  source: string;
}

function migrateStoreData(value: unknown): MigratedStoreData {
  if (!isRecord(value)) throw new StoreCorruptError("Unsupported or missing Ari data version.");
  if (value.version === 4) {
    return { data: value as unknown as AriStoreData, migrated: false, sourceVersion: 4 };
  }
  if (value.version === 3) {
    return {
      data: {
        ...value,
        version: 4,
        forgeConnections: [],
      } as unknown as AriStoreData,
      migrated: true,
      sourceVersion: 3,
    };
  }
  if (value.version !== 1 && value.version !== 2) {
    throw new StoreCorruptError("Unsupported Ari data version.");
  }

  const sourceVersion = value.version;
  const versionTwo = value.version === 1 ? migrateVersionOne(value) : value;
  const legacy = versionTwo as Record<string, unknown>;
  const runs = requiredArray(legacy, "runs").map((item) => {
    const run = requiredRecord(item, "run");
    const capturedAt = typeof run.createdAt === "string" ? run.createdAt : isoNow();
    return {
      ...run,
      executionSnapshot:
        executionSnapshotSchema.safeParse(run.executionSnapshot).success
          ? run.executionSnapshot
          : createUnresolvedExecutionSnapshot({
              provider: typeof run.provider === "string" ? run.provider : undefined,
              model: typeof run.model === "string" ? run.model : undefined,
              capturedAt,
            }),
    };
  });

  return {
    data: {
      ...legacy,
      version: 4,
      runs,
      providerConnections: [],
      forgeConnections: [],
      modelProfiles: [],
      runtimeProfiles: [],
      agentDefinitions: [],
      agentSessions: [],
      workspaceBindings: [],
      registryEvents: [],
    } as unknown as AriStoreData,
    migrated: true,
    sourceVersion,
  };
}

function hasLegacyConnectionPolicies(data: AriStoreData): boolean {
  return [...data.providerConnections, ...data.runtimeProfiles].some(
    (item) => (item as { schemaVersion?: unknown }).schemaVersion === 1,
  );
}

function migrateVersionOne(value: Record<string, unknown>): Record<string, unknown> {
  const legacy = value as Record<string, unknown>;
  const projects = requiredArray(legacy, "projects").map((item) => {
    const project = requiredRecord(item, "project");
    return {
      ...project,
      status: project.status === "archived" ? "archived" : "active",
      ...(typeof project.pinnedAt === "string" ? { pinnedAt: project.pinnedAt } : {}),
    };
  });
  const threads = requiredArray(legacy, "threads").map((item) => {
    const thread = requiredRecord(item, "thread");
    const temporary = thread.temporary === true;
    return {
      ...thread,
      status: thread.status === "archived" ? "archived" : "active",
      temporary,
      ...(typeof thread.pinnedAt === "string" ? { pinnedAt: thread.pinnedAt } : {}),
      ...(temporary && typeof thread.expiresAt === "string" ? { expiresAt: thread.expiresAt } : {}),
    };
  });

  return {
    ...legacy,
    version: 2,
    projects,
    threads,
    messages: requiredArray(legacy, "messages"),
    runs: requiredArray(legacy, "runs"),
    runTasks: requiredArray(legacy, "runTasks"),
    runEvents: requiredArray(legacy, "runEvents"),
    usageEntries: requiredArray(legacy, "usageEntries"),
    providerStatuses: requiredArray(legacy, "providerStatuses"),
    settings: structuredClone(DEFAULT_ARI_SETTINGS),
  };
}






function mergeSettings(current: AriSettings, patch: AriSettingsUpdate): AriSettings {
  const next: AriSettings = {
    theme: patch.theme ?? current.theme,
    language: patch.language ?? current.language,
    timezone: patch.timezone?.trim() || current.timezone,
    accessibility: {
      ...current.accessibility,
      ...patch.accessibility,
    },
    routing: {
      ...current.routing,
      ...patch.routing,
    },
    usage: {
      ...current.usage,
      ...patch.usage,
    },
    dataControls: {
      ...current.dataControls,
      ...patch.dataControls,
    },
    localTools: {
      systemInfo:
        patch.localTools?.systemInfo ??
        current.localTools?.systemInfo ??
        DEFAULT_ARI_SETTINGS.localTools!.systemInfo,
    },
    modelSelection: { ...current.modelSelection, ...patch.modelSelection },
    ui: { ...current.ui, ...patch.ui },
  };
  validateSettings(next);
  return next;
}

function assertNoActiveRuns(data: AriStoreData, runIds: ReadonlySet<string>, message: string) {
  if (data.runs.some((run) => runIds.has(run.id) && !isTerminalRun(run))) {
    throw new StoreConflictError(message);
  }
}

function hasActiveRuntimeChat(data: AriStoreData, threadId: string): boolean {
  return data.messages.some(
    (message) =>
      message.threadId === threadId &&
      message.role === "assistant" &&
      message.runtimeChat?.messageKind === "response" &&
      (message.status === "pending" || message.status === "streaming") &&
      message.runtimeChat.terminal === undefined,
  );
}

function assertNoActiveRuntimeChats(
  data: AriStoreData,
  threadIds: ReadonlySet<string>,
  message: string,
): void {
  if ([...threadIds].some((threadId) => hasActiveRuntimeChat(data, threadId))) {
    throw new StoreConflictError(message);
  }
}

function isTerminalRun(run: WorkRun) {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "interrupted"
  );
}

function deleteThreadMutation(
  data: AriStoreData,
  thread: Thread,
  activeWorkMessage = "A thread with active Work cannot be deleted.",
): void {
  const runIds = new Set(
    data.runs.filter((run) => run.threadId === thread.id).map((run) => run.id),
  );
  assertNoActiveRuns(data, runIds, activeWorkMessage);
  assertNoActiveRuntimeChats(
    data,
    new Set([thread.id]),
    "A thread with an active Runtime Chat cannot be deleted.",
  );
  removeThreadCascade(data, thread.id, runIds);
}

function removeThreadCascade(data: AriStoreData, threadId: string, runIds?: ReadonlySet<string>) {
  const relatedRunIds = new Set(runIds ?? data.runs.filter((run) => run.threadId === threadId).map((run) => run.id));
  const taskIds = new Set(
    data.runTasks.filter((task) => relatedRunIds.has(task.runId)).map((task) => task.id),
  );
  data.threads = data.threads.filter((thread) => thread.id !== threadId);
  data.messages = data.messages.filter((message) => message.threadId !== threadId);
  data.runs = data.runs.filter((run) => !relatedRunIds.has(run.id));
  data.runTasks = data.runTasks.filter((task) => !relatedRunIds.has(task.runId));
  data.runEvents = data.runEvents.filter((event) => !relatedRunIds.has(event.runId));
  data.agentSessions = data.agentSessions.filter((session) =>
    session.schemaVersion === 1
      ? !relatedRunIds.has(session.runId)
      : session.threadId !== threadId,
  );
  anonymizeUsage(data, new Set([threadId]), relatedRunIds, taskIds);
}

function anonymizeUsage(
  data: AriStoreData,
  threadIds: ReadonlySet<string>,
  runIds: ReadonlySet<string>,
  taskIds: ReadonlySet<string> = new Set(),
) {
  for (const entry of data.usageEntries) {
    if (entry.threadId && threadIds.has(entry.threadId)) {
      entry.threadId = undefined;
      entry.runtimeChat = undefined;
    }
    if (entry.runId && runIds.has(entry.runId)) entry.runId = undefined;
    if (entry.taskId && taskIds.has(entry.taskId)) entry.taskId = undefined;
  }
}

const AUTHORIZED_RUNTIME_CHAT_MAX_PROMPT_BYTES = 1024 * 1024;
const AUTHORIZED_RUNTIME_CHAT_INPUT_KEYS = new Set([
  "threadId",
  "responseId",
  "userContent",
  "authorization",
  "execution",
]);
const AUTHORIZED_RUNTIME_CHAT_SELECTION_KEYS = new Set([
  "agentDefinitionId",
  "agentDefinitionRevision",
  "runtimeProfileId",
  "runtimeProfileRevision",
  "modelProfileId",
  "modelProfileRevision",
  "workspaceBindingId",
  "workspaceBindingRevision",
]);
const AUTHORIZED_RUNTIME_CHAT_ATTEMPT_KEYS = new Set([
  "runtimeSessionId",
  "generation",
  "requestedReasoning",
  "resolvedReasoning",
  "promptHash",
  "promptByteCount",
]);
const AUTHORIZED_RUNTIME_CHAT_ROLLBACK_KEYS = new Set([
  "threadId",
  "responseId",
  "binding",
]);

function beginRuntimeChatMutation(
  data: AriStoreData,
  input: BeginRuntimeChatInput,
): BeginRuntimeChatResult {
  const existing = runtimeChatMessages(data, input.responseId);
  if (existing.length) {
    const replay = replayedRuntimeChatStart(existing, input);
    return { ...replay, replayed: true };
  }
  if (
    data.messages.some(
      (message) =>
        message.runtimeChat?.messageKind === "response" &&
        message.runtimeChat.execution.runtimeSessionId ===
          input.binding.runtimeSessionId &&
        message.runtimeChat.execution.generation ===
          input.binding.generation,
    )
  ) {
    throw new StoreConflictError(
      "Runtime Chat session generation is already bound to another response.",
    );
  }

  const thread = required(
    data.threads.find((item) => item.id === input.threadId),
    "Thread",
    input.threadId,
  );
  if (thread.mode !== "chat" || thread.status !== "active") {
    throw new StoreConflictError(
      "Runtime Chat can only start in an active Chat thread.",
    );
  }
  if (
    data.messages.some(
      (message) =>
        message.threadId === thread.id &&
        message.role === "assistant" &&
        (message.status === "pending" || message.status === "streaming"),
    )
  ) {
    throw new StoreConflictError(
      "This Chat thread already has an active response.",
    );
  }

  const now = isoNow();
  const userMessageId = randomUUID();
  const assistantMessageId = randomUUID();
  const userRuntimeChat: RuntimeChatMessageBinding = {
    schemaVersion: 1,
    responseId: input.responseId,
    messageKind: "request",
    counterpartMessageId: assistantMessageId,
    execution: structuredClone(input.binding),
  };
  const assistantRuntimeChat: RuntimeChatMessageBinding = {
    schemaVersion: 1,
    responseId: input.responseId,
    messageKind: "response",
    counterpartMessageId: userMessageId,
    execution: structuredClone(input.binding),
  };
  const userMessage: Message = {
    id: userMessageId,
    threadId: thread.id,
    role: "user",
    content: input.userContent,
    status: "completed",
    runtimeChat: userRuntimeChat,
    createdAt: now,
    updatedAt: now,
  };
  const assistantMessage: Message = {
    id: assistantMessageId,
    threadId: thread.id,
    role: "assistant",
    content: "",
    status: "pending",
    provider: input.binding.providerId,
    model: input.binding.resolvedModel,
    runtimeChat: assistantRuntimeChat,
    createdAt: now,
    updatedAt: now,
  };
  data.messages.push(userMessage, assistantMessage);
  thread.updatedAt = now;
  thread.lastMessageAt = now;
  touchProject(data, thread.projectId, now);
  return { userMessage, assistantMessage, replayed: false };
}

function replayedAuthorizedRuntimeChatStart(
  data: AriStoreData,
  messages: readonly Message[],
  input: BeginAuthorizedRuntimeChatInput,
): BeginAuthorizedRuntimeChatResult {
  const assistant = messages.find(
    (message) => message.runtimeChat?.messageKind === "response",
  );
  const binding = assistant?.runtimeChat?.execution;
  if (!binding || binding.schemaVersion !== 2) {
    throw new StoreConflictError(
      "Authorized Runtime Chat replay is not bound to an authorized session.",
    );
  }
  const sessions = data.agentSessions.filter(
    (session): session is ChatAgentSessionV2 =>
      session.schemaVersion === 2 &&
      session.id === binding.agentSessionId,
  );
  if (sessions.length !== 1) {
    throw new StoreConflictError(
      "Authorized Runtime Chat replay Agent session is ambiguous.",
    );
  }
  const agentSession = sessions[0];
  const expected = authorizedRuntimeChatBinding(
    input,
    agentSession,
    runtimeProviderId(input.authorization.runtimeProfileId),
    binding.resolvedModel,
  );
  const replay = replayedRuntimeChatStart(messages, {
    threadId: input.threadId,
    responseId: input.responseId,
    userContent: input.userContent,
    binding: expected,
  });
  if (
    binding.requestedModel !== binding.resolvedModel ||
    !authorizedAgentSessionMatchesBinding(
      agentSession,
      binding,
      replay.assistantMessage.threadId,
      input.responseId,
    )
  ) {
    throw new StoreConflictError(
      "Authorized Runtime Chat replay provenance does not match.",
    );
  }
  return {
    ...replay,
    agentSession,
    binding,
    replayed: true,
  };
}

function authorizedRuntimeChatBinding(
  input: BeginAuthorizedRuntimeChatInput,
  agentSession: ChatAgentSessionV2,
  providerId: string,
  modelId: string,
): Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }> {
  return {
    schemaVersion: 2,
    runtimeSessionId: input.execution.runtimeSessionId,
    generation: input.execution.generation,
    runtimeKind: "codex-cli",
    runtimeProfileId: input.authorization.runtimeProfileId,
    runtimeProfileRevision: input.authorization.runtimeProfileRevision,
    modelProfileId: input.authorization.modelProfileId,
    modelProfileRevision: input.authorization.modelProfileRevision,
    workspaceBindingId: input.authorization.workspaceBindingId,
    workspaceBindingRevision: input.authorization.workspaceBindingRevision,
    permissionPolicyId: agentSession.permissionPolicyId,
    permissionPolicyHash: agentSession.permissionPolicyHash,
    providerId,
    requestedModel: modelId,
    resolvedModel: modelId,
    requestedReasoning: input.execution.requestedReasoning,
    resolvedReasoning: input.execution.resolvedReasoning,
    promptHash: input.execution.promptHash,
    promptByteCount: input.execution.promptByteCount,
    agentSessionId: agentSession.id,
    executionProjectId: agentSession.executionProjectId,
    agentDefinitionId: input.authorization.agentDefinitionId,
    agentDefinitionRevision: input.authorization.agentDefinitionRevision,
  };
}


function requiredAuthorizedAgentSession(
  data: AriStoreData,
  binding: Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }>,
  threadId: string,
  responseId: string,
): ChatAgentSessionV2 {
  const sessions = data.agentSessions.filter(
    (session): session is ChatAgentSessionV2 =>
      session.schemaVersion === 2 &&
      session.id === binding.agentSessionId,
  );
  const session = sessions[0];
  if (
    sessions.length !== 1 ||
    !session ||
    !authorizedAgentSessionMatchesBinding(
      session,
      binding,
      threadId,
      responseId,
    )
  ) {
    throw new StoreConflictError(
      "Authorized Runtime Chat Agent session provenance does not match.",
    );
  }
  return session;
}

function resolveAuthorizedRuntimeChatSelection(
  data: AriStoreData,
  project: Project,
  input: BeginAuthorizedRuntimeChatInput,
) {
  const stale = () =>
    new StoreConflictError(
      "Authorized Runtime Chat Registry selection is stale or unavailable.",
    );
  const agent = data.agentDefinitions.find(
    (item) =>
      item.id === input.authorization.agentDefinitionId &&
      item.revision === input.authorization.agentDefinitionRevision,
  );
  const runtime = data.runtimeProfiles.find(
    (item) =>
      item.id === input.authorization.runtimeProfileId &&
      item.revision === input.authorization.runtimeProfileRevision,
  );
  const model = data.modelProfiles.find(
    (item) =>
      item.id === input.authorization.modelProfileId &&
      item.revision === input.authorization.modelProfileRevision,
  );
  const workspace = data.workspaceBindings.find(
    (item) =>
      item.id === input.authorization.workspaceBindingId &&
      item.revision === input.authorization.workspaceBindingRevision,
  );
  if (!agent || !runtime || !model || !workspace) throw stale();
  if (
    !agent.enabled ||
    agent.userDisabled ||
    !agent.isCurrent ||
    !agent.roles.includes("main") ||
    agent.workspaceAccess !== "read" ||
    !runtime.enabled ||
    runtime.userDisabled ||
    runtime.kind !== "codex-cli" ||
    runtime.availability !== "ready" ||
    !runtime.supportedRoles.includes("main") ||
    !runtime.capabilities.includes("chat") ||
    !runtime.capabilities.includes("workspace-read") ||
    runtime.workspaceMode !== "scoped-folder" ||
    runtime.inputProtocol !== "stdin" ||
    runtime.outputProtocol !== "jsonl" ||
    !model.enabled ||
    model.userDisabled ||
    model.availability !== "verified" ||
    model.runtimeProfileId !== runtime.id ||
    !model.capabilities.includes("chat") ||
    !workspace.enabled ||
    workspace.userDisabled ||
    workspace.projectId !== project.id ||
    workspace.status !== "ready" ||
    workspace.kind !== "managed" ||
    workspace.managedBy !== "system"
  ) {
    throw stale();
  }
  const runtimeExplicitlyAllowed =
    agent.runtimeSelector.allowedRuntimeIds.includes(runtime.id);
  const runtimeKindAllowed =
    agent.runtimeSelector.allowedKinds.includes(runtime.kind);
  if (!runtimeExplicitlyAllowed && !runtimeKindAllowed) throw stale();
  if (
    (agent.modelSelector.mode === "manual" &&
      !agent.modelSelector.allowedModelIds.includes(model.id)) ||
    (agent.modelSelector.mode !== "manual" &&
      agent.modelSelector.allowedModelIds.length > 0 &&
      !agent.modelSelector.allowedModelIds.includes(model.id))
  ) {
    throw stale();
  }
  if (
    agent.modelSelector.requiredCapabilities.some(
      (capability) => !model.capabilities.includes(capability),
    )
  ) {
    throw stale();
  }
  for (const effort of [
    input.execution.requestedReasoning,
    input.execution.resolvedReasoning,
  ]) {
    if (effort !== "auto" && !model.reasoningEfforts.includes(effort)) {
      throw stale();
    }
  }
  if (
    runtime.schemaVersion !== 2 ||
    !sensitivityWithinLimit(project.sensitivity, runtime.maxSensitivity)
  ) {
    throw stale();
  }
  return { agent, runtime, model, workspace };
}

function assertBeginAuthorizedRuntimeChatInput(
  input: BeginAuthorizedRuntimeChatInput,
): void {
  if (
    !isRecord(input) ||
    !hasExactKeys(input, AUTHORIZED_RUNTIME_CHAT_INPUT_KEYS) ||
    !isRecord(input.authorization) ||
    !hasExactKeys(
      input.authorization,
      AUTHORIZED_RUNTIME_CHAT_SELECTION_KEYS,
    ) ||
    !isRecord(input.execution) ||
    !hasExactKeys(input.execution, AUTHORIZED_RUNTIME_CHAT_ATTEMPT_KEYS) ||
    !RUNTIME_CHAT_IDENTIFIER.test(input.threadId) ||
    !RUNTIME_CHAT_IDENTIFIER.test(input.responseId) ||
    typeof input.userContent !== "string" ||
    !input.userContent.trim() ||
    Buffer.byteLength(input.userContent, "utf8") > 4 * 1024 * 1024 ||
    ![
      input.authorization.agentDefinitionId,
      input.authorization.runtimeProfileId,
      input.authorization.modelProfileId,
      input.authorization.workspaceBindingId,
      input.execution.runtimeSessionId,
    ].every(
      (value) =>
        typeof value === "string" && RUNTIME_CHAT_IDENTIFIER.test(value),
    ) ||
    ![
      input.authorization.agentDefinitionRevision,
      input.authorization.runtimeProfileRevision,
      input.authorization.modelProfileRevision,
      input.authorization.workspaceBindingRevision,
    ].every(isPositiveSafeInteger) ||
    input.execution.generation !== 1 ||
    typeof input.execution.requestedReasoning !== "string" ||
    !RUNTIME_CHAT_REASONING.has(input.execution.requestedReasoning) ||
    typeof input.execution.resolvedReasoning !== "string" ||
    !RUNTIME_CHAT_REASONING.has(input.execution.resolvedReasoning) ||
    typeof input.execution.promptHash !== "string" ||
    !RUNTIME_CHAT_HASH.test(input.execution.promptHash) ||
    typeof input.execution.promptByteCount !== "number" ||
    !Number.isSafeInteger(input.execution.promptByteCount) ||
    input.execution.promptByteCount < 0 ||
    input.execution.promptByteCount >
      AUTHORIZED_RUNTIME_CHAT_MAX_PROMPT_BYTES
  ) {
    throw new StoreValidationError(
      "Authorized Runtime Chat input is invalid.",
    );
  }
}


function sensitivityWithinLimit(
  sensitivity: Sensitivity,
  maximum: Sensitivity,
): boolean {
  const rank: Record<Sensitivity, number> = {
    public: 0,
    internal: 1,
    confidential: 2,
  };
  return rank[sensitivity] <= rank[maximum];
}


function legacyChatResponseId(message: Message): string | undefined {
  if (message.runtimeChat) return undefined;
  const responseId = message.metadata?.responseId;
  return typeof responseId === "string" ? responseId : undefined;
}

function replayedRuntimeChatStart(
  messages: readonly Message[],
  input: BeginRuntimeChatInput,
): Pick<BeginRuntimeChatResult, "userMessage" | "assistantMessage"> {
  if (!messages.length) {
    throw new StoreNotFoundError("Runtime Chat response", input.responseId);
  }
  if (messages.length !== 2) {
    throw new StoreConflictError("Runtime Chat response replay is ambiguous.");
  }
  const userMessage = messages.find(
    (message) => message.runtimeChat?.messageKind === "request",
  );
  const assistantMessage = messages.find(
    (message) => message.runtimeChat?.messageKind === "response",
  );
  if (
    !userMessage?.runtimeChat ||
    !assistantMessage?.runtimeChat ||
    userMessage.role !== "user" ||
    assistantMessage.role !== "assistant" ||
    userMessage.threadId !== input.threadId ||
    assistantMessage.threadId !== input.threadId ||
    userMessage.content !== input.userContent ||
    userMessage.runtimeChat.counterpartMessageId !== assistantMessage.id ||
    assistantMessage.runtimeChat.counterpartMessageId !== userMessage.id ||
    !sameRuntimeChatExecution(
      userMessage.runtimeChat.execution,
      input.binding,
    ) ||
    !sameRuntimeChatExecution(
      assistantMessage.runtimeChat.execution,
      input.binding,
    )
  ) {
    throw new StoreConflictError(
      "Runtime Chat response replay does not match its original payload.",
    );
  }
  return { userMessage, assistantMessage };
}

function runtimeChatUsage(
  data: AriStoreData,
  responseId: string,
  assistantMessageId: string,
): UsageEntry | undefined {
  const matches = data.usageEntries.filter(
    (entry) => entry.runtimeChat?.responseId === responseId,
  );
  if (matches.length > 1) {
    throw new StoreConflictError(
      "Runtime Chat usage reconciliation is ambiguous.",
    );
  }
  const usage = matches[0];
  if (
    usage?.runtimeChat &&
    usage.runtimeChat.assistantMessageId !== assistantMessageId
  ) {
    throw new StoreConflictError(
      "Runtime Chat usage binding does not match.",
    );
  }
  return usage;
}

function applyRuntimeTerminalMessage(
  assistant: Message,
  terminal: RuntimeChatTerminal,
): void {
  if (terminal.state === "completed") {
    assistant.status = "completed";
    assistant.content = terminal.sanitizedFinalText;
    assistant.error = undefined;
    return;
  }
  assistant.status = "failed";
  if (terminal.state === "cancelled") {
    assistant.content = "응답 생성을 중지했습니다.";
    assistant.error = "응답 생성을 중지했습니다.";
  } else if (terminal.state === "interrupted") {
    assistant.content = "서버 재시작으로 응답 생성이 중단되었습니다.";
    assistant.error = "서버 재시작으로 응답 생성이 중단되었습니다.";
  } else {
    assistant.content = "응답을 생성하지 못했습니다.";
    assistant.error = "응답을 생성하지 못했습니다.";
  }
}

function sameRuntimeChatTerminal(
  assistant: Message,
  record: NonNullable<RuntimeChatMessageBinding["terminal"]>,
  usage: UsageEntry | undefined,
  terminal: RuntimeChatTerminal,
  outboxEventId: string,
  terminalSessionVersion: number,
): boolean {
  const completeUsage = completeRuntimeUsage(terminal.usage);
  if (
    record.schemaVersion !== 1 ||
    record.outboxEventId !== outboxEventId ||
    record.terminalSessionVersion !== terminalSessionVersion ||
    record.state !== terminal.state ||
    record.usageRecorded !== true ||
    !sameRuntimeChatReportedUsage(record.usage, terminal.usage) ||
    record.failureCode !==
      (terminal.state === "failed" ? terminal.failureCode : undefined) ||
    !usage
  ) {
    return false;
  }
  const expected = structuredClone(assistant);
  applyRuntimeTerminalMessage(expected, terminal);
  if (
    assistant.status !== expected.status ||
    assistant.content !== expected.content ||
    assistant.error !== expected.error
  ) {
    return false;
  }
  return runtimeUsageEntryMatches(usage, completeUsage);
}


function sameRuntimeChatReportedUsage(
  left: RuntimeChatReportedUsage,
  right: RuntimeChatReportedUsage,
): boolean {
  return (
    left.source === right.source &&
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.totalTokens === right.totalTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.reasoningTokens === right.reasoningTokens
  );
}




function runtimeCancellationAppliedAtTerminal(
  intent: RuntimeChatCancellationIntent | undefined,
  terminalObservedAt: string,
): RuntimeChatCancellationIntent | undefined {
  if (!intent || intent.state === "applied") return intent;
  return {
    ...intent,
    state: "applied",
    dispatchedAt: intent.dispatchedAt ?? terminalObservedAt,
    appliedAt: terminalObservedAt,
  };
}

interface RuntimeCancellationGuard {
  intentId: string;
  runtimeSessionId: string;
  generation: number;
  policyProofHash: string;
  state: "reserved" | "dispatched";
}

function activeRuntimeCancellationGuards(
  data: AriStoreData,
): RuntimeCancellationGuard[] {
  return data.messages.flatMap((message) => {
    const intent = message.runtimeChat?.cancellation;
    return intent && intent.state !== "applied"
      ? [
          {
            intentId: intent.intentId,
            runtimeSessionId: intent.runtimeSessionId,
            generation: intent.generation,
            policyProofHash: intent.policyProofHash,
            state: intent.state,
          },
        ]
      : [];
  });
}

function assertRuntimeCancellationGuards(
  data: AriStoreData,
  guards: readonly RuntimeCancellationGuard[],
  allowedIntentId?: string,
  terminal?: {
    runtimeSessionId: string;
    generation: number;
  },
): void {
  for (const guard of guards) {
    if (guard.intentId === allowedIntentId) continue;
    const terminalMatches =
      terminal?.runtimeSessionId === guard.runtimeSessionId &&
      terminal.generation === guard.generation;
    const located = findRuntimeCancellationIntent(data, guard);
    if (terminalMatches) {
      if (!located || located.intent.state !== "applied") {
        throw new StoreConflictError(
          "A terminal Runtime result did not finalize its cancellation reservation.",
        );
      }
      continue;
    }
    if (!located || located.intent.state !== guard.state) {
      throw new StoreConflictError(
        "A Runtime cancellation reservation is still pending.",
      );
    }
    let proofHash: string;
    try {
      proofHash = runtimeCancellationPolicyProofHash(
        data,
        located.assistant,
        located.intent,
      );
    } catch {
      throw new StoreConflictError(
        "A Runtime cancellation policy reservation cannot be changed.",
      );
    }
    if (proofHash !== guard.policyProofHash) {
      throw new StoreConflictError(
        "A Runtime cancellation policy reservation cannot be changed.",
      );
    }
  }
}

function findRuntimeCancellationIntent(
  data: AriStoreData,
  input: RuntimeCancellationIntentMutationInput,
):
  | {
      assistant: Message;
      intent: RuntimeChatCancellationIntent;
    }
  | undefined {
  const matches = data.messages.filter((message) => {
    const intent = message.runtimeChat?.cancellation;
    return (
      intent?.intentId === input.intentId &&
      intent.runtimeSessionId === input.runtimeSessionId &&
      intent.generation === input.generation &&
      intent.policyProofHash === input.policyProofHash
    );
  });
  if (matches.length > 1) {
    throw new StoreConflictError(
      "Runtime cancellation intent ownership is ambiguous.",
    );
  }
  const assistant = matches[0];
  const intent = assistant?.runtimeChat?.cancellation;
  return assistant && intent ? { assistant, intent } : undefined;
}

function requiredRuntimeCancellationIntent(
  data: AriStoreData,
  input: RuntimeCancellationIntentMutationInput,
): {
  assistant: Message;
  intent: RuntimeChatCancellationIntent;
} {
  const located = findRuntimeCancellationIntent(data, input);
  if (!located) {
    throw new StoreConflictError(
      "Runtime cancellation intent does not match the durable reservation.",
    );
  }
  return located;
}

function assertRuntimeCancellationIntentMutationInput(
  input: RuntimeCancellationIntentMutationInput,
): void {
  if (
    !isRecord(input) ||
    typeof input.intentId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(input.intentId) ||
    typeof input.runtimeSessionId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(input.runtimeSessionId) ||
    !isPositiveSafeInteger(input.generation) ||
    input.intentId !==
      runtimeCancellationIntentId(
        input.runtimeSessionId,
        input.generation,
      ) ||
    typeof input.policyProofHash !== "string" ||
    !RUNTIME_CHAT_HASH.test(input.policyProofHash)
  ) {
    throw new StoreValidationError(
      "Runtime cancellation intent mutation is invalid.",
    );
  }
}

function assertRuntimeChatResponseId(responseId: string): void {
  if (!RUNTIME_CHAT_IDENTIFIER.test(responseId)) {
    throw new StoreValidationError("Runtime Chat response ID is invalid.");
  }
}

function assertRuntimeChatExecutionBinding(
  binding: RuntimeChatExecutionBinding,
  source: "input",
): void {
  if (!isValidRuntimeChatExecutionBinding(binding)) {
    throw new StoreValidationError(
      `Runtime Chat ${source} execution binding is invalid.`,
    );
  }
}

function assertRuntimeChatTerminalInput(
  terminal: RuntimeChatTerminal,
): void {
  if (!isValidRuntimeChatReportedUsage(terminal.usage)) {
    throw new StoreValidationError("Runtime Chat usage report is invalid.");
  }
  const expectedKeys =
    terminal.state === "completed"
      ? new Set(["schemaVersion", "state", "sanitizedFinalText", "usage"])
      : terminal.state === "failed"
        ? new Set(["schemaVersion", "state", "failureCode", "usage"])
        : new Set(["schemaVersion", "state", "usage"]);
  if (
    !hasExactKeys(terminal, expectedKeys) ||
    (terminal.state === "completed" &&
      (typeof terminal.sanitizedFinalText !== "string" ||
        !terminal.sanitizedFinalText.trim() ||
        terminal.sanitizedFinalText.includes("\0") ||
        Buffer.byteLength(terminal.sanitizedFinalText, "utf8") >
          4 * 1024 * 1024)) ||
    (terminal.state === "failed" &&
      !RUNTIME_CHAT_FAILURE_CODE.test(terminal.failureCode))
  ) {
    throw new StoreValidationError(
      "Runtime Chat terminal result is invalid.",
    );
  }
}














function assertUsageCreate(input: UsageCreate): void {
  if (
    !isUsageIdentity(input.provider) ||
    !isUsageIdentity(input.model) ||
    (input.agentRole !== undefined &&
      !isUsageAgentRole(input.agentRole))
  ) {
    throw new StoreValidationError("Usage provider or model is invalid.");
  }

  const tokensAreComplete =
    isRuntimeTokenCount(input.inputTokens) &&
    isRuntimeTokenCount(input.outputTokens) &&
    isRuntimeTokenCount(input.totalTokens) &&
    input.totalTokens >= input.inputTokens + input.outputTokens;
  if (input.source === "unavailable") {
    if (
      input.inputTokens !== undefined ||
      input.outputTokens !== undefined ||
      input.totalTokens !== undefined ||
      input.usageEstimate !== undefined
    ) {
      throw new StoreValidationError(
        "Unavailable Usage cannot contain token measurements.",
      );
    }
  } else if (
    input.source === "provider_reported" ||
    input.source === "cli_reported"
  ) {
    if (!tokensAreComplete || input.usageEstimate !== undefined) {
      throw new StoreValidationError(
        "Reported Usage requires a complete token measurement.",
      );
    }
  } else if (input.source === "estimated") {
    if (
      !tokensAreComplete ||
      !isValidEstimateMetadata(input.usageEstimate)
    ) {
      throw new StoreValidationError(
        "Estimated Usage requires method and confidence metadata.",
      );
    }
  } else {
    throw new StoreValidationError("Usage source is required.");
  }

  if (input.costSource === "unavailable") {
    if (
      input.estimatedCostUsd !== undefined ||
      input.costEstimate !== undefined
    ) {
      throw new StoreValidationError(
        "Unavailable cost cannot contain a numeric estimate.",
      );
    }
  } else if (input.costSource === "provider_reported") {
    if (
      !isNonNegativeFiniteNumber(input.estimatedCostUsd) ||
      input.costEstimate !== undefined
    ) {
      throw new StoreValidationError(
        "Provider-reported cost requires a valid numeric value.",
      );
    }
  } else if (input.costSource === "configured_estimate") {
    if (
      !isNonNegativeFiniteNumber(input.estimatedCostUsd) ||
      !isValidEstimateMetadata(input.costEstimate)
    ) {
      throw new StoreValidationError(
        "Estimated cost requires method and confidence metadata.",
      );
    }
  } else {
    throw new StoreValidationError("Usage cost source is required.");
  }
}





function addHours(iso: string, hours: number) {
  return new Date(new Date(iso).getTime() + hours * 60 * 60 * 1_000).toISOString();
}

function backupTimestamp() {
  return isoNow().replace(/[:.]/g, "-");
}

function required<T>(value: T | undefined, entity: string, id: string): T {
  if (value === undefined) throw new StoreNotFoundError(entity, id);
  return value;
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required.`);
  return normalized;
}

function touchProject(data: AriStoreData, id: string, timestamp: string) {
  const project = data.projects.find((item) => item.id === id);
  if (project) project.updatedAt = nextUpdatedAt(project.updatedAt, timestamp);
}

function assertUpdatedAtCas(
  value: { updatedAt: string },
  cas: UpdatedAtCas | undefined,
  label: string,
): void {
  if (!cas) return;
  if (
    typeof cas.expectedUpdatedAt !== "string" ||
    !cas.expectedUpdatedAt.trim()
  ) {
    throw new StoreValidationError(`${label} updatedAt CAS is invalid.`);
  }
  assertExpectedUpdatedAt(value, cas.expectedUpdatedAt, label);
}

function assertExpectedUpdatedAt(
  value: { updatedAt: string },
  expectedUpdatedAt: string | undefined,
  label: string,
): void {
  if (expectedUpdatedAt === undefined) return;
  if (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt.trim()) {
    throw new StoreValidationError(`${label} updatedAt CAS is invalid.`);
  }
  if (value.updatedAt !== expectedUpdatedAt) {
    throw new StoreConflictError(`${label} changed after it was read.`);
  }
}

function assertWorkspaceBindingCas(
  cas: ProjectWorkspaceBindingCas | undefined,
): void {
  if (!cas) return;
  if (
    typeof cas.operationId !== "string" ||
    !cas.operationId.trim() ||
    cas.operationId !== cas.operationId.trim() ||
    cas.operationId.length > 200
  ) {
    throw new StoreValidationError("Workspace binding operation ID is invalid.");
  }
  if (
    typeof cas.expectedProjectUpdatedAt !== "string" ||
    !cas.expectedProjectUpdatedAt.trim()
  ) {
    throw new StoreValidationError("Workspace binding Project updatedAt CAS is invalid.");
  }
}

export function workspaceBindingIdForOperation(operationId: string): string {
  if (
    typeof operationId !== "string" ||
    !operationId.trim() ||
    operationId !== operationId.trim() ||
    operationId.length > 200
  ) {
    throw new StoreValidationError("Workspace binding operation ID is invalid.");
  }
  return `workspace:operation:${sha256(`ari.workspace.binding.v1\0${operationId}`)}`;
}

function sameWorkspaceBindingOperation(
  current: WorkspaceBinding,
  requested: WorkspaceBinding,
): boolean {
  const { id: _currentId, createdAt: _currentCreatedAt, updatedAt: _currentUpdatedAt, ...currentIntent } = current;
  const { id: _requestedId, createdAt: _requestedCreatedAt, updatedAt: _requestedUpdatedAt, ...requestedIntent } = requested;
  return payloadHash(currentIntent) === payloadHash(requestedIntent);
}

function nextUpdatedAt(current: string, candidate = isoNow()): string {
  const currentTime = Date.parse(current);
  const candidateTime = Date.parse(candidate);
  if (Number.isFinite(candidateTime) && candidateTime > currentTime) {
    return new Date(candidateTime).toISOString();
  }
  return new Date(currentTime + 1).toISOString();
}

function byUpdatedDesc<T extends { updatedAt: string }>(left: T, right: T) {
  return right.updatedAt.localeCompare(left.updatedAt);
}

function isoNow() {
  return new Date().toISOString();
}

type ScheduledProjectionMarker = Record<string, JsonValue> & {
  schemaVersion: 1;
  sourceJobId: string;
  scheduleId: string;
  scheduleVersion: number;
  snapshotId: string;
  requestSha256: string;
  requestByteCount: number;
  projectId: string;
  threadId: string;
  planHash: string;
  projectionHash: string;
  scheduledFor: string;
  composedAt: string;
};

type ScheduledWorkTerminalMarker = Record<string, JsonValue> & {
  schemaVersion: 1;
  sourceJobId: string;
  projectionHash: string;
  taskTerminalHash: string;
  terminalHash: string;
  assistantMessageId?: string;
  eventId: string;
};

interface PreparedScheduledWorkTerminal {
  runId: string;
  sourceJobId: string;
  projectionHash: string;
  status: ScheduledWorkTerminalStatus;
  result?: string;
  error?: string;
  assistantContent?: string;
  provider?: string;
  model?: string;
  completionAssessment?: JsonValue;
}

interface PreparedScheduledWorkProjection {
  runId: string;
  sourceJobId: string;
  scheduleId: string;
  scheduleVersion: number;
  projectId: string;
  threadId: string;
  requestContent: string;
  composition: AssistantScheduleComposition;
  scheduledFor: string;
  composedAt: string;
  plan: WorkPlan;
  tasks: ScheduledWorkProjectionTaskInput[];
  executionSnapshot: ExecutionSnapshot;
  planHash: string;
  projectionHash: string;
  marker: ScheduledProjectionMarker;
}

const SCHEDULED_WORK_ROLES = new Set<Role>([
  "main",
  "planner",
  "researcher",
  "coder",
  "tester",
  "architect",
  "usage-monitor",
  "deployer",
  "analyst",
  "verifier",
  "synthesizer",
]);

function prepareScheduledWorkProjection(
  input: BeginScheduledWorkProjectionInput,
): PreparedScheduledWorkProjection {
  if (!isRecord(input)) {
    throw new StoreValidationError(
      "Scheduled Work projection input must be an object.",
    );
  }
  const runId = scheduledSystemId(input.runId, "Host run ID");
  const sourceJobId = scheduledSystemId(input.sourceJobId, "source job ID");
  const scheduleId = scheduledSystemId(input.scheduleId, "schedule ID");
  const projectId = scheduledSystemId(input.projectId, "project ID");
  const threadId = scheduledSystemId(input.threadId, "thread ID");
  if (
    !Number.isSafeInteger(input.scheduleVersion) ||
    input.scheduleVersion < 1
  ) {
    throw new StoreValidationError(
      "Scheduled Work schedule version is invalid.",
    );
  }
  const requestContent = scheduledRequestContent(input.request?.content);
  if (
    !input.request ||
    typeof input.request.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(input.request.sha256) ||
    !Number.isSafeInteger(input.request.byteCount) ||
    input.request.byteCount < 1 ||
    input.request.byteCount > 1_048_576 ||
    Buffer.byteLength(requestContent, "utf8") !== input.request.byteCount ||
    sha256(requestContent) !== input.request.sha256
  ) {
    throw new StoreValidationError(
      "Scheduled Work request commitment does not match its plaintext bytes.",
    );
  }
  const compositionResult = assistantScheduleCompositionSchema.safeParse(
    input.composition,
  );
  if (!compositionResult.success) {
    throw new StoreValidationError(
      "Scheduled Work composition is invalid.",
    );
  }
  const composition = compositionResult.data;
  if (!assistantSchedulePolicySnapshotMatches(composition)) {
    throw new StoreValidationError(
      "Scheduled Work policy snapshot commitment is invalid.",
    );
  }
  const mainBindings = composition.assignments.filter(
    (binding) => binding.role === "main",
  );
  const verifierBindings = composition.assignments.filter(
    (binding) => binding.role === "verifier",
  );
  if (mainBindings.length !== 1 || verifierBindings.length !== 1) {
    throw new StoreValidationError(
      "Scheduled Work requires one frozen main Agent and one verifier Agent.",
    );
  }
  if (
    composition.assignments.some(
      (binding) =>
        binding.role !== "main" &&
        binding.role !== "verifier" &&
        !SCHEDULED_WORK_SPECIALIST_ROLES.includes(
          binding.role as ScheduledWorkSpecialistRole,
        ),
    )
  ) {
    throw new StoreValidationError(
      "Scheduled Work contains an unsupported frozen Agent role.",
    );
  }
  const scheduledFor = scheduledTimestamp(
    input.scheduledFor,
    "scheduled-for timestamp",
  );
  const composedAt = scheduledTimestamp(
    input.composedAt,
    "composition timestamp",
  );
  const plan = scheduledWorkPlan(input.plan);
  const tasks = scheduledProjectionTasks(input.tasks, composition, plan);
  const executionSnapshot =
    input.executionSnapshot ??
    createUnresolvedExecutionSnapshot({
      provider: mainBindings[0]!.providerConnectionId,
      model: mainBindings[0]!.modelProfileId,
      reasoning: mainBindings[0]!.reasoningEffort,
      capturedAt: composition.capturedAt,
    });
  if (!executionSnapshotSchema.safeParse(executionSnapshot).success) {
    throw new StoreValidationError(
      "Scheduled Work execution snapshot is invalid.",
    );
  }
  const planHash = payloadHash(plan);
  const projectionHash = payloadHash({
    schemaVersion: 1,
    runId,
    sourceJobId,
    scheduleId,
    scheduleVersion: input.scheduleVersion,
    projectId,
    threadId,
    requestSha256: input.request.sha256,
    requestByteCount: input.request.byteCount,
    composition,
    scheduledFor,
    composedAt,
    plan,
    tasks: tasks.map(scheduledTaskProjection),
    executionSnapshot,
  });
  const marker: ScheduledProjectionMarker = {
    schemaVersion: 1,
    sourceJobId,
    scheduleId,
    scheduleVersion: input.scheduleVersion,
    snapshotId: composition.snapshotId,
    requestSha256: input.request.sha256,
    requestByteCount: input.request.byteCount,
    projectId,
    threadId,
    planHash,
    projectionHash,
    scheduledFor,
    composedAt,
  };
  return {
    runId,
    sourceJobId,
    scheduleId,
    scheduleVersion: input.scheduleVersion,
    projectId,
    threadId,
    requestContent,
    composition,
    scheduledFor,
    composedAt,
    plan,
    tasks,
    executionSnapshot,
    planHash,
    projectionHash,
    marker,
  };
}

function scheduledWorkPlan(value: WorkPlan): WorkPlan {
  if (
    !isRecord(value) ||
    typeof value.summary !== "string" ||
    !value.summary.trim() ||
    !Array.isArray(value.tasks) ||
    value.tasks.length < 1 ||
    value.tasks.length > 30
  ) {
    throw new StoreValidationError("Scheduled Work plan is invalid.");
  }
  const ids = new Set<string>();
  const tasks = value.tasks.map((task) => {
    if (
      !isRecord(task) ||
      !SCHEDULED_WORK_ROLES.has(task.role as Role) ||
      !Array.isArray(task.dependsOn)
    ) {
      throw new StoreValidationError("Scheduled Work plan task is invalid.");
    }
    const id = scheduledSystemId(task.id, "plan task ID");
    if (ids.has(id)) {
      throw new StoreValidationError(
        "Scheduled Work plan task IDs must be unique.",
      );
    }
    ids.add(id);
    return {
      id,
      title: scheduledRequiredText(task.title, "plan task title"),
      description: scheduledRequiredText(
        task.description,
        "plan task description",
      ),
      role: task.role as Role,
      dependsOn: task.dependsOn.map((dependency) =>
        scheduledSystemId(dependency, "plan task dependency")
      ),
    };
  });
  assertScheduledDependencies(tasks, ids, "plan");
  return { summary: value.summary.trim(), tasks };
}

function scheduledProjectionTasks(
  value: ScheduledWorkProjectionTaskInput[],
  composition: AssistantScheduleComposition,
  plan: WorkPlan,
): ScheduledWorkProjectionTaskInput[] {
  const specialistBindings = composition.assignments.filter(
    (binding) => SCHEDULED_WORK_SPECIALIST_ROLES.includes(
      binding.role as ScheduledWorkSpecialistRole,
    ),
  );
  if (
    !Array.isArray(value) ||
    value.length !== specialistBindings.length ||
    value.length !== plan.tasks.length
  ) {
    throw new StoreValidationError(
      "Scheduled Work must project every specialist plan task exactly once.",
    );
  }
  const ids = new Set<string>();
  const bindingRoles = new Set<string>();
  const planTaskIds = new Set<string>();
  const tasks = value.map((task) => {
    if (
      !isRecord(task) ||
      !SCHEDULED_WORK_ROLES.has(task.role as Role) ||
      !Array.isArray(task.dependsOn)
    ) {
      throw new StoreValidationError(
        "Scheduled Work projection task is invalid.",
      );
    }
    const bindingResult = assistantScheduleAgentBindingSchema.safeParse(
      task.binding,
    );
    if (!bindingResult.success) {
      throw new StoreValidationError(
        "Scheduled Work projection task binding is invalid.",
      );
    }
    const binding = bindingResult.data;
    const capturedBinding = composition.assignments.find(
      (candidate) => candidate.role === binding.role,
    );
    if (
      !capturedBinding ||
      payloadHash(capturedBinding) !== payloadHash(binding) ||
      bindingRoles.has(binding.role)
    ) {
      throw new StoreValidationError(
        "Scheduled Work projection task does not match its frozen composition.",
      );
    }
    const planTask = plan.tasks.find(
      (candidate) => candidate.id === task.planTaskId,
    );
    if (
      binding.role === "main" ||
      binding.role === "verifier" ||
      task.role !== binding.role ||
      !planTask ||
      planTask.role !== task.role ||
      planTaskIds.has(planTask.id)
    ) {
      throw new StoreValidationError(
        "Scheduled Work projection task does not match its specialist plan task.",
      );
    }
    bindingRoles.add(binding.role);
    planTaskIds.add(planTask.id);
    const id = scheduledSystemId(task.id, "projection task ID");
    if (ids.has(id)) {
      throw new StoreValidationError(
        "Scheduled Work projection task IDs must be unique.",
      );
    }
    ids.add(id);
    return {
      id,
      planTaskId: scheduledSystemId(task.planTaskId, "plan task ID"),
      title: scheduledRequiredText(task.title, "projection task title"),
      description: scheduledRequiredText(
        task.description,
        "projection task description",
      ),
      role: task.role as Role,
      dependsOn: task.dependsOn.map((dependency) =>
        scheduledSystemId(dependency, "projection task dependency")
      ),
      agent: scheduledRequiredText(task.agent, "Agent display name"),
      provider: scheduledRequiredText(task.provider, "provider ID"),
      model: scheduledRequiredText(task.model, "model ID"),
      binding,
    };
  });
  assertScheduledDependencies(tasks, ids, "projection");
  return tasks;
}

function assertScheduledDependencies(
  tasks: ReadonlyArray<{ id: string; dependsOn: readonly string[] }>,
  ids: ReadonlySet<string>,
  label: string,
): void {
  for (const task of tasks) {
    if (
      new Set(task.dependsOn).size !== task.dependsOn.length ||
      task.dependsOn.some(
        (dependency) => dependency === task.id || !ids.has(dependency),
      )
    ) {
      throw new StoreValidationError(
        `Scheduled Work ${label} dependencies are invalid.`,
      );
    }
  }
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new StoreValidationError(
        `Scheduled Work ${label} dependency graph contains a cycle.`,
      );
    }
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

function replayScheduledWorkProjection(
  data: AriStoreData,
  run: WorkRun,
  prepared: PreparedScheduledWorkProjection,
): BeginScheduledWorkProjectionResult {
  const marker = scheduledProjectionMarker(run);
  const userMessage = data.messages.find(
    (message) => message.id === run.requestedByMessageId,
  );
  const tasks = data.runTasks.filter((task) => task.runId === run.id);
  const initialEvents = data.runEvents.filter(
    (event) =>
      event.runId === run.id &&
      event.data?.projectionHash === prepared.projectionHash &&
      (event.type === "run.created" || event.type === "task.assigned"),
  );
  const storedTaskHash = payloadHash(
    tasks
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(scheduledStoredTaskProjection),
  );
  const expectedTaskHash = payloadHash(
    [...prepared.tasks]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(scheduledTaskProjection),
  );
  const runUserMessages = data.messages.filter(
    (message) => message.runId === run.id && message.role === "user",
  );
  if (
    !marker ||
    payloadHash(marker) !== payloadHash(prepared.marker) ||
    run.projectId !== prepared.projectId ||
    run.threadId !== prepared.threadId ||
    run.mode !== "work" ||
    run.objective !== prepared.requestContent ||
    (run.plan === undefined || payloadHash(run.plan) !== prepared.planHash) ||
    payloadHash(run.executionSnapshot) !==
      payloadHash(prepared.executionSnapshot) ||
    marker.planHash !== prepared.planHash ||
    marker.projectionHash !== prepared.projectionHash ||
    !userMessage ||
    userMessage.threadId !== run.threadId ||
    userMessage.role !== "user" ||
    userMessage.status !== "completed" ||
    userMessage.runId !== run.id ||
    userMessage.content !== prepared.requestContent ||
    runUserMessages.length !== 1 ||
    storedTaskHash !== expectedTaskHash ||
    tasks.length !== prepared.tasks.length ||
    initialEvents.length !== prepared.tasks.length + 1 ||
    initialEvents.filter((event) => event.type === "run.created").length !== 1 ||
    initialEvents.filter((event) => event.type === "task.assigned").length !==
      prepared.tasks.length
  ) {
    throw new StoreConflictError(
      "Scheduled Work replay does not match the existing projection commitment.",
    );
  }
  return {
    run,
    userMessage,
    tasks,
    events: initialEvents,
    planHash: prepared.planHash,
    projectionHash: prepared.projectionHash,
    replayed: true,
  };
}

function scheduledProjectionMarker(
  run: WorkRun,
): ScheduledProjectionMarker | undefined {
  const value = run.metadata?.scheduledWorkProjection;
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.sourceJobId !== "string" ||
    typeof value.scheduleId !== "string" ||
    !Number.isSafeInteger(value.scheduleVersion) ||
    typeof value.snapshotId !== "string" ||
    typeof value.requestSha256 !== "string" ||
    typeof value.requestByteCount !== "number" ||
    typeof value.projectId !== "string" ||
    typeof value.threadId !== "string" ||
    typeof value.planHash !== "string" ||
    typeof value.projectionHash !== "string" ||
    typeof value.scheduledFor !== "string" ||
    typeof value.composedAt !== "string"
  ) return undefined;
  return value as ScheduledProjectionMarker;
}

function prepareScheduledWorkTerminal(
  input: FinalizeScheduledWorkProjectionInput,
): PreparedScheduledWorkTerminal {
  if (!isRecord(input)) {
    throw new StoreValidationError(
      "Scheduled Work terminal input must be an object.",
    );
  }
  const runId = scheduledSystemId(input.runId, "Host run ID");
  const sourceJobId = scheduledSystemId(input.sourceJobId, "source job ID");
  if (
    typeof input.projectionHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(input.projectionHash)
  ) {
    throw new StoreValidationError(
      "Scheduled Work terminal projection hash is invalid.",
    );
  }
  if (!isScheduledTerminalStatus(input.status)) {
    throw new StoreValidationError(
      "Scheduled Work terminal status is invalid.",
    );
  }
  const result = scheduledOptionalTerminalText(
    input.result,
    "result",
    4_194_304,
  );
  const error = scheduledOptionalTerminalText(input.error, "error", 65_536);
  const assistantContent = scheduledOptionalTerminalText(
    input.assistantContent,
    "assistant content",
    4_194_304,
  );
  if (
    (input.status === "completed" &&
      (result === undefined || error !== undefined || assistantContent === undefined)) ||
    (input.status !== "completed" && error === undefined) ||
    ((input.status === "cancelled" || input.status === "interrupted") &&
      result !== undefined)
  ) {
    throw new StoreValidationError(
      "Scheduled Work terminal result and error do not match its status.",
    );
  }
  const provider = input.provider === undefined
    ? undefined
    : scheduledRequiredText(input.provider, "terminal Provider ID");
  const model = input.model === undefined
    ? undefined
    : scheduledRequiredText(input.model, "terminal model ID");
  if ((provider === undefined) !== (model === undefined)) {
    throw new StoreValidationError(
      "Scheduled Work terminal Provider and model must be supplied together.",
    );
  }
  let completionAssessment: JsonValue | undefined;
  if (input.completionAssessment !== undefined) {
    try {
      completionAssessment = structuredClone(input.completionAssessment);
      payloadHash(completionAssessment);
    } catch {
      throw new StoreValidationError(
        "Scheduled Work completion assessment must be canonical JSON.",
      );
    }
  }
  return {
    runId,
    sourceJobId,
    projectionHash: input.projectionHash,
    status: input.status,
    ...(result === undefined ? {} : { result }),
    ...(error === undefined ? {} : { error }),
    ...(assistantContent === undefined ? {} : { assistantContent }),
    ...(provider === undefined ? {} : { provider, model: model! }),
    ...(completionAssessment === undefined ? {} : { completionAssessment }),
  };
}

function scheduledWorkTerminalHash(
  prepared: PreparedScheduledWorkTerminal,
  provider: string,
  model: string,
  taskTerminalHash: string,
): string {
  return payloadHash({
    schemaVersion: 1,
    runId: prepared.runId,
    sourceJobId: prepared.sourceJobId,
    projectionHash: prepared.projectionHash,
    taskTerminalHash,
    status: prepared.status,
    ...(prepared.result === undefined ? {} : { result: prepared.result }),
    ...(prepared.error === undefined ? {} : { error: prepared.error }),
    ...(prepared.assistantContent === undefined
      ? {}
      : { assistantContent: prepared.assistantContent }),
    provider,
    model,
    ...(prepared.completionAssessment === undefined
      ? {}
      : { completionAssessment: prepared.completionAssessment }),
  });
}

function replayScheduledWorkTerminal(
  data: AriStoreData,
  run: WorkRun,
  prepared: PreparedScheduledWorkTerminal,
  marker: ScheduledWorkTerminalMarker,
): FinalizeScheduledWorkProjectionResult {
  const provider = prepared.provider ?? run.provider;
  const model = prepared.model ?? run.model;
  if (!provider || !model) {
    throw new StoreConflictError(
      "Scheduled Work terminal replay has incomplete Provider provenance.",
    );
  }
  const tasks = data.runTasks.filter((task) => task.runId === run.id);
  if (
    tasks.length < 1 ||
    tasks.some(
      (task) =>
        task.metadata?.scheduledProjectionHash !== prepared.projectionHash ||
        isActiveScheduledTaskStatus(task.status),
    )
  ) {
    throw new StoreConflictError(
      "Scheduled Work terminal replay has an incomplete task commitment.",
    );
  }
  const taskTerminalHash = scheduledTerminalTaskHash(tasks);
  const terminalHash = scheduledWorkTerminalHash(
    prepared,
    provider,
    model,
    taskTerminalHash,
  );
  const assistantMessage = marker.assistantMessageId === undefined
    ? undefined
    : data.messages.find((message) => message.id === marker.assistantMessageId);
  const event = data.runEvents.find((candidate) => candidate.id === marker.eventId);
  const assistants = data.messages.filter(
    (message) => message.runId === run.id && message.role === "assistant",
  );
  const terminalEvents = data.runEvents.filter(
    (candidate) =>
      candidate.runId === run.id &&
      candidate.data?.scheduledProjectionHash === prepared.projectionHash &&
      candidate.data?.scheduledTerminalHash !== undefined,
  );
  const messageMarker = assistantMessage?.metadata?.scheduledWorkTerminal;
  const expectedMessageMarker = {
    schemaVersion: 1,
    sourceJobId: prepared.sourceJobId,
    projectionHash: prepared.projectionHash,
    taskTerminalHash,
    terminalHash,
  };
  const expectedTerminalMarker: ScheduledWorkTerminalMarker = {
    schemaVersion: 1,
    sourceJobId: prepared.sourceJobId,
    projectionHash: prepared.projectionHash,
    taskTerminalHash,
    terminalHash,
    eventId: marker.eventId,
    ...(marker.assistantMessageId === undefined
      ? {}
      : { assistantMessageId: marker.assistantMessageId }),
  };
  const expectedEventData = {
    status: prepared.status,
    sourceJobId: prepared.sourceJobId,
    scheduledProjectionHash: prepared.projectionHash,
    scheduledTaskTerminalHash: taskTerminalHash,
    scheduledTerminalHash: terminalHash,
    ...(marker.assistantMessageId === undefined
      ? {}
      : { assistantMessageId: marker.assistantMessageId }),
  };
  const assistantMatches = prepared.assistantContent === undefined
    ? assistantMessage === undefined && assistants.length === 0
    : Boolean(
        assistantMessage &&
        assistants.length === 1 &&
        assistantMessage.threadId === run.threadId &&
        assistantMessage.role === "assistant" &&
        assistantMessage.runId === run.id &&
        assistantMessage.content === prepared.assistantContent &&
        assistantMessage.status ===
          (prepared.result === undefined ? "failed" : "completed") &&
        assistantMessage.provider === provider &&
        assistantMessage.model === model &&
        assistantMessage.error ===
          (prepared.result === undefined ? prepared.error : undefined) &&
        payloadHash(messageMarker ?? null) === payloadHash(expectedMessageMarker),
      );
  if (
    payloadHash(marker) !== payloadHash(expectedTerminalMarker) ||
    marker.taskTerminalHash !== taskTerminalHash ||
    run.status !== prepared.status ||
    run.result !== prepared.result ||
    run.error !== prepared.error ||
    run.provider !== provider ||
    run.model !== model ||
    payloadHash(run.metadata?.completionAssessment ?? null) !==
      payloadHash(prepared.completionAssessment ?? null) ||
    typeof run.completedAt !== "string" ||
    !assistantMatches ||
    !event ||
    terminalEvents.length !== 1 ||
    event.runId !== run.id ||
    event.type !== scheduledTerminalEventType(prepared.status) ||
    event.label !== scheduledTerminalEventLabel(prepared.status) ||
    payloadHash(event.data ?? null) !== payloadHash(expectedEventData)
  ) {
    throw new StoreConflictError(
      "Scheduled Work terminal replay does not match its existing commitment.",
    );
  }
  return {
    run,
    ...(assistantMessage === undefined ? {} : { assistantMessage }),
    tasks,
    event,
    terminalHash,
    taskTerminalHash,
    ...(prepared.completionAssessment === undefined
      ? {}
      : { completionAssessment: prepared.completionAssessment }),
    replayed: true,
  };
}

function scheduledWorkTerminalMarker(
  run: WorkRun,
): ScheduledWorkTerminalMarker | undefined {
  const value = run.metadata?.scheduledWorkTerminal;
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.sourceJobId !== "string" ||
    typeof value.projectionHash !== "string" ||
    typeof value.taskTerminalHash !== "string" ||
    typeof value.terminalHash !== "string" ||
    (value.assistantMessageId !== undefined &&
      typeof value.assistantMessageId !== "string") ||
    typeof value.eventId !== "string"
  ) return undefined;
  return value as ScheduledWorkTerminalMarker;
}

function isScheduledTerminalStatus(
  value: unknown,
): value is ScheduledWorkTerminalStatus {
  return value === "completed" || value === "failed" ||
    value === "cancelled" || value === "interrupted";
}

function isActiveScheduledTaskStatus(status: RunTask["status"]): boolean {
  return status === "pending" || status === "queued" || status === "running";
}

function scheduledTaskTerminal(
  runStatus: Exclude<ScheduledWorkTerminalStatus, "completed">,
): Pick<RunTask, "status" | "error"> {
  switch (runStatus) {
    case "failed":
      return {
        status: "skipped",
        error: "Skipped because scheduled Work failed before this task finished.",
      };
    case "cancelled":
      return {
        status: "cancelled",
        error: "Cancelled when scheduled Work reached its terminal state.",
      };
    case "interrupted":
      return {
        status: "interrupted",
        error: "Interrupted before scheduled Work could finish this task.",
      };
  }
}

function scheduledTerminalTaskHash(tasks: readonly RunTask[]): string {
  return payloadHash(
    [...tasks]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((task) => ({ ...task })),
  );
}

function scheduledTerminalEventType(
  status: ScheduledWorkTerminalStatus,
): RunEvent["type"] {
  return `run.${status}`;
}

function scheduledTerminalEventLabel(
  status: ScheduledWorkTerminalStatus,
): string {
  switch (status) {
    case "completed": return "Scheduled Work completed";
    case "failed": return "Scheduled Work failed";
    case "cancelled": return "Scheduled Work cancelled";
    case "interrupted": return "Scheduled Work interrupted";
  }
}

function scheduledOptionalTerminalText(
  value: unknown,
  label: string,
  maxBytes: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    Buffer.byteLength(value, "utf8") > maxBytes
  ) {
    throw new StoreValidationError(
      `Scheduled Work terminal ${label} is invalid.`,
    );
  }
  return value;
}

function scheduledWorkPolicyMetadata(
  composition: AssistantScheduleComposition,
): JsonValue {
  const main = composition.assignments.find(
    (binding) => binding.role === "main",
  )!;
  const verifier = composition.assignments.find(
    (binding) => binding.role === "verifier",
  )!;
  return {
    schemaVersion: 1,
    snapshotId: composition.snapshotId,
    policySnapshotHash: composition.policySnapshotHash,
    routingPolicy: composition.routingPolicy,
    ...(composition.budgetLimitMicrousd === undefined
      ? {}
      : { budgetLimitMicrousd: composition.budgetLimitMicrousd }),
    capturedAt: composition.capturedAt,
    mainAssignment: scheduledBindingMetadata(main),
    verifierAssignment: scheduledBindingMetadata(verifier),
    assignments: composition.assignments.map(scheduledBindingMetadata),
  };
}

function scheduledTaskMetadata(
  task: ScheduledWorkProjectionTaskInput,
  projectionHash: string,
): Record<string, JsonValue> {
  return {
    planTaskId: task.planTaskId,
    planRevision: 1,
    scheduledProjectionHash: projectionHash,
    scheduledFrozenProvenance: {
      schemaVersion: 1,
      agent: task.agent,
      provider: task.provider,
      model: task.model,
      binding: scheduledBindingMetadata(task.binding),
    },
  };
}

function scheduledBindingMetadata(
  binding: AssistantScheduleComposition["assignments"][number],
): Record<string, JsonValue> {
  return {
    role: binding.role,
    agentDefinitionId: binding.agentDefinitionId,
    agentDefinitionRevision: binding.agentDefinitionRevision,
    packageId: binding.packageId,
    packageCatalogVersion: binding.packageCatalogVersion,
    packageDigestSha256: binding.packageDigestSha256,
    providerConnectionId: binding.providerConnectionId,
    providerConnectionRevision: binding.providerConnectionRevision,
    modelProfileId: binding.modelProfileId,
    modelProfileRevision: binding.modelProfileRevision,
    ...(binding.runtimeProfileId === undefined
      ? {}
      : {
          runtimeProfileId: binding.runtimeProfileId,
          runtimeProfileRevision: binding.runtimeProfileRevision!,
        }),
    reasoningEffort: binding.reasoningEffort,
    permissionPolicyId: binding.permissionPolicyId,
    permissionPolicyHash: binding.permissionPolicyHash,
  };
}

function scheduledTaskProjection(
  task: ScheduledWorkProjectionTaskInput,
): Record<string, JsonValue> {
  return {
    id: task.id,
    planTaskId: task.planTaskId,
    title: task.title,
    description: task.description,
    role: task.role,
    dependsOn: [...task.dependsOn],
    agent: task.agent,
    provider: task.provider,
    model: task.model,
    binding: scheduledBindingMetadata(task.binding),
  };
}

function scheduledStoredTaskProjection(task: RunTask): Record<string, JsonValue> {
  const provenance = task.metadata?.scheduledFrozenProvenance;
  return {
    id: task.id,
    planTaskId:
      typeof task.metadata?.planTaskId === "string"
        ? task.metadata.planTaskId
        : "",
    title: task.title,
    description: task.description,
    role: task.role,
    dependsOn: [...task.dependsOn],
    agent: task.agent ?? "",
    provider: task.provider ?? "",
    model: task.model ?? "",
    binding:
      isRecord(provenance) && isRecord(provenance.binding)
        ? provenance.binding as Record<string, JsonValue>
        : {},
  };
}

function scheduledTaskAssignedEventData(
  task: RunTask,
  projectionHash: string,
): Record<string, JsonValue> {
  const provenance = task.metadata?.scheduledFrozenProvenance;
  const binding =
    isRecord(provenance) && isRecord(provenance.binding)
      ? provenance.binding
      : {};
  return {
    projectionHash,
    planTaskId:
      typeof task.metadata?.planTaskId === "string"
        ? task.metadata.planTaskId
        : "",
    role: task.role,
    agentDefinitionId:
      typeof binding.agentDefinitionId === "string"
        ? binding.agentDefinitionId
        : "",
    agentDefinitionRevision:
      typeof binding.agentDefinitionRevision === "number"
        ? binding.agentDefinitionRevision
        : 0,
    providerConnectionId:
      typeof binding.providerConnectionId === "string"
        ? binding.providerConnectionId
        : "",
    providerConnectionRevision:
      typeof binding.providerConnectionRevision === "number"
        ? binding.providerConnectionRevision
        : 0,
    modelProfileId:
      typeof binding.modelProfileId === "string" ? binding.modelProfileId : "",
    modelProfileRevision:
      typeof binding.modelProfileRevision === "number"
        ? binding.modelProfileRevision
        : 0,
  };
}

function scheduledSystemId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 200 ||
    value.includes("\0")
  ) {
    throw new StoreValidationError(`Scheduled Work ${label} is invalid.`);
  }
  return value;
}

function scheduledRequiredText(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 10_000 ||
    value.includes("\0")
  ) {
    throw new StoreValidationError(`Scheduled Work ${label} is invalid.`);
  }
  return value.trim();
}

function scheduledRequestContent(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0") ||
    Buffer.byteLength(value, "utf8") > 1_048_576
  ) {
    throw new StoreValidationError(
      "Scheduled Work request plaintext is invalid.",
    );
  }
  return value;
}

function scheduledTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new StoreValidationError(`Scheduled Work ${label} is invalid.`);
  }
  return value;
}







function isMissingFile(error: unknown) {
  return isRecord(error) && error.code === "ENOENT";
}

async function renameWithRetry(source: string, destination: string) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const retryable =
        isRecord(error) &&
        (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY");
      if (!retryable || attempt === 7) throw error;
      await delay(10 * 2 ** attempt);
    }
  }
}

export type { Sensitivity };

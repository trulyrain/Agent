import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";

import type {
  AriSettings,
  AriStoreData,
  Message,
  Project,
  ProviderStatus,
  RunEvent,
  RunTask,
  Sensitivity,
  Thread,
  UsageEntry,
  WorkRun,
} from "@/core/types";
import type { RegistryCollections, WorkspaceBinding } from "@/core/registry";
import {
  createUnresolvedExecutionSnapshot,
  executionSnapshotSchema,
  registryCollectionsSchema,
} from "@/core/registry";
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

type ProjectCreate = Partial<Pick<Project, "description" | "instructions" | "sensitivity">> &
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
  Partial<Omit<Message, "id" | "threadId" | "role" | "content" | "createdAt" | "updatedAt">>;
type MessageUpdate = Partial<Omit<Message, "id" | "threadId" | "createdAt">>;
type RunCreate = Pick<WorkRun, "projectId" | "threadId" | "objective"> &
  Partial<Omit<WorkRun, "id" | "projectId" | "threadId" | "objective" | "createdAt" | "updatedAt">>;
type RunUpdate = Partial<Omit<WorkRun, "id" | "projectId" | "threadId" | "createdAt">>;
type RunTaskCreate = Pick<RunTask, "runId" | "title" | "description" | "role"> &
  Partial<Pick<RunTask, "id">> &
  Partial<Omit<RunTask, "id" | "runId" | "title" | "description" | "role" | "createdAt" | "updatedAt">>;
type RunTaskUpdate = Partial<Omit<RunTask, "id" | "runId" | "createdAt">>;
type RunEventCreate = Pick<RunEvent, "runId" | "type"> &
  Partial<Omit<RunEvent, "id" | "runId" | "type" | "createdAt">>;
type UsageCreate = Omit<UsageEntry, "id" | "createdAt">;
type ProviderStatusInput = Omit<ProviderStatus, "checkedAt"> & { checkedAt?: string };

export interface StoreOptions {
  dataDir?: string;
  filePath?: string;
  defaultProjectName?: string;
  registryEnvironment?: Readonly<Record<string, string | undefined>>;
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
  version: 3,
  projects: [],
  threads: [],
  messages: [],
  runs: [],
  runTasks: [],
  runEvents: [],
  usageEntries: [],
  providerStatuses: [],
  providerConnections: [],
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
    await this.serial(async () => {
      if (this.initialized) return;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      try {
        const loaded = await this.loadFromDisk();
        const registryMigrationRequired = hasLegacyConnectionPolicies(loaded.data);
        const registryChanged = reconcileRegistryCollections(
          loaded.data,
          createRegistrySeed(this.registryEnvironment),
        );
        if (loaded.migrated || registryMigrationRequired) {
          const sourceLabel = loaded.migrated
            ? `v${loaded.sourceVersion}`
            : "registry-connection-v1";
          const backupPath = `${this.filePath}.${sourceLabel}-backup-${backupTimestamp()}-${randomUUID()}.json`;
          await writeFile(backupPath, loaded.source, { encoding: "utf8", flag: "wx" });
          this.lastMigrationBackupPath = backupPath;
        }
        if (loaded.migrated || registryChanged) {
          await this.writeAtomic(loaded.data);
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
        await this.writeAtomic(seeded);
      }
      this.initialized = true;
    });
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

  async createProject(input: ProjectCreate): Promise<Project> {
    const now = isoNow();
    const project: Project = {
      id: randomUUID(),
      name: requiredText(input.name, "Project name"),
      description: input.description?.trim() ?? "",
      instructions: input.instructions?.trim() ?? "",
      sensitivity: input.sensitivity ?? "internal",
      status: "active",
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

  async updateProject(id: string, patch: ProjectUpdate): Promise<Project> {
    return this.mutate((data) => {
      const project = required(data.projects.find((item) => item.id === id), "Project", id);
      if (patch.name !== undefined) project.name = requiredText(patch.name, "Project name");
      if (patch.description !== undefined) project.description = patch.description.trim();
      if (patch.instructions !== undefined) project.instructions = patch.instructions.trim();
      if (patch.sensitivity !== undefined) project.sensitivity = patch.sensitivity;
      if (patch.status !== undefined) {
        if (
          patch.status === "archived" &&
          project.status === "active" &&
          data.projects.filter((item) => item.status === "active" && item.id !== id).length === 0
        ) {
          throw new StoreConflictError("At least one active project must remain.");
        }
        project.status = patch.status;
      }
      if (patch.pinnedAt !== undefined) project.pinnedAt = patch.pinnedAt || undefined;
      project.updatedAt = isoNow();
      return project;
    });
  }

  async deleteProject(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.projects.findIndex((project) => project.id === id);
      if (index < 0) throw new StoreNotFoundError("Project", id);
      if (data.projects.filter((project) => project.status === "active" && project.id !== id).length === 0) {
        throw new StoreConflictError("At least one active project must remain.");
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
      data.projects.splice(index, 1);
      data.threads = data.threads.filter((thread) => thread.projectId !== id);
      data.messages = data.messages.filter((message) => !threadIds.has(message.threadId));
      data.runs = data.runs.filter((run) => !runIds.has(run.id));
      data.runTasks = data.runTasks.filter((task) => !runIds.has(task.runId));
      data.runEvents = data.runEvents.filter((event) => !runIds.has(event.runId));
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

  async updateThread(id: string, patch: ThreadUpdate): Promise<Thread> {
    return this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === id), "Thread", id);
      const now = isoNow();
      const previousProjectId = thread.projectId;
      if (patch.projectId !== undefined && patch.projectId !== previousProjectId) {
        const targetProject = required(
          data.projects.find((item) => item.id === patch.projectId),
          "Project",
          patch.projectId,
        );
        if (targetProject.status !== "active") {
          throw new StoreConflictError("Threads can only be moved to an active project.");
        }
        const runIds = new Set(data.runs.filter((run) => run.threadId === id).map((run) => run.id));
        assertNoActiveRuns(data, runIds, "A thread with active Work cannot be moved.");
        thread.projectId = patch.projectId;
        for (const run of data.runs) {
          if (run.threadId === id) {
            run.projectId = patch.projectId;
            run.updatedAt = now;
          }
        }
        touchProject(data, previousProjectId, now);
      }
      if (patch.title !== undefined) thread.title = requiredText(patch.title, "Thread title");
      if (patch.mode !== undefined) thread.mode = patch.mode;
      if (patch.status !== undefined) thread.status = patch.status;
      if (patch.pinnedAt !== undefined) thread.pinnedAt = patch.pinnedAt || undefined;
      if (patch.lastMessageAt !== undefined) thread.lastMessageAt = patch.lastMessageAt;
      if (patch.temporary !== undefined) {
        thread.temporary = patch.temporary;
        if (!patch.temporary) thread.expiresAt = undefined;
      }
      if (patch.expiresAt !== undefined) thread.expiresAt = patch.expiresAt || undefined;
      thread.updatedAt = now;
      touchProject(data, thread.projectId, thread.updatedAt);
      return thread;
    });
  }

  async deleteThread(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.threads.findIndex((thread) => thread.id === id);
      if (index < 0) throw new StoreNotFoundError("Thread", id);
      const runIds = new Set(data.runs.filter((run) => run.threadId === id).map((run) => run.id));
      assertNoActiveRuns(data, runIds, "A thread with active Work cannot be deleted.");
      data.threads.splice(index, 1);
      removeThreadCascade(data, id, runIds);
      return undefined;
    });
  }

  async closeTemporaryThread(id: string): Promise<void> {
    const thread = await this.getThread(id);
    if (!thread) throw new StoreNotFoundError("Thread", id);
    if (!thread.temporary) throw new StoreConflictError("Only a temporary chat can be closed this way.");
    await this.deleteThread(id);
  }

  async purgeExpiredTemporaryThreads(now = isoNow()): Promise<string[]> {
    return this.mutate((data) => {
      const expired = data.threads.filter(
        (thread) => thread.temporary && Boolean(thread.expiresAt) && (thread.expiresAt ?? "") <= now,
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

  async appendMessage(input: MessageCreate): Promise<Message> {
    const now = isoNow();
    return this.mutate((data) => {
      const thread = required(data.threads.find((item) => item.id === input.threadId), "Thread", input.threadId);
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
      Object.assign(message, patch, { updatedAt: isoNow() });
      return message;
    });
  }

  async deleteMessage(id: string): Promise<void> {
    await this.removeById("Message", id, (data) => data.messages);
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
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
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
    const entry: UsageEntry = { id: randomUUID(), createdAt: isoNow(), ...input };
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
  }): Promise<WorkspaceBinding> {
    return this.mutate((data) => {
      const project = required(
        data.projects.find((item) => item.id === input.binding.projectId),
        "Project",
        input.binding.projectId,
      );
      if (project.status !== "active") {
        throw new StoreConflictError("A workspace can only be connected to an active project.");
      }
      const current = data.workspaceBindings.filter(
        (item) => item.projectId === project.id && item.enabled,
      );
      if (current.length && !input.replace) {
        throw new StoreConflictError("This project already has an active workspace binding.");
      }
      const projectRunIds = new Set(
        data.runs.filter((run) => run.projectId === project.id).map((run) => run.id),
      );
      assertNoActiveRuns(
        data,
        projectRunIds,
        "A project with active Work cannot change its workspace binding.",
      );
      for (const existing of current) {
        const fromRevision = existing.revision;
        existing.enabled = false;
        existing.revision += 1;
        existing.updatedAt = input.binding.createdAt;
        data.registryEvents.push({
          schemaVersion: 1,
          id: `registry-event:${randomUUID()}`,
          entityType: "workspace",
          entityId: existing.id,
          action: "disabled",
          fromRevision,
          toRevision: existing.revision,
          changedFields: ["enabled"],
          createdAt: input.binding.createdAt,
        });
      }
      data.workspaceBindings.push(input.binding);
      data.registryEvents.push({
        schemaVersion: 1,
        id: `registry-event:${randomUUID()}`,
        entityType: "workspace",
        entityId: input.binding.id,
        action: "created",
        toRevision: input.binding.revision,
        changedFields: ["projectId", "kind", "rootPath", "access", "status"],
        createdAt: input.binding.createdAt,
      });
      return input.binding;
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

  private async mutate<T>(mutation: (data: AriStoreData) => T | Promise<T>): Promise<T> {
    await this.initialize();
    return this.serial(async () => {
      const data = await this.readCurrentData();
      const result = await mutation(data);
      validateData(data);
      await this.writeAtomic(data);
      return structuredClone(result);
    });
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async readCurrentData(): Promise<AriStoreData> {
    const loaded = await this.loadFromDisk();
    if (loaded.migrated) {
      throw new StoreCorruptError("Ari data requires migration. Reinitialize before writing it.");
    }
    return loaded.data;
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
    validateData(migrated.data);
    return { ...migrated, source };
  }

  private async writeAtomic(data: AriStoreData): Promise<void> {
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    try {
      await renameWithRetry(tempPath, this.filePath);
    } catch (cause) {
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

export class StoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreConflictError";
  }
}

export class StoreValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreValidationError";
  }
}

export class StoreCorruptError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StoreCorruptError";
  }
}

export const store = new AriJsonStore();

interface MigratedStoreData {
  data: AriStoreData;
  migrated: boolean;
  sourceVersion: 1 | 2 | 3;
}

interface LoadedStoreData extends MigratedStoreData {
  source: string;
}

function migrateStoreData(value: unknown): MigratedStoreData {
  if (!isRecord(value)) throw new StoreCorruptError("Unsupported or missing Ari data version.");
  if (value.version === 3) {
    return { data: value as unknown as AriStoreData, migrated: false, sourceVersion: 3 };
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
      version: 3,
      runs,
      providerConnections: [],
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

function validateData(value: unknown): asserts value is AriStoreData {
  if (!isRecord(value) || value.version !== 3) {
    throw new StoreCorruptError("Unsupported or missing Ari data version.");
  }
  const arrays = [
    "projects",
    "threads",
    "messages",
    "runs",
    "runTasks",
    "runEvents",
    "usageEntries",
    "providerStatuses",
  ] as const;
  for (const field of arrays) requiredArray(value, field);
  const data = value as unknown as AriStoreData;
  validateSettings(data.settings);
  const registry = registryCollectionsSchema.safeParse(data);
  if (!registry.success) {
    throw new StoreCorruptError(`Ari registry data is invalid: ${registry.error.issues[0]?.message ?? "unknown error"}`);
  }

  const projectIds = new Set<string>();
  let activeProjectCount = 0;
  for (const item of data.projects) {
    const project = requiredRecord(item, "project");
    assertId(project.id, "project");
    if (projectIds.has(project.id as string)) throw new StoreCorruptError("Duplicate project ID.");
    projectIds.add(project.id as string);
    if (project.status !== "active" && project.status !== "archived") {
      throw new StoreCorruptError("Project status is invalid.");
    }
    if (project.status === "active") activeProjectCount += 1;
  }
  if (data.projects.length > 0 && activeProjectCount === 0) {
    throw new StoreCorruptError("At least one active project is required.");
  }

  const threadIds = new Set<string>();
  for (const item of data.threads) {
    const thread = requiredRecord(item, "thread");
    assertId(thread.id, "thread");
    assertId(thread.projectId, "thread project");
    if (!projectIds.has(thread.projectId as string)) throw new StoreCorruptError("Thread project is missing.");
    if (threadIds.has(thread.id as string)) throw new StoreCorruptError("Duplicate thread ID.");
    threadIds.add(thread.id as string);
    if (thread.status !== "active" && thread.status !== "archived") {
      throw new StoreCorruptError("Thread status is invalid.");
    }
    if (typeof thread.temporary !== "boolean") {
      throw new StoreCorruptError("Thread temporary flag is invalid.");
    }
    if (thread.expiresAt !== undefined && typeof thread.expiresAt !== "string") {
      throw new StoreCorruptError("Thread expiry is invalid.");
    }
  }

  for (const item of data.messages) {
    const message = requiredRecord(item, "message");
    assertId(message.threadId, "message thread");
    if (!threadIds.has(message.threadId as string)) throw new StoreCorruptError("Message thread is missing.");
  }

  const runIds = new Set<string>();
  for (const item of data.runs) {
    const run = requiredRecord(item, "run");
    assertId(run.id, "run");
    assertId(run.threadId, "run thread");
    assertId(run.projectId, "run project");
    if (!threadIds.has(run.threadId as string) || !projectIds.has(run.projectId as string)) {
      throw new StoreCorruptError("Run reference is missing.");
    }
    const thread = data.threads.find((candidate) => candidate.id === run.threadId);
    if (!thread || thread.projectId !== run.projectId) {
      throw new StoreCorruptError("Run project and thread do not match.");
    }
    if (runIds.has(run.id as string)) throw new StoreCorruptError("Duplicate run ID.");
    if (!executionSnapshotSchema.safeParse(run.executionSnapshot).success) {
      throw new StoreCorruptError("Run execution snapshot is invalid.");
    }
    runIds.add(run.id as string);
  }

  const taskIds = new Set<string>();
  for (const item of data.runTasks) {
    const task = requiredRecord(item, "run task");
    assertId(task.id, "run task");
    assertId(task.runId, "run task run");
    if (!runIds.has(task.runId as string)) throw new StoreCorruptError("Run task run is missing.");
    if (taskIds.has(task.id as string)) throw new StoreCorruptError("Duplicate run task ID.");
    taskIds.add(task.id as string);
  }

  for (const item of data.runEvents) {
    const event = requiredRecord(item, "run event");
    assertId(event.runId, "run event run");
    if (!runIds.has(event.runId as string)) throw new StoreCorruptError("Run event run is missing.");
  }

  for (const item of data.usageEntries) {
    const entry = requiredRecord(item, "usage entry");
    if (entry.threadId !== undefined && (!isText(entry.threadId) || !threadIds.has(entry.threadId))) {
      throw new StoreCorruptError("Usage thread reference is missing.");
    }
    if (entry.runId !== undefined && (!isText(entry.runId) || !runIds.has(entry.runId))) {
      throw new StoreCorruptError("Usage run reference is missing.");
    }
    if (entry.taskId !== undefined && (!isText(entry.taskId) || !taskIds.has(entry.taskId))) {
      throw new StoreCorruptError("Usage task reference is missing.");
    }
  }

  validateRegistryReferences(data, { projectIds, runIds, taskIds });
}

function validateRegistryReferences(
  data: AriStoreData,
  references: {
    projectIds: ReadonlySet<string>;
    runIds: ReadonlySet<string>;
    taskIds: ReadonlySet<string>;
  },
): void {
  assertUniqueRegistryIds(data.providerConnections, "provider connection");
  assertUniqueRegistryIds(data.modelProfiles, "model profile");
  assertUniqueRegistryIds(data.runtimeProfiles, "runtime profile");
  assertUniqueRegistryIds(data.agentDefinitions, "agent definition");
  assertUniqueRegistryIds(data.agentSessions, "agent session");
  assertUniqueRegistryIds(data.workspaceBindings, "workspace binding");
  assertUniqueRegistryIds(data.registryEvents, "registry event");

  const providerIds = new Set(data.providerConnections.map((item) => item.id));
  const modelIds = new Set(data.modelProfiles.map((item) => item.id));
  const runtimeIds = new Set(data.runtimeProfiles.map((item) => item.id));
  const agentIds = new Set(data.agentDefinitions.map((item) => item.id));

  for (const model of data.modelProfiles) {
    if (model.providerConnectionId && !providerIds.has(model.providerConnectionId)) {
      throw new StoreCorruptError("Model profile provider connection is missing.");
    }
    if (model.runtimeProfileId && !runtimeIds.has(model.runtimeProfileId)) {
      throw new StoreCorruptError("Model profile runtime is missing.");
    }
  }
  for (const agent of data.agentDefinitions) {
    if (agent.runtimeSelector.allowedRuntimeIds.some((id) => !runtimeIds.has(id))) {
      throw new StoreCorruptError("Agent definition runtime selector is invalid.");
    }
    if (agent.modelSelector.allowedModelIds.some((id) => !modelIds.has(id))) {
      throw new StoreCorruptError("Agent definition model selector is invalid.");
    }
  }
  for (const session of data.agentSessions) {
    if (!references.projectIds.has(session.projectId) || !references.runIds.has(session.runId)) {
      throw new StoreCorruptError("Agent session project or run is missing.");
    }
    if (session.taskId && !references.taskIds.has(session.taskId)) {
      throw new StoreCorruptError("Agent session task is missing.");
    }
    if (!agentIds.has(session.agentDefinitionId) || !runtimeIds.has(session.runtimeProfileId)) {
      throw new StoreCorruptError("Agent session definition or runtime is missing.");
    }
    if (session.modelProfileId && !modelIds.has(session.modelProfileId)) {
      throw new StoreCorruptError("Agent session model is missing.");
    }
  }
  for (const workspace of data.workspaceBindings) {
    if (!references.projectIds.has(workspace.projectId)) {
      throw new StoreCorruptError("Workspace binding project is missing.");
    }
  }
}

function assertUniqueRegistryIds(
  records: RegistryCollections[keyof RegistryCollections],
  label: string,
): void {
  const ids = new Set<string>();
  for (const record of records) {
    if (ids.has(record.id)) throw new StoreCorruptError(`Duplicate ${label} ID.`);
    ids.add(record.id);
  }
}


function validateSettings(value: unknown): asserts value is AriSettings {
  if (!isRecord(value)) throw new StoreCorruptError("Ari settings are missing.");
  if (value.theme !== "system" && value.theme !== "light" && value.theme !== "dark") {
    throw new StoreCorruptError("Ari theme setting is invalid.");
  }
  if (value.language !== "ko-KR" && value.language !== "en-US") {
    throw new StoreCorruptError("Ari language setting is invalid.");
  }
  if (!isText(value.timezone)) throw new StoreCorruptError("Ari timezone setting is invalid.");
  const accessibility = requiredRecord(value.accessibility, "accessibility settings");
  const routing = requiredRecord(value.routing, "routing settings");
  const usage = requiredRecord(value.usage, "usage settings");
  const dataControls = requiredRecord(value.dataControls, "data control settings");
  if (
    typeof accessibility.reducedMotion !== "boolean" ||
    typeof accessibility.highContrast !== "boolean" ||
    !["normal", "large", "larger"].includes(String(accessibility.fontScale))
  ) {
    throw new StoreCorruptError("Ari accessibility settings are invalid.");
  }
  if (
    !["auto", "local-first", "fast", "deep"].includes(String(routing.profile)) ||
    typeof routing.localOnly !== "boolean"
  ) {
    throw new StoreCorruptError("Ari routing settings are invalid.");
  }
  if (!isNonNegativeFiniteNumber(usage.monthlyCostWarningUsd)) {
    throw new StoreCorruptError("Ari usage settings are invalid.");
  }
  if (
    !Number.isInteger(dataControls.temporaryChatRetentionHours) ||
    !isNonNegativeFiniteNumber(dataControls.temporaryChatRetentionHours) ||
    dataControls.temporaryChatRetentionHours > 24 * 365
  ) {
    throw new StoreCorruptError("Ari temporary chat retention is invalid.");
  }
  if (
    value.localTools !== undefined &&
    (!isRecord(value.localTools) ||
      !["ask", "auto", "full", "deny"].includes(String(value.localTools.systemInfo)))
  ) {
    throw new StoreCorruptError("Ari local tool settings are invalid.");
  }
  if (
    value.modelSelection !== undefined &&
    (!isRecord(value.modelSelection) ||
      (value.modelSelection.providerId !== undefined && !isText(value.modelSelection.providerId)) ||
      (value.modelSelection.model !== undefined && !isText(value.modelSelection.model)) ||
      (value.modelSelection.reasoningEffort !== undefined &&
        !["auto", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(String(value.modelSelection.reasoningEffort))))
  ) {
    throw new StoreCorruptError("Ari model selection settings are invalid.");
  }
  if (
    value.ui !== undefined &&
    (!isRecord(value.ui) ||
      (value.ui.lastActiveProjectId !== undefined && !isText(value.ui.lastActiveProjectId)))
  ) {
    throw new StoreCorruptError("Ari UI settings are invalid.");
  }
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

function isTerminalRun(run: WorkRun) {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "cancelled" ||
    run.status === "interrupted"
  );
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
  anonymizeUsage(data, new Set([threadId]), relatedRunIds, taskIds);
}

function anonymizeUsage(
  data: AriStoreData,
  threadIds: ReadonlySet<string>,
  runIds: ReadonlySet<string>,
  taskIds: ReadonlySet<string> = new Set(),
) {
  for (const entry of data.usageEntries) {
    if (entry.threadId && threadIds.has(entry.threadId)) entry.threadId = undefined;
    if (entry.runId && runIds.has(entry.runId)) entry.runId = undefined;
    if (entry.taskId && taskIds.has(entry.taskId)) entry.taskId = undefined;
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
  if (project) project.updatedAt = timestamp;
}

function byUpdatedDesc<T extends { updatedAt: string }>(left: T, right: T) {
  return right.updatedAt.localeCompare(left.updatedAt);
}

function isoNow() {
  return new Date().toISOString();
}

function requiredArray(value: Record<string, unknown>, field: string): unknown[] {
  const candidate = value[field];
  if (!Array.isArray(candidate)) throw new StoreCorruptError(`Ari data field '${field}' must be an array.`);
  return candidate;
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new StoreCorruptError(`Ari ${label} must be an object.`);
  return value;
}

function assertId(value: unknown, label: string): asserts value is string {
  if (!isText(value)) throw new StoreCorruptError(`Ari ${label} ID is invalid.`);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

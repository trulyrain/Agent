import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";

import type {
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

type ProjectCreate = Partial<Pick<Project, "description" | "instructions" | "sensitivity">> &
  Pick<Project, "name">;
type ProjectUpdate = Partial<Pick<Project, "name" | "description" | "instructions" | "sensitivity">>;
type ThreadCreate = Pick<Thread, "projectId" | "mode"> & Partial<Pick<Thread, "title" | "status">>;
type ThreadUpdate = Partial<Pick<Thread, "title" | "mode" | "status" | "lastMessageAt">>;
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
}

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
  version: 1,
  projects: [],
  threads: [],
  messages: [],
  runs: [],
  runTasks: [],
  runEvents: [],
  usageEntries: [],
  providerStatuses: [],
};

export class AriJsonStore {
  readonly filePath: string;
  private readonly dataDir: string;
  private readonly defaultProjectName: string;
  private initialized = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: StoreOptions = {}) {
    const configuredDataDir = options.dataDir ?? process.env.ARI_DATA_DIR ?? "./data";
    this.dataDir = path.resolve(/*turbopackIgnore: true*/ configuredDataDir);
    const configuredFilePath = options.filePath ?? path.join(this.dataDir, "ari.json");
    this.filePath = path.resolve(/*turbopackIgnore: true*/ configuredFilePath);
    this.defaultProjectName =
      options.defaultProjectName ?? process.env.ARI_DEFAULT_PROJECT_NAME ?? "My workspace";
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.serial(async () => {
      if (this.initialized) return;
      await mkdir(path.dirname(this.filePath), { recursive: true });
      try {
        await this.readFromDisk();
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
              createdAt: now,
              updatedAt: now,
            },
          ],
        };
        await this.writeAtomic(seeded);
      }
      this.initialized = true;
    });
  }

  async snapshot(): Promise<AriStoreData> {
    await this.initialize();
    return this.readFromDisk();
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
      project.updatedAt = isoNow();
      return project;
    });
  }

  async deleteProject(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.projects.findIndex((project) => project.id === id);
      if (index < 0) throw new StoreNotFoundError("Project", id);
      const threadIds = new Set(data.threads.filter((thread) => thread.projectId === id).map((thread) => thread.id));
      const runIds = new Set(data.runs.filter((run) => run.projectId === id).map((run) => run.id));
      data.projects.splice(index, 1);
      data.threads = data.threads.filter((thread) => thread.projectId !== id);
      data.messages = data.messages.filter((message) => !threadIds.has(message.threadId));
      data.runs = data.runs.filter((run) => run.projectId !== id);
      data.runTasks = data.runTasks.filter((task) => !runIds.has(task.runId));
      data.runEvents = data.runEvents.filter((event) => !runIds.has(event.runId));
      return undefined;
    });
  }

  async createThread(input: ThreadCreate): Promise<Thread> {
    await this.requireProject(input.projectId);
    const now = isoNow();
    const thread: Thread = {
      id: randomUUID(),
      projectId: input.projectId,
      title: input.title?.trim() || (input.mode === "work" ? "새 업무" : "새 대화"),
      mode: input.mode,
      status: input.status ?? "active",
      createdAt: now,
      updatedAt: now,
    };
    return this.mutate((data) => {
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
      Object.assign(thread, patch, { updatedAt: isoNow() });
      if (patch.title !== undefined) thread.title = requiredText(patch.title, "Thread title");
      touchProject(data, thread.projectId, thread.updatedAt);
      return thread;
    });
  }

  async deleteThread(id: string): Promise<void> {
    await this.mutate((data) => {
      const index = data.threads.findIndex((thread) => thread.id === id);
      if (index < 0) throw new StoreNotFoundError("Thread", id);
      const runIds = new Set(data.runs.filter((run) => run.threadId === id).map((run) => run.id));
      data.threads.splice(index, 1);
      data.messages = data.messages.filter((message) => message.threadId !== id);
      data.runs = data.runs.filter((run) => run.threadId !== id);
      data.runTasks = data.runTasks.filter((task) => !runIds.has(task.runId));
      data.runEvents = data.runEvents.filter((event) => !runIds.has(event.runId));
      return undefined;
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
      data.runs.splice(index, 1);
      data.runTasks = data.runTasks.filter((task) => task.runId !== id);
      data.runEvents = data.runEvents.filter((event) => event.runId !== id);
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
      const data = await this.readFromDisk();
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

  private async readFromDisk(): Promise<AriStoreData> {
    const source = await readFile(this.filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (cause) {
      throw new StoreCorruptError(`Ari data at '${this.filePath}' is not valid JSON.`, cause);
    }
    validateData(parsed);
    return parsed;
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

export class StoreCorruptError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StoreCorruptError";
  }
}

export const store = new AriJsonStore();

function validateData(value: unknown): asserts value is AriStoreData {
  if (!isRecord(value) || value.version !== 1) {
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
  for (const field of arrays) {
    if (!Array.isArray(value[field])) {
      throw new StoreCorruptError(`Ari data field '${field}' must be an array.`);
    }
  }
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

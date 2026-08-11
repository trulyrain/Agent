import { randomUUID } from "node:crypto";

import type {
  AriStoreData,
  Message,
  Project,
  RunEvent,
  RunTask,
  Thread,
  WorkRun,
} from "@/core/types";
import {
  createUnresolvedExecutionSnapshot,
} from "@/core/registry";
import {
  toPublicMessage,
  toPublicProject,
  toPublicRun,
  toPublicRunEvent,
  toPublicRunTask,
  toPublicThread,
} from "./public-projection";
import {
  StoreConflictError,
  StoreNotFoundError,
  StoreValidationError,
} from "./store";

export interface AriExportBundle {
  format: "ari-export/v1";
  scope: "project" | "thread";
  exportedAt: string;
  project: Project;
  threads: Thread[];
  messages: PortableMessage[];
  runs: WorkRun[];
  runTasks: RunTask[];
  runEvents: RunEvent[];
}

export type PortableMessage = Omit<
  Message,
  "runtimeChat" | "status"
> & {
  status: "completed" | "failed";
};

export interface ImportPreview {
  scope: AriExportBundle["scope"];
  projectName: string;
  counts: {
    projects: number;
    threads: number;
    messages: number;
    runs: number;
    runTasks: number;
    runEvents: number;
  };
  remapsIds: true;
}

export function renderExportMarkdown(bundle: AriExportBundle): string {
  const lines = [
    `# ${bundle.project.name}`,
    "",
    `- Export format: ${bundle.format}`,
    `- Scope: ${bundle.scope}`,
    `- Exported: ${bundle.exportedAt}`,
  ];
  for (const thread of bundle.threads) {
    lines.push("", `## ${thread.title}`, "");
    for (const message of bundle.messages.filter((item) => item.threadId === thread.id)) {
      lines.push(`### ${message.role}`, "", message.content, "");
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

export function exportProject(data: AriStoreData, projectId: string): AriExportBundle {
  const project = data.projects.find((item) => item.id === projectId);
  if (!project) throw new StoreNotFoundError("Project", projectId);
  const threads = data.threads.filter((thread) => thread.projectId === projectId && !thread.temporary);
  return buildBundle(data, project, threads, "project");
}

export function exportThread(data: AriStoreData, threadId: string): AriExportBundle {
  const thread = data.threads.find((item) => item.id === threadId);
  if (!thread) throw new StoreNotFoundError("Thread", threadId);
  if (thread.temporary) throw new StoreValidationError("Temporary chats cannot be exported.");
  const project = data.projects.find((item) => item.id === thread.projectId);
  if (!project) throw new StoreValidationError("Thread project is missing.");
  return buildBundle(data, project, [thread], "thread");
}

export function prepareImport(value: unknown): { bundle: AriExportBundle; preview: ImportPreview } {
  const bundle = parseBundle(value);
  return {
    bundle,
    preview: {
      scope: bundle.scope,
      projectName: bundle.project.name,
      counts: {
        projects: 1,
        threads: bundle.threads.length,
        messages: bundle.messages.length,
        runs: bundle.runs.length,
        runTasks: bundle.runTasks.length,
        runEvents: bundle.runEvents.length,
      },
      remapsIds: true,
    },
  };
}

export function materializeImport(data: AriStoreData, bundle: AriExportBundle) {
  // Re-parse at the final mutation boundary. Callers may invoke this helper
  // directly with a structurally typed object that bypassed prepareImport().
  const source = parseBundle(bundle);
  const now = new Date().toISOString();
  const projectId = randomUUID();
  const threadIds = new Map(source.threads.map((thread) => [thread.id, randomUUID()]));
  const runIds = new Map(source.runs.map((run) => [run.id, randomUUID()]));
  const taskIds = new Map(source.runTasks.map((task) => [task.id, randomUUID()]));

  const project: Project = {
    ...source.project,
    id: projectId,
    status: source.project.status === "archived" ? "archived" : "active",
    ...(source.project.pinnedAt ? { pinnedAt: now } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const threads: Thread[] = source.threads.map((thread) => ({
    ...thread,
    id: requiredMap(threadIds, thread.id, "thread"),
    projectId,
    temporary: false,
    expiresAt: undefined,
    ...(thread.pinnedAt ? { pinnedAt: now } : {}),
    createdAt: now,
    updatedAt: now,
  }));
  const messages: Message[] = source.messages.map((message) => ({
    ...message,
    id: randomUUID(),
    threadId: requiredMap(threadIds, message.threadId, "message thread"),
    ...(message.runId ? { runId: requiredMap(runIds, message.runId, "message run") } : {}),
    createdAt: now,
    updatedAt: now,
  }));
  const runs: WorkRun[] = source.runs.map((run) => ({
    ...run,
    id: requiredMap(runIds, run.id, "run"),
    projectId,
    threadId: requiredMap(threadIds, run.threadId, "run thread"),
    createdAt: now,
    updatedAt: now,
  }));
  const runTasks: RunTask[] = source.runTasks.map((task) => ({
    ...task,
    id: requiredMap(taskIds, task.id, "run task"),
    runId: requiredMap(runIds, task.runId, "run task run"),
    ...(task.parentTaskId
      ? { parentTaskId: requiredMap(taskIds, task.parentTaskId, "parent task") }
      : {}),
    createdAt: now,
    updatedAt: now,
  }));
  const runEvents: RunEvent[] = source.runEvents.map((event) => ({
    ...event,
    id: randomUUID(),
    runId: requiredMap(runIds, event.runId, "event run"),
    ...(event.taskId ? { taskId: requiredMap(taskIds, event.taskId, "event task") } : {}),
    createdAt: now,
  }));

  data.projects.push(project);
  data.threads.push(...threads);
  data.messages.push(...messages);
  data.runs.push(...runs);
  data.runTasks.push(...runTasks);
  data.runEvents.push(...runEvents);
  return { project, counts: { threads: threads.length, messages: messages.length, runs: runs.length } };
}

function buildBundle(
  data: AriStoreData,
  project: Project,
  threads: Thread[],
  scope: AriExportBundle["scope"],
): AriExportBundle {
  const threadIds = new Set(threads.map((thread) => thread.id));
  const runs = data.runs.filter((run) => threadIds.has(run.threadId));
  const runIds = new Set(runs.map((run) => run.id));
  const messages = data.messages.filter(
    (message) => threadIds.has(message.threadId) && message.role !== "tool",
  );
  if (
    messages.some(
      (message) =>
        (message.status === "pending" ||
          message.status === "streaming" ||
          (message.runtimeChat?.messageKind === "response" &&
            message.runtimeChat.terminal === undefined)),
    )
  ) {
    throw new StoreConflictError(
      "An active response cannot be exported. Stop it or wait for it to finish.",
    );
  }
  return {
    format: "ari-export/v1",
    scope,
    exportedAt: new Date().toISOString(),
    project: toPublicProject(project),
    threads: threads.map(toPublicThread),
    messages: portableMessages(messages),
    runs: portableRuns(runs),
    runTasks: data.runTasks
      .filter((task) => runIds.has(task.runId))
      .map(toPublicRunTask),
    runEvents: data.runEvents
      .filter((event) => runIds.has(event.runId))
      .map(toPublicRunEvent),
  };
}

function portableMessages(messages: readonly Message[]): PortableMessage[] {
  return messages.map((message) => {
    if (message.status !== "completed" && message.status !== "failed") {
      throw new StoreConflictError(
        "An active response cannot be exported. Stop it or wait for it to finish.",
      );
    }
    return {
      ...toPublicMessage(message),
      status: message.status,
    };
  });
}

function portableRuns(runs: readonly WorkRun[]): WorkRun[] {
  return runs.map((run) => ({
    ...toPublicRun(run),
    executionSnapshot: createUnresolvedExecutionSnapshot({
      provider: run.provider,
      model: run.model,
      reasoning: run.executionSnapshot.resolvedReasoning,
      capturedAt: run.executionSnapshot.capturedAt,
    }),
  }));
}

function parseBundle(value: unknown): AriExportBundle {
  const root = record(value, "Import bundle");
  if (root.format !== "ari-export/v1") throw new StoreValidationError("Unsupported import format.");
  if (root.scope !== "project" && root.scope !== "thread") {
    throw new StoreValidationError("Import scope is invalid.");
  }
  const project = projectFrom(record(root.project, "Import project"));
  const threads = array(root.threads, "threads").map((item) => threadFrom(record(item, "thread")));
  const messages = array(root.messages, "messages").map((item) => messageFrom(record(item, "message")));
  const runs = array(root.runs, "runs").map((item) => runFrom(record(item, "run")));
  const runTasks = array(root.runTasks, "runTasks").map((item) => runTaskFrom(record(item, "run task")));
  const runEvents = array(root.runEvents, "runEvents").map((item) => runEventFrom(record(item, "run event")));
  const threadIds = new Set(threads.map((thread) => thread.id));
  const runIds = new Set(runs.map((run) => run.id));
  const taskIds = new Set(runTasks.map((task) => task.id));
  assertUniqueIds(threads, "thread");
  assertUniqueIds(messages, "message");
  assertUniqueIds(runs, "run");
  assertUniqueIds(runTasks, "run task");
  assertUniqueIds(runEvents, "run event");
  if (root.scope === "thread" && threads.length !== 1) {
    throw new StoreValidationError("A thread import must contain exactly one thread.");
  }
  if (threads.some((thread) => thread.temporary)) {
    throw new StoreValidationError("Temporary chats cannot be imported.");
  }
  if (threads.some((thread) => thread.projectId !== project.id)) {
    throw new StoreValidationError("Imported thread project references are invalid.");
  }
  if (messages.some((message) => !threadIds.has(message.threadId) || (message.runId && !runIds.has(message.runId)))) {
    throw new StoreValidationError("Imported message references are invalid.");
  }
  if (runs.some((run) => !threadIds.has(run.threadId) || run.projectId !== project.id)) {
    throw new StoreValidationError("Imported Work references are invalid.");
  }
  if (
    runTasks.some(
      (task) =>
        !runIds.has(task.runId) ||
        task.dependsOn.some((dependency) => !taskIds.has(dependency)) ||
        (task.parentTaskId && !taskIds.has(task.parentTaskId)),
    )
  ) {
    throw new StoreValidationError("Imported Work task references are invalid.");
  }
  if (runEvents.some((event) => !runIds.has(event.runId) || (event.taskId && !taskIds.has(event.taskId)))) {
    throw new StoreValidationError("Imported Work event references are invalid.");
  }
  return {
    format: "ari-export/v1",
    scope: root.scope,
    exportedAt: text(root.exportedAt, "exportedAt"),
    project,
    threads,
    messages,
    runs,
    runTasks,
    runEvents,
  };
}

function projectFrom(value: Record<string, unknown>): Project {
  return {
    id: text(value.id, "project id"),
    name: text(value.name, "project name"),
    description: optionalText(value.description),
    instructions: optionalText(value.instructions),
    sensitivity: sensitivity(value.sensitivity),
    status: value.status === "archived" ? "archived" : "active",
    ...(value.agentTemplateBinding !== undefined
      ? { agentTemplateBinding: projectAgentTemplateBindingFrom(value.agentTemplateBinding) }
      : {}),
    ...(typeof value.pinnedAt === "string" ? { pinnedAt: value.pinnedAt } : {}),
    createdAt: text(value.createdAt, "project createdAt"),
    updatedAt: text(value.updatedAt, "project updatedAt"),
  };
}

function projectAgentTemplateBindingFrom(value: unknown): NonNullable<Project["agentTemplateBinding"]> {
  const binding = record(value, "Project Agent template binding");
  if (binding.schemaVersion !== 1) {
    throw new StoreValidationError("Imported Project Agent template schema is invalid.");
  }
  const rolePackages = array(binding.rolePackages, "Project Agent role packages").map((item) => {
    const entry = record(item, "Project Agent role package");
    const digestSha256 = text(entry.digestSha256, "Project Agent package digest");
    if (!/^[a-f0-9]{64}$/u.test(digestSha256)) {
      throw new StoreValidationError("Imported Project Agent package digest is invalid.");
    }
    return {
      role: text(entry.role, "Project Agent role"),
      packageId: text(entry.packageId, "Project Agent package ID"),
      digestSha256,
    };
  });
  if (rolePackages.length < 1 || rolePackages.length > 30 ||
    new Set(rolePackages.map((item) => item.role)).size !== rolePackages.length) {
    throw new StoreValidationError("Imported Project Agent role packages are invalid.");
  }
  const projectTemplateVersion = number(binding.projectTemplateVersion, "Project template version");
  const teamTemplateVersion = number(binding.teamTemplateVersion, "Agent team template version");
  if (!Number.isSafeInteger(projectTemplateVersion) || projectTemplateVersion < 1 ||
    !Number.isSafeInteger(teamTemplateVersion) || teamTemplateVersion < 1) {
    throw new StoreValidationError("Imported Project Agent template version is invalid.");
  }
  return {
    schemaVersion: 1,
    projectTemplateId: text(binding.projectTemplateId, "Project template ID"),
    projectTemplateVersion,
    teamTemplateId: text(binding.teamTemplateId, "Agent team template ID"),
    teamTemplateVersion,
    rolePackages,
  };
}

function threadFrom(value: Record<string, unknown>): Thread {
  return {
    id: text(value.id, "thread id"),
    projectId: text(value.projectId, "thread projectId"),
    title: text(value.title, "thread title"),
    mode: value.mode === "work" ? "work" : "chat",
    status: value.status === "archived" ? "archived" : "active",
    temporary: value.temporary === true,
    ...(typeof value.pinnedAt === "string" ? { pinnedAt: value.pinnedAt } : {}),
    ...(typeof value.expiresAt === "string" ? { expiresAt: value.expiresAt } : {}),
    createdAt: text(value.createdAt, "thread createdAt"),
    updatedAt: text(value.updatedAt, "thread updatedAt"),
    ...(typeof value.lastMessageAt === "string" ? { lastMessageAt: value.lastMessageAt } : {}),
  };
}

function messageFrom(value: Record<string, unknown>): PortableMessage {
  const role = value.role;
  if (role !== "system" && role !== "user" && role !== "assistant") {
    throw new StoreValidationError("Imported message role is invalid.");
  }
  const status = value.status;
  if (status !== "pending" && status !== "streaming" && status !== "completed" && status !== "failed") {
    throw new StoreValidationError("Imported message status is invalid.");
  }
  if (status === "pending" || status === "streaming") {
    throw new StoreValidationError(
      "Active response state cannot be imported as portable history.",
    );
  }
  return {
    id: text(value.id, "message id"),
    threadId: text(value.threadId, "message threadId"),
    role,
    content: text(value.content, "message content"),
    status,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(typeof value.toolCallId === "string" ? { toolCallId: value.toolCallId } : {}),
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    createdAt: text(value.createdAt, "message createdAt"),
    updatedAt: text(value.updatedAt, "message updatedAt"),
  };
}

function runFrom(value: Record<string, unknown>): WorkRun {
  const status = runStatus(value.status);
  const createdAt = text(value.createdAt, "run createdAt");
  return {
    id: text(value.id, "run id"),
    projectId: text(value.projectId, "run projectId"),
    threadId: text(value.threadId, "run threadId"),
    mode: value.mode === "chat" ? "chat" : "work",
    sensitivity: sensitivity(value.sensitivity),
    objective: text(value.objective, "run objective"),
    status,
    approvalRequired: value.approvalRequired === true,
    executionSnapshot: createUnresolvedExecutionSnapshot({
      provider:
        typeof value.provider === "string"
          ? value.provider
          : undefined,
      model:
        typeof value.model === "string"
          ? value.model
          : undefined,
      capturedAt: createdAt,
    }),
    ...(typeof value.result === "string" ? { result: value.result } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.requestedByMessageId === "string" ? { requestedByMessageId: value.requestedByMessageId } : {}),
    createdAt,
    updatedAt: text(value.updatedAt, "run updatedAt"),
    ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}),
    ...(typeof value.approvedAt === "string" ? { approvedAt: value.approvedAt } : {}),
    ...(typeof value.completedAt === "string" ? { completedAt: value.completedAt } : {}),
    ...(typeof value.cancelRequestedAt === "string" ? { cancelRequestedAt: value.cancelRequestedAt } : {}),
  };
}

function runTaskFrom(value: Record<string, unknown>): RunTask {
  return {
    id: text(value.id, "run task id"),
    runId: text(value.runId, "run task runId"),
    title: text(value.title, "run task title"),
    description: optionalText(value.description),
    role: role(value.role),
    dependsOn: array(value.dependsOn, "run task dependsOn").map((item) => text(item, "dependency")),
    status: taskStatus(value.status),
    attempt: number(value.attempt, "run task attempt"),
    ...(typeof value.parentTaskId === "string" ? { parentTaskId: value.parentTaskId } : {}),
    ...(typeof value.agent === "string" ? { agent: value.agent } : {}),
    ...(typeof value.provider === "string" ? { provider: value.provider } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.result === "string" ? { result: value.result } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    createdAt: text(value.createdAt, "run task createdAt"),
    updatedAt: text(value.updatedAt, "run task updatedAt"),
    ...(typeof value.startedAt === "string" ? { startedAt: value.startedAt } : {}),
    ...(typeof value.completedAt === "string" ? { completedAt: value.completedAt } : {}),
  };
}

function runEventFrom(value: Record<string, unknown>): RunEvent {
  return {
    id: text(value.id, "run event id"),
    runId: text(value.runId, "run event runId"),
    type: text(value.type, "run event type"),
    ...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
    ...(typeof value.label === "string" ? { label: value.label } : {}),
    ...(typeof value.message === "string" ? { message: value.message } : {}),
    createdAt: text(value.createdAt, "run event createdAt"),
  };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new StoreValidationError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new StoreValidationError(`${label} must be an array.`);
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new StoreValidationError(`${label} is required.`);
  return value;
}

function optionalText(value: unknown) {
  return typeof value === "string" ? value : "";
}

function number(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new StoreValidationError(`${label} must be a finite number.`);
  }
  return value;
}

function sensitivity(value: unknown): Project["sensitivity"] {
  if (value === "public" || value === "internal" || value === "confidential") return value;
  throw new StoreValidationError("Imported sensitivity is invalid.");
}

function runStatus(value: unknown): WorkRun["status"] {
  const statuses: WorkRun["status"][] = [
    "planning",
    "awaiting_approval",
    "queued",
    "running",
    "verifying",
    "synthesizing",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ];
  if (typeof value === "string" && statuses.includes(value as WorkRun["status"])) return value as WorkRun["status"];
  throw new StoreValidationError("Imported Work status is invalid.");
}

function taskStatus(value: unknown): RunTask["status"] {
  const statuses: RunTask["status"][] = [
    "pending",
    "queued",
    "running",
    "completed",
    "failed",
    "cancelled",
    "skipped",
    "interrupted",
  ];
  if (typeof value === "string" && statuses.includes(value as RunTask["status"])) return value as RunTask["status"];
  throw new StoreValidationError("Imported task status is invalid.");
}

function role(value: unknown): RunTask["role"] {
  const roles: RunTask["role"][] = [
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
  ];
  if (typeof value === "string" && roles.includes(value as RunTask["role"])) return value as RunTask["role"];
  throw new StoreValidationError("Imported task role is invalid.");
}

function assertUniqueIds(items: readonly { id: string }[], label: string) {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new StoreValidationError(`Imported ${label} IDs must be unique.`);
    ids.add(item.id);
  }
}

function requiredMap(map: ReadonlyMap<string, string>, id: string, label: string) {
  const value = map.get(id);
  if (!value) throw new StoreValidationError(`Imported ${label} reference is missing.`);
  return value;
}

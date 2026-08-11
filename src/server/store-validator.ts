import { createHash } from "node:crypto";

import {
  executionSnapshotSchema,
  registryCollectionsSchema,
  type ChatAgentSessionV2,
  type RegistryCollections,
} from "../core/registry";
import type {
  AriSettings,
  AriStoreData,
  Message,
  Role,
  RuntimeChatCancellationIntent,
  RuntimeChatExecutionBinding,
  RuntimeChatMessageBinding,
  RuntimeChatReportedUsage,
  RuntimeChatTerminalState,
  UsageEntry,
} from "../core/types";

import { hashReadOnlyChatRuntimePolicy } from "./agent-host/runtime-policy";
import { pendingWorkClarification } from "./work-clarification";

export class StoreConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreConflictError";
  }
}

export class StoreCorruptError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "StoreCorruptError";
  }
}

export function validateAriStoreData(value: unknown): asserts value is AriStoreData {
  if (!isRecord(value) || value.version !== 4) {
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
    validateProjectAgentTemplateBinding(project.agentTemplateBinding);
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

  const messageIds = new Set<string>();
  const messagesById = new Map<string, Message>();
  const runtimeMessagesByResponse = new Map<string, Message[]>();
  const runtimeResponseBySessionGeneration = new Map<string, string>();
  const runtimeTerminalEventIds = new Set<string>();
  for (const item of data.messages) {
    const message = requiredRecord(item, "message");
    assertId(message.id, "message");
    assertId(message.threadId, "message thread");
    if (!threadIds.has(message.threadId as string)) throw new StoreCorruptError("Message thread is missing.");
    if (messageIds.has(message.id as string)) {
      throw new StoreCorruptError("Duplicate message ID.");
    }
    messageIds.add(message.id as string);
    const typedMessage = item as Message;
    messagesById.set(typedMessage.id, typedMessage);
    if (typedMessage.runtimeChat !== undefined) {
      validateStoredRuntimeChatMessage(typedMessage);
      const collection =
        runtimeMessagesByResponse.get(typedMessage.runtimeChat.responseId) ??
        [];
      collection.push(typedMessage);
      runtimeMessagesByResponse.set(
        typedMessage.runtimeChat.responseId,
        collection,
      );
      if (typedMessage.runtimeChat.messageKind === "response") {
        const execution = typedMessage.runtimeChat.execution;
        const sessionGeneration = `${execution.runtimeSessionId}\0${execution.generation}`;
        if (runtimeResponseBySessionGeneration.has(sessionGeneration)) {
          throw new StoreCorruptError(
            "Duplicate Runtime Chat session generation binding.",
          );
        }
        runtimeResponseBySessionGeneration.set(
          sessionGeneration,
          typedMessage.runtimeChat.responseId,
        );
        const outboxEventId =
          typedMessage.runtimeChat.terminal?.outboxEventId;
        if (outboxEventId) {
          if (runtimeTerminalEventIds.has(outboxEventId)) {
            throw new StoreCorruptError(
              "Duplicate Runtime Chat terminal event binding.",
            );
          }
          runtimeTerminalEventIds.add(outboxEventId);
        }
      }
    }
  }
  for (const messages of runtimeMessagesByResponse.values()) {
    validateRuntimeChatMessagePair(messages, messagesById);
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
    try {
      pendingWorkClarification((item as AriStoreData["runs"][number]).metadata);
    } catch (cause) {
      throw new StoreCorruptError("Run clarification metadata is invalid.", cause);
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

  const runtimeUsageByResponse = new Map<string, UsageEntry>();
  const runtimeUsageByAssistant = new Map<string, UsageEntry>();
  for (const item of data.usageEntries) {
    const entry = requiredRecord(item, "usage entry");
    validateStoredUsageShape(entry);
    if (entry.threadId !== undefined && (!isText(entry.threadId) || !threadIds.has(entry.threadId))) {
      throw new StoreCorruptError("Usage thread reference is missing.");
    }
    if (entry.runId !== undefined && (!isText(entry.runId) || !runIds.has(entry.runId))) {
      throw new StoreCorruptError("Usage run reference is missing.");
    }
    if (entry.taskId !== undefined && (!isText(entry.taskId) || !taskIds.has(entry.taskId))) {
      throw new StoreCorruptError("Usage task reference is missing.");
    }
    const typedEntry = item as UsageEntry;
    if (typedEntry.runtimeChat !== undefined) {
      validateStoredRuntimeChatUsage(typedEntry, messagesById);
      if (runtimeUsageByResponse.has(typedEntry.runtimeChat.responseId)) {
        throw new StoreCorruptError(
          "Duplicate Runtime Chat usage reconciliation.",
        );
      }
      runtimeUsageByResponse.set(
        typedEntry.runtimeChat.responseId,
        typedEntry,
      );
      if (
        runtimeUsageByAssistant.has(
          typedEntry.runtimeChat.assistantMessageId,
        )
      ) {
        throw new StoreCorruptError(
          "Duplicate Runtime Chat assistant usage reconciliation.",
        );
      }
      runtimeUsageByAssistant.set(
        typedEntry.runtimeChat.assistantMessageId,
        typedEntry,
      );
    }
  }
  for (const [responseId, messages] of runtimeMessagesByResponse) {
    const assistant = messages.find(
      (message) => message.runtimeChat?.messageKind === "response",
    );
    if (!assistant?.runtimeChat) continue;
    const usage = runtimeUsageByResponse.get(responseId);
    if (
      assistant.runtimeChat.terminal &&
      assistant.runtimeChat.terminal.usageRecorded !== Boolean(usage)
    ) {
      throw new StoreCorruptError(
        "Runtime Chat terminal usage binding is inconsistent.",
      );
    }
  }

  validateRegistryReferences(data, {
    projectIds,
    threadIds,
    runIds,
    taskIds,
  });
}

function validateProjectAgentTemplateBinding(value: unknown): void {
  if (value === undefined) return;
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new StoreCorruptError("Project Agent template binding is invalid.");
  }
  for (const field of ["projectTemplateId", "teamTemplateId"] as const) {
    if (!isText(value[field])) throw new StoreCorruptError("Project Agent template ID is invalid.");
  }
  for (const field of ["projectTemplateVersion", "teamTemplateVersion"] as const) {
    if (!Number.isSafeInteger(value[field]) || Number(value[field]) < 1) {
      throw new StoreCorruptError("Project Agent template version is invalid.");
    }
  }
  if (!Array.isArray(value.rolePackages) || value.rolePackages.length < 1 || value.rolePackages.length > 30) {
    throw new StoreCorruptError("Project Agent role package bindings are invalid.");
  }
  const roles = new Set<string>();
  for (const item of value.rolePackages) {
    if (!isRecord(item) || !isText(item.role) || !isText(item.packageId) ||
      typeof item.digestSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.digestSha256)) {
      throw new StoreCorruptError("Project Agent package pin is invalid.");
    }
    if (roles.has(item.role)) throw new StoreCorruptError("Project Agent roles must be unique.");
    roles.add(item.role);
  }
}

function validateRegistryReferences(
  data: AriStoreData,
  references: {
    projectIds: ReadonlySet<string>;
    threadIds: ReadonlySet<string>;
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
  for (const workspace of data.workspaceBindings) {
    if (!references.projectIds.has(workspace.projectId)) {
      throw new StoreCorruptError("Workspace binding project is missing.");
    }
  }

  const chatSessionIds = new Set<string>();
  const chatSessionResponseIds = new Set<string>();
  for (const session of data.agentSessions) {
    if (session.schemaVersion === 1) {
      if (
        !references.projectIds.has(session.projectId) ||
        !references.runIds.has(session.runId)
      ) {
        throw new StoreCorruptError(
          "Work Agent session project or run is missing.",
        );
      }
      if (session.taskId && !references.taskIds.has(session.taskId)) {
        throw new StoreCorruptError("Work Agent session task is missing.");
      }
      if (
        !agentIds.has(session.agentDefinitionId) ||
        !runtimeIds.has(session.runtimeProfileId)
      ) {
        throw new StoreCorruptError(
          "Work Agent session definition or runtime is missing.",
        );
      }
      if (session.modelProfileId && !modelIds.has(session.modelProfileId)) {
        throw new StoreCorruptError("Work Agent session model is missing.");
      }
      continue;
    }

    const thread = data.threads.find((item) => item.id === session.threadId);
    const agent = data.agentDefinitions.find(
      (item) => item.id === session.agentDefinitionId,
    );
    const runtime = data.runtimeProfiles.find(
      (item) => item.id === session.runtimeProfileId,
    );
    const model = data.modelProfiles.find(
      (item) => item.id === session.modelProfileId,
    );
    const workspace = data.workspaceBindings.find(
      (item) => item.id === session.workspaceBindingId,
    );
    const messages = runtimeChatMessages(data, session.responseId);
    const assistant = messages.find(
      (message) => message.runtimeChat?.messageKind === "response",
    );
    const binding = assistant?.runtimeChat?.execution;
    const active =
      session.state === "created" ||
      session.state === "running" ||
      session.state === "waiting";

    if (
      !references.projectIds.has(session.projectId) ||
      !references.threadIds.has(session.threadId) ||
      !thread ||
      thread.projectId !== session.projectId ||
      thread.mode !== "chat" ||
      (active && session.projectId !== session.executionProjectId) ||
      (active && !agent) ||
      (agent !== undefined &&
        (agent.familyId !== session.agentFamilyId ||
          agent.revision < session.agentDefinitionRevision)) ||
      (active && !runtime) ||
      (runtime !== undefined &&
        (runtime.kind !== "codex-cli" ||
          runtime.revision < session.runtimeProfileRevision)) ||
      (active && !model) ||
      (model !== undefined &&
        (model.revision < session.modelProfileRevision ||
          model.runtimeProfileId !== session.runtimeProfileId ||
          model.modelId !== binding?.resolvedModel)) ||
      (active &&
        (!workspace ||
          workspace.projectId !== session.executionProjectId ||
          workspace.revision !== session.workspaceBindingRevision ||
          workspace.kind !== "managed")) ||
      (!active &&
        workspace !== undefined &&
        (workspace.projectId !== session.executionProjectId ||
          workspace.revision < session.workspaceBindingRevision)) ||
      messages.length !== 2 ||
      !assistant ||
      !binding ||
      binding.schemaVersion !== 2 ||
      !authorizedAgentSessionMatchesBinding(
        session,
        binding,
        session.threadId,
        session.responseId,
      )
    ) {
      throw new StoreCorruptError(
        "Authorized Chat Agent session provenance is invalid.",
      );
    }
    const terminalState = assistant.runtimeChat?.terminal?.state;
    if (
      (active &&
        (terminalState !== undefined ||
          session.completedAt !== undefined)) ||
      (!active &&
        (terminalState !== session.state ||
          session.completedAt === undefined))
    ) {
      throw new StoreCorruptError(
        "Authorized Chat Agent session lifecycle is inconsistent.",
      );
    }
    if (
      chatSessionIds.has(session.id) ||
      chatSessionResponseIds.has(session.responseId)
    ) {
      throw new StoreCorruptError(
        "Authorized Chat Agent session binding is duplicated.",
      );
    }
    chatSessionIds.add(session.id);
    chatSessionResponseIds.add(session.responseId);
  }

  for (const message of data.messages) {
    const execution = message.runtimeChat?.execution;
    if (
      message.runtimeChat?.messageKind === "response" &&
      execution?.schemaVersion === 2 &&
      !chatSessionIds.has(execution.agentSessionId)
    ) {
      throw new StoreCorruptError(
        "Authorized Runtime Chat Agent session is missing.",
      );
    }
  }
  validateRuntimeCancellationPolicyReservations(data);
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

export function validateSettings(value: unknown): asserts value is AriSettings {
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

export const RUNTIME_CHAT_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

const RUNTIME_CHAT_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

export const RUNTIME_CHAT_FAILURE_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;

export const RUNTIME_CHAT_HASH = /^[a-f0-9]{64}$/;

export const RUNTIME_CHAT_REASONING = new Set([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

const RUNTIME_CHAT_EXECUTION_V1_KEYS = new Set([
  "schemaVersion",
  "runtimeSessionId",
  "generation",
  "runtimeKind",
  "runtimeProfileId",
  "runtimeProfileRevision",
  "modelProfileId",
  "modelProfileRevision",
  "workspaceBindingId",
  "permissionPolicyId",
  "permissionPolicyHash",
  "providerId",
  "requestedModel",
  "resolvedModel",
  "requestedReasoning",
  "resolvedReasoning",
  "promptHash",
  "promptByteCount",
]);

const RUNTIME_CHAT_EXECUTION_V2_KEYS = new Set([
  ...RUNTIME_CHAT_EXECUTION_V1_KEYS,
  "agentSessionId",
  "executionProjectId",
  "agentDefinitionId",
  "agentDefinitionRevision",
  "workspaceBindingRevision",
]);

export const USAGE_CREATE_KEYS = new Set([
  "provider",
  "model",
  "threadId",
  "runId",
  "taskId",
  "agentRole",
  "latencyMs",
  "source",
  "costSource",
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "estimatedCostUsd",
  "usageEstimate",
  "costEstimate",
]);

const STORED_USAGE_KEYS = new Set([
  ...USAGE_CREATE_KEYS,
  "id",
  "createdAt",
  "runtimeChat",
]);

export function authorizedAgentSessionMatchesBinding(
  session: ChatAgentSessionV2,
  binding: Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }>,
  threadId: string,
  responseId: string,
): boolean {
  try {
    return (
      session.scope === "chat" &&
      session.threadId === threadId &&
      session.responseId === responseId &&
      session.id === binding.agentSessionId &&
      session.executionProjectId === binding.executionProjectId &&
      session.agentDefinitionId === binding.agentDefinitionId &&
      session.agentDefinitionRevision === binding.agentDefinitionRevision &&
      session.runtimeProfileId === binding.runtimeProfileId &&
      session.runtimeProfileRevision === binding.runtimeProfileRevision &&
      session.modelProfileId === binding.modelProfileId &&
      session.modelProfileRevision === binding.modelProfileRevision &&
      session.workspaceBindingId === binding.workspaceBindingId &&
      session.workspaceBindingRevision === binding.workspaceBindingRevision &&
      session.permissionPolicyId === binding.permissionPolicyId &&
      session.permissionPolicyHash === binding.permissionPolicyHash &&
      binding.providerId === runtimeProviderId(session.runtimeProfileId) &&
      binding.requestedModel === binding.resolvedModel &&
      hashReadOnlyChatRuntimePolicy(session.permissionPolicySnapshot) ===
        session.permissionPolicyHash
    );
  } catch {
    return false;
  }
}

export function runtimeProviderId(runtimeProfileId: string): string {
  return runtimeProfileId === "runtime:env:codex"
    ? "codex"
    : runtimeProfileId;
}

export function runtimeChatMessages(
  data: AriStoreData,
  responseId: string,
): Message[] {
  return data.messages.filter(
    (message) => message.runtimeChat?.responseId === responseId,
  );
}

export function completeRuntimeUsage(
  usage: RuntimeChatReportedUsage,
):
  | { inputTokens: number; outputTokens: number; totalTokens: number }
  | undefined {
  if (
    usage.source !== "cli_reported" ||
    usage.inputTokens === undefined ||
    usage.outputTokens === undefined ||
    usage.totalTokens === undefined
  ) {
    return undefined;
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  };
}

export function sameRuntimeChatExecution(
  left: RuntimeChatExecutionBinding,
  right: RuntimeChatExecutionBinding,
): boolean {
  const commonMatches =
    left.schemaVersion === right.schemaVersion &&
    left.runtimeSessionId === right.runtimeSessionId &&
    left.generation === right.generation &&
    left.runtimeKind === right.runtimeKind &&
    left.runtimeProfileId === right.runtimeProfileId &&
    left.runtimeProfileRevision === right.runtimeProfileRevision &&
    left.modelProfileId === right.modelProfileId &&
    left.modelProfileRevision === right.modelProfileRevision &&
    left.workspaceBindingId === right.workspaceBindingId &&
    left.permissionPolicyId === right.permissionPolicyId &&
    left.permissionPolicyHash === right.permissionPolicyHash &&
    left.providerId === right.providerId &&
    left.requestedModel === right.requestedModel &&
    left.resolvedModel === right.resolvedModel &&
    left.requestedReasoning === right.requestedReasoning &&
    left.resolvedReasoning === right.resolvedReasoning &&
    left.promptHash === right.promptHash &&
    left.promptByteCount === right.promptByteCount;
  if (!commonMatches) return false;
  return (
    left.schemaVersion === 1 ||
    (right.schemaVersion === 2 &&
      left.agentSessionId === right.agentSessionId &&
      left.executionProjectId === right.executionProjectId &&
      left.agentDefinitionId === right.agentDefinitionId &&
      left.agentDefinitionRevision === right.agentDefinitionRevision &&
      left.workspaceBindingRevision === right.workspaceBindingRevision)
  );
}

type RuntimeCancellationProofIdentity = Pick<
  RuntimeChatCancellationIntent,
  | "runtimeSessionId"
  | "generation"
  | "expectedHostSessionVersion"
  | "agentSessionId"
  | "assistantMessageId"
  | "currentAgentDefinitionId"
  | "currentAgentDefinitionRevision"
>;

export function runtimeCancellationIntentId(
  runtimeSessionId: string,
  generation: number,
): string {
  const digest = createHash("sha256")
    .update(
      ["ari-runtime-cancel-intent-v1", runtimeSessionId, String(generation)].join(
        "\0",
      ),
      "utf8",
    )
    .digest("hex");
  return `runtime-cancel-intent:${digest}`;
}

export function runtimeCancellationPolicyProofHash(
  data: AriStoreData,
  assistant: Message,
  identity: RuntimeCancellationProofIdentity,
): string {
  const runtimeChat = assistant.runtimeChat;
  const thread = data.threads.find((item) => item.id === assistant.threadId);
  const agentSession = data.agentSessions.find(
    (item) => item.id === identity.agentSessionId,
  );
  const selectedDefinition = data.agentDefinitions.find(
    (item) =>
      item.id === identity.currentAgentDefinitionId &&
      item.revision === identity.currentAgentDefinitionRevision,
  );
  if (
    !runtimeChat ||
    runtimeChat.messageKind !== "response" ||
    !thread ||
    !agentSession
  ) {
    throw new StoreConflictError(
      "Runtime cancellation policy proof cannot be reconstructed.",
    );
  }
  const familyId =
    agentSession.schemaVersion === 2
      ? agentSession.agentFamilyId
      : data.agentDefinitions.find(
          (item) =>
            item.id === agentSession.agentDefinitionId &&
            item.revision === agentSession.agentDefinitionRevision,
        )?.familyId;
  if (
    !familyId ||
    identity.currentAgentDefinitionId !==
      agentSession.agentDefinitionId ||
    identity.currentAgentDefinitionRevision !==
      agentSession.agentDefinitionRevision ||
    (
      selectedDefinition !== undefined &&
      selectedDefinition.familyId !== familyId
    ) ||
    (
      agentSession.schemaVersion === 1 &&
      selectedDefinition === undefined
    )
  ) {
    throw new StoreConflictError(
      "Runtime cancellation Agent family proof cannot be reconstructed.",
    );
  }
  const workspace =
    agentSession.schemaVersion === 2
      ? data.workspaceBindings.find(
          (item) =>
            item.id === agentSession.workspaceBindingId &&
            item.revision === agentSession.workspaceBindingRevision,
        )
      : undefined;
  if (agentSession.schemaVersion === 2 && !workspace) {
    throw new StoreConflictError(
      "Runtime cancellation workspace proof cannot be reconstructed.",
    );
  }

  const proof = {
    schemaVersion: 1,
    runtime: {
      sessionId: identity.runtimeSessionId,
      generation: identity.generation,
      expectedHostSessionVersion: identity.expectedHostSessionVersion,
      agentSessionId: identity.agentSessionId,
    },
    conversation: {
      assistantMessageId: assistant.id,
      responseId: runtimeChat.responseId,
      threadId: thread.id,
      projectId: thread.projectId,
      threadMode: thread.mode,
      threadStatus: thread.status,
      execution: runtimeCancellationExecutionProof(runtimeChat.execution),
    },
    capturedAgent: runtimeCancellationAgentSessionProof(agentSession),
    currentPolicy: selectedDefinition
      ? runtimeCancellationDefinitionProof(selectedDefinition)
      : {
          id: identity.currentAgentDefinitionId,
          revision: identity.currentAgentDefinitionRevision,
          retired: true,
        },
    familyPolicies: data.agentDefinitions
      .filter((item) => item.familyId === familyId)
      .map(runtimeCancellationDefinitionProof)
      .sort(
        (left, right) =>
          left.id.localeCompare(right.id) ||
          left.revision - right.revision,
      ),
    workspace: workspace
      ? {
          id: workspace.id,
          revision: workspace.revision,
          projectId: workspace.projectId,
          kind: workspace.kind,
          access: workspace.access,
          status: workspace.status,
          enabled: workspace.enabled,
          userDisabled: workspace.userDisabled ?? false,
        }
      : null,
  };
  return createHash("sha256")
    .update(JSON.stringify(proof), "utf8")
    .digest("hex");
}

function runtimeCancellationExecutionProof(
  binding: RuntimeChatExecutionBinding,
): readonly (string | number)[] {
  return [
    binding.schemaVersion,
    binding.runtimeSessionId,
    binding.generation,
    binding.runtimeKind,
    binding.runtimeProfileId,
    binding.runtimeProfileRevision,
    binding.modelProfileId,
    binding.modelProfileRevision,
    binding.workspaceBindingId,
    binding.permissionPolicyId,
    binding.permissionPolicyHash,
    binding.providerId,
    binding.requestedModel,
    binding.resolvedModel,
    binding.requestedReasoning,
    binding.resolvedReasoning,
    binding.promptHash,
    binding.promptByteCount,
    ...(binding.schemaVersion === 2
      ? [
          binding.agentSessionId,
          binding.executionProjectId,
          binding.agentDefinitionId,
          binding.agentDefinitionRevision,
          binding.workspaceBindingRevision,
        ]
      : []),
  ];
}

function runtimeCancellationAgentSessionProof(
  session: AriStoreData["agentSessions"][number],
): Record<string, unknown> {
  const common = {
    schemaVersion: session.schemaVersion,
    id: session.id,
    projectId: session.projectId,
    agentDefinitionId: session.agentDefinitionId,
    agentDefinitionRevision: session.agentDefinitionRevision,
    runtimeProfileId: session.runtimeProfileId,
    runtimeProfileRevision: session.runtimeProfileRevision,
    modelProfileId: session.modelProfileId ?? null,
    modelProfileRevision: session.modelProfileRevision ?? null,
  };
  return session.schemaVersion === 1
    ? common
    : {
        ...common,
        executionProjectId: session.executionProjectId,
        threadId: session.threadId,
        responseId: session.responseId,
        agentFamilyId: session.agentFamilyId,
        workspaceBindingId: session.workspaceBindingId,
        workspaceBindingRevision: session.workspaceBindingRevision,
        permissionPolicyId: session.permissionPolicyId,
        permissionPolicyHash: session.permissionPolicyHash,
        permissionPolicySnapshot: {
          schemaVersion: session.permissionPolicySnapshot.schemaVersion,
          scope: session.permissionPolicySnapshot.scope,
          agentDefinitionId:
            session.permissionPolicySnapshot.agentDefinitionId,
          agentDefinitionRevision:
            session.permissionPolicySnapshot.agentDefinitionRevision,
          permissionPolicyId:
            session.permissionPolicySnapshot.permissionPolicyId,
          approvalMode: session.permissionPolicySnapshot.approvalMode,
          workspaceAccess:
            session.permissionPolicySnapshot.workspaceAccess,
          toolAllowlist: [
            ...session.permissionPolicySnapshot.toolAllowlist,
          ].sort(),
          effectiveSandbox:
            session.permissionPolicySnapshot.effectiveSandbox,
        },
      };
}

function runtimeCancellationDefinitionProof(
  definition: AriStoreData["agentDefinitions"][number],
) {
  return {
    id: definition.id,
    revision: definition.revision,
    familyId: definition.familyId,
    isCurrent: definition.isCurrent,
    enabled: definition.enabled,
    userDisabled: definition.userDisabled ?? false,
    permissionPolicyId: definition.permissionPolicyId,
    workspaceAccess: definition.workspaceAccess,
    toolAllowlist: [...definition.toolAllowlist].sort(),
  };
}

function validateRuntimeCancellationPolicyReservations(
  data: AriStoreData,
): void {
  for (const assistant of data.messages) {
    const intent = assistant.runtimeChat?.cancellation;
    if (!intent) continue;
    const binding = assistant.runtimeChat?.execution;
    if (
      assistant.role !== "assistant" ||
      assistant.runtimeChat?.messageKind !== "response" ||
      !binding ||
      intent.runtimeSessionId !== binding.runtimeSessionId ||
      intent.generation !== binding.generation ||
      intent.assistantMessageId !== assistant.id ||
      !data.agentSessions.some(
        (session) => session.id === intent.agentSessionId,
      ) ||
      (binding.schemaVersion === 2 &&
        binding.agentSessionId !== intent.agentSessionId)
    ) {
      throw new StoreCorruptError(
        "Runtime cancellation reservation ownership is invalid.",
      );
    }
    if (intent.state === "applied") continue;
    let proofHash: string;
    try {
      proofHash = runtimeCancellationPolicyProofHash(
        data,
        assistant,
        intent,
      );
    } catch {
      throw new StoreCorruptError(
        "Runtime cancellation policy reservation cannot be reconstructed.",
      );
    }
    if (proofHash !== intent.policyProofHash) {
      throw new StoreCorruptError(
        "Runtime cancellation policy changed while Host dispatch was pending.",
      );
    }
  }
}

function validateStoredRuntimeChatMessage(message: Message): void {
  const runtimeChat = message.runtimeChat;
  if (
    !runtimeChat ||
    !isRecord(runtimeChat) ||
    !hasExactKeys(
      runtimeChat,
      new Set([
        "schemaVersion",
        "responseId",
        "messageKind",
        "counterpartMessageId",
        "execution",
        ...(runtimeChat.cancellation === undefined
          ? []
          : ["cancellation"]),
        ...(runtimeChat.terminal === undefined ? [] : ["terminal"]),
      ]),
    ) ||
    runtimeChat.schemaVersion !== 1 ||
    !RUNTIME_CHAT_IDENTIFIER.test(runtimeChat.responseId) ||
    (runtimeChat.messageKind !== "request" &&
      runtimeChat.messageKind !== "response") ||
    !RUNTIME_CHAT_IDENTIFIER.test(runtimeChat.counterpartMessageId) ||
    !isValidRuntimeChatExecutionBinding(runtimeChat.execution) ||
    (runtimeChat.cancellation !== undefined &&
      !isValidRuntimeChatCancellationIntent(runtimeChat.cancellation)) ||
    (runtimeChat.terminal !== undefined &&
      !isValidRuntimeChatTerminalRecord(runtimeChat.terminal))
  ) {
    throw new StoreCorruptError(
      "Runtime Chat message binding is invalid.",
    );
  }
}

function validateRuntimeChatMessagePair(
  messages: readonly Message[],
  messagesById: ReadonlyMap<string, Message>,
): void {
  if (messages.length !== 2) {
    throw new StoreCorruptError(
      "Runtime Chat message binding must contain one request and one response.",
    );
  }
  const request = messages.find(
    (message) => message.runtimeChat?.messageKind === "request",
  );
  const response = messages.find(
    (message) => message.runtimeChat?.messageKind === "response",
  );
  if (
    !request?.runtimeChat ||
    !response?.runtimeChat ||
    request.role !== "user" ||
    request.status !== "completed" ||
    request.runtimeChat.cancellation !== undefined ||
    request.runtimeChat.terminal !== undefined ||
    response.role !== "assistant" ||
    request.threadId !== response.threadId ||
    request.runtimeChat.counterpartMessageId !== response.id ||
    response.runtimeChat.counterpartMessageId !== request.id ||
    messagesById.get(request.runtimeChat.counterpartMessageId)?.id !==
      response.id ||
    messagesById.get(response.runtimeChat.counterpartMessageId)?.id !==
      request.id ||
    !sameRuntimeChatExecution(
      request.runtimeChat.execution,
      response.runtimeChat.execution,
    ) ||
    response.provider !== response.runtimeChat.execution.providerId ||
    response.model !== response.runtimeChat.execution.resolvedModel
  ) {
    throw new StoreCorruptError(
      "Runtime Chat message references are inconsistent.",
    );
  }
  if (
    response.runtimeChat.cancellation &&
    (response.runtimeChat.cancellation.runtimeSessionId !==
      response.runtimeChat.execution.runtimeSessionId ||
      response.runtimeChat.cancellation.generation !==
        response.runtimeChat.execution.generation ||
      response.runtimeChat.cancellation.assistantMessageId !== response.id)
  ) {
    throw new StoreCorruptError(
      "Runtime Chat cancellation ownership is inconsistent.",
    );
  }
  const terminal = response.runtimeChat.terminal;
  if (!terminal) {
    if (response.status !== "pending" && response.status !== "streaming") {
      throw new StoreCorruptError(
        "Runtime Chat pending response status is invalid.",
      );
    }
    return;
  }
  if (
    (terminal.state === "completed" &&
      (response.status !== "completed" ||
        response.error !== undefined ||
        !response.content.trim() ||
        response.content.includes("\0") ||
        Buffer.byteLength(response.content, "utf8") > 4 * 1024 * 1024)) ||
    (terminal.state !== "completed" &&
      (response.status !== "failed" ||
        response.content !== runtimeTerminalSafeMessage(terminal.state) ||
        response.error !== runtimeTerminalSafeMessage(terminal.state)))
  ) {
    throw new StoreCorruptError(
      "Runtime Chat terminal response status is inconsistent.",
    );
  }
}

function validateStoredRuntimeChatUsage(
  usage: UsageEntry,
  messagesById: ReadonlyMap<string, Message>,
): void {
  const runtimeChat = usage.runtimeChat;
  const assistant = runtimeChat
    ? messagesById.get(runtimeChat.assistantMessageId)
    : undefined;
  const reported = assistant?.runtimeChat?.terminal
    ? completeRuntimeUsage(assistant.runtimeChat.terminal.usage)
    : undefined;
  if (
    !runtimeChat ||
    !hasExactKeys(
      runtimeChat,
      new Set([
        "schemaVersion",
        "responseId",
        "runtimeSessionId",
        "generation",
        "assistantMessageId",
      ]),
    ) ||
    runtimeChat.schemaVersion !== 1 ||
    !RUNTIME_CHAT_IDENTIFIER.test(runtimeChat.responseId) ||
    !RUNTIME_CHAT_IDENTIFIER.test(runtimeChat.runtimeSessionId) ||
    !isPositiveSafeInteger(runtimeChat.generation) ||
    !RUNTIME_CHAT_IDENTIFIER.test(runtimeChat.assistantMessageId) ||
    !assistant?.runtimeChat ||
    assistant.runtimeChat.messageKind !== "response" ||
    assistant.runtimeChat.terminal?.usageRecorded !== true ||
    assistant.runtimeChat.responseId !== runtimeChat.responseId ||
    assistant.runtimeChat.execution.runtimeSessionId !==
      runtimeChat.runtimeSessionId ||
    assistant.runtimeChat.execution.generation !== runtimeChat.generation ||
    usage.threadId !== assistant.threadId ||
    usage.provider !== assistant.runtimeChat.execution.providerId ||
    usage.model !== assistant.runtimeChat.execution.resolvedModel ||
    !runtimeUsageEntryMatches(usage, reported)
  ) {
    throw new StoreCorruptError("Runtime Chat usage binding is invalid.");
  }
}

export function runtimeUsageEntryMatches(
  usage: UsageEntry,
  reported:
    | { inputTokens: number; outputTokens: number; totalTokens: number }
    | undefined,
): boolean {
  if (
    usage.costSource !== "unavailable" ||
    usage.estimatedCostUsd !== undefined ||
    usage.costEstimate !== undefined ||
    usage.usageEstimate !== undefined
  ) {
    return false;
  }
  if (!reported) {
    return (
      usage.source === "unavailable" &&
      usage.inputTokens === undefined &&
      usage.outputTokens === undefined &&
      usage.totalTokens === undefined
    );
  }
  return (
    usage.source === "cli_reported" &&
    isRuntimeTokenCount(usage.inputTokens) &&
    isRuntimeTokenCount(usage.outputTokens) &&
    isRuntimeTokenCount(usage.totalTokens) &&
    usage.totalTokens >= usage.inputTokens + usage.outputTokens &&
    usage.inputTokens === reported.inputTokens &&
    usage.outputTokens === reported.outputTokens &&
    usage.totalTokens === reported.totalTokens
  );
}

export function isValidRuntimeChatExecutionBinding(
  value: unknown,
): value is RuntimeChatExecutionBinding {
  if (!isRecord(value)) {
    return false;
  }
  const expectedKeys =
    value.schemaVersion === 1
      ? RUNTIME_CHAT_EXECUTION_V1_KEYS
      : value.schemaVersion === 2
        ? RUNTIME_CHAT_EXECUTION_V2_KEYS
        : undefined;
  if (!expectedKeys || !hasExactKeys(value, expectedKeys)) {
    return false;
  }
  const commonIsValid =
    value.runtimeKind === "codex-cli" &&
    typeof value.runtimeSessionId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.runtimeSessionId) &&
    isPositiveSafeInteger(value.generation) &&
    typeof value.runtimeProfileId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.runtimeProfileId) &&
    isPositiveSafeInteger(value.runtimeProfileRevision) &&
    typeof value.modelProfileId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.modelProfileId) &&
    isPositiveSafeInteger(value.modelProfileRevision) &&
    typeof value.workspaceBindingId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.workspaceBindingId) &&
    typeof value.permissionPolicyId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.permissionPolicyId) &&
    typeof value.permissionPolicyHash === "string" &&
    RUNTIME_CHAT_HASH.test(value.permissionPolicyHash) &&
    typeof value.providerId === "string" &&
    RUNTIME_CHAT_IDENTIFIER.test(value.providerId) &&
    typeof value.requestedModel === "string" &&
    RUNTIME_CHAT_MODEL.test(value.requestedModel) &&
    typeof value.resolvedModel === "string" &&
    RUNTIME_CHAT_MODEL.test(value.resolvedModel) &&
    typeof value.requestedReasoning === "string" &&
    RUNTIME_CHAT_REASONING.has(value.requestedReasoning) &&
    typeof value.resolvedReasoning === "string" &&
    RUNTIME_CHAT_REASONING.has(value.resolvedReasoning) &&
    typeof value.promptHash === "string" &&
    RUNTIME_CHAT_HASH.test(value.promptHash) &&
    typeof value.promptByteCount === "number" &&
    Number.isSafeInteger(value.promptByteCount) &&
    value.promptByteCount >= 0 &&
    value.promptByteCount <= 50 * 1024 * 1024;
  if (!commonIsValid) return false;
  return (
    value.schemaVersion === 1 ||
    (typeof value.agentSessionId === "string" &&
      RUNTIME_CHAT_IDENTIFIER.test(value.agentSessionId) &&
      typeof value.executionProjectId === "string" &&
      RUNTIME_CHAT_IDENTIFIER.test(value.executionProjectId) &&
      typeof value.agentDefinitionId === "string" &&
      RUNTIME_CHAT_IDENTIFIER.test(value.agentDefinitionId) &&
      isPositiveSafeInteger(value.agentDefinitionRevision) &&
      isPositiveSafeInteger(value.workspaceBindingRevision))
  );
}

function isValidRuntimeChatCancellationIntent(
  value: unknown,
): value is RuntimeChatCancellationIntent {
  if (!isRecord(value)) return false;
  const expectedKeys = new Set([
    "schemaVersion",
    "intentId",
    "runtimeSessionId",
    "generation",
    "expectedHostSessionVersion",
    "agentSessionId",
    "assistantMessageId",
    "currentAgentDefinitionId",
    "currentAgentDefinitionRevision",
    "policyProofHash",
    "state",
    "reservedAt",
    ...(value.dispatchedAt === undefined ? [] : ["dispatchedAt"]),
    ...(value.appliedAt === undefined ? [] : ["appliedAt"]),
  ]);
  const validTimestamp = (candidate: unknown) =>
    typeof candidate === "string" &&
    candidate.length >= 20 &&
    candidate.length <= 40 &&
    Number.isFinite(Date.parse(candidate));
  if (
    !hasExactKeys(value, expectedKeys) ||
    value.schemaVersion !== 1 ||
    typeof value.intentId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.intentId) ||
    typeof value.runtimeSessionId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.runtimeSessionId) ||
    !isPositiveSafeInteger(value.generation) ||
    value.intentId !==
      runtimeCancellationIntentId(
        value.runtimeSessionId,
        value.generation,
      ) ||
    !isPositiveSafeInteger(value.expectedHostSessionVersion) ||
    typeof value.agentSessionId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.agentSessionId) ||
    typeof value.assistantMessageId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.assistantMessageId) ||
    typeof value.currentAgentDefinitionId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.currentAgentDefinitionId) ||
    !isPositiveSafeInteger(value.currentAgentDefinitionRevision) ||
    typeof value.policyProofHash !== "string" ||
    !RUNTIME_CHAT_HASH.test(value.policyProofHash) ||
    (value.state !== "reserved" &&
      value.state !== "dispatched" &&
      value.state !== "applied") ||
    !validTimestamp(value.reservedAt)
  ) {
    return false;
  }
  return (
    (value.state === "reserved" &&
      value.dispatchedAt === undefined &&
      value.appliedAt === undefined) ||
    (value.state === "dispatched" &&
      validTimestamp(value.dispatchedAt) &&
      value.appliedAt === undefined) ||
    (value.state === "applied" &&
      validTimestamp(value.dispatchedAt) &&
      validTimestamp(value.appliedAt))
  );
}

function isValidRuntimeChatTerminalRecord(
  value: unknown,
): value is NonNullable<RuntimeChatMessageBinding["terminal"]> {
  if (!isRecord(value)) return false;
  const expectedKeys = new Set([
    "schemaVersion",
    "outboxEventId",
    "terminalSessionVersion",
    "state",
    "usage",
    "usageRecorded",
    ...(value.failureCode === undefined ? [] : ["failureCode"]),
  ]);
  if (
    !hasExactKeys(value, expectedKeys) ||
    value.schemaVersion !== 1 ||
    typeof value.outboxEventId !== "string" ||
    !RUNTIME_CHAT_IDENTIFIER.test(value.outboxEventId) ||
    !isPositiveSafeInteger(value.terminalSessionVersion) ||
    (value.state !== "completed" &&
      value.state !== "failed" &&
      value.state !== "cancelled" &&
      value.state !== "interrupted") ||
    typeof value.usageRecorded !== "boolean" ||
    !isValidRuntimeChatReportedUsage(value.usage) ||
    value.usageRecorded !== true
  ) {
    return false;
  }
  return value.state === "failed"
    ? typeof value.failureCode === "string" &&
        RUNTIME_CHAT_FAILURE_CODE.test(value.failureCode)
    : value.failureCode === undefined;
}

export function isValidRuntimeChatReportedUsage(
  value: unknown,
): value is RuntimeChatReportedUsage {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      new Set([
        "source",
        ...(value.inputTokens === undefined ? [] : ["inputTokens"]),
        ...(value.outputTokens === undefined ? [] : ["outputTokens"]),
        ...(value.totalTokens === undefined ? [] : ["totalTokens"]),
        ...(value.cachedInputTokens === undefined
          ? []
          : ["cachedInputTokens"]),
        ...(value.reasoningTokens === undefined ? [] : ["reasoningTokens"]),
      ]),
    ) ||
    (value.source !== "cli_reported" && value.source !== "unavailable")
  ) {
    return false;
  }
  const values = [
    value.inputTokens,
    value.outputTokens,
    value.totalTokens,
    value.cachedInputTokens,
    value.reasoningTokens,
  ].filter((item): item is number => item !== undefined);
  return (
    values.every(isRuntimeTokenCount) &&
    (value.source !== "unavailable" || values.length === 0) &&
    !(
      typeof value.totalTokens === "number" &&
      typeof value.inputTokens === "number" &&
      typeof value.outputTokens === "number" &&
      value.totalTokens < value.inputTokens + value.outputTokens
    )
  );
}

function runtimeTerminalSafeMessage(state: RuntimeChatTerminalState): string {
  if (state === "cancelled") return "응답 생성을 중지했습니다.";
  if (state === "interrupted") {
    return "서버 재시작으로 응답 생성이 중단되었습니다.";
  }
  return "응답을 생성하지 못했습니다.";
}

export function hasExactKeys(
  value: object,
  expected: ReadonlySet<string>,
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === expected.size && keys.every((key) => expected.has(key))
  );
}

export function hasOnlyKeys(
  value: object,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

export function isRuntimeTokenCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000_000_000
  );
}

function validateStoredUsageShape(
  input: Record<string, unknown>,
): asserts input is Record<string, unknown> & UsageEntry {
  if (
    !hasOnlyKeys(input, STORED_USAGE_KEYS) ||
    !isUsageIdentity(input.id) ||
    !isUsageIdentity(input.provider) ||
    !isUsageIdentity(input.model) ||
    !isText(input.createdAt) ||
    (input.source !== undefined &&
      input.source !== "provider_reported" &&
      input.source !== "cli_reported" &&
      input.source !== "estimated" &&
      input.source !== "unavailable") ||
    (input.costSource !== undefined &&
      input.costSource !== "provider_reported" &&
      input.costSource !== "configured_estimate" &&
      input.costSource !== "unavailable") ||
    (input.agentRole !== undefined &&
      !isUsageAgentRole(input.agentRole))
  ) {
    throw new StoreCorruptError("Usage identity or provenance is invalid.");
  }
  const tokenValues = [
    input.inputTokens,
    input.outputTokens,
    input.totalTokens,
  ].filter((value) => value !== undefined);
  if (
    !tokenValues.every(isRuntimeTokenCount) ||
    (isRuntimeTokenCount(input.inputTokens) &&
      isRuntimeTokenCount(input.outputTokens) &&
      isRuntimeTokenCount(input.totalTokens) &&
      input.totalTokens < input.inputTokens + input.outputTokens) ||
    (input.estimatedCostUsd !== undefined &&
      !isNonNegativeFiniteNumber(input.estimatedCostUsd)) ||
    (input.usageEstimate !== undefined &&
      !isValidEstimateMetadata(input.usageEstimate)) ||
    (input.costEstimate !== undefined &&
      !isValidEstimateMetadata(input.costEstimate))
  ) {
    throw new StoreCorruptError("Usage measurement is invalid.");
  }
}

export function isUsageIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 300 &&
    !value.includes("\0")
  );
}

export function isUsageAgentRole(value: unknown): value is Role {
  return (
    value === "main" ||
    value === "planner" ||
    value === "researcher" ||
    value === "coder" ||
    value === "tester" ||
    value === "architect" ||
    value === "usage-monitor" ||
    value === "deployer" ||
    value === "analyst" ||
    value === "verifier" ||
    value === "synthesizer"
  );
}

export function isValidEstimateMetadata(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, new Set(["method", "confidence"]))
  ) {
    return false;
  }
  return (
    typeof value.method === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value.method) &&
    (value.confidence === "low" ||
      value.confidence === "medium" ||
      value.confidence === "high")
  );
}

export function requiredArray(value: Record<string, unknown>, field: string): unknown[] {
  const candidate = value[field];
  if (!Array.isArray(candidate)) throw new StoreCorruptError(`Ari data field '${field}' must be an array.`);
  return candidate;
}

export function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new StoreCorruptError(`Ari ${label} must be an object.`);
  return value;
}

function assertId(value: unknown, label: string): asserts value is string {
  if (!isText(value)) throw new StoreCorruptError(`Ari ${label} ID is invalid.`);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

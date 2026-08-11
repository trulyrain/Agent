import type {
  FramedLogPageDto,
  RuntimeSessionRecordDto,
} from "@/agent-host/protocol";
import type {
  JsonValue,
  Message,
  Project,
  RunEvent,
  RunTask,
  Thread,
  WorkCompletionAssessment,
  WorkPlanOrigin,
  WorkRun,
} from "@/core/types";
import {
  deploymentProposalSchema,
  type DeploymentProposal,
} from "./deployment-proposal";
import { pendingWorkClarification } from "./work-clarification";

export interface PublicProject {
  id: string;
  name: string;
  description: string;
  instructions: string;
  sensitivity: Project["sensitivity"];
  status: Project["status"];
  agentTemplateBinding?: Project["agentTemplateBinding"];
  pinnedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicThread {
  id: string;
  projectId: string;
  title: string;
  mode: Thread["mode"];
  status: Thread["status"];
  pinnedAt?: string;
  temporary: boolean;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
}

export interface PublicMessage {
  id: string;
  threadId: string;
  role: Message["role"];
  content: string;
  name?: string;
  toolCallId?: string;
  status: Message["status"];
  provider?: string;
  model?: string;
  runId?: string;
  error?: string;
  metadata?: Record<string, JsonValue>;
  createdAt: string;
  updatedAt: string;
}

export interface PublicRunTask {
  id: string;
  runId: string;
  parentTaskId?: string;
  title: string;
  description: string;
  role: RunTask["role"];
  agent?: string;
  agentDefinitionId?: string;
  agentDefinitionRevision?: number;
  planTaskId?: string;
  planRevision?: number;
  toolGrant?: string[];
  evidence?: Array<{
    kind: "web-search";
    status: "completed";
    sources: Array<{ url: string; domain: string }>;
  }>;
  runtimeSession?: {
    sessionId: string;
    generation: number;
    state: "completed";
  };
  worktreeResult?: {
    attemptId: string;
    branchName: string;
    baseSha: string;
    commitSha: string;
    artifacts: Array<{
      artifactId: string;
      path: string;
      contentSha256: string;
      byteCount: number;
      mediaType: string;
    }>;
  };
  dependsOn: string[];
  status: RunTask["status"];
  attempt: number;
  provider?: string;
  model?: string;
  reasoningEffort?: RunTask["reasoningEffort"];
  result?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface PublicRunEvent {
  id: string;
  runId: string;
  taskId?: string;
  type: RunEvent["type"];
  label?: string;
  message?: string;
  createdAt: string;
}

export interface PublicRun {
  id: string;
  projectId: string;
  threadId: string;
  mode: WorkRun["mode"];
  sensitivity: WorkRun["sensitivity"];
  objective: string;
  status: WorkRun["status"];
  planOrigin?: WorkPlanOrigin;
  completion?: WorkCompletionAssessment;
  deploymentProposal?: DeploymentProposal;
  mainAgent?: {
    displayName: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: RunTask["reasoningEffort"];
  };
  planningAgent?: {
    displayName: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: RunTask["reasoningEffort"];
  };
  verificationAssignment?: {
    status: "assigned" | "unavailable" | "compatibility";
    agent?: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: RunTask["reasoningEffort"];
  };
  clarification?: {
    gateId: string;
    requestHash: string;
    question: string;
    state: "open" | "answering";
    version: number;
    createdAt: string;
  };
  plan?: WorkRun["plan"];
  result?: string;
  error?: string;
  provider?: string;
  model?: string;
  requestedByMessageId?: string;
  approvalRequired: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  approvedAt?: string;
  completedAt?: string;
  cancelRequestedAt?: string;
  tasks?: PublicRunTask[];
  events?: PublicRunEvent[];
}

export interface PublicRuntimeSession {
  sessionId: string;
  runtimeKind: RuntimeSessionRecordDto["runtimeKind"];
  projectId: string;
  threadId: string;
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning?: RuntimeSessionRecordDto["requestedReasoning"];
  resolvedReasoning?: RuntimeSessionRecordDto["resolvedReasoning"];
  effectiveSandbox: RuntimeSessionRecordDto["effectiveSandbox"];
  generation: number;
  state: RuntimeSessionRecordDto["state"];
  version: number;
  lastOutputSequence: number;
  exitCode?: number;
  failureCode?: string;
  sanitizedReportedUsage?: RuntimeSessionRecordDto["sanitizedReportedUsage"];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  cancelRequestedAt?: string;
}

export type PublicRuntimeOutputFrame =
  | {
      sequence: number;
      kind: "status";
      payload: { state: string };
    }
  | {
      sequence: number;
      kind: "message";
      payload: { text: string };
    }
  | {
      sequence: number;
      kind: "usage";
      payload: {
        source: "cli_reported" | "unavailable";
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        cachedInputTokens?: number;
        reasoningTokens?: number;
      };
    }
  | {
      sequence: number;
      kind: "web-search";
      payload: {
        state: "started" | "completed";
        sources: Array<{ url: string; domain: string }>;
      };
    }
  | {
      sequence: number;
      kind: "terminal";
      payload: { state: string; exitCode: number };
    };

export interface PublicRuntimeOutputPage {
  sessionId: string;
  generation: number;
  frames: PublicRuntimeOutputFrame[];
  /**
   * Source cursor intentionally advances across suppressed Host frames.
   * Visible frame sequences can therefore contain gaps.
   */
  scannedThroughSequence: number;
  nextSequence: number;
  hasMore: boolean;
  tornTail: boolean;
  gap?: {
    reason: NonNullable<FramedLogPageDto["gap"]>["reason"];
    expectedGeneration?: number;
    actualGeneration?: number;
    expectedSequence?: number;
    actualSequence?: number;
  };
  suppressedFrameCount: number;
}

export interface PublicRuntimeTerminalAuthority {
  state: "completed" | "failed" | "cancelled";
  exitCode: number;
}

const PUBLIC_MESSAGE_METADATA_FIELDS = new Set([
  "startedAt",
  "completedAt",
  "failedAt",
  "cancelledAt",
  "cancelled",
  "interrupted",
  "restartPreviousStatus",
  "requestedProvider",
  "requestedModel",
  "actualProvider",
  "actualModel",
  "reasoningEffort",
  "managedToolRunId",
  "managedToolInvocationCount",
  "managedToolModelRequestCount",
]);
const PUBLIC_MESSAGE_BOOLEAN_METADATA_FIELDS = new Set([
  "cancelled",
  "interrupted",
]);
const PUBLIC_MESSAGE_NUMBER_METADATA_FIELDS = new Set([
  "managedToolInvocationCount",
  "managedToolModelRequestCount",
]);
const PUBLIC_RUNTIME_STATUS_STATES = new Set([
  "starting",
  "running",
  "cancelling",
  "started",
  "completed",
  "failed",
]);
const PUBLIC_RUNTIME_TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export function toPublicProject(project: Project): PublicProject {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    instructions: project.instructions,
    sensitivity: project.sensitivity,
    status: project.status,
    ...(project.agentTemplateBinding
      ? { agentTemplateBinding: structuredClone(project.agentTemplateBinding) }
      : {}),
    ...(project.pinnedAt !== undefined
      ? { pinnedAt: project.pinnedAt }
      : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function toPublicThread(thread: Thread): PublicThread {
  return {
    id: thread.id,
    projectId: thread.projectId,
    title: thread.title,
    mode: thread.mode,
    status: thread.status,
    ...(thread.pinnedAt !== undefined
      ? { pinnedAt: thread.pinnedAt }
      : {}),
    temporary: thread.temporary,
    ...(thread.expiresAt !== undefined
      ? { expiresAt: thread.expiresAt }
      : {}),
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    ...(thread.lastMessageAt !== undefined
      ? { lastMessageAt: thread.lastMessageAt }
      : {}),
  };
}

export function toPublicMessage(message: Message): PublicMessage {
  const metadata = message.metadata;
  const publicMetadata = metadata
    ? Object.fromEntries(
        Object.entries(metadata)
          .filter(
            ([key, value]) =>
              PUBLIC_MESSAGE_METADATA_FIELDS.has(key) &&
              (PUBLIC_MESSAGE_BOOLEAN_METADATA_FIELDS.has(key)
                ? typeof value === "boolean"
                : PUBLIC_MESSAGE_NUMBER_METADATA_FIELDS.has(key)
                  ? typeof value === "number" && Number.isSafeInteger(value) && value >= 0
                  : typeof value === "string"),
          )
          .map(([key, value]) => [key, structuredClone(value)]),
      )
    : undefined;
  return {
    id: message.id,
    threadId: message.threadId,
    role: message.role,
    content: message.content,
    ...(message.name !== undefined ? { name: message.name } : {}),
    ...(message.toolCallId !== undefined
      ? { toolCallId: message.toolCallId }
      : {}),
    status: message.status,
    ...(message.provider !== undefined
      ? { provider: message.provider }
      : {}),
    ...(message.model !== undefined ? { model: message.model } : {}),
    ...(message.runId !== undefined ? { runId: message.runId } : {}),
    ...(message.error !== undefined ? { error: message.error } : {}),
    ...(publicMetadata && Object.keys(publicMetadata).length
      ? { metadata: publicMetadata }
      : {}),
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
}

export function toPublicRun(
  run: WorkRun & {
    tasks?: readonly RunTask[];
    events?: readonly RunEvent[];
    deploymentProposal?: DeploymentProposal;
  },
): PublicRun {
  const planOrigin = publicPlanOrigin(run.metadata);
  const completion = publicCompletionAssessment(run.metadata);
  const deploymentProposal = publicDeploymentProposal(run.deploymentProposal);
  const mainAgent = publicMainAgent(run.metadata);
  const planningAgent = publicPlanningAgent(run.metadata);
  const verificationAssignment = publicVerificationAssignment(run.metadata);
  const clarification = pendingWorkClarification(run.metadata);
  return {
    id: run.id,
    projectId: run.projectId,
    threadId: run.threadId,
    mode: run.mode,
    sensitivity: run.sensitivity,
    objective: run.objective,
    status: run.status,
    ...(planOrigin ? { planOrigin } : {}),
    ...(completion ? { completion } : {}),
    ...(deploymentProposal
      ? { deploymentProposal }
      : {}),
    ...(mainAgent ? { mainAgent } : {}),
    ...(planningAgent ? { planningAgent } : {}),
    ...(verificationAssignment ? { verificationAssignment } : {}),
    ...(clarification
      ? {
          clarification: {
            gateId: clarification.gateId,
            requestHash: clarification.requestHash,
            question: clarification.question,
            state: clarification.state,
            version: clarification.version,
            createdAt: clarification.createdAt,
          },
        }
      : {}),
    ...(run.plan ? { plan: structuredClone(run.plan) } : {}),
    ...(run.result !== undefined ? { result: run.result } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.provider !== undefined ? { provider: run.provider } : {}),
    ...(run.model !== undefined ? { model: run.model } : {}),
    ...(run.requestedByMessageId !== undefined
      ? { requestedByMessageId: run.requestedByMessageId }
      : {}),
    approvalRequired: run.approvalRequired,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
    ...(run.approvedAt !== undefined ? { approvedAt: run.approvedAt } : {}),
    ...(run.completedAt !== undefined
      ? { completedAt: run.completedAt }
      : {}),
    ...(run.cancelRequestedAt !== undefined
      ? { cancelRequestedAt: run.cancelRequestedAt }
      : {}),
    ...(run.tasks
      ? { tasks: run.tasks.map(toPublicRunTask) }
      : {}),
    ...(run.events
      ? { events: run.events.map(toPublicRunEvent) }
      : {}),
  };
}

function publicDeploymentProposal(value: unknown) {
  const parsed = deploymentProposalSchema.safeParse(value);
  return parsed.success ? structuredClone(parsed.data) : undefined;
}

function publicPlanOrigin(
  metadata: Record<string, JsonValue> | undefined,
): WorkPlanOrigin | undefined {
  return metadata?.planOrigin === "model" || metadata?.planOrigin === "recovered"
    ? metadata.planOrigin
    : undefined;
}

function publicMainAgent(
  metadata: Record<string, JsonValue> | undefined,
): PublicRun["mainAgent"] | undefined {
  if (typeof metadata?.agentDisplayName !== "string") return undefined;
  return {
    displayName: metadata.agentDisplayName.slice(0, 300),
    ...(typeof metadata.agentDefinitionId === "string"
      ? { agentDefinitionId: metadata.agentDefinitionId.slice(0, 300) }
      : {}),
    ...(isSafePositiveInteger(metadata.agentDefinitionRevision)
      ? { agentDefinitionRevision: metadata.agentDefinitionRevision }
      : {}),
    ...(typeof metadata.preferredProvider === "string"
      ? { provider: metadata.preferredProvider.slice(0, 300) }
      : {}),
    ...(typeof metadata.preferredModel === "string"
      ? { model: metadata.preferredModel.slice(0, 300) }
      : {}),
    ...(isPublicReasoningEffort(metadata.reasoningEffort)
      ? { reasoningEffort: metadata.reasoningEffort }
      : {}),
  };
}

function publicPlanningAgent(
  metadata: Record<string, JsonValue> | undefined,
): PublicRun["planningAgent"] | undefined {
  const value = metadata?.plannerAgentAssignment;
  if (!isRecord(value) || typeof value.agentDisplayName !== "string") {
    return undefined;
  }
  return {
    displayName: value.agentDisplayName.slice(0, 300),
    ...(typeof value.agentDefinitionId === "string"
      ? { agentDefinitionId: value.agentDefinitionId.slice(0, 300) }
      : {}),
    ...(isSafePositiveInteger(value.agentDefinitionRevision)
      ? { agentDefinitionRevision: value.agentDefinitionRevision }
      : {}),
    ...(typeof value.providerId === "string"
      ? { provider: value.providerId.slice(0, 300) }
      : {}),
    ...(typeof value.model === "string"
      ? { model: value.model.slice(0, 300) }
      : {}),
    ...(isPublicReasoningEffort(value.reasoningEffort)
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
  };
}

function publicVerificationAssignment(
  metadata: Record<string, JsonValue> | undefined,
): PublicRun["verificationAssignment"] | undefined {
  const value = metadata?.verificationAssignment;
  if (!isRecord(value) ||
    (value.status !== "assigned" && value.status !== "unavailable" && value.status !== "compatibility")) {
    return undefined;
  }
  return {
    status: value.status,
    ...(typeof value.agentDisplayName === "string"
      ? { agent: value.agentDisplayName.slice(0, 300) }
      : {}),
    ...(typeof value.agentDefinitionId === "string"
      ? { agentDefinitionId: value.agentDefinitionId.slice(0, 300) }
      : {}),
    ...(isSafePositiveInteger(value.agentDefinitionRevision)
      ? { agentDefinitionRevision: value.agentDefinitionRevision }
      : {}),
    ...(typeof value.providerId === "string"
      ? { provider: value.providerId.slice(0, 300) }
      : {}),
    ...(typeof value.model === "string"
      ? { model: value.model.slice(0, 300) }
      : {}),
    ...(isPublicReasoningEffort(value.reasoningEffort)
      ? { reasoningEffort: value.reasoningEffort }
      : {}),
  };
}

function publicCompletionAssessment(
  metadata: Record<string, JsonValue> | undefined,
): WorkCompletionAssessment | undefined {
  const value = metadata?.completionAssessment;
  if (!isRecord(value) ||
    (value.outcome !== "completed" && value.outcome !== "needs_review" && value.outcome !== "failed") ||
    (value.planOrigin !== "model" && value.planOrigin !== "recovered") ||
    !isRecord(value.verification) ||
    (value.verification.status !== "passed" && value.verification.status !== "failed" &&
      value.verification.status !== "unavailable" && value.verification.status !== "invalid") ||
    !isStringArray(value.verification.notes) ||
    !isSafeCount(value.totalTasks) || !isSafeCount(value.completedTasks) ||
    !isSafeCount(value.failedTasks) || !isSafeCount(value.skippedTasks) ||
    !isStringArray(value.notes)) {
    return undefined;
  }
  return {
    outcome: value.outcome,
    planOrigin: value.planOrigin,
    verification: {
      status: value.verification.status,
      notes: value.verification.notes.map((note) => note.slice(0, 1_000)).slice(0, 10),
      ...(typeof value.verification.agent === "string"
        ? { agent: value.verification.agent.slice(0, 300) }
        : {}),
      ...(typeof value.verification.provider === "string"
        ? { provider: value.verification.provider.slice(0, 300) }
        : {}),
      ...(typeof value.verification.model === "string"
        ? { model: value.verification.model.slice(0, 300) }
        : {}),
    },
    totalTasks: value.totalTasks,
    completedTasks: value.completedTasks,
    failedTasks: value.failedTasks,
    skippedTasks: value.skippedTasks,
    notes: value.notes.map((note) => note.slice(0, 1_000)).slice(0, 20),
  };
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isPublicReasoningEffort(
  value: unknown,
): value is NonNullable<RunTask["reasoningEffort"]> {
  return value === "auto" || value === "minimal" || value === "low" ||
    value === "medium" || value === "high" || value === "xhigh" ||
    value === "max" || value === "ultra";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function toPublicRuntimeSession(
  session: RuntimeSessionRecordDto,
): PublicRuntimeSession {
  return {
    sessionId: session.sessionId,
    runtimeKind: session.runtimeKind,
    projectId: session.projectId,
    threadId: session.threadId,
    requestedModel: session.requestedModel,
    resolvedModel: session.resolvedModel,
    ...(session.requestedReasoning
      ? { requestedReasoning: session.requestedReasoning }
      : {}),
    ...(session.resolvedReasoning
      ? { resolvedReasoning: session.resolvedReasoning }
      : {}),
    effectiveSandbox: session.effectiveSandbox,
    generation: session.generation,
    state: session.state,
    version: session.version,
    lastOutputSequence: session.lastOutputSequence,
    ...(session.exitCode === undefined
      ? {}
      : { exitCode: session.exitCode }),
    ...(session.failureCode
      ? { failureCode: session.failureCode }
      : {}),
    ...(session.sanitizedReportedUsage
      ? {
          sanitizedReportedUsage: structuredClone(
            session.sanitizedReportedUsage,
          ),
        }
      : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.startedAt ? { startedAt: session.startedAt } : {}),
    ...(session.completedAt ? { completedAt: session.completedAt } : {}),
    ...(session.cancelRequestedAt
      ? { cancelRequestedAt: session.cancelRequestedAt }
      : {}),
  };
}

export function toPublicRuntimeOutputPage(
  page: FramedLogPageDto,
  options: {
    completedFinalText?: string;
    terminalAuthority?: PublicRuntimeTerminalAuthority;
  } = {},
): PublicRuntimeOutputPage {
  const frames: PublicRuntimeOutputFrame[] = [];
  let suppressedFrameCount = 0;
  for (const frame of page.frames) {
    if (frame.kind === "stdout" || frame.kind === "stderr") {
      suppressedFrameCount += 1;
      continue;
    }
    const projected = toPublicRuntimeOutputFrame(frame);
    if (!projected) {
      throw new TypeError(
        "The Runtime output page contains an invalid public frame.",
      );
    }
    if (
      projected.kind === "message" &&
      options.completedFinalText === undefined
    ) {
      suppressedFrameCount += 1;
      continue;
    }
    if (
      projected.kind === "message" &&
      projected.payload.text !== options.completedFinalText
    ) {
      throw new TypeError(
        "The Runtime output message does not match the authoritative final response.",
      );
    }
    if (
      projected.kind === "terminal" &&
      (!options.terminalAuthority ||
        projected.payload.state !== options.terminalAuthority.state ||
        projected.payload.exitCode !== options.terminalAuthority.exitCode)
    ) {
      throw new TypeError(
        "The Runtime output terminal frame is not backed by the authoritative session state.",
      );
    }
    frames.push(projected);
  }
  const gap = page.gap
    ? {
        reason: page.gap.reason,
        ...(page.gap.expectedGeneration === undefined
          ? {}
          : { expectedGeneration: page.gap.expectedGeneration }),
        ...(page.gap.actualGeneration === undefined
          ? {}
          : { actualGeneration: page.gap.actualGeneration }),
        ...(page.gap.expectedSequence === undefined
          ? {}
          : { expectedSequence: page.gap.expectedSequence }),
        ...(page.gap.actualSequence === undefined
          ? {}
          : { actualSequence: page.gap.actualSequence }),
      }
    : undefined;
  return {
    sessionId: page.sessionId,
    generation: page.generation,
    frames,
    scannedThroughSequence: page.cursor.sequence,
    nextSequence: page.nextSequence,
    hasMore: page.hasMore,
    tornTail: page.tornTail,
    ...(gap ? { gap } : {}),
    suppressedFrameCount,
  };
}

function toPublicRuntimeOutputFrame(
  frame: FramedLogPageDto["frames"][number],
): PublicRuntimeOutputFrame | undefined {
  if (frame.kind === "stdout" || frame.kind === "stderr") {
    return undefined;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(frame.payload);
  } catch {
    return undefined;
  }
  if (!isRecord(payload)) return undefined;

  if (frame.kind === "status") {
    return typeof payload.state === "string" &&
      PUBLIC_RUNTIME_STATUS_STATES.has(payload.state)
      ? {
          sequence: frame.sequence,
          kind: "status",
          payload: { state: payload.state },
        }
      : undefined;
  }
  if (frame.kind === "message") {
    return typeof payload.text === "string"
      ? {
          sequence: frame.sequence,
          kind: "message",
          payload: { text: payload.text },
        }
      : undefined;
  }
  if (frame.kind === "usage") {
    if (
      payload.source !== "cli_reported" &&
      payload.source !== "unavailable"
    ) {
      return undefined;
    }
    const usage: Extract<
      PublicRuntimeOutputFrame,
      { kind: "usage" }
    >["payload"] = {
      source: payload.source,
    };
    for (const key of [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cachedInputTokens",
      "reasoningTokens",
    ] as const) {
      const selected = payload[key];
      if (selected === undefined) continue;
      if (!Number.isSafeInteger(selected) || Number(selected) < 0) {
        return undefined;
      }
      Object.assign(usage, { [key]: Number(selected) });
    }
    if (
      usage.totalTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.outputTokens !== undefined &&
      usage.totalTokens < usage.inputTokens + usage.outputTokens
    ) {
      return undefined;
    }
    if (
      usage.cachedInputTokens !== undefined &&
      usage.inputTokens !== undefined &&
      usage.cachedInputTokens > usage.inputTokens
    ) {
      return undefined;
    }
    return {
      sequence: frame.sequence,
      kind: "usage",
      payload: usage,
    };
  }
  if (frame.kind === "web-search") {
    if (payload.state !== "started" && payload.state !== "completed") return undefined;
    if (!Array.isArray(payload.sources) || payload.sources.length > 20) return undefined;
    const sources: Array<{ url: string; domain: string }> = [];
    for (const source of payload.sources) {
      if (!isRecord(source) || typeof source.url !== "string" || typeof source.domain !== "string") return undefined;
      try {
        const parsed = new URL(source.url);
        if (
          parsed.protocol !== "https:" || parsed.search || parsed.hash || parsed.username || parsed.password ||
          parsed.hostname.toLocaleLowerCase() !== source.domain.toLocaleLowerCase() ||
          !isPublicWebDomain(parsed.hostname) ||
          source.url.length > 2_048 || source.domain.length > 253
        ) return undefined;
      } catch {
        return undefined;
      }
      sources.push({ url: source.url, domain: source.domain.toLocaleLowerCase() });
    }
    return {
      sequence: frame.sequence,
      kind: "web-search",
      payload: { state: payload.state, sources },
    };
  }
  return typeof payload.state === "string" &&
    PUBLIC_RUNTIME_TERMINAL_STATES.has(payload.state) &&
    Number.isSafeInteger(payload.exitCode) &&
    Number(payload.exitCode) >= -2_147_483_648 &&
    Number(payload.exitCode) <= 2_147_483_647
    ? {
        sequence: frame.sequence,
        kind: "terminal",
        payload: {
          state: payload.state,
          exitCode: Number(payload.exitCode),
        },
      }
    : undefined;
}

function isPublicWebDomain(value: string): boolean {
  const domain = value.toLocaleLowerCase();
  return Boolean(domain) &&
    domain !== "localhost" &&
    !domain.endsWith(".local") &&
    !domain.endsWith(".internal") &&
    !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain) &&
    !domain.includes(":");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function toPublicRunTask(task: RunTask): PublicRunTask {
  const toolGrant = publicToolGrant(task.metadata?.toolGrant);
  const evidence = publicModelEvidence(task.metadata?.evidence);
  const runtimeSession = publicCompletedRuntimeSession(task.metadata?.runtimeSession);
  const worktreeResult = publicWorktreeResult(task.metadata?.worktreeResult);
  return {
    id: task.id,
    runId: task.runId,
    ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
    title: task.title,
    description: task.description,
    role: task.role,
    ...(task.agent ? { agent: task.agent } : {}),
    ...(task.agentDefinitionId
      ? { agentDefinitionId: task.agentDefinitionId }
      : {}),
    ...(task.agentDefinitionRevision !== undefined
      ? { agentDefinitionRevision: task.agentDefinitionRevision }
      : {}),
    ...(typeof task.metadata?.planTaskId === "string"
      ? { planTaskId: task.metadata.planTaskId }
      : {}),
    ...(isSafeCount(task.metadata?.planRevision)
      ? { planRevision: task.metadata.planRevision }
      : {}),
    ...(toolGrant.length ? { toolGrant } : {}),
    ...(evidence.length ? { evidence } : {}),
    ...(runtimeSession ? { runtimeSession } : {}),
    ...(worktreeResult ? { worktreeResult } : {}),
    dependsOn: [...task.dependsOn],
    status: task.status,
    attempt: task.attempt,
    ...(task.provider ? { provider: task.provider } : {}),
    ...(task.model ? { model: task.model } : {}),
    ...(task.reasoningEffort
      ? { reasoningEffort: task.reasoningEffort }
      : {}),
    ...(task.result ? { result: task.result } : {}),
    ...(task.error ? { error: task.error } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.completedAt ? { completedAt: task.completedAt } : {}),
  };
}

function publicWorktreeResult(
  value: JsonValue | undefined,
): PublicRunTask["worktreeResult"] | undefined {
  if (
    !isRecord(value) ||
    typeof value.attemptId !== "string" ||
    typeof value.branchName !== "string" ||
    typeof value.baseSha !== "string" ||
    typeof value.commitSha !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(value.attemptId) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.baseSha) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.commitSha) ||
    !Array.isArray(value.artifacts) ||
    value.artifacts.length < 1 ||
    value.artifacts.length > 32
  ) {
    return undefined;
  }
  const artifacts: NonNullable<
    PublicRunTask["worktreeResult"]
  >["artifacts"] = [];
  for (const candidate of value.artifacts) {
    if (
      !isRecord(candidate) ||
      typeof candidate.artifactId !== "string" ||
      typeof candidate.path !== "string" ||
      typeof candidate.contentSha256 !== "string" ||
      typeof candidate.byteCount !== "number" ||
      typeof candidate.mediaType !== "string" ||
      candidate.path.startsWith("/") ||
      candidate.path.includes("\\") ||
      candidate.path.includes(":") ||
      candidate.path.split("/").some(
        (segment) =>
          !segment || segment === "." || segment === "..",
      ) ||
      !/^[a-f0-9]{64}$/u.test(candidate.contentSha256) ||
      !Number.isSafeInteger(candidate.byteCount) ||
      candidate.byteCount < 0 ||
      candidate.byteCount > 1024 * 1024 ||
      candidate.mediaType.length < 3 ||
      candidate.mediaType.length > 160
    ) {
      return undefined;
    }
    artifacts.push({
      artifactId: candidate.artifactId.slice(0, 200),
      path: candidate.path.slice(0, 1_024),
      contentSha256: candidate.contentSha256,
      byteCount: candidate.byteCount,
      mediaType: candidate.mediaType,
    });
  }
  return {
    attemptId: value.attemptId,
    branchName: value.branchName.slice(0, 240),
    baseSha: value.baseSha,
    commitSha: value.commitSha,
    artifacts,
  };
}

function publicCompletedRuntimeSession(
  value: JsonValue | undefined,
): PublicRunTask["runtimeSession"] | undefined {
  if (
    !isRecord(value) ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length > 200 ||
    typeof value.generation !== "number" ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    value.state !== "completed"
  ) return undefined;
  return {
    sessionId: value.sessionId,
    generation: value.generation,
    state: "completed",
  };
}

function publicModelEvidence(value: JsonValue | undefined): NonNullable<PublicRunTask["evidence"]> {
  if (!Array.isArray(value)) return [];
  const output: NonNullable<PublicRunTask["evidence"]> = [];
  for (const item of value.slice(0, 20)) {
    if (!isRecord(item) || item.kind !== "web-search" || item.status !== "completed" || !Array.isArray(item.sources)) continue;
    const sources: Array<{ url: string; domain: string }> = [];
    const seen = new Set<string>();
    for (const source of item.sources.slice(0, 20)) {
      if (!isRecord(source) || typeof source.url !== "string" || typeof source.domain !== "string") continue;
      try {
        const parsed = new URL(source.url);
        const domain = source.domain.toLocaleLowerCase();
        if (
          parsed.protocol !== "https:" || parsed.search || parsed.hash || parsed.username || parsed.password ||
          parsed.hostname.toLocaleLowerCase() !== domain || !isPublicWebDomain(domain) ||
          source.url.length > 2_048 || domain.length > 253 || seen.has(source.url)
        ) continue;
        seen.add(source.url);
        sources.push({ url: source.url, domain });
      } catch {
        continue;
      }
    }
    if (sources.length) output.push({ kind: "web-search", status: "completed", sources });
  }
  return output;
}

function publicToolGrant(value: JsonValue | undefined): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string =>
      typeof item === "string" && /^[a-z][a-z0-9-]{0,79}$/.test(item)))].slice(0, 20)
    : [];
}

export function toPublicRunEvent(event: RunEvent): PublicRunEvent {
  return {
    id: event.id,
    runId: event.runId,
    ...(event.taskId ? { taskId: event.taskId } : {}),
    type: event.type,
    ...(event.label ? { label: event.label } : {}),
    ...(event.message ? { message: event.message } : {}),
    createdAt: event.createdAt,
  };
}

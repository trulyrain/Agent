"use client";

import {
  Activity,
  Archive,
  ArrowUp,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Clock3,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  Gauge,
  GitPullRequest,
  LoaderCircle,
  Menu,
  MessageSquarePlus,
  MessageSquareText,
  MoreHorizontal,
  Pencil,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Square,
  SquareTerminal,
  Waypoints,
  Wrench,
  Pin,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ResolvedModelSelection,
  SelectableModelCatalogEntry,
  WorkCompletionAssessment,
  WorkPlanOrigin,
} from "@/core/types";
import type { PublicRegistrySnapshot } from "@/server/registry/public";
import type { PublicAssistantNotification } from "@/server/assistant-notifications/public";
import type { DeploymentProposal } from "@/server/deployment-proposal";
import type {
  DeploymentForgeHistory,
  DeploymentForgeHistoryAction,
} from "@/server/deployment-forge-history";
import type { DeploymentHealthHistory } from "@/server/deployment-health-history";
import { AccessibleDialog } from "./AccessibleDialog";
import {
  assistantInboxAttentionCount,
  findExactInboxRun,
  mergeAssistantInboxItems,
  mergeNotificationLedgerPage,
  type NotificationLedgerState,
} from "./assistant-inbox-state";
import {
  AgentWorkbench,
  type WorkbenchSurfaceKind,
} from "./AgentWorkbench";
import {
  AgentInboxPanel,
  type AgentInboxItem,
} from "./AgentInboxPanel";
import {
  AgentFleetPanel,
  RepositoriesPanel,
  UsageWorkbenchPanel,
  type FleetEntry,
  type UsagePanelData,
} from "./AgentIdePanels";
import { ManagedBrowserPanel } from "./ManagedBrowserPanel";
import { PageOpenBrowserNotificationConsumer } from "./PageOpenBrowserNotificationConsumer";
import { AssistantSchedulesPanel } from "./AssistantSchedulesPanel";
import {
  RunReviewPanel,
  deploymentProposalBlockerLabel,
  type DeploymentHealthApproval,
  type ReviewArtifact,
  type RunReviewSummary,
} from "./RunReviewPanel";
import { SettingsApp, type Settings as SettingsSnapshot } from "./SettingsApp";
import { ProjectWorkspaceSettings, WorkspaceFilesPanel } from "./WorkspaceFilesPanel";
import {
  LifecycleMutationLedger,
  isLifecycleConflict,
  lifecycleConflictGuidance,
  requestLifecycleMutation,
  requestJson,
} from "./lifecycle-mutation-client";
import {
  TerminalPanel,
  type TerminalCapability,
  type TerminalWorkspaceOption,
} from "./TerminalPanel";
import { agentRoleLabel, taskAgentLabel } from "./agent-role-labels";

type Mode = "chat" | "work";
type RunStatus =
  | "planning"
  | "awaiting_approval"
  | "queued"
  | "running"
  | "verifying"
  | "synthesizing"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

interface ProjectView {
  id: string;
  name: string;
  instructions?: string;
  description?: string;
  sensitivity?: "public" | "internal" | "confidential";
  status: "active" | "archived";
  pinnedAt?: string;
  updatedAt: string;
}

interface ThreadView {
  id: string;
  projectId: string;
  title: string;
  mode: Mode;
  status: "active" | "archived";
  pinnedAt?: string;
  temporary?: boolean;
  expiresAt?: string;
  updatedAt: string;
}

interface SearchResultView {
  thread: ThreadView;
  matched: "title" | "message";
  snippet: string;
}

interface MessageView {
  id: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  content: string;
  provider?: string;
  model?: string;
  status?: "pending" | "streaming" | "completed" | "failed";
  error?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

interface TaskView {
  id: string;
  dependsOn?: string[];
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
  title: string;
  description?: string;
  agent?: string;
  agentDefinitionId?: string;
  agentDefinitionRevision?: number;
  role?: string;
  status: string;
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  result?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

interface EventView {
  id: string;
  type?: string;
  label?: string;
  message?: string;
  createdAt: string;
}

interface RunView {
  id: string;
  threadId: string;
  objective: string;
  status: RunStatus;
  planOrigin?: WorkPlanOrigin;
  completion?: WorkCompletionAssessment;
  deploymentProposal?: DeploymentProposal;
  mainAgent?: {
    displayName: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  planningAgent?: {
    displayName: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  verificationAssignment?: {
    status: "assigned" | "unavailable" | "compatibility";
    agent?: string;
    agentDefinitionId?: string;
    agentDefinitionRevision?: number;
    provider?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  clarification?: {
    gateId: string;
    requestHash: string;
    question: string;
    state: "open" | "answering";
    version: number;
    createdAt: string;
  };
  tasks?: TaskView[];
  plan?: { summary?: string; tasks?: TaskView[] } | TaskView[];
  events?: EventView[];
  result?: string;
  error?: string;
  provider?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
}

interface OrchestrationView {
  schemaVersion: 1;
  run: {
    runId: string;
    state: string;
    revisionNumber: number;
    budgetLimitMicrousd?: number;
    budgetReservedMicrousd: number;
    budgetSettledMicrousd: number;
  };
  tasks: Array<{
    taskId: string;
    role: string;
    state: string;
    currentAttemptNumber: number;
    maxAttempts: number;
  }>;
  attempts: Array<{
    attemptId: string;
    taskId: string;
    attemptNumber: number;
    agentDefinitionId: string;
    agentDefinitionRevision: number;
    providerConnectionId: string;
    providerConnectionRevision: number;
    modelProfileId: string;
    modelProfileRevision: number;
    runtimeProfileId?: string;
    runtimeProfileRevision?: number;
    reasoningEffort: ReasoningEffort;
    state: string;
    failureCode?: string;
    createdAt: string;
    updatedAt: string;
    terminalAt?: string;
  }>;
  usage: Array<{
    attemptId: string;
    source: "provider" | "runtime" | "estimated" | "unavailable";
    state: "reserved" | "settled";
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    costMicrousd?: number;
  }>;
}

interface ForgeDraftChangeRequest {
  run: RunView;
  deploymentProposal?: DeploymentProposal;
  connectionId: string;
  repositoryExternalId: string;
  sourceBranch: string;
  targetBranch: string;
  title: string;
  description: string;
  pushLocalBranch: boolean;
  workspaceId: string;
  repositoryRelativePath: string;
  sourceSha: string;
  expectedRemoteSha: string;
  preview?: {
    connection: {
      id: string;
      revision: number;
      kind: "github" | "gitlab";
      displayName: string;
      baseUrl: string;
    };
    action:
      | {
          kind: "push";
          repositoryExternalId: string;
          branch: string;
          sourceSha: string;
          expectedRemoteSha?: string;
          protectedBranch: boolean;
        }
      | {
          kind: "draft-change-request";
          repositoryExternalId: string;
          sourceBranch: string;
          targetBranch: string;
          title: string;
          description: string;
          targetProtected: boolean;
        };
    payloadHash: string;
    evidenceCommitment: string;
    riskLevel: "R2" | "R3";
    executable: boolean;
  };
  pushResult?: {
    state: string;
    externalObjectId?: string;
  };
  result?: {
    state: string;
    externalObjectId?: string;
  };
  error?: string;
}

type ProviderHealth = "ready" | "degraded" | "unavailable" | "disabled";
type ReasoningEffort = "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

const reasoningEffortLabels: Record<ReasoningEffort, string> = {
  auto: "자동", minimal: "최소", low: "낮음", medium: "보통", high: "높음", xhigh: "매우 높음", max: "최대", ultra: "울트라",
};

interface ProviderView {
  id: string;
  label: string;
  kind?: string;
  available?: boolean;
  ready?: boolean;
  status: ProviderHealth;
  model?: string;
  models?: string[];
  reasoningEfforts?: Record<string, ReasoningEffort[]>;
  roles?: string[];
  reason?: string;
  detail?: string;
  costClass?: number | string;
  latencyMs?: number;
  checkedAt?: string;
}

interface ProviderUsageView {
  provider: string;
  requests: number;
  measuredRequests?: number;
  unavailableRequests?: number;
  costMeasuredRequests?: number;
  costUnavailableRequests?: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

interface ModelSelectionDraft {
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
}

type SettingsView = SettingsSnapshot;

interface BootstrapState {
  projects: ProjectView[];
  threads: ThreadView[];
  messages: MessageView[];
  runs: RunView[];
  providers: ProviderView[];
  registry?: PublicRegistrySnapshot;
  /** Server-filtered models that can actually handle Main/Chat dispatch (plus explicit Demo mode only). */
  modelCatalog: SelectableModelCatalogEntry[];
  defaultModelSelection?: ResolvedModelSelection;
  terminal?: TerminalCapability;
  terminalWorkspaces?: TerminalWorkspaceOption[];
  settings?: SettingsView;
  usage?: {
    requests?: number;
    measuredRequests?: number;
    unavailableRequests?: number;
    costMeasuredRequests?: number;
    costUnavailableRequests?: number;
    sources?: Array<"provider_reported" | "cli_reported" | "estimated" | "unavailable">;
    costSources?: Array<"provider_reported" | "configured_estimate" | "unavailable">;
    estimates?: Array<{
      kind: "tokens" | "cost";
      method: string;
      confidence: "low" | "medium" | "high";
      requests: number;
    }>;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    estimatedCostUsd?: number;
    byProvider?: ProviderUsageView[];
  };
}

const emptyState: BootstrapState = {
  projects: [],
  threads: [],
  messages: [],
  runs: [],
  providers: [],
  modelCatalog: [],
};

const terminalRunStatuses = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

function providerReady(provider: ProviderView) {
  return provider.available ?? provider.ready ?? provider.status === "ready";
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isUsageTokenCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function estimateMethodLabel(method: string) {
  if (method === "provider_adapter_character_heuristic") {
    return "문자 기반 휴리스틱";
  }
  if (method === "configured_per_million_token_rates") {
    return "설정된 백만 토큰 단가";
  }
  return method;
}

function estimateConfidenceLabel(confidence: "low" | "medium" | "high") {
  return confidence === "low"
    ? "낮음"
    : confidence === "medium"
      ? "보통"
      : "높음";
}

function providerStatusLabel(status: ProviderHealth) {
  const labels: Record<ProviderHealth, string> = {
    ready: "준비",
    degraded: "저하",
    unavailable: "연결 실패",
    disabled: "꺼짐",
  };
  return labels[status];
}

function providerDetail(provider: ProviderView) {
  if (provider.status === "ready") {
    return provider.model ?? provider.detail ?? provider.reason ?? "사용 가능";
  }
  return provider.detail ?? provider.reason ?? provider.model ?? "설정 필요";
}

function formatCheckedAt(value?: string) {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return new Intl.DateTimeFormat("ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function runTasks(run?: RunView) {
  if (!run) return [];
  if (run.tasks) {
    const revisions = run.tasks
      .map((task) => task.planRevision)
      .filter((revision): revision is number => typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0);
    if (revisions.length > 0) {
      const currentRevision = Math.max(...revisions);
      return run.tasks.filter((task) => task.planRevision === currentRevision);
    }
    return run.tasks;
  }
  if (Array.isArray(run.plan)) return run.plan;
  return run.plan?.tasks ?? [];
}

function buildInboxItems(
  runs: RunView[],
  threads: ThreadView[],
  projects: ProjectView[],
  busy: boolean,
): AgentInboxItem[] {
  const threadById = new Map(threads.map((thread) => [thread.id, thread]));
  const projectById = new Map(
    projects.map((project) => [project.id, project]),
  );
  return runs
    .flatMap((run): AgentInboxItem[] => {
      const thread = threadById.get(run.threadId);
      const project = thread
        ? projectById.get(thread.projectId)
        : undefined;
      if (!thread || !project || project.status !== "active") return [];
      const base = {
        id: `inbox:${run.id}`,
        runId: run.id,
        threadId: thread.id,
        projectId: project.id,
        projectName: project.name,
        title: run.objective,
        createdAt: run.updatedAt,
        busy,
      };
      if (run.clarification?.state === "open") {
        return [{
          ...base,
          kind: "question",
          detail: run.clarification.question,
        }];
      }
      if (run.status === "awaiting_approval") {
        return [{
          ...base,
          kind: "approval",
          detail: "실행 계획 승인 대기",
          canApprove: true,
        }];
      }
      if (run.completion?.outcome === "needs_review") {
        return [{
          ...base,
          kind: "review",
          detail: run.completion.notes[0] ?? "검증 결과 확인 필요",
        }];
      }
      if (run.status === "failed" || run.status === "interrupted") {
        return [{
          ...base,
          kind: "error",
          detail: run.error ?? taskStatusLabel(run.status),
        }];
      }
      if (run.status === "completed") {
        const artifactCount = runTasks(run).reduce(
          (count, task) =>
            count + (task.worktreeResult?.artifacts.length ?? 0),
          0,
        );
        return [{
          ...base,
          kind: "completed",
          detail: artifactCount
            ? `검증된 산출물 ${artifactCount}개`
            : "최종 결과 확인 가능",
        }];
      }
      return [];
    })
    .sort(
      (left, right) =>
        inboxPriority(left.kind) - inboxPriority(right.kind) ||
        right.createdAt.localeCompare(left.createdAt),
    )
    .slice(0, 30);
}

function buildNotificationInboxItems(
  notifications: PublicAssistantNotification[],
  runs: RunView[],
  threads: ThreadView[],
  projects: ProjectView[],
  busyNotificationId?: string,
): AgentInboxItem[] {
  const runById = new Map(runs.map((run) => [run.id, run]));
  const threadById = new Map(threads.map((thread) => [thread.id, thread]));
  const projectById = new Map(
    projects.map((project) => [project.id, project]),
  );
  return notifications.map((notification) => {
    const run = runById.get(notification.source.runId);
    const thread = threadById.get(notification.source.threadId);
    const project = projectById.get(notification.source.projectId);
    const kind: AgentInboxItem["kind"] =
      notification.kind === "approval-required"
        ? "approval"
        : notification.kind === "completed"
          ? "completed"
          : "error";
    return {
      id: notification.notificationId,
      notificationId: notification.notificationId,
      notificationVersion: notification.version,
      notificationState: notification.state,
      runId: notification.source.runId,
      threadId: notification.source.threadId,
      projectId: notification.source.projectId,
      projectName: project?.name ?? "예약 업무",
      title: run?.objective ?? thread?.title ?? "예약된 업무 결과",
      detail: notificationDetail(notification),
      kind,
      createdAt: notification.createdAt,
      ...(busyNotificationId === notification.notificationId
        ? { busy: true }
        : {}),
    };
  });
}

function notificationDetail(notification: PublicAssistantNotification) {
  if (notification.outcomeCode === "completed") return "예약 업무 완료";
  if (notification.outcomeCode === "approval-required") {
    return "예약 업무 확인 필요";
  }
  if (notification.outcomeCode === "cancelled") return "예약 업무 취소됨";
  if (notification.outcomeCode === "interrupted") return "예약 업무 중단됨";
  return "예약 업무 실패 · Run에서 상태 확인";
}

function inboxPriority(kind: AgentInboxItem["kind"]) {
  return { question: 0, approval: 1, error: 2, review: 3, completed: 4 }[kind];
}

function buildRunReviewSummary(
  run: RunView | undefined,
  orchestration: OrchestrationView | undefined,
  registry: PublicRegistrySnapshot | undefined,
  forgeHistory?: {
    status: "loading" | "ready" | "unavailable";
    actions: DeploymentForgeHistoryAction[];
  },
): RunReviewSummary | undefined {
  if (!run) return undefined;
  const tasks = runTasks(run);
  const taskById = new Map(
    orchestration?.tasks.map((task) => [task.taskId, task]) ?? [],
  );
  const settledUsage = new Map(
    orchestration?.usage
      .filter((usage) => usage.state === "settled")
      .map((usage) => [usage.attemptId, usage]) ?? [],
  );
  const artifacts: ReviewArtifact[] = tasks.flatMap((task) => {
    const receipt = task.worktreeResult;
    if (!receipt) return [];
    return receipt.artifacts.map((artifact) => ({
      attemptId: receipt.attemptId,
      taskTitle: task.title,
      path: artifact.path,
      byteCount: artifact.byteCount,
      contentSha256: artifact.contentSha256,
      mediaType: artifact.mediaType,
      commitSha: receipt.commitSha,
      branchName: receipt.branchName,
    }));
  });
  return {
    id: run.id,
    objective: run.objective,
    status: run.status,
    outcome: run.completion?.outcome,
    result: run.result,
    error: run.error,
    verificationStatus: run.completion?.verification.status,
    verificationAgent:
      run.completion?.verification.agent ??
      run.verificationAssignment?.agent,
    verificationNotes: run.completion?.verification.notes ?? [],
    deploymentProposal: run.deploymentProposal,
    forgeHistory,
    artifacts,
    attempts:
      orchestration?.attempts.map((attempt) => {
        const task = taskById.get(attempt.taskId);
        const provider = registry?.providerConnections.find(
          (candidate) =>
            candidate.id === attempt.providerConnectionId &&
            candidate.revision === attempt.providerConnectionRevision,
        );
        const model = registry?.modelProfiles.find(
          (candidate) =>
            candidate.id === attempt.modelProfileId &&
            candidate.revision === attempt.modelProfileRevision,
        );
        const runtime = registry?.runtimeProfiles.find(
          (candidate) =>
            candidate.id === attempt.runtimeProfileId &&
            candidate.revision === attempt.runtimeProfileRevision,
        );
        const usage = settledUsage.get(attempt.attemptId);
        return {
          attemptId: attempt.attemptId,
          taskId: attempt.taskId,
          role: task?.role ?? "Agent",
          attemptNumber: attempt.attemptNumber,
          provider:
            provider?.displayName ?? attempt.providerConnectionId,
          model: model?.modelId ?? attempt.modelProfileId,
          runtime: runtime?.displayName,
          reasoning: reasoningEffortLabels[attempt.reasoningEffort],
          state: attempt.state,
          inputTokens: usage?.inputTokens,
          outputTokens: usage?.outputTokens,
          usageSource: usage?.source ?? "unavailable",
        };
      }) ?? [],
  };
}

function buildFleetEntries(
  registry: PublicRegistrySnapshot | undefined,
  orchestration: OrchestrationView | undefined,
): FleetEntry[] {
  if (!registry) return [];
  const activeAttemptStates = new Set([
    "reserved",
    "dispatching",
    "dispatched",
    "running",
    "waiting",
  ]);
  return registry.agentDefinitions
    .filter((agent) => agent.isCurrent && !agent.userDisabled)
    .map((agent) => {
      const attempts =
        orchestration?.attempts.filter(
          (attempt) =>
            attempt.agentDefinitionId === agent.id &&
            attempt.agentDefinitionRevision === agent.revision,
        ) ?? [];
      const running = attempts.some((attempt) =>
        activeAttemptStates.has(attempt.state),
      );
      const modelId = agent.modelSelector.allowedModelIds[0];
      const model = registry.modelProfiles.find(
        (candidate) => candidate.id === modelId,
      );
      const runtimeId =
        model?.runtimeProfileId ??
        agent.runtimeSelector.allowedRuntimeIds[0];
      const runtime = registry.runtimeProfiles.find(
        (candidate) => candidate.id === runtimeId,
      );
      const provider = registry.providerConnections.find(
        (candidate) => candidate.id === model?.providerConnectionId,
      );
      const usage = orchestration?.usage.filter(
        (item) =>
          attempts.some(
            (attempt) => attempt.attemptId === item.attemptId,
          ) && item.state === "settled",
      ) ?? [];
      const measured = usage.filter(
        (item) => item.totalTokens !== undefined,
      );
      const executable =
        agent.modelSelector.mode === "manual"
          ? Boolean(
              model &&
                model.enabled &&
                model.availability !== "unavailable" &&
                ((runtime &&
                  runtime.enabled &&
                  runtime.availability === "ready") ||
                  (provider &&
                    provider.enabled &&
                    provider.health === "ready")),
            )
          : registry.modelProfiles.some(
              (candidate) =>
                candidate.enabled &&
                candidate.availability !== "unavailable",
            );
      const state: FleetEntry["state"] = running
        ? "running"
        : !agent.enabled
          ? "disabled"
          : executable
            ? "ready"
            : "unavailable";
      return {
        id: agent.id,
        name: agent.displayName,
        role: agent.roles.join(", ") || "custom",
        revision: agent.revision,
        enabled: agent.enabled,
        managedBy: agent.managedBy,
        selection:
          agent.modelSelector.mode === "manual"
            ? "고정 모델"
            : "자동 정책",
        runtime:
          runtime?.displayName ??
          provider?.displayName ??
          (agent.modelSelector.mode === "manual"
            ? "실행 경로 미확인"
            : "정책 라우팅"),
        model:
          model?.modelId ??
          (agent.modelSelector.mode === "manual"
            ? "모델 미확인"
            : "자동 선택"),
        state,
        attempts: attempts.length,
        totalTokens: measured.length
          ? measured.reduce(
              (total, item) => total + (item.totalTokens ?? 0),
              0,
            )
          : undefined,
        usageSource:
          [...new Set(usage.map((item) => item.source))].join(", ") ||
          "unavailable",
      };
    })
    .sort(
      (left, right) =>
        Number(right.state === "running") -
          Number(left.state === "running") ||
        Number(right.enabled) - Number(left.enabled) ||
        left.name.localeCompare(right.name),
    );
}

function buildUsagePanelData(
  usage: BootstrapState["usage"],
): UsagePanelData {
  return {
    requests: usage?.requests ?? 0,
    measuredRequests: usage?.measuredRequests ?? 0,
    costMeasuredRequests: usage?.costMeasuredRequests ?? 0,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage?.totalTokens,
    estimatedCostUsd: usage?.estimatedCostUsd,
    tokenSources: usage?.sources ?? [],
    costSources: usage?.costSources ?? [],
    byProvider:
      usage?.byProvider?.map((entry) => ({
        provider: entry.provider,
        requests: entry.requests,
        measuredRequests: entry.measuredRequests ?? 0,
        totalTokens: entry.totalTokens,
        costMeasuredRequests: entry.costMeasuredRequests ?? 0,
        estimatedCostUsd: entry.estimatedCostUsd,
      })) ?? [],
  };
}

function formatTime(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function metadataText(message: MessageView, key: string) {
  const value = message.metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function metadataBoolean(message: MessageView, key: string) {
  return message.metadata?.[key] === true;
}

function metadataNumber(message: MessageView, key: string) {
  const value = message.metadata?.[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function elapsedLabel(startedAt: string | undefined, now: number) {
  const started = startedAt ? new Date(startedAt).getTime() : Number.NaN;
  const seconds = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : 0;
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}분 ${String(seconds % 60).padStart(2, "0")}초` : `${seconds}초`;
}

function cleanError(error: unknown) {
  return error instanceof Error ? error.message : "요청을 완료하지 못했습니다.";
}

function byPinnedAndUpdated<T extends { pinnedAt?: string; updatedAt: string; id: string }>(left: T, right: T) {
  return (
    Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt)) ||
    right.updatedAt.localeCompare(left.updatedAt) ||
    left.id.localeCompare(right.id)
  );
}

function handleMenuKeys(event: ReactKeyboardEvent<HTMLElement>, close: () => void) {
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      "[role='menuitem'], [role='menuitemradio'], [role='menuitemcheckbox']",
    ),
  );
  const current = items.indexOf(document.activeElement as HTMLElement);
  if (event.key === "Escape") {
    event.preventDefault();
    const trigger = event.currentTarget.parentElement?.querySelector<HTMLElement>("[aria-haspopup='menu']");
    close();
    queueMicrotask(() => trigger?.focus());
    return;
  }
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? items.length - 1
      : event.key === "ArrowDown"
        ? (current + 1 + items.length) % items.length
        : (current - 1 + items.length) % items.length;
  items[next]?.focus();
}

function handleModelPickerKeys(
  event: ReactKeyboardEvent<HTMLDivElement>,
  close: () => void,
  back: (() => void) | undefined,
) {
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
  ).filter((item) => item.offsetParent !== null);
  const active = document.activeElement as HTMLButtonElement | null;
  const current = active ? items.indexOf(active) : -1;

  if (event.key === "Escape") {
    event.preventDefault();
    close();
    return;
  }
  if (event.key === "ArrowLeft" && back) {
    event.preventDefault();
    back();
    return;
  }
  if (event.key === "ArrowRight" && active?.dataset.modelProviderId) {
    event.preventDefault();
    active.click();
    return;
  }
  if (event.key === "Tab" && items.length > 0) {
    if (event.shiftKey && current === 0) {
      event.preventDefault();
      items.at(-1)?.focus();
    } else if (!event.shiftKey && current === items.length - 1) {
      event.preventDefault();
      items[0]?.focus();
    }
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || items.length === 0) return;

  event.preventDefault();
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? items.length - 1
      : event.key === "ArrowDown"
        ? (current + 1 + items.length) % items.length
        : (current - 1 + items.length) % items.length;
  items[next]?.focus();
}

function requestsSystemInfo(content: string) {
  return /(?:pc|컴퓨터|시스템).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|(?:cpu|ram|gpu|hardware).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|현재.{0,12}(?:pc|컴퓨터).{0,12}(?:정보|사양)|system\s+(?:info(?:rmation)?|spec(?:ification)?s?)/i.test(content);
}

function AriMark() {
  return (
    <div className="ari-mark" aria-label="Ari">
      <span>A</span>
    </div>
  );
}

function LifecycleDialogAlert({ message }: { message?: string }) {
  return message
    ? <div className="error-banner" role="alert"><XCircle size={16} /><span>{message}</span></div>
    : null;
}

function StatusIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle2 size={16} />;
  if (status === "failed" || status === "cancelled") return <XCircle size={16} />;
  if (status === "running") return <LoaderCircle className="spin" size={16} />;
  if (status === "awaiting_approval" || status === "interrupted") {
    return <Pause size={15} />;
  }
  return <CircleDashed size={15} />;
}

export function AriApp() {
  const [state, setState] = useState<BootstrapState>(emptyState);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<Mode>("chat");
  const [activeProjectId, setActiveProjectId] = useState<string>();
  const [activeThreadId, setActiveThreadId] = useState<string>();
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [cancellingResponse, setCancellingResponse] = useState(false);
  const [sendingStartedAt, setSendingStartedAt] = useState<string>();
  const [error, setError] = useState<string>();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [orchestration, setOrchestration] = useState<OrchestrationView>();
  const [deploymentForgeHistory, setDeploymentForgeHistory] = useState<{
    runId: string;
    status: "loading" | "ready" | "unavailable";
    actions: DeploymentForgeHistoryAction[];
  }>();
  const [deploymentHealthHistory, setDeploymentHealthHistory] = useState<{
    runId: string;
    status: "loading" | "ready" | "unavailable";
    history?: DeploymentHealthHistory;
  }>();
  const [deploymentHealthApproval, setDeploymentHealthApproval] =
    useState<DeploymentHealthApproval>();
  const [deploymentHealthBusy, setDeploymentHealthBusy] = useState(false);
  const [deploymentHealthError, setDeploymentHealthError] = useState<string>();
  const [inspectorView, setInspectorView] =
    useState<WorkbenchSurfaceKind>("run");
  const [inspectedRunId, setInspectedRunId] = useState<string>();
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [projectDialog, setProjectDialog] = useState(false);
  const [projectName, setProjectName] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [notificationLedger, setNotificationLedger] = useState<
    PublicAssistantNotification[]
  >([]);
  const [notificationCursors, setNotificationCursors] = useState<
    Partial<Record<NotificationLedgerState, string>>
  >({});
  const [inboxFilter, setInboxFilter] =
    useState<NotificationLedgerState>("unread");
  const [notificationLedgerError, setNotificationLedgerError] =
    useState<string>();
  const [notificationLedgerLoading, setNotificationLedgerLoading] =
    useState<Partial<Record<NotificationLedgerState, boolean>>>({});
  const [notificationMutationId, setNotificationMutationId] =
    useState<string>();
  const [searchQuery, setSearchQuery] = useState("");
  const [searchProjectId, setSearchProjectId] = useState("all");
  const [searchStatus, setSearchStatus] = useState<"active" | "archived" | "all">("active");
  const [searchMode, setSearchMode] = useState<Mode | "all">("all");
  const [searchResults, setSearchResults] = useState<SearchResultView[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const [sidebarView, setSidebarView] = useState<"projects" | "archive">("projects");
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [diagnosingProviders, setDiagnosingProviders] = useState(false);
  const [pendingSystemApproval, setPendingSystemApproval] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [modelsOpen, setModelsOpen] = useState(false);
  const [modelProviderId, setModelProviderId] = useState<string>();
  const [modelDraftSelection, setModelDraftSelection] = useState<ModelSelectionDraft>();
  const [modelPickerError, setModelPickerError] = useState<string>();
  const [modelSelectionSaving, setModelSelectionSaving] = useState(false);
  const [modelSelectionNotice, setModelSelectionNotice] = useState<string>();
  const [pendingModelSelection, setPendingModelSelection] = useState<ModelSelectionDraft>();
  const [modelSelectionMutationSequence, setModelSelectionMutationSequence] = useState(0);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [projectMenuId, setProjectMenuId] = useState<string>();
  const [threadMenuId, setThreadMenuId] = useState<string>();
  const [renamingProject, setRenamingProject] = useState<ProjectView>();
  const [renameValue, setRenameValue] = useState("");
  const [deletingProject, setDeletingProject] = useState<ProjectView>();
  const [editingProject, setEditingProject] = useState<ProjectView>();
  const [projectDescription, setProjectDescription] = useState("");
  const [projectInstructions, setProjectInstructions] = useState("");
  const [projectSensitivity, setProjectSensitivity] = useState<"public" | "internal" | "confidential">("internal");
  const [renamingThread, setRenamingThread] = useState<ThreadView>();
  const [threadRenameValue, setThreadRenameValue] = useState("");
  const [movingThread, setMovingThread] = useState<ThreadView>();
  const [movingThreadProjectId, setMovingThreadProjectId] = useState("");
  const [deletingThread, setDeletingThread] = useState<ThreadView>();
  const [lifecycleDialogError, setLifecycleDialogError] = useState<string>();
  const [workFeedbackMode, setWorkFeedbackMode] = useState<"revise" | "reject">();
  const [workFeedback, setWorkFeedback] = useState("");
  const [forgeDraft, setForgeDraft] = useState<ForgeDraftChangeRequest>();
  const [forgeBusy, setForgeBusy] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const permissionPopoverRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const activeTemporaryThreadRef = useRef<string | undefined>(undefined);
  const activeProjectIdRef = useRef<string | undefined>(undefined);
  const activeThreadIdRef = useRef<string | undefined>(undefined);
  const modelSelectionGenerationRef = useRef(0);
  const pendingModelSelectionRef = useRef<ModelSelectionDraft | undefined>(undefined);
  const statePollInFlightRef = useRef(false);
  const lifecycleOperationsRef = useRef(new LifecycleMutationLedger());
  const notificationRequestGenerationRef = useRef<
    Record<NotificationLedgerState, number>
  >({ unread: 0, read: 0, archived: 0 });
  const chatRequestRef = useRef<{
    controller: AbortController;
    responseId: string;
    threadId?: string;
    cancelRequested: boolean;
  } | undefined>(undefined);

  const loadState = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const modelSelectionGeneration = modelSelectionGenerationRef.current;
      const temporaryThreadId = activeTemporaryThreadRef.current;
      const bootstrapUrl = temporaryThreadId
        ? `/api/bootstrap?temporaryThreadId=${encodeURIComponent(temporaryThreadId)}`
        : "/api/bootstrap";
      const next = await requestJson<BootstrapState>(bootstrapUrl, { cache: "no-store" });
      setState((current) => {
        const merged = { ...emptyState, ...next };
        if (modelSelectionGeneration !== modelSelectionGenerationRef.current && current.settings) {
          merged.settings = {
            ...current.settings,
            ...merged.settings,
            modelSelection: pendingModelSelectionRef.current ?? current.settings.modelSelection,
          };
          merged.defaultModelSelection = current.defaultModelSelection;
        }
        return merged;
      });
      const selectedProjectId = activeProjectIdRef.current && next.projects.some((project) => project.id === activeProjectIdRef.current)
        ? activeProjectIdRef.current
        : next.projects.find((project) => project.id === next.settings?.ui?.lastActiveProjectId)?.id ?? next.projects[0]?.id;
      const currentThread = next.threads.find((thread) => thread.id === activeThreadIdRef.current && thread.projectId === selectedProjectId);
      const selectedThread = currentThread ?? next.threads
        .filter((thread) => thread.projectId === selectedProjectId && thread.status === "active" && !thread.temporary)
        .sort(byPinnedAndUpdated)[0];
      setActiveProjectId(selectedProjectId);
      setActiveThreadId(selectedThread?.id);
      if (selectedThread) setMode(selectedThread.mode);
      if (!quiet) setError(undefined);
    } catch (loadError) {
      setError(cleanError(loadError));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  const loadNotificationLedger = useCallback(async (
    state: NotificationLedgerState = "unread",
    append = false,
    cursor?: string,
  ) => {
    const generation = ++notificationRequestGenerationRef.current[state];
    setNotificationLedgerLoading((current) => ({ ...current, [state]: true }));
    try {
      const query = new URLSearchParams({ limit: "30", state });
      if (append && cursor) query.set("cursor", cursor);
      const result = await requestJson<{
        notifications: PublicAssistantNotification[];
        nextCursor?: string;
      }>(`/api/assistant/notifications?${query.toString()}`, {
        cache: "no-store",
      });
      if (generation !== notificationRequestGenerationRef.current[state]) return;
      setNotificationLedger((current) => mergeNotificationLedgerPage(
        current,
        result.notifications,
        state,
        append,
      ));
      setNotificationCursors((current) => ({
        ...current,
        [state]: result.nextCursor,
      }));
      setNotificationLedgerError(undefined);
    } catch (ledgerError) {
      if (generation === notificationRequestGenerationRef.current[state]) {
        setNotificationLedgerError(cleanError(ledgerError));
      }
    } finally {
      if (generation === notificationRequestGenerationRef.current[state]) {
        setNotificationLedgerLoading((current) => ({
          ...current,
          [state]: false,
        }));
      }
    }
  }, []);

  const loadDeploymentForgeHistory = useCallback(async (runId: string) => {
    setDeploymentForgeHistory((current) => ({
      runId,
      status: "loading",
      actions: current?.runId === runId ? current.actions : [],
    }));
    try {
      const history = await requestJson<DeploymentForgeHistory>(
        `/api/runs/${encodeURIComponent(runId)}/forge-actions`,
        { cache: "no-store" },
      );
      if (history.runId !== runId) throw new Error("Forge history Run mismatch.");
      setDeploymentForgeHistory({
        runId,
        status: "ready",
        actions: history.actions,
      });
    } catch {
      setDeploymentForgeHistory((current) =>
        current?.runId === runId
          ? { ...current, status: "unavailable" }
          : { runId, status: "unavailable", actions: [] },
      );
    }
  }, []);

  const loadDeploymentHealthHistory = useCallback(async (runId: string) => {
    setDeploymentHealthHistory((current) => ({
      runId,
      status: "loading",
      ...(current?.runId === runId && current.history
        ? { history: current.history }
        : {}),
    }));
    try {
      const history = await requestJson<DeploymentHealthHistory>(
        `/api/runs/${encodeURIComponent(runId)}/deployment-health`,
        { cache: "no-store" },
      );
      if (history.runId !== runId) throw new Error("Health history Run mismatch.");
      setDeploymentHealthHistory({ runId, status: "ready", history });
    } catch {
      setDeploymentHealthHistory((current) =>
        current?.runId === runId
          ? { ...current, status: "unavailable" }
          : { runId, status: "unavailable" },
      );
    }
  }, []);

  useEffect(() => { activeProjectIdRef.current = activeProjectId; }, [activeProjectId]);
  useEffect(() => { activeThreadIdRef.current = activeThreadId; }, [activeThreadId]);
  useEffect(() => {
    if (
      inspectedRunId &&
      !state.runs.some(
        (run) => run.id === inspectedRunId && run.threadId === activeThreadId,
      )
    ) {
      setInspectedRunId(undefined);
    }
  }, [activeThreadId, inspectedRunId, state.runs]);
  useEffect(() => {
    pendingModelSelectionRef.current = pendingModelSelection;
    modelSelectionGenerationRef.current = modelSelectionMutationSequence;
  }, [modelSelectionMutationSequence, pendingModelSelection]);

  useEffect(() => {
    queueMicrotask(() => void loadState());
  }, [loadState]);

  useEffect(() => {
    queueMicrotask(() => void loadNotificationLedger("unread"));
  }, [loadNotificationLedger]);

  useEffect(() => {
    const settings = state.settings;
    if (!settings) return;
    if (settings.theme) document.documentElement.dataset.theme = settings.theme;
    if (settings.language) document.documentElement.lang = settings.language;
    if (settings.accessibility) {
      document.documentElement.dataset.fontScale = settings.accessibility.fontScale;
      document.documentElement.dataset.highContrast = String(settings.accessibility.highContrast);
      document.documentElement.dataset.reducedMotion = String(settings.accessibility.reducedMotion);
    }
  }, [state.settings]);

  const activeProject = state.projects.find((project) => project.id === activeProjectId);
  const activeThread = state.threads.find((thread) => thread.id === activeThreadId);
  const messages = state.messages
    .filter((message) => message.threadId === activeThreadId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeRun = state.runs
    .filter((run) => run.threadId === activeThreadId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const inspectedRun = inspectedRunId
    ? state.runs.find(
        (run) => run.id === inspectedRunId && run.threadId === activeThreadId,
      )
    : undefined;
  const workbenchRun = inspectedRun ?? activeRun;
  const activeRunId = activeRun?.id;
  const activeRunStatus = activeRun?.status;
  const workbenchRunId = workbenchRun?.id;
  const workbenchRunStatus = workbenchRun?.status;
  const workbenchHasDeploymentProposal = Boolean(
    workbenchRun?.deploymentProposal,
  );
  const activeChatToolRunId = [...messages]
    .reverse()
    .map((message) => metadataText(message, "managedToolRunId"))
    .find(Boolean);
  const liveInboxItems = buildInboxItems(
    state.runs,
    state.threads,
    state.projects,
    sending,
  );
  const scheduledInboxItems = buildNotificationInboxItems(
    notificationLedger,
    state.runs,
    state.threads,
    state.projects,
    notificationMutationId,
  );
  const inboxItems = mergeAssistantInboxItems(
    liveInboxItems,
    scheduledInboxItems,
  );
  const inboxAttentionCount = assistantInboxAttentionCount(inboxItems);
  const reviewSummary = buildRunReviewSummary(
    workbenchRun,
    orchestration?.run.runId === workbenchRun?.id
      ? orchestration
      : undefined,
    state.registry,
    deploymentForgeHistory &&
    workbenchRun &&
    deploymentForgeHistory.runId === workbenchRun.id
      ? {
          status: deploymentForgeHistory.status,
          actions: deploymentForgeHistory.actions,
        }
      : undefined,
  );
  const fleetEntries = buildFleetEntries(
    state.registry,
    orchestration?.run.runId === workbenchRun?.id
      ? orchestration
      : undefined,
  );
  const usagePanelData = buildUsagePanelData(state.usage);
  const toolExecutionLabels = useMemo(() => Object.fromEntries(
    (orchestration?.attempts ?? []).map((attempt) => {
      const agent = state.registry?.agentDefinitions.find((item) => item.id === attempt.agentDefinitionId);
      const provider = state.registry?.providerConnections.find((item) => item.id === attempt.providerConnectionId);
      const model = state.registry?.modelProfiles.find((item) => item.id === attempt.modelProfileId);
      return [attempt.attemptId, {
        agent: agent?.displayName ?? attempt.agentDefinitionId,
        provider: provider?.displayName ?? attempt.providerConnectionId,
        model: model?.displayName ?? attempt.modelProfileId,
      }];
    }),
  ), [orchestration?.attempts, state.registry]);
  const activeForgeConnections = (
    state.registry?.forgeConnections ?? []
  ).filter(
    (connection) =>
      connection.enabled &&
      connection.health === "ready" &&
      connection.secretConfigured,
  );
  const activeForgeWorkspaces = (
    state.terminalWorkspaces ?? []
  ).filter(
    (workspace) =>
      workspace.projectId === activeProjectId &&
      workspace.enabled &&
      workspace.status === "ready",
  );
  const activeProjects = state.projects.filter((project) => project.status === "active").sort(byPinnedAndUpdated);
  const archivedProjects = state.projects.filter((project) => project.status === "archived").sort(byPinnedAndUpdated);
  const archivedThreadProjectIds = new Set(
    state.threads.filter((thread) => !thread.temporary && thread.status === "archived").map((thread) => thread.projectId),
  );
  const visibleProjects = sidebarView === "archive"
    ? state.projects.filter((project) => project.status === "archived" || archivedThreadProjectIds.has(project.id)).sort(byPinnedAndUpdated)
    : activeProjects;
  // Diagnostics include environment compatibility adapters and unavailable providers.
  // The composer deliberately consumes only the server-filtered execution catalog,
  // then applies the active Project sensitivity and immutable thread mode.
  const activeSensitivity = activeProject?.sensitivity ?? "internal";
  const selectableProviders = state.modelCatalog
    .map((provider) => ({
      ...provider,
      models: provider.models.filter((model) =>
        catalogModelSupports(model, mode) &&
        catalogAllowsSensitivity(provider.maxSensitivity, activeSensitivity)),
    }))
    .filter((provider) => provider.models.length > 0);
  const catalogBlockedByContext = state.modelCatalog.length > 0 && selectableProviders.length === 0;
  const serverDefaultSelection = state.defaultModelSelection;
  const serverDefaultProvider = selectableProviders.find(
    (provider) => provider.id === serverDefaultSelection?.providerId,
  );
  const serverDefaultModel = serverDefaultProvider?.models.find(
    (model) => model.id === serverDefaultSelection?.model,
  );
  const fallbackProvider = selectableProviders[0];
  const fallbackModel = fallbackProvider?.models[0];
  const resolvedModelSelection: ResolvedModelSelection | undefined = serverDefaultProvider && serverDefaultModel
    ? serverDefaultSelection
    : fallbackProvider && fallbackModel
      ? {
          providerId: fallbackProvider.id,
          model: fallbackModel.id,
          reasoningEffort: "auto",
          source: fallbackProvider.source === "demo" ? "demo" : "catalog",
        }
      : undefined;
  const selectedProvider = selectableProviders.find(
    (provider) => provider.id === resolvedModelSelection?.providerId,
  );
  const selectedModel = selectedProvider?.models.find(
    (model) => model.id === resolvedModelSelection?.model,
  );
  const selectedReasoningOptions = selectedModel?.reasoningEfforts ?? [];
  const persistedReasoningEffort = resolvedModelSelection?.reasoningEffort ?? "auto";
  const selectedReasoningEffort = persistedReasoningEffort === "auto"
    || selectedReasoningOptions.includes(persistedReasoningEffort)
    ? persistedReasoningEffort
    : "auto";
  const hasModelSelection = Boolean(selectedProvider && selectedModel);
  const visibleModelProvider = modelProviderId
    ? state.modelCatalog.find((provider) => provider.id === modelProviderId)
    : undefined;
  const modelDraftProvider = modelDraftSelection
    ? selectableProviders.find((provider) => provider.id === modelDraftSelection.providerId)
    : undefined;
  const modelDraftModel = modelDraftProvider?.models.find((model) => model.id === modelDraftSelection?.model);
  const modelDraftReasoningOptions = modelDraftModel?.reasoningEfforts ?? [];
  const modelDraftChanged = Boolean(
    modelDraftSelection
    && (
      modelDraftSelection.providerId !== resolvedModelSelection?.providerId
      || modelDraftSelection.model !== resolvedModelSelection?.model
      || modelDraftSelection.reasoningEffort !== selectedReasoningEffort
    ),
  );
  const hasPendingChat = messages.some((message) => message.status === "pending" || message.status === "streaming");
  const modelControlsLocked = modelSelectionSaving || sending || hasPendingChat || cancellingResponse;

  useEffect(() => {
    if (!permissionsOpen) return;

    const focusFrame = window.requestAnimationFrame(() => {
      const popover = permissionPopoverRef.current;
      const current = popover?.querySelector<HTMLButtonElement>("[role='menuitemradio'][aria-checked='true']")
        ?? popover?.querySelector<HTMLButtonElement>("[role='menuitemradio']");
      current?.focus();
    });
    const onPointerDown = (event: PointerEvent) => {
      if (
        permissionPopoverRef.current?.contains(event.target as Node)
        || permissionTriggerRef.current?.contains(event.target as Node)
      ) return;
      setPermissionsOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [permissionsOpen]);

  useEffect(() => {
    if (!modelsOpen) return;

    const focusCurrentStage = () => {
      const popover = modelPopoverRef.current;
      const target = popover?.querySelector<HTMLButtonElement>("[data-model-picker-current='true']")
        ?? popover?.querySelector<HTMLButtonElement>("[data-model-picker-primary='true']")
        ?? popover?.querySelector<HTMLButtonElement>("[role='option']:not([disabled]), [role='radio']:not([disabled])")
        ?? popover?.querySelector<HTMLButtonElement>("button:not([disabled])");
      target?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        modelSelectionSaving
        || modelPopoverRef.current?.contains(event.target as Node)
        || modelTriggerRef.current?.contains(event.target as Node)
      ) return;
      setModelsOpen(false);
      setModelProviderId(undefined);
      setModelPickerError(undefined);
    };

    const focusFrame = window.requestAnimationFrame(focusCurrentStage);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [modelProviderId, modelSelectionSaving, modelsOpen]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [activeThreadId, messages.length, activeRun?.status, sending]);

  useEffect(() => {
    const workActive = activeRun && !terminalRunStatuses.has(activeRun.status) && activeRun.status !== "awaiting_approval";
    if (!workActive && !sending && !hasPendingChat) return;
    const pollState = async () => {
      if (statePollInFlightRef.current) return;
      statePollInFlightRef.current = true;
      try {
        setClock(Date.now());
        await loadState(true);
      } finally {
        statePollInFlightRef.current = false;
      }
    };
    const timer = window.setInterval(() => {
      void pollState();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeRun, hasPendingChat, loadState, sending]);

  useEffect(() => {
    if (
      !workbenchRunId ||
      !workbenchRunStatus ||
      !inspectorOpen ||
      (inspectorView !== "run" && inspectorView !== "review")
    ) return;
    let disposed = false;
    let requestInFlight = false;
    const loadOrchestration = async () => {
      if (requestInFlight) return;
      requestInFlight = true;
      try {
        const response = await requestJson<{
          orchestration: OrchestrationView;
        }>(`/api/runs/${encodeURIComponent(workbenchRunId)}/orchestration`, {
          cache: "no-store",
        });
        if (!disposed && response.orchestration.run.runId === workbenchRunId) {
          setOrchestration(response.orchestration);
        }
      } catch {
        if (!disposed) setOrchestration(undefined);
      } finally {
        requestInFlight = false;
      }
    };
    void loadOrchestration();
    const orchestrationProjectionActive =
      orchestration?.run.runId === workbenchRunId &&
      !terminalRunStatuses.has(orchestration.run.state);
    const active =
      !terminalRunStatuses.has(workbenchRunStatus) || orchestrationProjectionActive;
    const timer = active
      ? window.setInterval(() => void loadOrchestration(), 1_000)
      : undefined;
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [
    inspectorOpen,
    inspectorView,
    orchestration?.run.runId,
    orchestration?.run.state,
    workbenchRunId,
    workbenchRunStatus,
  ]);

  useEffect(() => {
    if (
      !workbenchRunId ||
      !workbenchHasDeploymentProposal ||
      !inspectorOpen ||
      inspectorView !== "review"
    ) return;
    void loadDeploymentForgeHistory(workbenchRunId);
    void loadDeploymentHealthHistory(workbenchRunId);
  }, [
    inspectorOpen,
    inspectorView,
    loadDeploymentForgeHistory,
    loadDeploymentHealthHistory,
    workbenchHasDeploymentProposal,
    workbenchRunId,
  ]);

  useEffect(() => {
    if (
      deploymentHealthApproval &&
      deploymentHealthApproval.runId !== workbenchRunId
    ) {
      setDeploymentHealthApproval(undefined);
      setDeploymentHealthError(undefined);
    }
  }, [deploymentHealthApproval, workbenchRunId]);

  useEffect(() => {
    const compact = window.matchMedia("(max-width: 850px)");
    const applyCompactLayout = () => {
      if (!compact.matches) return;
      setSidebarOpen(false);
      setInspectorOpen(false);
    };
    queueMicrotask(applyCompactLayout);
    compact.addEventListener("change", applyCompactLayout);
    return () => compact.removeEventListener("change", applyCompactLayout);
  }, []);

  useEffect(() => {
    if (!searchOpen || !searchQuery.trim()) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      const parameters = new URLSearchParams({ q: searchQuery.trim(), status: searchStatus, limit: "30" });
      if (searchProjectId !== "all") parameters.set("projectId", searchProjectId);
      if (searchMode !== "all") parameters.set("mode", searchMode);
      void requestJson<{ results: SearchResultView[] }>(`/api/search?${parameters.toString()}`, {
        cache: "no-store",
        signal: controller.signal,
      })
        .then((result) => {
          setSearchResults(result.results);
          setSearchIndex(0);
        })
        .catch((searchError) => {
          if (!controller.signal.aborted) setError(cleanError(searchError));
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchMode, searchOpen, searchProjectId, searchQuery, searchStatus]);

  const enabledProviders = useMemo(
    () => state.providers.filter(providerReady).length,
    [state.providers],
  );
  const measuredInputTokens = state.usage?.inputTokens;
  const measuredOutputTokens = state.usage?.outputTokens;
  const measuredTotalTokens = state.usage?.totalTokens;
  const hasMeasuredUsage =
    (state.usage?.measuredRequests ?? 0) > 0 &&
    isUsageTokenCount(measuredInputTokens) &&
    isUsageTokenCount(measuredOutputTokens) &&
    isUsageTokenCount(measuredTotalTokens) &&
    measuredTotalTokens >= measuredInputTokens + measuredOutputTokens;
  const hasMeasuredCost =
    (state.usage?.costMeasuredRequests ?? 0) > 0 &&
    isNonNegativeFiniteNumber(state.usage?.estimatedCostUsd);

  const createThread = useCallback(async (targetMode = mode, temporary = false) => {
    if (!activeProjectId) throw new Error("먼저 프로젝트를 만들어 주세요.");
    const result = await requestJson<{ thread: ThreadView }>("/api/threads", {
      method: "POST",
      body: JSON.stringify({ projectId: activeProjectId, mode: targetMode, ...(temporary ? { temporary: true } : {}) }),
    });
    setMode(targetMode);
    setActiveThreadId(result.thread.id);
    if (temporary) {
      activeTemporaryThreadRef.current = result.thread.id;
    } else {
      activeTemporaryThreadRef.current = undefined;
    }
    // Insert the new session directly. Waiting for a full bootstrap refresh here
    // made the first message appear ignored while provider probes completed.
    setState((current) => ({
      ...current,
      threads: [
        ...current.threads.filter((thread) => thread.id !== result.thread.id),
        result.thread,
      ],
    }));
    return result.thread;
  }, [activeProjectId, mode]);

  const beginThread = useCallback((targetMode = mode, temporary = false) => {
    void createThread(targetMode, temporary).catch((threadError) => setError(cleanError(threadError)));
  }, [createThread, mode]);

  const beginDraft = useCallback((targetMode = mode) => {
    activeTemporaryThreadRef.current = undefined;
    setMode(targetMode);
    setActiveThreadId(undefined);
    setComposer("");
    setError(undefined);
  }, [mode]);

  async function sendMessage(event?: FormEvent, toolApproval?: "system.info") {
    event?.preventDefault();
    const content = composer.trim();
    if (!content || sending || hasPendingChat || cancellingResponse || modelSelectionSaving) return;
    const systemInfoRequested = mode === "chat" && requestsSystemInfo(content);
    if (!systemInfoRequested && (!selectedProvider || !selectedModel)) {
      setError("사용 가능한 모델을 선택하세요. 등록된 모델이 없다면 설정에서 모델 공급자를 먼저 연결하세요.");
      setPermissionsOpen(false);
      setModelsOpen(true);
      setModelProviderId(selectableProviders[0]?.id);
      return;
    }
    const permission = state.settings?.localTools?.systemInfo ?? "ask";
    if (systemInfoRequested && permission === "deny") {
      setError("PC 정보 조회는 채팅 권한 설정에서 차단되어 있습니다.");
      return;
    }
    if (systemInfoRequested && permission === "ask" && toolApproval !== "system.info") {
      setPendingSystemApproval(true);
      return;
    }
    const optimisticCreatedAt = new Date();
    setInspectedRunId(undefined);
    setSending(true);
    setSendingStartedAt(optimisticCreatedAt.toISOString());
    setClock(optimisticCreatedAt.getTime());
    setError(undefined);
    setModelSelectionNotice(undefined);
    setComposer("");
    const chatRequest = {
      controller: new AbortController(),
      responseId: crypto.randomUUID(),
      threadId: undefined as string | undefined,
      cancelRequested: false,
    };
    if (mode === "chat") chatRequestRef.current = chatRequest;

    try {
      const thread = activeThread && activeThread.mode === mode ? activeThread : await createThread(mode);
      if (mode === "chat") {
        chatRequest.threadId = thread.id;
        if (chatRequest.cancelRequested) return;
      }
      const optimistic: MessageView = {
        id: `optimistic-${optimisticCreatedAt.getTime()}`,
        threadId: thread.id,
        role: "user",
        content,
        createdAt: optimisticCreatedAt.toISOString(),
      };
      setState((current) => ({ ...current, messages: [...current.messages, optimistic] }));
      await requestJson(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        ...(mode === "chat" ? { signal: chatRequest.controller.signal } : {}),
        body: JSON.stringify({
          content,
          ...(mode === "chat" ? { responseId: chatRequest.responseId } : {}),
          ...(toolApproval ? { toolApproval } : {}),
          ...(!systemInfoRequested && selectedProvider && selectedModel ? {
            preferredProvider: selectedProvider.id,
            preferredModel: selectedModel.id,
            reasoningEffort: selectedReasoningEffort,
          } : {}),
        }),
      });
      setActiveThreadId(thread.id);
      await loadState(true);
    } catch (sendError) {
      if (!chatRequest.cancelRequested && !chatRequest.controller.signal.aborted) {
        setError(cleanError(sendError));
      }
      await loadState(true);
    } finally {
      if (mode !== "chat" || chatRequestRef.current === chatRequest) {
        if (mode === "chat") chatRequestRef.current = undefined;
        setSending(false);
        setSendingStartedAt(undefined);
      }
    }
  }

  async function cancelChatResponse() {
    if (cancellingResponse || mode !== "chat") return;
    const request = chatRequestRef.current;
    if (request) request.cancelRequested = true;
    const threadId = request?.threadId ?? (hasPendingChat ? activeThreadId : undefined);
    setCancellingResponse(true);
    setError(undefined);
    try {
      if (threadId) {
        await requestJson<{ cancellationRequested: boolean }>(`/api/threads/${threadId}/cancel-response`, {
          method: "POST",
          body: JSON.stringify(
            request ? { responseId: request.responseId } : {},
          ),
        });
      }
      request?.controller.abort();
      await loadState(true);
      window.setTimeout(() => void loadState(true), 500);
      queueMicrotask(() => composerRef.current?.focus());
    } catch (cancelError) {
      if (request) request.cancelRequested = false;
      setError(cleanError(cancelError));
    } finally {
      setCancellingResponse(false);
    }
  }

  async function setSystemInfoPermission(permission: "ask" | "auto" | "full" | "deny") {
    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ localTools: { systemInfo: permission } }),
      });
      setState((current) => ({ ...current, settings: result.settings }));
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  function openModelPicker() {
    const initialProvider = selectedProvider ?? selectableProviders[0];
    const initialModel = selectedModel ?? initialProvider?.models[0];
    setModelDraftSelection(initialProvider && initialModel ? {
      providerId: initialProvider.id,
      model: initialModel.id,
      reasoningEffort: selectedProvider && selectedModel
        ? selectedReasoningEffort
        : initialModel.reasoningEfforts.includes("medium") ? "medium" : "auto",
    } : undefined);
    setModelProviderId(undefined);
    setModelPickerError(undefined);
    setPermissionsOpen(false);
    setModelsOpen(true);
  }

  function closeModelPicker(restoreFocus = true) {
    if (modelSelectionSaving) return;
    setModelsOpen(false);
    setModelProviderId(undefined);
    setModelDraftSelection(undefined);
    setModelPickerError(undefined);
    if (restoreFocus) queueMicrotask(() => modelTriggerRef.current?.focus());
  }

  function chooseModelDraft(providerId: string, modelId: string) {
    const provider = selectableProviders.find((item) => item.id === providerId);
    const model = provider?.models.find((item) => item.id === modelId);
    if (!provider || !model) {
      setModelPickerError("이 모델은 현재 대화와 프로젝트 정책에서 사용할 수 없습니다.");
      return;
    }
    const previous = modelDraftSelection?.reasoningEffort ?? selectedReasoningEffort;
    const nextReasoning = previous === "auto" || model.reasoningEfforts.includes(previous)
      ? previous
      : model.reasoningEfforts.includes("medium") ? "medium" : "auto";
    setModelDraftSelection({
      providerId,
      model: modelId,
      reasoningEffort: nextReasoning,
    });
    setModelPickerError(undefined);
  }

  async function handleModelSelection(providerId: string, modelId: string, reasoningEffort?: ReasoningEffort) {
    if (modelSelectionSaving) return;
    const provider = selectableProviders.find((item) => item.id === providerId);
    const model = provider?.models.find((item) => item.id === modelId);
    if (!provider || !model) {
      setError("선택한 모델은 현재 사용 가능한 Registry catalog에 없습니다.");
      return;
    }
    const supported = model.reasoningEfforts;
    const previous = resolvedModelSelection?.reasoningEffort;
    const requestedReasoning = reasoningEffort ?? (
      previous && previous !== "auto" && supported.includes(previous)
        ? previous
        : supported.includes("medium") ? "medium" : "auto"
    );
    const nextReasoning = requestedReasoning === "auto" || supported.includes(requestedReasoning)
      ? requestedReasoning
      : supported.includes("medium") ? "medium" : "auto";
    const nextSelection: ModelSelectionDraft = {
      providerId,
      model: modelId,
      reasoningEffort: nextReasoning,
    };
    const previousSettings = state.settings;
    const previousDefaultModelSelection = state.defaultModelSelection;
    const selectionLabel = `${provider.label} · ${model.label}${supported.length ? ` · ${reasoningEffortLabels[nextReasoning]}` : ""}`;

    setPendingModelSelection(nextSelection);
    setModelSelectionMutationSequence((current) => current + 1);
    setModelSelectionSaving(true);
    setModelSelectionNotice(`${selectionLabel} 저장 중…`);
    setModelPickerError(undefined);
    setError(undefined);
    setState((current) => ({
      ...current,
      settings: current.settings
        ? { ...current.settings, modelSelection: nextSelection }
        : current.settings,
      defaultModelSelection: {
        ...nextSelection,
        source: "settings",
      },
    }));

    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ modelSelection: nextSelection }),
      });
      setState((current) => ({
        ...current,
        settings: result.settings,
        defaultModelSelection: {
          ...nextSelection,
          source: "settings",
        },
      }));
      setPendingModelSelection(undefined);
      setModelSelectionMutationSequence((current) => current + 1);
      setModelSelectionNotice(`${selectionLabel} 선택 완료 · 다음 메시지부터 적용됩니다.`);
      setModelsOpen(false);
      setModelProviderId(undefined);
      setModelDraftSelection(undefined);
      queueMicrotask(() => modelTriggerRef.current?.focus());
    } catch (settingsError) {
      const detail = cleanError(settingsError);
      setPendingModelSelection(undefined);
      setModelSelectionMutationSequence((current) => current + 1);
      setModelSelectionNotice(undefined);
      setModelPickerError(detail);
      setError(detail);
      setState((current) => ({
        ...current,
        settings: previousSettings ?? current.settings,
        defaultModelSelection: previousDefaultModelSelection,
      }));
    } finally {
      setModelSelectionSaving(false);
    }
  }

  async function restoreAgentDefaultModel() {
    if (modelSelectionSaving) return;
    setPendingModelSelection(undefined);
    setModelSelectionMutationSequence((current) => current + 1);
    setModelSelectionSaving(true);
    setModelSelectionNotice("Main Agent 기본 모델을 확인하는 중…");
    setModelPickerError(undefined);
    try {
      await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ modelSelection: {} }),
      });
      await loadState(true);
      setModelSelectionNotice("Main Agent 기본 모델 선택 완료 · 다음 메시지부터 적용됩니다.");
      setModelsOpen(false);
      setModelProviderId(undefined);
      setModelDraftSelection(undefined);
      queueMicrotask(() => modelTriggerRef.current?.focus());
    } catch (settingsError) {
      const detail = cleanError(settingsError);
      setModelSelectionMutationSequence((current) => current + 1);
      setModelSelectionNotice(undefined);
      setModelPickerError(detail);
      setError(detail);
      await loadState(true);
    } finally {
      setModelSelectionSaving(false);
    }
  }

  async function selectProject(projectId: string) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    setProjectMenuId(undefined);
    setThreadMenuId(undefined);
    setProjectPickerOpen(false);
    activeTemporaryThreadRef.current = undefined;
    setInspectedRunId(undefined);
    setActiveProjectId(projectId);
    const latestThread = state.threads
      .filter((thread) => thread.projectId === projectId && thread.status === "active" && !thread.temporary)
      .sort(byPinnedAndUpdated)[0];
    setActiveThreadId(latestThread?.id);
    if (latestThread) setMode(latestThread.mode);
    try {
      const result = await requestJson<{ settings: SettingsView }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ ui: { lastActiveProjectId: projectId } }),
      });
      setState((current) => ({ ...current, settings: result.settings }));
    } catch (settingsError) {
      setError(cleanError(settingsError));
    }
  }

  async function updateProject(projectId: string, body: Record<string, unknown>) {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("변경할 프로젝트의 최신 상태를 찾지 못했습니다.");
    const result = await lifecycleMutation<{ project: ProjectView }>({
      method: "PATCH",
      url: `/api/projects/${encodeURIComponent(projectId)}`,
      expectedUpdatedAt: project.updatedAt,
      body,
    });
    setState((current) => ({
      ...current,
      projects: current.projects.map((project) => project.id === result.project.id ? { ...project, ...result.project } : project),
    }));
    return result.project;
  }

  async function updateThread(threadId: string, body: Record<string, unknown>) {
    const thread = state.threads.find((item) => item.id === threadId);
    if (!thread) throw new Error("변경할 대화의 최신 상태를 찾지 못했습니다.");
    const result = await lifecycleMutation<{ thread: ThreadView }>({
      method: "PATCH",
      url: `/api/threads/${encodeURIComponent(threadId)}`,
      expectedUpdatedAt: thread.updatedAt,
      body,
    });
    setState((current) => ({
      ...current,
      threads: current.threads.map((thread) => thread.id === result.thread.id ? result.thread : thread),
    }));
    return result.thread;
  }

  async function quickUpdateThread(threadId: string, body: Record<string, unknown>) {
    try {
      const updated = await updateThread(threadId, body);
      if (body.archived === false) {
        setSidebarView("projects");
        setExpandedProjects((current) => ({ ...current, [updated.projectId]: true }));
        selectThread(updated);
      }
    } catch (threadError) {
      await handleLifecycleMutationError(threadError);
    }
  }

  async function quickUpdateProject(projectId: string, body: Record<string, unknown>) {
    try {
      await updateProject(projectId, body);
    } catch (projectError) {
      await handleLifecycleMutationError(projectError);
    }
  }

  async function lifecycleMutation<T>({
    method,
    url,
    expectedUpdatedAt,
    body = {},
  }: {
    method: "PATCH" | "DELETE" | "POST";
    url: string;
    expectedUpdatedAt: string;
    body?: Record<string, unknown>;
  }) {
    return requestLifecycleMutation<T>(lifecycleOperationsRef.current, {
      method,
      url,
      expectedUpdatedAt,
      body,
    });
  }

  async function handleLifecycleMutationError(mutationError: unknown) {
    setError(await lifecycleMutationErrorMessage(mutationError));
  }

  async function handleLifecycleDialogMutationError(mutationError: unknown) {
    setLifecycleDialogError(await lifecycleMutationErrorMessage(mutationError));
  }

  async function lifecycleMutationErrorMessage(mutationError: unknown) {
    if (isLifecycleConflict(mutationError)) {
      await loadState(true);
      return lifecycleConflictGuidance(mutationError);
    }
    return cleanError(mutationError);
  }

  async function downloadExport(scope: "project" | "thread", id: string, format: "json" | "markdown") {
    try {
      const parameters = new URLSearchParams({ scope, id, format });
      const response = await fetch(`/api/data/export?${parameters.toString()}`, { cache: "no-store" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error ?? `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = `ari-${scope}-export.${format === "markdown" ? "md" : "json"}`;
      anchor.click();
      URL.revokeObjectURL(href);
    } catch (exportError) {
      setError(cleanError(exportError));
    }
  }

  async function renameProject(event: FormEvent) {
    event.preventDefault();
    if (!renamingProject || !renameValue.trim()) return;
    setLifecycleDialogError(undefined);
    try {
      await updateProject(renamingProject.id, { name: renameValue.trim() });
      setRenamingProject(undefined);
    } catch (projectError) {
      await handleLifecycleDialogMutationError(projectError);
    }
  }

  async function saveProjectSettings(event: FormEvent) {
    event.preventDefault();
    if (!editingProject || !renameValue.trim()) return;
    setLifecycleDialogError(undefined);
    try {
      await updateProject(editingProject.id, {
        name: renameValue.trim(),
        description: projectDescription.trim(),
        instructions: projectInstructions.trim(),
        sensitivity: projectSensitivity,
      });
      setEditingProject(undefined);
    } catch (projectError) {
      await handleLifecycleDialogMutationError(projectError);
    }
  }

  function openProjectSettings(project: ProjectView) {
    setRenameValue(project.name);
    setProjectDescription(project.description ?? "");
    setProjectInstructions(project.instructions ?? "");
    setProjectSensitivity(project.sensitivity ?? "internal");
    setLifecycleDialogError(undefined);
    setEditingProject(project);
    setProjectMenuId(undefined);
  }

  function applyProjectUpdatedAt(projectId: string, updatedAt: string) {
    setState((current) => ({
      ...current,
      projects: current.projects.map((project) =>
        project.id === projectId ? { ...project, updatedAt } : project),
    }));
    setEditingProject((current) => current?.id === projectId
      ? { ...current, updatedAt }
      : current);
  }

  async function deleteProject() {
    if (!deletingProject) return;
    const project = state.projects.find((item) => item.id === deletingProject.id);
    if (!project) {
      setLifecycleDialogError("삭제할 프로젝트의 최신 상태를 찾지 못했습니다.");
      return;
    }
    setLifecycleDialogError(undefined);
    try {
      await lifecycleMutation({
        method: "DELETE",
        url: `/api/projects/${encodeURIComponent(deletingProject.id)}`,
        expectedUpdatedAt: project.updatedAt,
      });
      setDeletingProject(undefined);
      await loadState(true);
    } catch (projectError) {
      await handleLifecycleDialogMutationError(projectError);
    }
  }

  async function renameThreadSubmit(event: FormEvent) {
    event.preventDefault();
    if (!renamingThread || !threadRenameValue.trim()) return;
    setLifecycleDialogError(undefined);
    try {
      await updateThread(renamingThread.id, { title: threadRenameValue.trim() });
      setRenamingThread(undefined);
    } catch (threadError) {
      await handleLifecycleDialogMutationError(threadError);
    }
  }

  async function moveThreadSubmit(event: FormEvent) {
    event.preventDefault();
    if (!movingThread || !movingThreadProjectId) return;
    setLifecycleDialogError(undefined);
    try {
      const thread = await updateThread(movingThread.id, { projectId: movingThreadProjectId });
      setMovingThread(undefined);
      setActiveProjectId(thread.projectId);
      await loadState(true);
    } catch (threadError) {
      await handleLifecycleDialogMutationError(threadError);
    }
  }

  async function deleteThread() {
    if (!deletingThread) return;
    const thread = state.threads.find((item) => item.id === deletingThread.id);
    if (!thread) {
      setLifecycleDialogError("삭제할 대화의 최신 상태를 찾지 못했습니다.");
      return;
    }
    setLifecycleDialogError(undefined);
    try {
      await lifecycleMutation({
        method: "DELETE",
        url: `/api/threads/${encodeURIComponent(deletingThread.id)}`,
        expectedUpdatedAt: thread.updatedAt,
      });
      if (deletingThread.id === activeThreadId) setActiveThreadId(undefined);
      setDeletingThread(undefined);
      await loadState(true);
    } catch (threadError) {
      await handleLifecycleDialogMutationError(threadError);
    }
  }

  async function closeTemporaryThread() {
    if (!activeThread?.temporary) return;
    try {
      await lifecycleMutation({
        method: "DELETE",
        url: `/api/threads/${encodeURIComponent(activeThread.id)}`,
        expectedUpdatedAt: activeThread.updatedAt,
      });
      activeTemporaryThreadRef.current = undefined;
      setActiveThreadId(undefined);
      await loadState(true);
    } catch (threadError) {
      await handleLifecycleMutationError(threadError);
    }
  }

  function selectThread(thread: ThreadView, runId?: string) {
    setPermissionsOpen(false);
    setModelsOpen(false);
    setThreadMenuId(undefined);
    activeTemporaryThreadRef.current = thread.temporary ? thread.id : undefined;
    void selectProject(thread.projectId);
    setActiveThreadId(thread.id);
    setInspectedRunId(runId);
    setMode(thread.mode);
  }

  async function approveRun() {
    if (!activeRun) return;
    setSending(true);
    try {
      await requestJson(`/api/runs/${activeRun.id}/approve`, {
        method: "POST",
        body: JSON.stringify({ approved: true }),
      });
      await loadState(true);
    } catch (approveError) {
      setError(cleanError(approveError));
    } finally {
      setSending(false);
    }
  }

  async function respondToClarification(answer: string) {
    if (!activeRun?.clarification) return;
    setSending(true);
    setError(undefined);
    try {
      await requestJson(`/api/runs/${activeRun.id}/clarification`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          gateId: activeRun.clarification.gateId,
          requestHash: activeRun.clarification.requestHash,
          expectedVersion: activeRun.clarification.version,
          answer,
          confirmation: "respond-to-work-clarification",
        }),
      });
      await loadState(true);
    } catch (clarificationError) {
      setError(cleanError(clarificationError));
      await loadState(true);
    } finally {
      setSending(false);
    }
  }

  async function cancelRun() {
    if (!activeRun) return;
    try {
      await requestJson(`/api/runs/${activeRun.id}/cancel`, { method: "POST", body: "{}" });
      await loadState(true);
    } catch (cancelError) {
      setError(cleanError(cancelError));
    }
  }

  function openForgeDraft(run: RunView) {
    const connection = activeForgeConnections[0];
    const workspace = activeForgeWorkspaces[0];
    if (!connection) {
      setSettingsOpen(true);
      setError(
        "Settings의 공급자 및 Agent → Git 저장소에서 GitHub 또는 GitLab을 먼저 연결하세요.",
      );
      return;
    }
    setForgeDraft({
      run,
      deploymentProposal: run.deploymentProposal,
      connectionId: connection.id,
      repositoryExternalId: "",
      sourceBranch: "",
      targetBranch: "main",
      title: run.objective.slice(0, 180),
      description:
        "Ari Work에서 검증한 결과를 검토하기 위한 Draft 변경 요청입니다.",
      pushLocalBranch: false,
      workspaceId: workspace?.id ?? "",
      repositoryRelativePath: "",
      sourceSha: "",
      expectedRemoteSha: "",
    });
  }

  async function prepareDeploymentHealth(
    phase: "pre-deploy" | "post-deploy",
  ) {
    if (!workbenchRun || deploymentHealthBusy) return;
    setDeploymentHealthBusy(true);
    setDeploymentHealthError(undefined);
    try {
      const approval = await requestJson<DeploymentHealthApproval>(
        `/api/runs/${encodeURIComponent(workbenchRun.id)}/deployment-health/prepare`,
        {
          method: "POST",
          body: JSON.stringify({ phase }),
        },
      );
      if (approval.runId !== workbenchRun.id || approval.phase !== phase) {
        throw new Error("Health approval Run binding mismatch.");
      }
      setDeploymentHealthApproval(approval);
      await loadDeploymentHealthHistory(workbenchRun.id);
    } catch (healthError) {
      setDeploymentHealthApproval(undefined);
      setDeploymentHealthError(cleanError(healthError));
    } finally {
      setDeploymentHealthBusy(false);
    }
  }

  async function executeDeploymentHealth() {
    const approval = deploymentHealthApproval;
    if (!approval || deploymentHealthBusy) return;
    setDeploymentHealthBusy(true);
    setDeploymentHealthError(undefined);
    try {
      await requestJson(
        `/api/runs/${encodeURIComponent(approval.runId)}/deployment-health/execute`,
        {
          method: "POST",
          body: JSON.stringify({
            phase: approval.phase,
            invocationId: approval.invocation.invocationId,
            expectedVersion: approval.invocation.version,
            approvedPayloadHash: approval.approval.payloadHash,
            confirmation: approval.approval.confirmation,
          }),
        },
      );
      setDeploymentHealthApproval(undefined);
      await loadDeploymentHealthHistory(approval.runId);
    } catch (healthError) {
      setDeploymentHealthError(cleanError(healthError));
      await loadDeploymentHealthHistory(approval.runId);
    } finally {
      setDeploymentHealthBusy(false);
    }
  }

  function updateForgeDraft(
    patch: Partial<ForgeDraftChangeRequest>,
  ) {
    const invalidatesPush = [
      "connectionId",
      "repositoryExternalId",
      "sourceBranch",
      "pushLocalBranch",
      "workspaceId",
      "repositoryRelativePath",
      "sourceSha",
      "expectedRemoteSha",
    ].some((key) => Object.hasOwn(patch, key));
    setForgeDraft((current) =>
      current
        ? {
            ...current,
            ...patch,
            preview: undefined,
            result: undefined,
            ...(invalidatesPush
              ? { pushResult: undefined }
              : {}),
            error: undefined,
          }
        : current,
    );
  }

  async function prepareForgeDraft(event: FormEvent) {
    event.preventDefault();
    if (!forgeDraft) return;
    if (forgeDraft.deploymentProposal?.state === "blocked") {
      setForgeDraft((current) => current
        ? {
            ...current,
            error: "Deployment Readiness 조건을 먼저 충족하세요. 이 제안은 Forge 실행 승인이 아닙니다.",
          }
        : current);
      return;
    }
    setForgeBusy(true);
    try {
      const preparingPush =
        forgeDraft.pushLocalBranch &&
        !forgeDraft.pushResult;
      const action = preparingPush
        ? {
            kind: "push" as const,
            repositoryExternalId:
              forgeDraft.repositoryExternalId.trim(),
            branch: forgeDraft.sourceBranch.trim(),
            sourceSha: forgeDraft.sourceSha
              .trim()
              .toLocaleLowerCase(),
            ...(forgeDraft.expectedRemoteSha.trim()
              ? {
                  expectedRemoteSha:
                    forgeDraft.expectedRemoteSha
                      .trim()
                      .toLocaleLowerCase(),
                }
              : {}),
            protectedBranch: false,
          }
        : {
            kind: "draft-change-request" as const,
            repositoryExternalId:
              forgeDraft.repositoryExternalId.trim(),
            sourceBranch: forgeDraft.sourceBranch.trim(),
            targetBranch: forgeDraft.targetBranch.trim(),
            title: forgeDraft.title.trim(),
            description: forgeDraft.description.trim(),
            targetProtected: true,
          };
      const preview = await requestJson<
        NonNullable<ForgeDraftChangeRequest["preview"]>
      >(
        `/api/runs/${encodeURIComponent(
          forgeDraft.run.id,
        )}/forge-actions/prepare`,
        {
          method: "POST",
          body: JSON.stringify({
            connectionId: forgeDraft.connectionId,
            action,
          }),
        },
      );
      setForgeDraft((current) =>
        current
          ? {
              ...current,
              preview,
              result: undefined,
              error: undefined,
            }
          : current,
      );
    } catch (forgeError) {
      setForgeDraft((current) =>
        current
          ? {
              ...current,
              preview: undefined,
              error: cleanError(forgeError),
            }
          : current,
      );
    } finally {
      setForgeBusy(false);
    }
  }

  async function executeForgeDraft() {
    if (!forgeDraft?.preview?.executable) return;
    const push = forgeDraft.preview.action.kind === "push";
    const workspace = push
      ? activeForgeWorkspaces.find(
          (item) => item.id === forgeDraft.workspaceId,
        )
      : undefined;
    if (push && !workspace) {
      setForgeDraft((current) =>
        current
          ? {
              ...current,
              error:
                "현재 프로젝트의 사용 가능한 workspace를 다시 선택하세요.",
            }
          : current,
      );
      return;
    }
    const actionId = `forge-action:${crypto.randomUUID()}`;
    setForgeBusy(true);
    try {
      const response = await requestJson<{
        action: {
          state: string;
          externalObjectId?: string;
        };
      }>(
        `/api/runs/${encodeURIComponent(
          forgeDraft.run.id,
        )}/forge-actions/execute`,
        {
          method: "POST",
          body: JSON.stringify({
            actionId,
            connectionId: forgeDraft.preview.connection.id,
            connectionRevision:
              forgeDraft.preview.connection.revision,
            action: forgeDraft.preview.action,
            approvedPayloadHash:
              forgeDraft.preview.payloadHash,
            approvedEvidenceCommitment:
              forgeDraft.preview.evidenceCommitment,
            confirmation: "approve-exact-r2",
            idempotencyKey: `${forgeDraft.run.id}:forge:${forgeDraft.preview.action.kind}:${actionId}`,
            ...(push && workspace
              ? {
                  workspaceId: workspace.id,
                  workspaceRevision: workspace.revision,
                  repositoryRelativePath:
                    forgeDraft.repositoryRelativePath.trim(),
                }
              : {}),
          }),
        },
      );
      setForgeDraft((current) =>
        current
          ? {
              ...current,
              ...(push
                ? {
                    pushResult: response.action,
                    preview: undefined,
                  }
                : { result: response.action }),
              error: undefined,
            }
          : current,
      );
      await loadDeploymentForgeHistory(forgeDraft.run.id);
    } catch (forgeError) {
      setForgeDraft((current) =>
        current
          ? { ...current, error: cleanError(forgeError) }
          : current,
      );
    } finally {
      setForgeBusy(false);
    }
  }

  async function submitPlanFeedback(event: FormEvent) {
    event.preventDefault();
    if (!activeRun || !workFeedbackMode || !workFeedback.trim()) return;
    setSending(true);
    try {
      await requestJson(`/api/runs/${activeRun.id}/plan-feedback`, {
        method: "POST",
        body: JSON.stringify({ action: workFeedbackMode, feedback: workFeedback.trim() }),
      });
      setWorkFeedbackMode(undefined);
      setWorkFeedback("");
      await loadState(true);
    } catch (feedbackError) {
      setError(cleanError(feedbackError));
    } finally {
      setSending(false);
    }
  }

  async function diagnoseProviders() {
    if (diagnosingProviders) return;
    setDiagnosingProviders(true);
    setError(undefined);
    try {
      const result = await requestJson<{ providers: ProviderView[] }>(
        "/api/providers/diagnostics",
        { method: "POST", body: "{}" },
      );
      setState((current) => ({ ...current, providers: result.providers }));
    } catch (diagnosticError) {
      setError(cleanError(diagnosticError));
    } finally {
      setDiagnosingProviders(false);
    }
  }

  async function createProject(event: FormEvent) {
    event.preventDefault();
    if (!projectName.trim()) return;
    try {
      const result = await requestJson<{ project: ProjectView }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName.trim(), workspace: "managed" }),
      });
      await selectProject(result.project.id);
      setProjectName("");
      setProjectDialog(false);
      await loadState(true);
    } catch (projectError) {
      setError(cleanError(projectError));
    }
  }

  function openThreadRename(thread: ThreadView) {
    setThreadRenameValue(thread.title);
    setLifecycleDialogError(undefined);
    setRenamingThread(thread);
    setThreadMenuId(undefined);
  }

  function openThreadMove(thread: ThreadView) {
    setMovingThreadProjectId(thread.projectId);
    setLifecycleDialogError(undefined);
    setMovingThread(thread);
    setThreadMenuId(undefined);
  }

  function openSidebar() {
    if (window.matchMedia("(max-width: 850px)").matches) setInspectorOpen(false);
    setSidebarOpen(true);
  }

  function closeSettings() {
    if (settingsDirty && !window.confirm("저장하지 않은 설정 변경사항을 버리고 설정을 닫을까요?")) return;
    setSettingsDirty(false);
    setSettingsOpen(false);
    // Registry mutations are committed independently from the general settings form.
    // Refresh again on close so the composer never keeps an obsolete model catalog.
    void loadState(true);
  }

  function toggleInspector() {
    setInspectorView("run");
    setInspectorOpen((open) => {
      const next = !open;
      if (next && window.matchMedia("(max-width: 850px)").matches) setSidebarOpen(false);
      return next;
    });
  }

  function openFiles() {
    setInspectorView("files");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) setSidebarOpen(false);
  }

  function openWorktreeArtifact(
    attemptId: string,
    artifactPath: string,
  ) {
    if (!activeProjectId) return;
    const relativePath =
      `worktrees/attempts/${attemptId}/${artifactPath}`;
    sessionStorage.setItem(
      `ari:workspace-tabs:${activeProjectId}`,
      JSON.stringify({
        paths: [relativePath],
        activePath: relativePath,
      }),
    );
    setWorkspaceRevision((revision) => revision + 1);
    openFiles();
  }

  function openTerminal() {
    setInspectorView("terminal");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) {
      setSidebarOpen(false);
    }
  }

  function openRunInspector() {
    if (!inspectedRunId && activeRun) setInspectedRunId(activeRun.id);
    setInspectorView("run");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) setSidebarOpen(false);
  }

  function openInbox() {
    setInspectorView("inbox");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) {
      setSidebarOpen(false);
    }
  }

  function openReview() {
    if (!inspectedRunId && activeRun) setInspectedRunId(activeRun.id);
    setInspectorView("review");
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) {
      setSidebarOpen(false);
    }
  }

  function openWorkbenchSurface(surface: WorkbenchSurfaceKind) {
    setInspectorView(surface);
    setInspectorOpen(true);
    if (window.matchMedia("(max-width: 850px)").matches) {
      setSidebarOpen(false);
    }
  }

  function openInboxItem(item: AgentInboxItem) {
    const thread = state.threads.find(
      (candidate) => candidate.id === item.threadId,
    );
    if (!thread) {
      setError("선택한 Inbox 항목의 대화를 찾을 수 없습니다.");
      return;
    }
    const run = findExactInboxRun(state.runs, item);
    if (!run) {
      setError("선택한 Inbox 항목의 정확한 Run을 찾을 수 없습니다. 새로고침 후 다시 시도하세요.");
      void loadState(true);
      return;
    }
    selectThread(thread, run.id);
    setInspectorView(
      item.kind === "review" || item.kind === "completed"
        ? "review"
        : "run",
    );
    setInspectorOpen(true);
    window.requestAnimationFrame(() => inspectorRef.current?.focus());
    if (item.notificationId && item.notificationState === "unread") {
      void transitionInboxNotification(item, "read");
    }
  }

  async function transitionInboxNotification(
    item: AgentInboxItem,
    action: "read" | "archive",
  ) {
    if (!item.notificationId || !item.notificationVersion) return;
    setNotificationMutationId(item.notificationId);
    try {
      const result = await requestJson<{
        notification: PublicAssistantNotification;
      }>(
        `/api/assistant/notifications/${encodeURIComponent(item.notificationId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            action,
            operationId: crypto.randomUUID(),
            requestedAt: new Date().toISOString(),
            expectedVersion: item.notificationVersion,
          }),
        },
      );
      setNotificationLedger((current) => current.map((notification) =>
        notification.notificationId === result.notification.notificationId
          ? result.notification
          : notification
      ));
      setNotificationLedgerError(undefined);
    } catch (transitionError) {
      setNotificationLedgerError(cleanError(transitionError));
      void loadNotificationLedger(item.notificationState ?? inboxFilter);
    } finally {
      setNotificationMutationId(undefined);
    }
  }

  function openBrowserNotification(notification: PublicAssistantNotification) {
    setNotificationLedger((current) => {
      const next = current.filter(
        (item) => item.notificationId !== notification.notificationId,
      );
      return [notification, ...next];
    });
    const item = buildNotificationInboxItems(
      [notification],
      state.runs,
      state.threads,
      state.projects,
    )[0];
    if (item) openInboxItem(item);
  }

  async function approveInboxItem(item: AgentInboxItem) {
    setSending(true);
    try {
      await requestJson(`/api/runs/${encodeURIComponent(item.runId)}/approve`, {
        method: "POST",
        body: JSON.stringify({ approved: true }),
      });
      const thread = state.threads.find(
        (candidate) => candidate.id === item.threadId,
      );
      if (thread) selectThread(thread, item.runId);
      setInspectorView("run");
      setInspectorOpen(true);
      await loadState(true);
    } catch (approvalError) {
      setError(cleanError(approvalError));
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key.toLocaleLowerCase() === "n") {
        event.preventDefault();
        beginDraft(mode);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [beginDraft, mode]);

  const starterCards = [
    { icon: <FileText size={18} />, title: "내용을 요약해줘", copy: "아래에 붙여 넣을 내용을 핵심 쟁점과 다음 행동 중심으로 정리해줘." },
    { icon: <Waypoints size={18} />, title: "업무를 계획해줘", copy: "목표를 달성하기 위한 실행 계획을 만들고 필요한 하위 업무를 나눠줘." },
    { icon: <Gauge size={18} />, title: "선택지를 비교해줘", copy: "선택지들을 비용, 효과, 위험 기준으로 비교하고 추천해줘." },
  ];
  const displayedSearchResults = searchQuery.trim()
    ? searchResults
    : state.threads
      .filter((thread) => !thread.temporary && (searchStatus === "all" || thread.status === searchStatus) && (searchProjectId === "all" || thread.projectId === searchProjectId) && (searchMode === "all" || thread.mode === searchMode))
      .sort(byPinnedAndUpdated)
      .slice(0, 8)
      .map((thread) => ({ thread, matched: "title" as const, snippet: "최근 대화" }));

  return (
    <main className={`app-shell workbench-inspector ${sidebarOpen ? "" : "sidebar-collapsed"} ${inspectorOpen ? "" : "inspector-collapsed"} ${inspectorView === "files" ? "files-inspector" : ""} ${inspectorView === "terminal" ? "terminal-inspector" : ""}`}>
      <PageOpenBrowserNotificationConsumer
        onDelivered={() => void loadNotificationLedger("unread")}
        onOpen={openBrowserNotification}
      />
      <aside className="sidebar" aria-hidden={!sidebarOpen} inert={sidebarOpen ? undefined : true}>
        <div className="brand-row">
          <AriMark />
          <div className="brand-copy">
            <strong>Ari</strong>
            <span>Personal agent</span>
          </div>
          <button className="icon-button sidebar-hide" onClick={() => setSidebarOpen(false)} aria-label="사이드바 닫기">
            <PanelRightClose size={18} />
          </button>
        </div>

        <button className="new-task" disabled={loading || !activeProjectId} onClick={() => beginDraft(mode)}>
          <Plus size={17} />
          <span>새 작업</span>
          <kbd>Ctrl N</kbd>
        </button>

        <nav className="primary-nav">
          <button className="nav-row" onClick={() => setSearchOpen(true)}><Search size={17} /><span>검색</span></button>
          <button className="nav-row" type="button" disabled={loading || !activeProjectId} onClick={() => beginThread("chat", true)}><ShieldCheck size={17} /><span>Temporary Chat</span></button>
          <button
            className={`nav-row ${inspectorOpen && inspectorView === "inbox" ? "active" : ""}`}
            type="button"
            onClick={openInbox}
          >
            <Activity size={17} />
            <span>Inbox</span>
            {inboxAttentionCount > 0 && (
              <b className="nav-count">
                {inboxAttentionCount}
              </b>
            )}
          </button>
          <button
            className={`nav-row ${inspectorOpen && inspectorView === "schedules" ? "active" : ""}`}
            type="button"
            onClick={() => openWorkbenchSurface("schedules")}
          >
            <CalendarClock size={17} />
            <span>예약 업무</span>
          </button>
          <button
            className={`nav-row ${inspectorOpen && inspectorView === "agents" ? "active" : ""}`}
            type="button"
            onClick={() => openWorkbenchSurface("agents")}
          >
            <Bot size={17} />
            <span>Agents</span>
          </button>
          <button
            className={`nav-row ${inspectorOpen && inspectorView === "repositories" ? "active" : ""}`}
            type="button"
            onClick={() => openWorkbenchSurface("repositories")}
          >
            <GitPullRequest size={17} />
            <span>Repositories</span>
          </button>
          <button
            className={`nav-row ${inspectorOpen && inspectorView === "usage" ? "active" : ""}`}
            type="button"
            onClick={() => openWorkbenchSurface("usage")}
          >
            <Gauge size={17} />
            <span>Usage</span>
          </button>
          <button className={`nav-row ${sidebarView === "archive" ? "active" : ""}`} type="button" onClick={() => setSidebarView((view) => view === "archive" ? "projects" : "archive")}><Archive size={17} /><span>{sidebarView === "archive" ? "프로젝트로 돌아가기" : "보관함"}</span></button>
        </nav>

        <div className="sidebar-section projects-section">
          <div className="section-heading">
            <span>{sidebarView === "archive" ? "보관함" : "프로젝트"}</span>
            <button className="mini-button" onClick={() => setProjectDialog(true)} aria-label="프로젝트 추가"><Plus size={15} /></button>
          </div>
          <div className="project-list">
            {visibleProjects.map((project) => (
              <div className="project-tree" key={project.id}>
                <div className={`project-row ${project.id === activeProjectId ? "active" : ""}`}>
                  <button
                    className="project-name-button"
                    onClick={() => void selectProject(project.id)}
                    title={`${project.name}\n${project.description || "설명 없음"}\n${project.status === "active" ? "활성" : "보관됨"} · 최근 수정 ${new Date(project.updatedAt).toLocaleString("ko-KR")}`}
                  >
                    <span className="folder-glyph"><Folder size={15} /></span>
                    <span>{project.name}</span>
                  </button>
                  <button
                    className={`project-expand ${expandedProjects[project.id] === true ? "expanded" : ""}`}
                    onClick={() => setExpandedProjects((current) => ({ ...current, [project.id]: current[project.id] !== true }))}
                    aria-label={`${project.name} 대화 ${expandedProjects[project.id] === true ? "접기" : "펼치기"}`}
                    aria-expanded={expandedProjects[project.id] === true}
                  ><ChevronDown size={15} /></button>
                  <div className="project-menu-anchor">
                    <button
                      className="project-menu-trigger"
                      onClick={() => setProjectMenuId((current) => current === project.id ? undefined : project.id)}
                      aria-label={`${project.name} 프로젝트 메뉴`}
                      aria-expanded={projectMenuId === project.id}
                      aria-haspopup="menu"
                    ><MoreHorizontal size={16} /></button>
                    {projectMenuId === project.id && (
                      <div className="project-menu" role="menu" aria-label={`${project.name} 설정`} onKeyDown={(event) => handleMenuKeys(event, () => setProjectMenuId(undefined))}>
                        <button autoFocus type="button" role="menuitem" onClick={() => { void quickUpdateProject(project.id, { pinned: !project.pinnedAt }); setProjectMenuId(undefined); }}><Pin size={16} />{project.pinnedAt ? "프로젝트 고정 해제" : "프로젝트 고정"}</button>
                        <button type="button" role="menuitem" onClick={() => openProjectSettings(project)}><Settings2 size={16} />프로젝트 설정</button>
                        <button type="button" role="menuitem" onClick={() => { setRenameValue(project.name); setLifecycleDialogError(undefined); setRenamingProject(project); setProjectMenuId(undefined); }}><Pencil size={16} />프로젝트 이름 변경</button>
                        <button type="button" role="menuitem" onClick={() => { void quickUpdateProject(project.id, { archived: project.status !== "archived" }); setProjectMenuId(undefined); }}><Archive size={16} />{project.status === "archived" ? "프로젝트 복원" : "작업 보관"}</button>
                        <button type="button" role="menuitem" onClick={() => { void downloadExport("project", project.id, "json"); setProjectMenuId(undefined); }}><FileText size={16} />JSON 내보내기</button>
                        <button type="button" role="menuitem" onClick={() => { void downloadExport("project", project.id, "markdown"); setProjectMenuId(undefined); }}><FileText size={16} />Markdown 내보내기</button>
                        <button type="button" role="menuitem" className="danger" onClick={() => { setLifecycleDialogError(undefined); setDeletingProject(project); setProjectMenuId(undefined); }}><Trash2 size={16} />제거하기</button>
                      </div>
                    )}
                  </div>
                  <button
                    className="project-new-thread"
                    type="button"
                    aria-label={`${project.name}에서 새 대화`}
                    title="새 대화"
                    onClick={() => void selectProject(project.id).then(() => beginDraft("chat"))}
                  ><MessageSquarePlus size={16} /></button>
                </div>
                {expandedProjects[project.id] === true && (
                  <div className="project-conversation-list">
                    {state.threads
                      .filter((thread) => thread.projectId === project.id && !thread.temporary && thread.status === (sidebarView === "archive" ? "archived" : "active"))
                      .sort(byPinnedAndUpdated)
                      .map((thread) => (
                        <div className="conversation-item" key={thread.id}>
                          <button className={`conversation-row ${thread.id === activeThreadId ? "active" : ""}`} onClick={() => selectThread(thread)}>
                            {thread.mode === "work" ? <Waypoints size={14} /> : <MessageSquareText size={14} />}
                            <span>{thread.title}</span>
                            {thread.pinnedAt && <Pin size={12} aria-label="고정됨" />}
                          </button>
                          <div className="project-menu-anchor">
                            <button className="thread-menu-trigger" type="button" aria-label={`${thread.title} 추가 작업`} aria-haspopup="menu" aria-expanded={threadMenuId === `sidebar:${thread.id}`} onClick={() => setThreadMenuId((current) => current === `sidebar:${thread.id}` ? undefined : `sidebar:${thread.id}`)}><MoreHorizontal size={14} /></button>
                            {threadMenuId === `sidebar:${thread.id}` && <ThreadMenu thread={thread} projects={activeProjects} close={() => setThreadMenuId(undefined)} updateThread={quickUpdateThread} exportData={downloadExport} rename={() => openThreadRename(thread)} move={() => openThreadMove(thread)} remove={() => { setLifecycleDialogError(undefined); setDeletingThread(thread); setThreadMenuId(undefined); }} />}
                          </div>
                        </div>
                      ))}
                    {state.threads.every((thread) => thread.projectId !== project.id || thread.temporary || thread.status !== (sidebarView === "archive" ? "archived" : "active")) && <p className="empty-list">{sidebarView === "archive" ? "보관된 대화가 없습니다." : "아직 대화가 없습니다."}</p>}
                  </div>
                )}
              </div>
            ))}
            {visibleProjects.length === 0 && <p className="empty-list">{sidebarView === "archive" ? "보관된 프로젝트가 없습니다." : "활성 프로젝트가 없습니다."}</p>}
          </div>
        </div>

        <button
          className="account-row"
          type="button"
          aria-label="Ari 설정 열기"
          disabled={!state.settings || !state.registry}
          title={!state.settings || !state.registry ? "설정 정보를 불러오는 중입니다." : undefined}
          onClick={() => setSettingsOpen(true)}
        >
          <div className="avatar">L</div>
          <div><strong>Local workspace</strong><span>{enabledProviders}개 모델 경로 준비</span></div>
          <Settings2 size={17} />
        </button>
      </aside>

      <section className="workspace">
        <header className="topbar">
          {!sidebarOpen && <button className="icon-button" onClick={openSidebar} aria-label="사이드바 열기"><Menu size={19} /></button>}
          <div className="project-picker-anchor">
            <button className="project-picker" type="button" onClick={() => setProjectPickerOpen((open) => !open)} aria-haspopup="menu" aria-expanded={projectPickerOpen}>
              <span>{activeProject?.name ?? "프로젝트"}</span>
              <ChevronDown size={15} />
            </button>
            {projectPickerOpen && <div className="project-picker-menu" role="menu" aria-label="프로젝트 선택" onKeyDown={(event) => handleMenuKeys(event, () => setProjectPickerOpen(false))}>{activeProjects.map((project, index) => <button autoFocus={index === 0} role="menuitem" type="button" key={project.id} onClick={() => void selectProject(project.id)}>{project.name}{project.id === activeProjectId && <Check size={14} />}</button>)}</div>}
          </div>
          <div className="mode-switch" aria-label="작업 모드">
            <button
              className={mode === "chat" ? "active" : ""}
              disabled={loading || !activeProjectId}
              title={activeThread && activeThread.mode !== "chat" ? "현재 대화는 유지하고 Chat 새 대화를 시작합니다." : "Chat 모드"}
              onClick={() => activeThread && activeThread.mode !== "chat" ? beginDraft("chat") : setMode("chat")}
            >
              <MessageSquareText size={15} /> Chat
            </button>
            <button
              className={mode === "work" ? "active" : ""}
              disabled={loading || !activeProjectId}
              title={activeThread && activeThread.mode !== "work" ? "현재 대화는 유지하고 Work 새 대화를 시작합니다." : "Work 모드"}
              onClick={() => activeThread && activeThread.mode !== "work" ? beginDraft("work") : setMode("work")}
            >
              <Waypoints size={15} /> Work
            </button>
          </div>
          <div className="topbar-actions">
            <button className={`topbar-files ${inspectorOpen && inspectorView === "files" ? "active" : ""}`} type="button" disabled={!activeProjectId} onClick={openFiles}><FolderOpen size={15} /> Files</button>
            <button
              className={`topbar-files ${inspectorOpen && inspectorView === "terminal" ? "active" : ""}`}
              type="button"
              disabled={!activeProjectId}
              onClick={openTerminal}
              title={
                state.terminal?.status === "ready"
                  ? "프로젝트 터미널 열기"
                  : "터미널 상태와 준비 조건 보기"
              }
            >
              <SquareTerminal size={15} /> Terminal
            </button>
            <span className="privacy-pill"><ShieldCheck size={14} /> {state.settings?.routing?.localOnly ? "로컬 전용" : ({ auto: "자동 라우팅", "local-first": "로컬 우선", fast: "빠른 응답", deep: "심층 처리" }[state.settings?.routing?.profile ?? "auto"])}</span>
            <button className="icon-button" onClick={toggleInspector} aria-label="실행 패널 전환">
              {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            </button>
          </div>
        </header>

        <div className="conversation-area" tabIndex={0} aria-label="대화 내용">
          {loading ? (
            <div className="center-state"><LoaderCircle className="spin" size={26} /><span>Ari를 준비하고 있습니다</span></div>
          ) : !activeThreadId || messages.length === 0 ? (
            <div className="welcome">
              <div className="welcome-mark"><Sparkles size={25} /></div>
              <h1>{mode === "chat" ? "무엇을 함께 생각해볼까요?" : "어떤 일을 맡겨볼까요?"}</h1>
              <p>
                {mode === "chat"
                  ? "빠른 질문, 설명, 아이디어를 대화로 풀어보세요."
                  : "목표를 알려주면 Ari가 계획하고, 전문 Agent에게 나누고, 검토 가능한 결과로 가져옵니다."}
              </p>
              {sending && (
                <div className="welcome-pending" role="status" aria-live="polite">
                  <LoaderCircle className="spin" size={17} />
                  <span>Ari가 요청을 시작하고 있습니다</span>
                  <time>{elapsedLabel(sendingStartedAt, clock)}</time>
                </div>
              )}
              <div className="starter-grid">
                {starterCards.map((card) => (
                  <button key={card.title} disabled={sending} onClick={() => setComposer(card.copy)}>
                    <span>{card.icon}</span><strong>{card.title}</strong><p>{card.copy}</p>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="message-stream">
              <div className="thread-title-row">
                <div>
                  <span>{activeThread?.temporary ? "TEMPORARY CHAT" : activeThread?.mode === "work" ? "WORK" : "CHAT"}</span>
                  <h1>{activeThread?.title}</h1>
                </div>
                {activeThread?.temporary ? <button className="temporary-close" type="button" onClick={() => void closeTemporaryThread()}>임시 대화 종료</button> : activeThread && <div className="project-menu-anchor"><button className="icon-button" type="button" aria-label="대화 메뉴" aria-haspopup="menu" aria-expanded={threadMenuId === `header:${activeThread.id}`} onClick={() => setThreadMenuId((current) => current === `header:${activeThread.id}` ? undefined : `header:${activeThread.id}`)}><MoreHorizontal size={18} /></button>{threadMenuId === `header:${activeThread.id}` && <ThreadMenu thread={activeThread} projects={activeProjects} close={() => setThreadMenuId(undefined)} updateThread={quickUpdateThread} exportData={downloadExport} rename={() => openThreadRename(activeThread)} move={() => openThreadMove(activeThread)} remove={() => { setLifecycleDialogError(undefined); setDeletingThread(activeThread); setThreadMenuId(undefined); }} />}</div>}
              </div>
              {messages.map((message) => (
                <article key={message.id} className={`message ${message.role}`}>
                  <div className="message-avatar">{message.role === "assistant" ? <Bot size={17} /> : "L"}</div>
                  <div className="message-body">
                    <div className="message-meta">
                      <strong>{message.role === "assistant" ? "Ari" : "나"}</strong>
                      <time>{formatTime(message.createdAt)}</time>
                      {(message.provider || message.model) && <span title="실제 요청 처리 모델">{[message.provider, message.model].filter(Boolean).join(" / ")}</span>}
                      {metadataText(message, "reasoningEffort") && <span title="적용된 추론 강도">추론 {reasoningEffortLabels[metadataText(message, "reasoningEffort") as ReasoningEffort] ?? metadataText(message, "reasoningEffort")}</span>}
                      {(metadataNumber(message, "managedToolInvocationCount") ?? 0) > 0 && <button type="button" className="message-tool-evidence" onClick={() => openWorkbenchSurface("browser")} title="Host가 기록한 Managed Tool 실행 이력 보기"><Wrench size={13} /> Tool {metadataNumber(message, "managedToolInvocationCount")}</button>}
                    </div>
                    {message.status === "pending" || message.status === "streaming" ? (
                      <div className="thinking"><span /><span /><span /> Ari가 생각하고 있습니다 <time>{elapsedLabel(metadataText(message, "startedAt") ?? message.createdAt, clock)}</time></div>
                    ) : <div className={`message-content ${message.status === "failed" ? metadataBoolean(message, "cancelled") ? "cancelled" : "failed" : ""}`}>{message.status === "failed" ? message.error || message.content : message.content || message.error}</div>}
                  </div>
                </article>
              ))}
              {mode === "work" && activeRun && <WorkRunCard key={`${activeRun.id}:${activeRun.clarification?.gateId ?? "plan"}`} run={activeRun} onApprove={approveRun} onRespondClarification={respondToClarification} onRevise={() => { setWorkFeedbackMode("revise"); setWorkFeedback(""); }} onReject={() => { setWorkFeedbackMode("reject"); setWorkFeedback(""); }} onCancel={cancelRun} onOpenDetails={openRunInspector} onForge={() => openForgeDraft(activeRun)} forgeAvailable={activeForgeConnections.length > 0} busy={sending} />}
              {sending && mode === "chat" && !hasPendingChat && (
                <article className="message assistant pending-message">
                  <div className="message-avatar"><Bot size={17} /></div>
                  <div className="message-body"><div className="thinking"><span /><span /><span /> Ari가 생각하고 있습니다 <time>{elapsedLabel(sendingStartedAt, clock)}</time></div></div>
                </article>
              )}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="composer-wrap">
          {error && <div className="error-banner" role="alert"><XCircle size={16} /><span>{error}</span><button type="button" onClick={() => setError(undefined)} aria-label="오류 닫기"><X size={15} /></button></div>}
          <form className="composer" onSubmit={sendMessage}>
            <textarea
              ref={composerRef}
              value={composer}
              onChange={(event) => setComposer(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void sendMessage();
                }
              }}
              placeholder={mode === "chat" ? "Ari에게 메시지 보내기" : "완료할 업무와 원하는 결과를 설명하세요"}
              disabled={loading || !activeProjectId}
              rows={1}
            />
            <div className="composer-footer">
              <div className="composer-tools">
                <button type="button" className="attach-button" aria-label="첨부 옵션" disabled title="파일 첨부는 Phase 3에서 지원됩니다."><Plus size={17} /></button>
                <button type="button" disabled title="파일 도구는 Phase 3에서 지원됩니다."><FileText size={15} /> 파일</button>
                <div className="composer-popover-anchor">
                  <button
                    ref={permissionTriggerRef}
                    type="button"
                    className="composer-pill"
                    onClick={() => { setPermissionsOpen((open) => !open); setModelsOpen(false); }}
                    aria-expanded={permissionsOpen}
                    aria-haspopup="menu"
                    aria-controls="composer-permission-picker"
                  ><ShieldCheck size={15} />{permissionLabel(state.settings?.localTools?.systemInfo ?? "ask")}<ChevronDown size={14} /></button>
                  {permissionsOpen && (
                    <div
                      ref={permissionPopoverRef}
                      id="composer-permission-picker"
                      className="composer-popover permission-popover"
                      role="menu"
                      aria-label="로컬 도구 승인 방식"
                      onKeyDown={(event) => handleMenuKeys(event, () => setPermissionsOpen(false))}
                    >
                      <div className="popover-title"><span>로컬 도구 실행은 어떻게 승인할까요?</span></div>
                      <PermissionOption mode="ask" current={state.settings?.localTools?.systemInfo ?? "ask"} title="승인 요청" description="PC 정보 조회 전마다 확인합니다." onSelect={() => { void setSystemInfoPermission("ask"); setPermissionsOpen(false); }} />
                      <PermissionOption mode="auto" current={state.settings?.localTools?.systemInfo ?? "ask"} title="나 대신 승인" description="읽기 전용 PC 정보 조회는 자동으로 실행합니다." onSelect={() => { void setSystemInfoPermission("auto"); setPermissionsOpen(false); }} />
                      <PermissionOption mode="full" current={state.settings?.localTools?.systemInfo ?? "ask"} title="전체 권한" description="현재 등록된 로컬 도구를 자동으로 실행합니다." onSelect={() => { void setSystemInfoPermission("full"); setPermissionsOpen(false); }} />
                      <p className="popover-note">장치·OS·CPU·메모리·GPU·디스크·네트워크·런타임은 서버에서 읽을 수 있습니다. 자격 증명과 개인 파일 내용은 권한과 무관하게 보호됩니다.</p>
                    </div>
                  )}
                </div>
                <div className="composer-popover-anchor">
                  <button
                    ref={modelTriggerRef}
                    type="button"
                    className="composer-pill model-pill"
                    onClick={() => modelsOpen ? closeModelPicker() : openModelPicker()}
                    disabled={modelControlsLocked}
                    aria-busy={modelSelectionSaving}
                    aria-expanded={modelsOpen}
                    aria-haspopup="dialog"
                    aria-controls="composer-model-picker"
                    title={modelControlsLocked && !modelSelectionSaving
                      ? "현재 응답이 끝난 뒤 다음 메시지의 모델을 변경할 수 있습니다."
                      : selectedProvider && selectedModel
                        ? `${resolvedModelSelection?.source === "agent" ? "Main Agent 기본 모델 · " : resolvedModelSelection?.source === "demo" ? "데모 · 실제 모델 호출 없음 · " : ""}${selectedProvider.label} / ${selectedModel.id}`
                        : "등록된 모델을 선택하세요"}
                  >{modelSelectionSaving ? <LoaderCircle className="spin" size={15} /> : <Bot size={15} />}<span>{selectedProvider && selectedModel ? `${resolvedModelSelection?.source === "agent" ? "Agent 기본 · " : resolvedModelSelection?.source === "demo" ? "데모 · " : ""}${selectedProvider.label} · ${selectedModel.label}` : "모델 선택 필요"}{selectedReasoningOptions.length > 0 ? ` · ${reasoningEffortLabels[selectedReasoningEffort]}` : ""}</span><ChevronDown size={14} /></button>
                  {modelsOpen && (
                    <div
                      ref={modelPopoverRef}
                      id="composer-model-picker"
                      className="composer-popover model-popover"
                      role="dialog"
                      aria-label="모델 설정"
                      aria-modal="false"
                      onKeyDown={(event) => handleModelPickerKeys(
                        event,
                        () => closeModelPicker(),
                        visibleModelProvider ? () => setModelProviderId(undefined) : undefined,
                      )}
                    >
                      <header className="model-picker-header">
                        {visibleModelProvider ? (
                          <>
                            <button
                              type="button"
                              className="model-picker-back"
                              aria-label="공급자 목록으로 돌아가기"
                              onClick={() => setModelProviderId(undefined)}
                            ><ChevronLeft size={17} /></button>
                            <span>
                              <strong>{visibleModelProvider.label}</strong>
                              <small>{visibleModelProvider.models.length}개 모델</small>
                            </span>
                          </>
                        ) : (
                          <span>
                            <strong>모델 선택</strong>
                            <small>{state.modelCatalog.length}개 공급자</small>
                          </span>
                        )}
                        <button
                          type="button"
                          className="model-picker-close"
                          aria-label="모델 선택 닫기"
                          disabled={modelSelectionSaving}
                          onClick={() => closeModelPicker()}
                        ><X size={16} /></button>
                      </header>

                      {!visibleModelProvider && state.modelCatalog.length > 0 && (
                        <div className="model-picker-list" role="listbox" aria-label="등록된 모델 공급자">
                          {state.modelCatalog.map((provider) => {
                            const compatible = selectableProviders.find((item) => item.id === provider.id)?.models.length ?? 0;
                            const current = provider.id === modelDraftSelection?.providerId;
                            const status = provider.source === "demo"
                              ? "데모 모델"
                              : compatible === provider.models.length
                                ? `${provider.models.length}개 모델`
                                : compatible > 0
                                  ? `${compatible}/${provider.models.length}개 사용 가능`
                                  : "현재 정책에서 사용 불가";
                            return (
                              <button
                                key={provider.id}
                                type="button"
                                role="option"
                                aria-selected={current}
                                className={`model-provider-option ${compatible === 0 ? "limited" : ""}`}
                                data-model-provider-id={provider.id}
                                data-model-picker-current={current ? "true" : undefined}
                                data-model-picker-primary={!modelDraftSelection && provider === state.modelCatalog[0] ? "true" : undefined}
                                onClick={() => {
                                  setModelProviderId(provider.id);
                                  setModelPickerError(undefined);
                                }}
                              >
                                <span className="model-provider-mark" aria-hidden="true">{provider.label.trim().charAt(0).toLocaleUpperCase() || "A"}</span>
                                <span className="model-provider-copy">
                                  <strong>{provider.label}</strong>
                                  <small>{status}{current ? " · 현재" : ""}</small>
                                </span>
                                <ChevronRight size={16} aria-hidden="true" />
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {!visibleModelProvider && state.modelCatalog.length === 0 && (
                        <div className="model-picker-empty" role="status">
                          <Bot size={22} />
                          <strong>사용할 모델이 없습니다</strong>
                          <p>설정에서 공급자를 연결하고 모델을 활성화하세요.</p>
                          <button type="button" onClick={() => {
                            closeModelPicker(false);
                            setSettingsOpen(true);
                          }}>공급자 설정 열기</button>
                        </div>
                      )}

                      {visibleModelProvider && (
                        <div className="model-picker-list model-picker-models" role="listbox" aria-label={`${visibleModelProvider.label} 모델`}>
                          {visibleModelProvider.models.map((model) => {
                            const unavailableReason = catalogModelUnavailableReason(
                              visibleModelProvider,
                              model,
                              mode,
                              activeSensitivity,
                            );
                            const selected = visibleModelProvider.id === modelDraftSelection?.providerId
                              && model.id === modelDraftSelection.model;
                            return (
                              <button
                                key={model.id}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                disabled={Boolean(unavailableReason) || modelSelectionSaving}
                                className={`model-picker-model ${selected ? "selected" : ""}`}
                                data-model-picker-current={selected ? "true" : undefined}
                                title={unavailableReason ?? model.id}
                                onClick={() => chooseModelDraft(visibleModelProvider.id, model.id)}
                              >
                                <span>
                                  <strong>{model.label}</strong>
                                  {(unavailableReason || model.id !== model.label) && <small>{unavailableReason ?? model.id}</small>}
                                </span>
                                {selected && <Check size={16} aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {visibleModelProvider
                        && visibleModelProvider.id === modelDraftSelection?.providerId
                        && modelDraftModel
                        && modelDraftReasoningOptions.length > 0
                        && (
                          <section className="model-picker-reasoning" aria-labelledby="model-picker-reasoning-label">
                            <div>
                              <strong id="model-picker-reasoning-label">추론 강도</strong>
                              <small>{reasoningEffortLabels[modelDraftSelection.reasoningEffort]}</small>
                            </div>
                            <div role="radiogroup" aria-label="추론 강도 선택">
                              {Array.from(new Set<ReasoningEffort>(["auto", ...modelDraftReasoningOptions])).map((effort) => (
                                <button
                                  key={effort}
                                  type="button"
                                  role="radio"
                                  aria-checked={modelDraftSelection.reasoningEffort === effort}
                                  disabled={modelSelectionSaving}
                                  className={modelDraftSelection.reasoningEffort === effort ? "selected" : ""}
                                  onClick={() => {
                                    setModelDraftSelection((current) => current ? { ...current, reasoningEffort: effort } : current);
                                    setModelPickerError(undefined);
                                  }}
                                >{reasoningEffortLabels[effort]}</button>
                              ))}
                            </div>
                          </section>
                        )}

                      {!visibleModelProvider && catalogBlockedByContext && (
                        <button
                          type="button"
                          className="model-picker-policy"
                          onClick={() => {
                            closeModelPicker(false);
                            if (activeProject) openProjectSettings(activeProject);
                          }}
                        >
                          {`${mode === "work" ? "Work" : "Chat"}·${activeSensitivity} 정책에서 선택 가능한 모델이 없습니다. 정책 확인`}
                        </button>
                      )}

                      {modelPickerError && <p className="model-picker-error" role="alert">{modelPickerError}</p>}

                      {state.modelCatalog.length > 0 && (
                        <footer className="model-picker-footer">
                          <button
                            type="button"
                            className="model-picker-auto"
                            disabled={modelSelectionSaving}
                            onClick={() => void restoreAgentDefaultModel()}
                          >자동 선택</button>
                          <span />
                          <button type="button" disabled={modelSelectionSaving} onClick={() => closeModelPicker()}>취소</button>
                          <button
                            type="button"
                            className="model-picker-apply"
                            disabled={!modelDraftSelection || !modelDraftChanged || modelSelectionSaving}
                            onClick={() => modelDraftSelection && void handleModelSelection(
                              modelDraftSelection.providerId,
                              modelDraftSelection.model,
                              modelDraftSelection.reasoningEffort,
                            )}
                          >
                            {modelSelectionSaving && <LoaderCircle className="spin" size={14} />}
                            적용
                          </button>
                        </footer>
                      )}
                    </div>
                  )}
                </div>
                {mode === "work" && <span className="work-hint"><Waypoints size={14} /> 계획 승인 후 실행</span>}
              </div>
              {mode === "chat" && (sending || hasPendingChat || cancellingResponse) ? (
                <button
                  className="send-button stop-button"
                  type="button"
                  disabled={cancellingResponse}
                  onClick={() => void cancelChatResponse()}
                  aria-label={cancellingResponse ? "응답 중지 요청 중" : "응답 생성 중지"}
                  title={cancellingResponse ? "서버에서 실행을 중지하고 있습니다" : "현재 응답 생성을 중지합니다"}
                >
                  {cancellingResponse
                    ? <LoaderCircle className="spin" size={17} />
                    : <Square size={12} fill="currentColor" />}
                </button>
              ) : (
                <button className="send-button" type="submit" disabled={loading || !activeProjectId || !composer.trim() || sending || modelSelectionSaving || (!hasModelSelection && !(mode === "chat" && requestsSystemInfo(composer.trim())))} aria-label={sending ? "업무 처리 중" : modelSelectionSaving ? "모델 변경 저장 중" : hasModelSelection ? "메시지 보내기" : "모델을 선택한 뒤 메시지 보내기"}>
                  {sending ? <LoaderCircle className="spin" size={17} /> : <ArrowUp size={18} />}
                </button>
              )}
            </div>
          </form>
          <p className="composer-note" role={modelSelectionNotice ? "status" : undefined}>{modelSelectionNotice ?? (selectableProviders.length === 0 ? (catalogBlockedByContext ? `현재 ${mode === "work" ? "Work" : "Chat"}와 프로젝트 민감도(${activeSensitivity})에 허용된 등록 모델이 없습니다.` : "설정에서 사용 가능한 모델 공급자를 등록해야 대화를 시작할 수 있습니다.") : !hasModelSelection ? "등록된 공급자와 모델을 선택하세요." : resolvedModelSelection?.source === "demo" ? "데모 응답입니다. 실제 모델은 호출되지 않습니다." : resolvedModelSelection?.source === "agent" ? "Main Agent 설정의 기본 모델이 적용되었습니다. Ari는 실수할 수 있습니다." : activeForgeConnections.length ? "Ari는 실수할 수 있습니다. 외부 변경은 완료 Work의 exact R2 승인을 받아야 합니다." : "Ari는 실수할 수 있습니다. 외부 쓰기 도구는 현재 비활성화되어 있습니다.")}</p>
        </div>
      </section>

      <aside
        ref={inspectorRef}
        className="inspector"
        aria-label="작업 상세 패널"
        aria-hidden={!inspectorOpen}
        inert={inspectorOpen ? undefined : true}
        tabIndex={-1}
      >
        <AgentWorkbench
          scopeKey={`${activeProjectId ?? "none"}:${activeThreadId ?? "project"}`}
          activeSurface={inspectorView}
          onActiveSurfaceChange={setInspectorView}
          onClose={() => setInspectorOpen(false)}
          renderSurface={(surface, instanceId) => {
            if (surface === "agents") {
              return (
                <AgentFleetPanel
                  agents={fleetEntries}
                  onSettings={() => setSettingsOpen(true)}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "files") {
              return (
                <WorkspaceFilesPanel
                  key={`${activeProjectId ?? "none"}:${workspaceRevision}:${instanceId}`}
                  projectId={activeProjectId}
                  projectUpdatedAt={activeProject?.updatedAt}
                  lifecycleLedger={lifecycleOperationsRef.current}
                  onProjectUpdated={async (updatedAt) => {
                    if (activeProjectId) applyProjectUpdatedAt(activeProjectId, updatedAt);
                    await loadState(true);
                  }}
                  onConflict={() => loadState(true)}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "terminal") {
              return (
                <TerminalPanel
                  key={`${activeProjectId ?? "none"}:${instanceId}`}
                  projectId={activeProjectId}
                  capability={state.terminal}
                  workspaces={state.terminalWorkspaces ?? []}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "inbox") {
              return (
                <AgentInboxPanel
                  items={inboxItems}
                  onOpen={openInboxItem}
                  onApprove={(item) => void approveInboxItem(item)}
                  onArchive={(item) =>
                    void transitionInboxNotification(item, "archive")
                  }
                  filter={inboxFilter}
                  onFilterChange={(filter) => {
                    setInboxFilter(filter);
                    void loadNotificationLedger(filter);
                  }}
                  onRefresh={() => {
                    void loadState(true);
                    void loadNotificationLedger(inboxFilter);
                  }}
                  onLoadMore={() =>
                    void loadNotificationLedger(
                      inboxFilter,
                      true,
                      notificationCursors[inboxFilter],
                    )
                  }
                  hasMore={Boolean(notificationCursors[inboxFilter])}
                  loadingMore={Boolean(notificationLedgerLoading[inboxFilter])}
                  ledgerError={notificationLedgerError}
                  locale={state.settings?.language}
                  timeZone={state.settings?.timezone}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "schedules") {
              return (
                <AssistantSchedulesPanel
                  key={activeProjectId ?? "all-projects"}
                  projects={state.projects.map((project) => ({
                    id: project.id,
                    name: project.name,
                    status: project.status,
                    sensitivity: project.sensitivity,
                  }))}
                  threads={state.threads.map((thread) => ({
                    id: thread.id,
                    projectId: thread.projectId,
                    title: thread.title,
                    mode: thread.mode,
                    status: thread.status,
                  }))}
                  activeProjectId={activeProjectId}
                  locale={state.settings?.language}
                  timeZone={state.settings?.timezone}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "review") {
              return (
                <RunReviewPanel
                  run={reviewSummary}
                  forgeAvailable={activeForgeConnections.length > 0}
                  onOpenRun={openRunInspector}
                  onOpenArtifact={(artifact) =>
                    openWorktreeArtifact(
                      artifact.attemptId,
                      artifact.path,
                    )
                  }
                  onPrepareForge={() => {
                    if (workbenchRun) openForgeDraft(workbenchRun);
                  }}
                  deploymentHealth={
                    deploymentHealthHistory?.runId === workbenchRun?.id
                      ? deploymentHealthHistory
                      : undefined
                  }
                  deploymentHealthApproval={
                    deploymentHealthApproval?.runId === workbenchRun?.id
                      ? deploymentHealthApproval
                      : undefined
                  }
                  deploymentHealthBusy={deploymentHealthBusy}
                  deploymentHealthError={deploymentHealthError}
                  onPrepareDeploymentHealth={(phase) =>
                    void prepareDeploymentHealth(phase)
                  }
                  onExecuteDeploymentHealth={() =>
                    void executeDeploymentHealth()
                  }
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "repositories") {
              return (
                <RepositoriesPanel
                  repositories={(state.registry?.forgeConnections ?? []).map(
                    (connection) => ({
                      id: connection.id,
                      name: connection.displayName,
                      kind: connection.kind,
                      status: connection.health,
                      enabled: connection.enabled,
                      secretConfigured: connection.secretConfigured,
                    }),
                  )}
                  workspaces={(state.terminalWorkspaces ?? [])
                    .filter(
                      (workspace) =>
                        workspace.projectId === activeProjectId,
                    )
                    .map((workspace) => ({
                      id: workspace.id,
                      name: workspace.displayName,
                      kind: workspace.kind,
                      access: workspace.access,
                      status: workspace.status,
                    }))}
                  artifactCount={reviewSummary?.artifacts.length ?? 0}
                  onReview={openReview}
                  onSettings={() => setSettingsOpen(true)}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "usage") {
              return (
                <UsageWorkbenchPanel
                  usage={usagePanelData}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            if (surface === "browser") {
              return (
                <ManagedBrowserPanel
                  runId={workbenchRun?.id ?? activeChatToolRunId}
                  executionLabels={toolExecutionLabels}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            }
            return (
              <RunWorkbenchSurface
                run={workbenchRun}
                now={clock}
                orchestration={
                  orchestration?.run.runId === workbenchRun?.id
                    ? orchestration
                    : undefined
                }
                registry={state.registry}
                providers={state.providers}
                usage={state.usage}
                enabledProviders={enabledProviders}
                diagnosingProviders={diagnosingProviders}
                onDiagnoseProviders={() => void diagnoseProviders()}
                onOpenArtifact={openWorktreeArtifact}
                onClose={() => setInspectorOpen(false)}
              />
            );
          }}
        />
      </aside>

      {sidebarOpen && <button className="mobile-panel-backdrop" type="button" aria-label="사이드바 닫기" onClick={() => setSidebarOpen(false)} />}
      {inspectorOpen && !sidebarOpen && <button className="mobile-panel-backdrop" type="button" aria-label="Workbench 닫기" onClick={() => setInspectorOpen(false)} />}

      {projectDialog && (
        <AccessibleDialog title="새 프로젝트" onClose={() => setProjectDialog(false)}>
          <form onSubmit={createProject}>
            <div className="modal-icon"><Folder size={21} /></div>
            <h2>새 프로젝트</h2>
            <p>관련 대화, 업무, 지침과 파일을 한곳에 모읍니다.</p>
            <label>프로젝트 이름<input autoFocus value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="예: 2026 사업계획" /></label>
            <div className="modal-actions"><button type="button" onClick={() => setProjectDialog(false)}>취소</button><button className="primary" type="submit">프로젝트 만들기</button></div>
          </form>
        </AccessibleDialog>
      )}

      {renamingProject && (
        <AccessibleDialog title="프로젝트 이름 변경" onClose={() => { setLifecycleDialogError(undefined); setRenamingProject(undefined); }}>
          <form onSubmit={renameProject}>
            <div className="modal-icon"><Pencil size={21} /></div>
            <h2>프로젝트 이름 변경</h2>
            <p>이 프로젝트의 기존 대화와 Work 기록은 그대로 유지됩니다.</p>
            <label>프로젝트 이름<input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} /></label>
            <LifecycleDialogAlert message={lifecycleDialogError} />
            <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setRenamingProject(undefined); }}>취소</button><button className="primary" type="submit">저장</button></div>
          </form>
        </AccessibleDialog>
      )}

      {editingProject && (
        <AccessibleDialog title="프로젝트 설정" onClose={() => { setLifecycleDialogError(undefined); setEditingProject(undefined); }} className="project-settings-dialog">
          <form onSubmit={saveProjectSettings}>
            <div className="modal-icon"><Settings2 size={21} /></div>
            <h2>프로젝트 설정</h2>
            <p>프로젝트의 기본 정보와 Agent가 따를 지침을 관리합니다.</p>
            <label>프로젝트 이름<input autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} maxLength={80} required /></label>
            <label>설명<textarea value={projectDescription} onChange={(event) => setProjectDescription(event.target.value)} rows={3} maxLength={500} placeholder="프로젝트의 목적과 범위" /></label>
            <label>프로젝트 지침<textarea value={projectInstructions} onChange={(event) => setProjectInstructions(event.target.value)} rows={7} maxLength={10000} placeholder="이 프로젝트에서 Ari와 하위 Agent가 항상 따라야 할 지침" /></label>
            <label>데이터 민감도<select value={projectSensitivity} onChange={(event) => setProjectSensitivity(event.target.value as typeof projectSensitivity)}><option value="public">공개</option><option value="internal">내부</option><option value="confidential">기밀</option></select></label>
            <ProjectWorkspaceSettings
              projectId={editingProject.id}
              projectUpdatedAt={state.projects.find((project) =>
                project.id === editingProject.id)?.updatedAt ?? editingProject.updatedAt}
              lifecycleLedger={lifecycleOperationsRef.current}
              onChanged={async (updatedAt) => {
                applyProjectUpdatedAt(editingProject.id, updatedAt);
                setWorkspaceRevision((value) => value + 1);
                await loadState(true);
              }}
              onConflict={() => loadState(true)}
            />
            <LifecycleDialogAlert message={lifecycleDialogError} />
            <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setEditingProject(undefined); }}>취소</button><button className="primary" type="submit">저장</button></div>
          </form>
        </AccessibleDialog>
      )}

      {deletingProject && (
        <AccessibleDialog title="프로젝트 제거 확인" onClose={() => { setLifecycleDialogError(undefined); setDeletingProject(undefined); }}>
          <div className="modal-icon"><Trash2 size={21} /></div>
          <h2>프로젝트를 제거할까요?</h2>
          <p>프로젝트의 대화와 완료된 Work 기록이 함께 삭제됩니다. 실행 중인 Work가 있거나 마지막 활성 프로젝트라면 서버가 삭제를 거절합니다.</p>
          <LifecycleDialogAlert message={lifecycleDialogError} />
          <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setDeletingProject(undefined); }}>취소</button><button className="danger-button" type="button" onClick={() => void deleteProject()}>제거하기</button></div>
        </AccessibleDialog>
      )}

      {renamingThread && (
        <AccessibleDialog title="대화 이름 변경" onClose={() => { setLifecycleDialogError(undefined); setRenamingThread(undefined); }}>
          <form onSubmit={renameThreadSubmit}>
            <div className="modal-icon"><Pencil size={21} /></div>
            <h2>대화 이름 변경</h2>
            <p>메시지와 Work 기록은 그대로 유지됩니다.</p>
            <label>대화 이름<input autoFocus value={threadRenameValue} onChange={(event) => setThreadRenameValue(event.target.value)} maxLength={120} /></label>
            <LifecycleDialogAlert message={lifecycleDialogError} />
            <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setRenamingThread(undefined); }}>취소</button><button className="primary" type="submit">저장</button></div>
          </form>
        </AccessibleDialog>
      )}

      {movingThread && (
        <AccessibleDialog title="대화 이동" onClose={() => { setLifecycleDialogError(undefined); setMovingThread(undefined); }}>
          <form onSubmit={moveThreadSubmit}>
            <div className="modal-icon"><Folder size={21} /></div>
            <h2>다른 프로젝트로 이동</h2>
            <p>실행 중인 Work가 있으면 서버가 이동을 거절합니다.</p>
            <label>대상 프로젝트<select autoFocus value={movingThreadProjectId} onChange={(event) => setMovingThreadProjectId(event.target.value)}>{activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
            <LifecycleDialogAlert message={lifecycleDialogError} />
            <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setMovingThread(undefined); }}>취소</button><button className="primary" type="submit">이동</button></div>
          </form>
        </AccessibleDialog>
      )}

      {deletingThread && (
        <AccessibleDialog title="대화 삭제 확인" onClose={() => { setLifecycleDialogError(undefined); setDeletingThread(undefined); }}>
          <div className="modal-icon"><Trash2 size={21} /></div>
          <h2>대화를 삭제할까요?</h2>
          <p>메시지, Work, Task와 Event가 함께 삭제됩니다. 집계 사용량은 식별자를 제거한 뒤 유지되며 실행 중인 Work가 있으면 삭제되지 않습니다.</p>
          <LifecycleDialogAlert message={lifecycleDialogError} />
          <div className="modal-actions"><button type="button" onClick={() => { setLifecycleDialogError(undefined); setDeletingThread(undefined); }}>취소</button><button className="danger-button" type="button" onClick={() => void deleteThread()}>삭제</button></div>
        </AccessibleDialog>
      )}

      {searchOpen && (
        <AccessibleDialog title="대화 검색" onClose={() => setSearchOpen(false)} className="search-modal">
          <div className="search-input-row">
            <Search size={19} />
            <input
              autoFocus
              aria-label="검색어"
              placeholder="대화 제목과 메시지 본문 검색"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setSearchResults([]);
                setSearchIndex(0);
                if (!event.target.value.trim()) setSearching(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSearchIndex((index) => Math.min(index + 1, displayedSearchResults.length - 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setSearchIndex((index) => Math.max(index - 1, 0));
                } else if (event.key === "Enter" && displayedSearchResults[searchIndex]) {
                  event.preventDefault();
                  selectThread(displayedSearchResults[searchIndex].thread);
                  setSearchOpen(false);
                }
              }}
            />
            {searching && <LoaderCircle className="spin" size={17} />}
            <button className="search-close" type="button" onClick={() => setSearchOpen(false)} aria-label="검색 닫기" title="닫기 (Esc)"><X size={18} /></button>
          </div>
          <div className="search-filters">
            <label>프로젝트<select value={searchProjectId} onChange={(event) => setSearchProjectId(event.target.value)}><option value="all">전체</option>{activeProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
            <label>상태<select value={searchStatus} onChange={(event) => setSearchStatus(event.target.value as typeof searchStatus)}><option value="active">활성</option><option value="archived">보관됨</option><option value="all">전체</option></select></label>
            <label>모드<select value={searchMode} onChange={(event) => setSearchMode(event.target.value as typeof searchMode)}><option value="all">전체</option><option value="chat">Chat</option><option value="work">Work</option></select></label>
          </div>
          <div className="search-results" role="listbox" aria-label="검색 결과">
            <p>{searchQuery.trim() ? `${displayedSearchResults.length}개 결과` : "최근 대화"}</p>
            {displayedSearchResults.map((result, index) => <button key={result.thread.id} role="option" aria-selected={index === searchIndex} className={index === searchIndex ? "selected" : ""} onMouseEnter={() => setSearchIndex(index)} onClick={() => { selectThread(result.thread); setSearchOpen(false); }}><MessageSquareText size={15} /><span><strong>{result.thread.title}</strong><small>{result.snippet}</small></span></button>)}
            {!searching && displayedSearchResults.length === 0 && <p className="empty-list">검색 결과가 없습니다.</p>}
          </div>
        </AccessibleDialog>
      )}
      {workFeedbackMode && (
        <AccessibleDialog title={workFeedbackMode === "revise" ? "계획 수정 요청" : "계획 거절"} onClose={() => setWorkFeedbackMode(undefined)}>
          <form onSubmit={submitPlanFeedback}>
            <div className="modal-icon">{workFeedbackMode === "revise" ? <Pencil size={21} /> : <XCircle size={21} />}</div>
            <h2>{workFeedbackMode === "revise" ? "계획을 어떻게 바꿀까요?" : "이 계획을 거절할까요?"}</h2>
            <p>{workFeedbackMode === "revise" ? "기존 계획은 보존되며 새 revision이 준비된 뒤 다시 승인을 기다립니다." : "거절 사유를 감사 이벤트로 남기고 이 Work를 취소합니다."}</p>
            <label>피드백<textarea autoFocus value={workFeedback} onChange={(event) => setWorkFeedback(event.target.value)} maxLength={4000} rows={5} required /></label>
            <div className="modal-actions"><button type="button" onClick={() => setWorkFeedbackMode(undefined)}>닫기</button><button className={workFeedbackMode === "reject" ? "danger-button" : "primary"} type="submit" disabled={sending || !workFeedback.trim()}>{workFeedbackMode === "revise" ? "수정 요청" : "계획 거절"}</button></div>
          </form>
        </AccessibleDialog>
      )}
      {forgeDraft && (
        <AccessibleDialog
          title="Draft PR/MR 준비"
          onClose={() => {
            if (!forgeBusy) setForgeDraft(undefined);
          }}
          className="forge-approval-dialog"
        >
          <form onSubmit={prepareForgeDraft}>
            <div className="modal-icon">
              <GitPullRequest size={21} />
            </div>
            <h2>완료 Run의 변경 요청을 만들까요?</h2>
            <p>
              기존 원격 branch를 사용하거나, 서버 workspace의 검증된
              commit을 credential 격리 Git broker로 먼저 push한 뒤
              Draft PR/MR을 만들 수 있습니다. Push와 변경 요청은 각각
              별도의 exact R2 payload 승인을 요구합니다.
            </p>
            {forgeDraft.deploymentProposal && (
              <section
                className={`deployment-proposal-modal ${forgeDraft.deploymentProposal.state}`}
                aria-labelledby="deployment-proposal-modal-heading"
              >
                <div>
                  <strong id="deployment-proposal-modal-heading">
                    Deployment Readiness
                  </strong>
                  <span>
                    {forgeDraft.deploymentProposal.state === "ready-for-review"
                      ? "검토 준비"
                      : "조건 미충족"}
                  </span>
                </div>
                <p>
                  이 서버 제안은 실행 승인이 아닙니다. rollback과 배포 전·후 health check,
                  exact payload 승인은 각각 별도로 확인해야 합니다.
                </p>
                {forgeDraft.deploymentProposal.readiness.blockers.length > 0 && (
                  <ul>
                    {forgeDraft.deploymentProposal.readiness.blockers.map((blocker) => (
                      <li key={blocker}>{deploymentProposalBlockerLabel(blocker)}</li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            <fieldset className="forge-branch-source">
              <legend>Source branch 준비 방식</legend>
              <label>
                <input
                  type="radio"
                  name="forge-branch-source"
                  checked={!forgeDraft.pushLocalBranch}
                  onChange={() =>
                    updateForgeDraft({
                      pushLocalBranch: false,
                    })
                  }
                />
                원격에 이미 있는 branch 사용
              </label>
              <label>
                <input
                  type="radio"
                  name="forge-branch-source"
                  checked={forgeDraft.pushLocalBranch}
                  onChange={() =>
                    updateForgeDraft({
                      pushLocalBranch: true,
                    })
                  }
                  disabled={activeForgeWorkspaces.length === 0}
                />
                서버 workspace의 commit을 먼저 push
              </label>
            </fieldset>
            <div className="forge-form-grid">
              <label>
                Git 저장소 연결
                <select
                  value={forgeDraft.connectionId}
                  onChange={(event) =>
                    updateForgeDraft({
                      connectionId: event.target.value,
                    })
                  }
                  required
                >
                  {activeForgeConnections.map((connection) => (
                    <option
                      key={connection.id}
                      value={connection.id}
                    >
                      {connection.displayName} ·{" "}
                      {connection.kind === "github"
                        ? "GitHub"
                        : "GitLab"}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Repository
                <input
                  value={forgeDraft.repositoryExternalId}
                  onChange={(event) =>
                    updateForgeDraft({
                      repositoryExternalId: event.target.value,
                    })
                  }
                  placeholder="owner/repository"
                  maxLength={500}
                  required
                />
              </label>
              <label>
                Source branch
                <input
                  value={forgeDraft.sourceBranch}
                  onChange={(event) =>
                    updateForgeDraft({
                      sourceBranch: event.target.value,
                    })
                  }
                  placeholder="ari/run-id/result"
                  maxLength={240}
                  required
                />
              </label>
              <label>
                Target branch
                <input
                  value={forgeDraft.targetBranch}
                  onChange={(event) =>
                    updateForgeDraft({
                      targetBranch: event.target.value,
                    })
                  }
                  maxLength={240}
                  required
                />
              </label>
            </div>
            {forgeDraft.pushLocalBranch && (
              <section
                className="forge-push-fields"
                aria-labelledby="forge-push-heading"
              >
                <div>
                  <strong id="forge-push-heading">
                    Credential 격리 branch push
                  </strong>
                  <span>
                    Agent와 브라우저에는 Access Token을 전달하지
                    않습니다.
                  </span>
                </div>
                <div className="forge-form-grid">
                  <label>
                    Workspace
                    <select
                      value={forgeDraft.workspaceId}
                      onChange={(event) =>
                        updateForgeDraft({
                          workspaceId: event.target.value,
                        })
                      }
                      required
                    >
                      <option value="" disabled>
                        Workspace 선택
                      </option>
                      {activeForgeWorkspaces.map((workspace) => (
                        <option
                          key={workspace.id}
                          value={workspace.id}
                        >
                          {workspace.displayName} ·{" "}
                          {workspace.kind}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    저장소 상대경로
                    <input
                      value={
                        forgeDraft.repositoryRelativePath
                      }
                      onChange={(event) =>
                        updateForgeDraft({
                          repositoryRelativePath:
                            event.target.value,
                        })
                      }
                      placeholder="비우면 workspace 루트"
                      maxLength={4_096}
                    />
                  </label>
                  <label>
                    Source commit SHA
                    <input
                      value={forgeDraft.sourceSha}
                      onChange={(event) =>
                        updateForgeDraft({
                          sourceSha: event.target.value,
                        })
                      }
                      placeholder="40자 또는 64자 commit SHA"
                      pattern="[a-fA-F0-9]{40}|[a-fA-F0-9]{64}"
                      spellCheck={false}
                      autoComplete="off"
                      required
                    />
                  </label>
                  <label>
                    기존 원격 SHA (선택)
                    <input
                      value={forgeDraft.expectedRemoteSha}
                      onChange={(event) =>
                        updateForgeDraft({
                          expectedRemoteSha:
                            event.target.value,
                        })
                      }
                      placeholder="새 branch면 비워 두세요"
                      pattern="[a-fA-F0-9]{40}|[a-fA-F0-9]{64}"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </label>
                </div>
                <p>
                  기존 원격 SHA를 입력하면 정확히 그 commit일 때만
                  갱신합니다. 비워 두면 원격에 없는 새 branch만
                  생성됩니다.
                </p>
              </section>
            )}
            <label>
              제목
              <input
                value={forgeDraft.title}
                onChange={(event) =>
                  updateForgeDraft({
                    title: event.target.value,
                  })
                }
                maxLength={1_000}
                required
              />
            </label>
            <label>
              설명
              <textarea
                value={forgeDraft.description}
                onChange={(event) =>
                  updateForgeDraft({
                    description: event.target.value,
                  })
                }
                maxLength={20_000}
                rows={4}
              />
            </label>
            {forgeDraft.pushResult && (
              <div className="forge-approval-result" role="status">
                <CheckCircle2 size={17} />
                <span>
                  Branch push가 {forgeDraft.pushResult.state} 상태로
                  기록되었습니다. 이제 Draft PR/MR payload를
                  확인하세요.
                </span>
              </div>
            )}
            {forgeDraft.error && (
              <div className="forge-approval-error" role="alert">
                <XCircle size={16} />
                <span>{forgeDraft.error}</span>
              </div>
            )}
            {forgeDraft.preview && (
              <section
                className="forge-payload-review"
                aria-labelledby="forge-payload-heading"
              >
                <div>
                  <strong id="forge-payload-heading">
                    Exact {forgeDraft.preview.riskLevel} payload
                  </strong>
                  <code>{forgeDraft.preview.payloadHash}</code>
                </div>
                <p>
                  배포 증거 봉인 <code>{forgeDraft.preview.evidenceCommitment}</code>
                </p>
                <pre>
                  {JSON.stringify(
                    forgeDraft.preview.action,
                    null,
                    2,
                  )}
                </pre>
                <p>
                  아래 승인 버튼은 이 payload hash, 배포 증거 봉인과 connection revision에만
                  유효합니다. 입력이나 증거가 바뀌면 승인이 즉시 무효화됩니다.
                </p>
              </section>
            )}
            {forgeDraft.result && (
              <div className="forge-approval-result" role="status">
                <CheckCircle2 size={17} />
                <span>
                  Forge action이 {forgeDraft.result.state} 상태로
                  기록되었습니다.
                </span>
                {forgeDraft.result.externalObjectId && (
                  <a
                    href={forgeResultUrl(
                      forgeDraft,
                      activeForgeConnections,
                    )}
                    target="_blank"
                    rel="noreferrer"
                  >
                    변경 요청 열기 <ExternalLink size={13} />
                  </a>
                )}
              </div>
            )}
            <div className="modal-actions">
              <button
                type="button"
                onClick={() => setForgeDraft(undefined)}
                disabled={forgeBusy}
              >
                닫기
              </button>
              {!forgeDraft.preview ? (
                <button
                  className="primary"
                  type="submit"
                  disabled={
                    forgeBusy ||
                    forgeDraft.deploymentProposal?.state === "blocked"
                  }
                >
                  {forgeBusy ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : (
                    <ShieldCheck size={16} />
                  )}
                  {forgeDraft.pushLocalBranch &&
                  !forgeDraft.pushResult
                    ? "Push payload 확인"
                    : "Draft payload 확인"}
                </button>
              ) : (
                <button
                  className="primary"
                  type="button"
                  disabled={
                    forgeBusy ||
                    !forgeDraft.preview.executable ||
                    Boolean(forgeDraft.result)
                  }
                  onClick={() => void executeForgeDraft()}
                >
                  {forgeBusy ? (
                    <LoaderCircle className="spin" size={16} />
                  ) : forgeDraft.preview.action.kind === "push" ? (
                    <ShieldCheck size={16} />
                  ) : (
                    <GitPullRequest size={16} />
                  )}
                  {forgeDraft.preview.action.kind === "push"
                    ? "승인하고 branch push"
                    : "승인하고 Draft PR/MR 생성"}
                </button>
              )}
            </div>
          </form>
        </AccessibleDialog>
      )}
      {pendingSystemApproval && (
        <AccessibleDialog title="PC 정보 조회 승인" onClose={() => setPendingSystemApproval(false)}>
          <div className="modal-icon"><ShieldCheck size={21} /></div>
          <h2>PC 정보 조회를 허용할까요?</h2>
          <p>서버가 내 PC에서 장치, OS, CPU, 메모리, GPU, 디스크, 네트워크 주소, 가동 시간과 Ari 런타임 정보를 읽습니다. 일반 파일 내용, 환경 변수 값, 브라우저 데이터와 자격 증명은 읽지 않습니다.</p>
          <div className="modal-actions">
            <button type="button" onClick={() => setPendingSystemApproval(false)}>거절</button>
            <button className="primary" type="button" onClick={() => { setPendingSystemApproval(false); void sendMessage(undefined, "system.info"); }}>허용하고 실행</button>
          </div>
        </AccessibleDialog>
      )}
      {settingsOpen && (
        <AccessibleDialog title="Ari 설정" onClose={closeSettings} className="settings-dialog">
          <button className="settings-dialog-close" type="button" onClick={closeSettings} aria-label="설정 닫기"><X size={19} /></button>
          <SettingsApp
            embedded
            initialData={
              state.settings && state.registry
                ? {
                    settings: state.settings,
                    modelCatalog: state.modelCatalog,
                    registry: state.registry,
                    workspaces: state.terminalWorkspaces ?? [],
                  }
                : undefined
            }
            activeProjectId={activeProjectId}
            onOpenProjectSettings={(projectId) => {
              const project = state.projects.find(
                (item) => item.id === (projectId ?? activeProjectId),
              );
              if (!project) return;
              if (
                settingsDirty &&
                !window.confirm(
                  "저장하지 않은 설정 변경사항을 버리고 프로젝트 설정을 열까요?",
                )
              ) {
                return;
              }
              setSettingsDirty(false);
              setSettingsOpen(false);
              openProjectSettings(project);
            }}
            onSaved={() => void loadState(true)}
            onDirtyChange={setSettingsDirty}
          />
        </AccessibleDialog>
      )}
    </main>
  );
}

function forgeResultUrl(
  draft: ForgeDraftChangeRequest,
  connections: PublicRegistrySnapshot["forgeConnections"],
): string {
  const connection = connections.find(
    (item) => item.id === draft.connectionId,
  );
  const externalObjectId =
    draft.result?.externalObjectId;
  if (!connection || !externalObjectId) return "#";
  const repository = draft.repositoryExternalId
    .split("/")
    .map(encodeURIComponent)
    .join("/");
  return connection.kind === "github"
    ? `${connection.baseUrl}/${repository}/pull/${encodeURIComponent(
        externalObjectId,
      )}`
    : `${connection.baseUrl}/${repository}/-/merge_requests/${encodeURIComponent(
        externalObjectId,
      )}`;
}

function catalogModelSupports(
  model: SelectableModelCatalogEntry["models"][number],
  mode: "chat" | "work",
) {
  // The fallback keeps the UI safe during a rolling restart with an older
  // bootstrap payload; old catalog entries were Chat-only by contract.
  return (model.modes ?? ["chat"]).includes(mode);
}

function catalogAllowsSensitivity(
  maximum: SelectableModelCatalogEntry["maxSensitivity"] | undefined,
  requested: "public" | "internal" | "confidential",
) {
  const rank = { public: 0, internal: 1, confidential: 2 } as const;
  return rank[requested] <= rank[maximum ?? "confidential"];
}

function catalogModelUnavailableReason(
  provider: SelectableModelCatalogEntry,
  model: SelectableModelCatalogEntry["models"][number],
  mode: "chat" | "work",
  sensitivity: "public" | "internal" | "confidential",
) {
  if (!catalogModelSupports(model, mode)) {
    return mode === "work"
      ? "Work에 필요한 기획·리서치·분석·검증·종합 역할을 모두 지원하지 않습니다."
      : "현재 Chat 모드를 지원하지 않는 모델입니다.";
  }
  if (!catalogAllowsSensitivity(provider.maxSensitivity, sensitivity)) {
    const labels = {
      public: "공개(public)",
      internal: "내부(internal)",
      confidential: "기밀(confidential)",
    } as const;
    return `프로젝트는 ${labels[sensitivity]} 데이터지만 이 공급자는 ${labels[provider.maxSensitivity]} 데이터까지만 허용됩니다.`;
  }
  return undefined;
}

function permissionLabel(permission: "ask" | "auto" | "full" | "deny") {
  return ({ ask: "승인 요청", auto: "나 대신 승인", full: "전체 권한", deny: "권한 차단" })[permission];
}

function PermissionOption({
  mode,
  current,
  title,
  description,
  onSelect,
}: {
  mode: "ask" | "auto" | "full";
  current: "ask" | "auto" | "full" | "deny";
  title: string;
  description: string;
  onSelect: () => void;
}) {
  return (
    <button type="button" className="permission-option" role="menuitemradio" aria-checked={current === mode} onClick={onSelect}>
      <ShieldCheck size={24} /><span><strong>{title}</strong><small>{description}</small></span>{current === mode && <Check size={20} />}
    </button>
  );
}

function ThreadMenu({
  thread,
  projects,
  close,
  updateThread,
  exportData,
  rename,
  move,
  remove,
}: {
  thread: ThreadView;
  projects: ProjectView[];
  close: () => void;
  updateThread: (threadId: string, body: Record<string, unknown>) => Promise<void>;
  exportData: (scope: "thread", id: string, format: "json" | "markdown") => Promise<void>;
  rename: () => void;
  move: () => void;
  remove: () => void;
}) {
  return (
    <div className="project-menu thread-menu" role="menu" aria-label={`${thread.title} 대화 설정`} onKeyDown={(event) => handleMenuKeys(event, close)}>
      <button autoFocus type="button" role="menuitem" onClick={() => { void updateThread(thread.id, { pinned: !thread.pinnedAt }); close(); }}><Pin size={16} />{thread.pinnedAt ? "고정 해제" : "대화 고정"}</button>
      <button type="button" role="menuitem" onClick={rename}><Pencil size={16} />대화 이름 변경</button>
      <button type="button" role="menuitem" disabled={projects.length < 2} title={projects.length < 2 ? "이동할 다른 활성 프로젝트가 없습니다." : undefined} onClick={move}><Folder size={16} />다른 프로젝트로 이동</button>
      <button type="button" role="menuitem" onClick={() => { void updateThread(thread.id, { archived: thread.status !== "archived" }); close(); }}><Archive size={16} />{thread.status === "archived" ? "대화 복원" : "대화 보관"}</button>
      <button type="button" role="menuitem" onClick={() => { void exportData("thread", thread.id, "json"); close(); }}><FileText size={16} />JSON 내보내기</button>
      <button type="button" role="menuitem" onClick={() => { void exportData("thread", thread.id, "markdown"); close(); }}><FileText size={16} />Markdown 내보내기</button>
      <button type="button" role="menuitem" className="danger" onClick={remove}><Trash2 size={16} />대화 삭제</button>
    </div>
  );
}

function RunWorkbenchSurface({
  run,
  now,
  orchestration,
  registry,
  providers,
  usage,
  enabledProviders,
  diagnosingProviders,
  onDiagnoseProviders,
  onOpenArtifact,
  onClose,
}: {
  run?: RunView;
  now: number;
  orchestration?: OrchestrationView;
  registry?: PublicRegistrySnapshot;
  providers: ProviderView[];
  usage?: BootstrapState["usage"];
  enabledProviders: number;
  diagnosingProviders: boolean;
  onDiagnoseProviders: () => void;
  onOpenArtifact: (attemptId: string, artifactPath: string) => void;
  onClose: () => void;
}) {
  const hasMeasuredUsage = (usage?.measuredRequests ?? 0) > 0;
  const hasMeasuredCost = (usage?.costMeasuredRequests ?? 0) > 0;
  return (
    <div className="run-workbench-surface">
      <div className="inspector-header">
        <div>
          <Activity size={17} />
          <strong>실행 상태</strong>
        </div>
        <button
          className="icon-button"
          onClick={onClose}
          aria-label="실행 패널 닫기"
        >
          <X size={17} />
        </button>
      </div>
      <div className="inspector-scroll">
        {run ? (
          <RunInspector
            run={run}
            now={now}
            onOpenArtifact={onOpenArtifact}
            orchestration={orchestration}
            registry={registry}
          />
        ) : (
          <div className="inspector-empty">
            <div>
              <Waypoints size={22} />
            </div>
            <strong>Work 실행이 없습니다</strong>
            <p>
              Work 모드에서 목표를 맡기면 계획, 하위 Agent, 진행 상황이
              여기에 표시됩니다.
            </p>
          </div>
        )}
        <div className="provider-panel">
          <div className="panel-heading provider-heading">
            <span>모델 경로</span>
            <div>
              <span>{enabledProviders}/{providers.length}</span>
              <button
                type="button"
                onClick={onDiagnoseProviders}
                disabled={diagnosingProviders}
                aria-busy={diagnosingProviders}
              >
                {diagnosingProviders && (
                  <LoaderCircle className="spin" size={11} />
                )}
                {diagnosingProviders ? "점검 중" : "연결 점검"}
              </button>
            </div>
          </div>
          {providers.map((provider) => {
            const checkedAt = formatCheckedAt(provider.checkedAt);
            const detail = providerDetail(provider);
            return (
              <div className="provider-row" key={provider.id}>
                <span
                  className={`provider-dot ${provider.status}`}
                  aria-hidden="true"
                />
                <div className="provider-copy">
                  <strong>{provider.label}</strong>
                  <span className="provider-detail" title={detail}>
                    {detail}
                  </span>
                  {(provider.latencyMs !== undefined || checkedAt) && (
                    <small>
                      {provider.latencyMs !== undefined &&
                        `${provider.latencyMs.toLocaleString()}ms`}
                      {provider.latencyMs !== undefined && checkedAt && " · "}
                      {checkedAt && `${checkedAt} 점검`}
                    </small>
                  )}
                </div>
                <span className={`provider-state ${provider.status}`}>
                  {providerStatusLabel(provider.status)}
                </span>
              </div>
            );
          })}
        </div>
        <div className="usage-card">
          <div className="usage-title">
            <Gauge size={16} />
            <strong>이번 로컬 저장소</strong>
          </div>
          <dl>
            <div><dt>요청</dt><dd>{usage?.requests ?? 0}</dd></div>
            <div><dt>토큰 측정</dt><dd>{usage?.measuredRequests ?? 0}/{usage?.requests ?? 0}</dd></div>
            <div><dt>비용 측정</dt><dd>{usage?.costMeasuredRequests ?? 0}/{usage?.requests ?? 0}</dd></div>
            <div><dt>입력 토큰</dt><dd>{hasMeasuredUsage ? (usage?.inputTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>출력 토큰</dt><dd>{hasMeasuredUsage ? (usage?.outputTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>전체 토큰</dt><dd>{hasMeasuredUsage ? (usage?.totalTokens ?? 0).toLocaleString() : "측정 불가"}</dd></div>
            <div><dt>API 비용</dt><dd>{hasMeasuredCost ? `$${(usage?.estimatedCostUsd ?? 0).toFixed(3)}` : "측정 불가"}</dd></div>
            <div><dt>토큰 출처</dt><dd>{usage?.sources?.join(", ") || "unavailable"}</dd></div>
            <div><dt>비용 출처</dt><dd>{usage?.costSources?.join(", ") || "unavailable"}</dd></div>
            {(usage?.estimates?.length ?? 0) > 0 && (
              <div className="usage-estimate-row">
                <dt>추정 근거</dt>
                <dd>
                  {usage?.estimates
                    ?.map(
                      (estimate) =>
                        `${estimate.kind === "tokens" ? "토큰" : "비용"}: ${estimateMethodLabel(estimate.method)} · 신뢰도 ${estimateConfidenceLabel(estimate.confidence)} (${estimate.requests}회)`,
                    )
                    .join(", ")}
                </dd>
              </div>
            )}
          </dl>
          {(usage?.byProvider?.length ?? 0) > 0 && (
            <div className="usage-breakdown">
              <span>Provider별 사용량</span>
              {usage?.byProvider?.map((entry) => (
                <div className="usage-provider-row" key={entry.provider}>
                  <div>
                    <strong>{entry.provider}</strong>
                    <small>
                      {(entry.unavailableRequests ??
                        Math.max(
                          0,
                          entry.requests - (entry.measuredRequests ?? 0),
                        )) > 0
                        ? `${(entry.measuredRequests ?? 0).toLocaleString()}/${entry.requests.toLocaleString()}회 측정`
                        : `${entry.requests.toLocaleString()}회`}
                    </small>
                  </div>
                  <span>
                    {(entry.measuredRequests ?? 0) > 0
                      ? `${entry.totalTokens.toLocaleString()} tokens`
                      : "측정 불가"}
                  </span>
                  <b
                    title={`${entry.costMeasuredRequests ?? 0}/${entry.requests}회 비용 측정`}
                  >
                    {(entry.costMeasuredRequests ?? 0) > 0
                      ? `$${entry.estimatedCostUsd.toFixed(3)}${(entry.costMeasuredRequests ?? 0) < entry.requests ? ` · ${entry.costMeasuredRequests ?? 0}/${entry.requests}` : ""}`
                      : "측정 불가"}
                  </b>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function WorkRunCard({
  run,
  onApprove,
  onRespondClarification,
  onRevise,
  onReject,
  onCancel,
  onOpenDetails,
  onForge,
  forgeAvailable,
  busy,
}: {
  run: RunView;
  onApprove: () => void;
  onRespondClarification: (answer: string) => void;
  onRevise: () => void;
  onReject: () => void;
  onCancel: () => void;
  onOpenDetails: () => void;
  onForge: () => void;
  forgeAvailable: boolean;
  busy: boolean;
}) {
  const [clarificationAnswer, setClarificationAnswer] = useState("");
  const tasks = runTasks(run);
  const visualStatus = run.completion?.outcome === "needs_review"
    ? "needs-review"
    : run.status;
  return (
    <section className="work-card">
      <header>
        <div className={`run-status-icon ${visualStatus}`}><StatusIcon status={visualStatus} /></div>
        <div><span>ARI WORK</span><h2>{runHeadline(run)}</h2></div>
        <span className={`status-badge ${visualStatus}`}>{runStatusLabel(run)}</span>
      </header>
      {run.planOrigin === "recovered" && !run.completion && (
        <div className="work-assessment needs-review" role="status">
          모델 계획 형식 오류를 자동 복구했습니다. 승인 전에 작업 범위를 확인하세요.
        </div>
      )}
      {run.clarification && (
        <form
          className="clarification-card"
          onSubmit={(event) => {
            event.preventDefault();
            const answer = clarificationAnswer.trim();
            if (answer && run.clarification?.state === "open" && !busy) {
              onRespondClarification(answer);
            }
          }}
        >
          <div className="clarification-heading">
            <MessageSquareText size={17} />
            <div>
              <strong>업무 범위를 확인해 주세요</strong>
              <span>답변을 받은 뒤 Ari가 실행 계획을 완성합니다.</span>
            </div>
          </div>
          <p>{run.clarification.question}</p>
          <div className="clarification-response">
            <label htmlFor={`clarification-${run.clarification.gateId}`}>
              답변
            </label>
            <textarea
              id={`clarification-${run.clarification.gateId}`}
              value={clarificationAnswer}
              onChange={(event) => setClarificationAnswer(event.target.value)}
              maxLength={4_000}
              rows={3}
              disabled={busy || run.clarification.state === "answering"}
              placeholder="필요한 범위나 기준을 입력하세요"
            />
            <button
              type="submit"
              disabled={
                busy ||
                run.clarification.state === "answering" ||
                !clarificationAnswer.trim()
              }
            >
              {busy || run.clarification.state === "answering" ? (
                <LoaderCircle className="spin" size={15} />
              ) : (
                <ArrowUp size={15} />
              )}
              답변하고 계획 계속
            </button>
          </div>
        </form>
      )}
      {run.completion && run.completion.outcome !== "completed" && (
        <div className={`work-assessment ${run.completion.outcome}`} role="status">
          <strong>{run.completion.outcome === "needs_review" ? "결과 검토가 필요합니다" : "완료 조건을 충족하지 못했습니다"}</strong>
          <ul>{run.completion.notes.map((note) => <li key={note}>{note}</li>)}</ul>
        </div>
      )}
      {run.plan && !Array.isArray(run.plan) && run.plan.summary && <p className="plan-summary">{run.plan.summary}</p>}
      <div className="task-list">
        {tasks.map((task, index) => (
          <div className={`task-item ${task.status}`} key={task.id}>
            <div className="task-index">{task.status === "completed" ? <Check size={14} /> : index + 1}</div>
            <div><strong>{task.title}</strong><p>{task.description}</p><span>{taskAgentLabel(task)}</span></div>
            <StatusIcon status={task.status} />
          </div>
        ))}
      </div>
      <div className="work-card-details-row">
        <button type="button" onClick={onOpenDetails}>
          <Activity size={15} />
          {terminalRunStatuses.has(run.status) ? "Agent 실행 결과 보기" : "Agent 진행상황 보기"}
          <ChevronRight size={15} />
        </button>
        {run.status === "completed" &&
          (!run.completion ||
            run.completion.outcome === "completed") && (
            <button
              type="button"
              onClick={onForge}
              title={
                forgeAvailable
                  ? "검증된 결과의 Draft PR/MR을 준비합니다."
                  : "Settings에서 GitHub 또는 GitLab 연결이 필요합니다."
              }
            >
              <GitPullRequest size={15} />
              {forgeAvailable
                ? "Draft PR/MR 준비"
                : "Git 저장소 연결 필요"}
              <ChevronRight size={15} />
            </button>
          )}
      </div>
      {run.status === "awaiting_approval" && (
        <div className="approval-row">
          <div><ShieldCheck size={17} /><span>계획만 승인합니다. 외부 변경은 별도 승인을 요청합니다.</span></div>
          <div className="approval-actions">
            <button type="button" className="secondary" onClick={onRevise} disabled={busy}><Pencil size={15} />수정 요청</button>
            <button type="button" className="secondary danger-text" onClick={onReject} disabled={busy}><X size={15} />거절</button>
            <button type="button" onClick={onApprove} disabled={busy}>{busy ? <LoaderCircle className="spin" size={16} /> : <Check size={16} />} 승인하고 실행</button>
          </div>
        </div>
      )}
      {!terminalRunStatuses.has(run.status) && run.status !== "awaiting_approval" && <button className="cancel-run" onClick={onCancel}><Square size={12} fill="currentColor" /> 실행 중지</button>}
    </section>
  );
}

function RunInspector({
  run,
  now,
  onOpenArtifact,
  orchestration,
  registry,
}: {
  run: RunView;
  now: number;
  onOpenArtifact: (
    attemptId: string,
    artifactPath: string,
  ) => void;
  orchestration?: OrchestrationView;
  registry?: PublicRegistrySnapshot;
}) {
  const tasks = runTasks(run);
  const completedTasks = tasks.filter((task) => task.status === "completed").length;
  const mainAgent = run.mainAgent;
  const planningAgent = run.planningAgent;
  const verification = run.completion?.verification;
  const verificationAssignment = run.verificationAssignment;
  const [copied, setCopied] = useState(false);

  async function copyFinalResult() {
    if (!run.result) return;
    try {
      await navigator.clipboard.writeText(run.result);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="run-inspector">
      <div className="run-overview">
        <span className={`status-badge ${run.completion?.outcome === "needs_review" ? "needs-review" : run.status}`}>{runStatusLabel(run)}</span>
        <h3>{run.objective}</h3>
        <p>{completedTasks}/{tasks.length} 단계 완료{run.startedAt ? ` · ${elapsedLabel(run.startedAt, run.completedAt ? new Date(run.completedAt).getTime() : now)}` : ""}</p>
        <div
          className="progress"
          role="progressbar"
          aria-label="업무 진행률"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={tasks.length ? Math.round((completedTasks / tasks.length) * 100) : 0}
        >
          <span style={{ width: `${tasks.length ? (completedTasks / tasks.length) * 100 : 8}%` }} />
        </div>
      </div>

      <section className="inspector-section" aria-labelledby="main-agent-heading">
        <div className="panel-heading"><span id="main-agent-heading">Main Agent</span><Bot size={14} /></div>
        <div className="agent-main-card">
          <div className="agent-card-heading">
            <span className="agent-avatar"><Bot size={16} /></span>
            <div>
              <strong>{mainAgent?.displayName ?? "Ari Main Agent"}</strong>
              <small>{planningAgent ? "지휘 · 최종 응답" : "계획 · 지휘 · 최종 응답"}</small>
            </div>
          </div>
          <div className="agent-provenance">
            <span>{mainAgent?.provider ?? run.provider ?? "공급자 정보 없음"}</span>
            <span>{mainAgent?.model ?? run.model ?? "모델 정보 없음"}</span>
            {mainAgent?.reasoningEffort && <span>추론 {reasoningEffortLabels[mainAgent.reasoningEffort]}</span>}
            {mainAgent?.agentDefinitionRevision !== undefined && <span>rev {mainAgent.agentDefinitionRevision}</span>}
          </div>
        </div>
      </section>

      {planningAgent && (
        <section className="inspector-section" aria-labelledby="planning-agent-heading">
          <div className="panel-heading"><span id="planning-agent-heading">Planning Agent</span><Bot size={14} /></div>
          <div className="agent-main-card">
            <div className="agent-card-heading">
              <span className="agent-avatar"><Bot size={16} /></span>
              <div>
                <strong>{planningAgent.displayName}</strong>
                <small>요청 분석 · 실행 계획</small>
              </div>
            </div>
            <div className="agent-provenance">
              <span>{planningAgent.provider ?? "공급자 정보 없음"}</span>
              <span>{planningAgent.model ?? "모델 정보 없음"}</span>
              {planningAgent.reasoningEffort && <span>추론 {reasoningEffortLabels[planningAgent.reasoningEffort]}</span>}
              {planningAgent.agentDefinitionRevision !== undefined && <span>rev {planningAgent.agentDefinitionRevision}</span>}
            </div>
          </div>
        </section>
      )}

      {tasks.length > 0 && <TaskDag tasks={tasks} />}

      <section className="inspector-section" aria-labelledby="child-agents-heading">
        <div className="panel-heading"><span id="child-agents-heading">하위 Agent</span><span>{tasks.length}</span></div>
        <div className="agent-execution-list">
          {tasks.map((task) => {
            const taskEnd = task.completedAt ? new Date(task.completedAt).getTime() : now;
            return (
              <details className={`agent-execution-card ${task.status}`} key={task.id}>
                <summary>
                  <span className="agent-task-status"><StatusIcon status={task.status} /></span>
                  <span className="agent-task-copy">
                    <strong>{task.agent ?? task.role ?? "Specialist Agent"}</strong>
                    <small>{task.title} · 역할 {agentRoleLabel(task.role)}</small>
                  </span>
                  <span className="agent-task-state">{taskStatusLabel(task.status)}</span>
                  <ChevronDown className="agent-expand-icon" size={14} />
                </summary>
                <div className="agent-execution-detail">
                  {task.description && <p>{task.description}</p>}
                  <div className="agent-provenance">
                    {task.role && <span>역할 {agentRoleLabel(task.role)}</span>}
                    {task.provider && <span>{task.provider}</span>}
                    {task.model && <span>{task.model}</span>}
                    {task.reasoningEffort && <span>추론 {reasoningEffortLabels[task.reasoningEffort]}</span>}
                    {task.toolGrant?.includes("web-search") && <span>Web Search 허용</span>}
                    {task.runtimeSession && <span title={task.runtimeSession.sessionId}>Agent Host 완료</span>}
                    {task.agentDefinitionRevision !== undefined && <span>rev {task.agentDefinitionRevision}</span>}
                    {task.startedAt && <span>{elapsedLabel(task.startedAt, taskEnd)}</span>}
                  </div>
                  {task.evidence?.some((item) => item.kind === "web-search" && item.sources.length > 0) && (
                    <div className="agent-evidence">
                      <span>검색 출처</span>
                      <ul>
                        {task.evidence.flatMap((item) => item.sources).map((source) => (
                          <li key={source.url}>
                            <a href={source.url} target="_blank" rel="noreferrer">
                              <span>{source.domain}</span><ExternalLink size={11} aria-hidden="true" />
                            </a>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {task.worktreeResult && (
                    <div className="agent-artifacts">
                      <div>
                        <span>Coder 산출물</span>
                        <code title={task.worktreeResult.commitSha}>
                          commit {task.worktreeResult.commitSha.slice(0, 10)}
                        </code>
                      </div>
                      <small title={task.worktreeResult.branchName}>
                        {task.worktreeResult.branchName}
                      </small>
                      <ul>
                        {task.worktreeResult.artifacts.map((artifact) => (
                          <li key={artifact.artifactId}>
                            <FileText size={13} aria-hidden="true" />
                            <button
                              type="button"
                              title={`${artifact.path} 미리보기`}
                              onClick={() =>
                                onOpenArtifact(
                                  task.worktreeResult!.attemptId,
                                  artifact.path,
                                )}
                            >
                              {artifact.path}
                            </button>
                            <small>{formatByteCount(artifact.byteCount)}</small>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {task.result && <div className="agent-output"><span>Agent 결과</span><pre>{task.result}</pre></div>}
                  {task.error && <div className="agent-output error"><span>실패 원인</span><pre>{task.error}</pre></div>}
                  {!task.result && !task.error && <p className="agent-output-pending">{taskStatusDescription(task.status)}</p>}
                </div>
              </details>
            );
          })}
          {tasks.length === 0 && <p className="empty-list">계획 승인을 기다리거나 하위 업무를 준비하고 있습니다.</p>}
        </div>
      </section>

      {orchestration && (
        <HostOrchestrationLedger
          orchestration={orchestration}
          registry={registry}
          now={now}
        />
      )}

      <section className="inspector-section" aria-labelledby="verification-heading">
        <div className="panel-heading"><span id="verification-heading">품질 검증</span><ShieldCheck size={14} /></div>
        <div className={`verification-card ${verification?.status ?? verificationAssignment?.status ?? "pending"}`}>
          <div>
            <StatusIcon status={verification?.status === "passed" ? "completed" : verification?.status === "failed" || verification?.status === "invalid" || verificationAssignment?.status === "unavailable" ? "failed" : "pending"} />
            <strong>{verification?.agent ?? verificationAssignment?.agent ?? "Verification Agent"}</strong>
            <span>{verificationStatusLabel(verification?.status, verificationAssignment?.status)}</span>
          </div>
          <div className="agent-provenance">
            {(verification?.provider ?? verificationAssignment?.provider) && <span>{verification?.provider ?? verificationAssignment?.provider}</span>}
            {(verification?.model ?? verificationAssignment?.model) && <span>{verification?.model ?? verificationAssignment?.model}</span>}
            {verificationAssignment?.reasoningEffort && <span>추론 {reasoningEffortLabels[verificationAssignment.reasoningEffort]}</span>}
          </div>
          {verification?.notes && verification.notes.length > 0 && <ul>{verification.notes.map((note) => <li key={note}>{note}</li>)}</ul>}
        </div>
      </section>

      {(run.result || run.error) && (
        <section className="inspector-section" aria-labelledby="final-result-heading">
          <div className="panel-heading inspector-result-heading">
            <span id="final-result-heading">최종 결과</span>
            {run.result && <button type="button" onClick={() => void copyFinalResult()} aria-label="최종 결과 복사"><Copy size={13} />{copied ? "복사됨" : "복사"}</button>}
          </div>
          <div className={`final-result-card ${run.error && !run.result ? "error" : ""}`}>
            <pre>{run.result ?? run.error}</pre>
          </div>
          <span className="sr-only" aria-live="polite">{copied ? "최종 결과를 클립보드에 복사했습니다." : ""}</span>
        </section>
      )}

      <details className="timeline inspector-timeline">
        <summary className="panel-heading"><span>타임라인 · {(run.events ?? []).length}</span><Clock3 size={14} /></summary>
        <div className="timeline-events">
          {(run.events ?? []).slice().reverse().map((event) => (
            <div className="timeline-event" key={event.id}>
              <span className="timeline-dot" />
              <div><strong>{event.label ?? event.type ?? "진행"}</strong><p>{event.message}</p><time>{formatTime(event.createdAt)}</time></div>
            </div>
          ))}
          {(run.events ?? []).length === 0 && <p className="empty-list">첫 실행 이벤트를 기다리고 있습니다.</p>}
        </div>
      </details>
    </div>
  );
}

function TaskDag({ tasks }: { tasks: TaskView[] }) {
  const levels = taskDagLevels(tasks);
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  return (
    <section
      className="inspector-section task-dag-section"
      aria-labelledby="task-dag-heading"
    >
      <div className="panel-heading">
        <span id="task-dag-heading">Task DAG</span>
        <span>{levels.length} stages</span>
      </div>
      <div className="task-dag" aria-label="Task 의존성 그래프">
        {levels.map((level, levelIndex) => (
          <div className="task-dag-stage" key={`stage:${levelIndex}`}>
            <span className="task-dag-stage-label">Stage {levelIndex + 1}</span>
            {level.map((task) => {
              const dependencies = (task.dependsOn ?? [])
                .map((id) => taskById.get(id)?.title ?? id)
                .join(", ");
              return (
                <article className={`task-dag-node ${task.status}`} key={task.id}>
                  <span className="task-dag-status">
                    <StatusIcon status={task.status} />
                  </span>
                  <div>
                    <strong>{task.title}</strong>
                    <small>{taskAgentLabel(task)}</small>
                    <span>{taskStatusLabel(task.status)}</span>
                    {dependencies && (
                      <em title={dependencies}>선행: {dependencies}</em>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ))}
      </div>
    </section>
  );
}

function taskDagLevels(tasks: TaskView[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const levelById = new Map<string, number>();
  const visiting = new Set<string>();
  const levelOf = (task: TaskView): number => {
    const stored = levelById.get(task.id);
    if (stored !== undefined) return stored;
    if (visiting.has(task.id)) return 0;
    visiting.add(task.id);
    const dependencies = (task.dependsOn ?? [])
      .map((id) => byId.get(id))
      .filter((item): item is TaskView => Boolean(item));
    const level = dependencies.length
      ? Math.max(...dependencies.map(levelOf)) + 1
      : 0;
    visiting.delete(task.id);
    levelById.set(task.id, level);
    return level;
  };
  const levels: TaskView[][] = [];
  for (const task of tasks) {
    const level = Math.min(levelOf(task), tasks.length);
    (levels[level] ??= []).push(task);
  }
  return levels.filter(Boolean);
}

function HostOrchestrationLedger({
  orchestration,
  registry,
  now,
}: {
  orchestration: OrchestrationView;
  registry?: PublicRegistrySnapshot;
  now: number;
}) {
  const taskById = new Map(
    orchestration.tasks.map((task) => [task.taskId, task]),
  );
  const settledUsage = orchestration.usage.filter(
    (usage) => usage.state === "settled",
  );
  return (
    <section
      className="inspector-section"
      aria-labelledby="host-orchestration-heading"
    >
      <div className="panel-heading">
        <span id="host-orchestration-heading">Host 실행 원장</span>
        <span>{orchestration.attempts.length}</span>
      </div>
      <div className="agent-provenance">
        <span>Run rev {orchestration.run.revisionNumber}</span>
        <span>{taskStatusLabel(orchestration.run.state)}</span>
        <span>사용량 {settledUsage.length}/{orchestration.usage.length} 정산</span>
        {orchestration.run.budgetLimitMicrousd !== undefined && (
          <span>
            예산 {(orchestration.run.budgetSettledMicrousd / 1_000_000).toFixed(4)} /
            {" "}{(orchestration.run.budgetLimitMicrousd / 1_000_000).toFixed(4)} USD
          </span>
        )}
      </div>
      <div className="agent-execution-list">
        {orchestration.attempts.map((attempt) => {
          const task = taskById.get(attempt.taskId);
          const agent = registry?.agentDefinitions.find(
            (candidate) =>
              candidate.id === attempt.agentDefinitionId &&
              candidate.revision === attempt.agentDefinitionRevision,
          );
          const model = registry?.modelProfiles.find(
            (candidate) =>
              candidate.id === attempt.modelProfileId &&
              candidate.revision === attempt.modelProfileRevision,
          );
          const provider = registry?.providerConnections.find(
            (candidate) =>
              candidate.id === attempt.providerConnectionId &&
              candidate.revision === attempt.providerConnectionRevision,
          );
          const runtimeProfile = registry?.runtimeProfiles.find(
            (candidate) =>
              candidate.id === attempt.runtimeProfileId &&
              candidate.revision === attempt.runtimeProfileRevision,
          );
          const usage = settledUsage.find(
            (candidate) => candidate.attemptId === attempt.attemptId,
          );
          const finishedAt = attempt.terminalAt
            ? new Date(attempt.terminalAt).getTime()
            : now;
          return (
            <details
              className={`agent-execution-card ${attempt.state}`}
              key={attempt.attemptId}
            >
              <summary>
                <span className="agent-task-status">
                  <StatusIcon status={attempt.state} />
                </span>
                <span className="agent-task-copy">
                  <strong>{agent?.displayName ?? attempt.agentDefinitionId}</strong>
                  <small>
                    역할 {agentRoleLabel(task?.role)} · attempt {attempt.attemptNumber}
                    {" · "}
                    {provider?.displayName ?? attempt.providerConnectionId}
                    {" · "}
                    {model?.modelId ?? attempt.modelProfileId}
                    {runtimeProfile?.displayName
                      ? ` · ${runtimeProfile.displayName}`
                      : ""}
                  </small>
                </span>
                <span className="agent-task-state">
                  {taskStatusLabel(attempt.state)}
                </span>
                <ChevronDown className="agent-expand-icon" size={14} />
              </summary>
              <div className="agent-execution-detail">
                <div className="agent-provenance">
                  <span>
                    {provider?.displayName ??
                      runtimeProfile?.displayName ??
                      attempt.providerConnectionId}
                  </span>
                  <span>{model?.modelId ?? attempt.modelProfileId}</span>
                  <span>추론 {reasoningEffortLabels[attempt.reasoningEffort]}</span>
                  <span>Agent rev {attempt.agentDefinitionRevision}</span>
                  <span>Model rev {attempt.modelProfileRevision}</span>
                  <span>{elapsedLabel(attempt.createdAt, finishedAt)}</span>
                </div>
                {usage ? (
                  <p className="agent-output-pending">
                    사용량 {usage.source}
                    {usage.totalTokens !== undefined
                      ? ` · ${usage.totalTokens.toLocaleString()} tokens`
                      : " · token 측정 불가"}
                    {usage.costMicrousd !== undefined
                      ? ` · ${(usage.costMicrousd / 1_000_000).toFixed(6)} USD`
                      : ""}
                  </p>
                ) : (
                  <p className="agent-output-pending">사용량 정산 대기</p>
                )}
                {attempt.failureCode && (
                  <div className="agent-output error">
                    <span>실패 코드</span>
                    <pre>{attempt.failureCode}</pre>
                  </div>
                )}
              </div>
            </details>
          );
        })}
        {orchestration.attempts.length === 0 && (
          <p className="empty-list">승인 후 Host dispatch를 기다리고 있습니다.</p>
        )}
      </div>
    </section>
  );
}

function taskStatusLabel(status: string) {
  const labels: Record<string, string> = {
    planning: "계획 중",
    "awaiting-approval": "승인 대기",
    pending: "대기",
    ready: "실행 가능",
    blocked: "선행 작업 대기",
    dispatching: "할당 중",
    dispatched: "할당됨",
    reserved: "예약됨",
    queued: "대기열",
    running: "실행 중",
    waiting: "응답 대기",
    verifying: "검증 중",
    synthesizing: "최종 응답 작성",
    completed: "완료",
    failed: "실패",
    skipped: "건너뜀",
    cancelled: "취소",
    interrupted: "중단",
    stale: "만료됨",
    paused: "일시 중지",
  };
  return labels[status] ?? status;
}

function formatByteCount(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function taskStatusDescription(status: string) {
  if (status === "pending" || status === "queued") return "Agent가 실행 순서를 기다리고 있습니다.";
  if (status === "running") return "Agent가 결과를 작성하고 있습니다.";
  if (status === "cancelled") return "이 작업은 취소되었습니다.";
  if (status === "skipped") return "선행 작업 상태로 인해 실행하지 않았습니다.";
  return "저장된 Agent 결과가 없습니다.";
}

function verificationStatusLabel(
  completedStatus?: WorkCompletionAssessment["verification"]["status"],
  assignmentStatus?: RunView["verificationAssignment"] extends infer T
    ? T extends { status: infer S } ? S : never
    : never,
) {
  if (completedStatus === "passed") return "검증 통과";
  if (completedStatus === "failed") return "검증 실패";
  if (completedStatus === "invalid") return "검증 응답 오류";
  if (completedStatus === "unavailable" || assignmentStatus === "unavailable") return "사용 가능한 검증 Agent 없음";
  if (assignmentStatus === "assigned") return "검증 Agent 배정됨";
  if (assignmentStatus === "compatibility") return "호환 검증 경로";
  return "검증 대기";
}

function statusLabel(status: RunStatus) {
  const labels: Record<RunStatus, string> = {
    planning: "계획 중",
    awaiting_approval: "승인 대기",
    queued: "대기 중",
    running: "실행 중",
    verifying: "검증 중",
    synthesizing: "정리 중",
    completed: "완료",
    failed: "실패",
    cancelled: "취소됨",
    interrupted: "중단됨",
  };
  return labels[status];
}

function runStatusLabel(run: RunView) {
  return run.completion?.outcome === "needs_review" ? "검토 필요" : statusLabel(run.status);
}

function runHeadline(run: RunView) {
  if (run.completion?.outcome === "needs_review") return "결과 검토가 필요합니다";
  if (run.status === "awaiting_approval") return "실행 계획을 준비했습니다";
  if (run.status === "completed") return "업무를 완료했습니다";
  if (run.status === "failed") return "업무를 완료하지 못했습니다";
  if (run.status === "cancelled") return "업무가 취소되었습니다";
  if (run.status === "interrupted") return "업무 실행이 중단되었습니다";
  return "업무를 진행하고 있습니다";
}

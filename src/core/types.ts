import type {
  AgentDefinition,
  AgentSession,
  ExecutionSnapshot,
  ForgeConnection,
  ModelProfile,
  ProviderConnection,
  RuntimeProfile,
  RegistryAuditEvent,
  WorkspaceBinding,
} from "./registry";

export type IsoDateTime = string;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type Role =
  | "main"
  | "planner"
  | "researcher"
  | "coder"
  | "tester"
  | "architect"
  | "usage-monitor"
  | "deployer"
  | "analyst"
  | "verifier"
  | "synthesizer";

export type RunMode = "chat" | "work";
export type Sensitivity = "public" | "internal" | "confidential";
export type ReasoningEffort =
  | "auto"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export interface SelectableModelCatalogEntry {
  id: string;
  label: string;
  ownerType: "provider" | "runtime";
  kind: string;
  source: "registered" | "demo";
  /** Highest project sensitivity this adapter is allowed to receive. */
  maxSensitivity: Sensitivity;
  models: Array<{
    id: string;
    label: string;
    reasoningEfforts: ReasoningEffort[];
    /** Modes that pass both adapter-role and model-capability preflight. */
    modes: RunMode[];
  }>;
}

export interface ResolvedModelSelection {
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  source: "settings" | "agent" | "catalog" | "demo";
  agentDefinitionId?: string;
  agentDefinitionRevision?: number;
  agentDisplayName?: string;
}
export type ChatMessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatMessageRole;
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export type UsageSource = "provider_reported" | "cli_reported" | "estimated" | "unavailable";
export type CostSource = "provider_reported" | "configured_estimate" | "unavailable";
export type EstimateConfidence = "low" | "medium" | "high";

export interface EstimateMetadata {
  /** Stable, non-secret identifier for the calculation method. */
  method: string;
  confidence: EstimateConfidence;
}

export interface WebSearchEvidenceSource {
  url: string;
  domain: string;
}

export interface WebSearchEvidence {
  kind: "web-search";
  status: "completed";
  sources: WebSearchEvidenceSource[];
}

export type ModelEvidence = WebSearchEvidence;

export interface ModelResponse {
  id: string;
  provider: string;
  model: string;
  text: string;
  finishReason: string;
  usage: ModelUsage;
  usageSource?: UsageSource;
  costSource?: CostSource;
  usageEstimate?: EstimateMetadata;
  costEstimate?: EstimateMetadata;
  evidence?: ModelEvidence[];
  /** Safe Host Runtime provenance; prompt, path and policy hashes stay server-only. */
  runtimeSession?: {
    sessionId: string;
    generation: number;
    state: "completed";
  };
  /** Safe Host-owned Coder result; absolute paths and file contents are excluded. */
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
  raw?: unknown;
}

export interface WorkTask {
  id: string;
  title: string;
  description: string;
  role: Role;
  dependsOn: string[];
}

export interface WorkPlan {
  summary: string;
  tasks: WorkTask[];
}

export interface ProviderReadiness {
  id: string;
  configured: boolean;
  ready: boolean;
  reason?: string;
  models?: string[];
}

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  sensitivity: Sensitivity;
  status: ProjectStatus;
  agentTemplateBinding?: ProjectAgentTemplateBinding;
  pinnedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

/** Immutable package pins captured when an AC-08 project template is applied. */
export interface ProjectAgentTemplateBinding {
  schemaVersion: 1;
  projectTemplateId: string;
  projectTemplateVersion: number;
  teamTemplateId: string;
  teamTemplateVersion: number;
  rolePackages: Array<{
    role: string;
    packageId: string;
    digestSha256: string;
  }>;
}

export type ProjectStatus = "active" | "archived";
export type ThreadStatus = "active" | "archived";

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  mode: RunMode;
  status: ThreadStatus;
  pinnedAt?: IsoDateTime;
  temporary: boolean;
  expiresAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  lastMessageAt?: IsoDateTime;
}

export type MessageStatus = "pending" | "streaming" | "completed" | "failed";

/**
 * Additive persistent schema inside Ari root v3.
 * Absence means a legacy/unbound message; unknown nested versions fail closed.
 */
interface RuntimeChatExecutionBindingBase {
  runtimeSessionId: string;
  generation: number;
  runtimeKind: "codex-cli";
  runtimeProfileId: string;
  runtimeProfileRevision: number;
  modelProfileId: string;
  modelProfileRevision: number;
  workspaceBindingId: string;
  permissionPolicyId: string;
  permissionPolicyHash: string;
  providerId: string;
  requestedModel: string;
  resolvedModel: string;
  requestedReasoning: ReasoningEffort;
  resolvedReasoning: ReasoningEffort;
  promptHash: string;
  promptByteCount: number;
}

/** Historical fake-runtime binding retained for v3 Store compatibility. */
export interface LegacyRuntimeChatExecutionBinding
  extends RuntimeChatExecutionBindingBase {
  schemaVersion: 1;
}

/** Authorized Chat binding used by new Host-owned dispatch attempts. */
export interface AuthorizedRuntimeChatExecutionBinding
  extends RuntimeChatExecutionBindingBase {
  schemaVersion: 2;
  agentSessionId: string;
  executionProjectId: string;
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  workspaceBindingRevision: number;
}

export type RuntimeChatExecutionBinding =
  | LegacyRuntimeChatExecutionBinding
  | AuthorizedRuntimeChatExecutionBinding;

export interface RuntimeChatReportedUsage {
  source: "cli_reported" | "unavailable";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export type RuntimeChatTerminalState =
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface RuntimeChatTerminalRecord {
  schemaVersion: 1;
  outboxEventId: string;
  terminalSessionVersion: number;
  state: RuntimeChatTerminalState;
  usage: RuntimeChatReportedUsage;
  usageRecorded: true;
  failureCode?: string;
}

/**
 * Durable Web-control-plane half of a Runtime cancellation.
 *
 * The reservation intentionally stores only opaque IDs, revisions and hashes.
 * It never contains a prompt, workspace path, credential or Host lease detail.
 * `reserved` may be rolled back only before dispatch is durably marked;
 * `dispatched` is retained across ambiguous Host outcomes; `applied` is the
 * idempotent completion marker after an exact cancel result or authoritative
 * terminal outbox event was rejoined.
 */
export interface RuntimeChatCancellationIntent {
  schemaVersion: 1;
  intentId: string;
  runtimeSessionId: string;
  generation: number;
  expectedHostSessionVersion: number;
  agentSessionId: string;
  assistantMessageId: string;
  currentAgentDefinitionId: string;
  currentAgentDefinitionRevision: number;
  policyProofHash: string;
  state: "reserved" | "dispatched" | "applied";
  reservedAt: IsoDateTime;
  dispatchedAt?: IsoDateTime;
  appliedAt?: IsoDateTime;
}

export interface RuntimeChatMessageBinding {
  schemaVersion: 1;
  responseId: string;
  messageKind: "request" | "response";
  counterpartMessageId: string;
  execution: RuntimeChatExecutionBinding;
  cancellation?: RuntimeChatCancellationIntent;
  terminal?: RuntimeChatTerminalRecord;
}

export interface RuntimeChatUsageBinding {
  schemaVersion: 1;
  responseId: string;
  runtimeSessionId: string;
  generation: number;
  assistantMessageId: string;
}

export interface Message extends ChatMessage {
  id: string;
  threadId: string;
  status: MessageStatus;
  provider?: string;
  model?: string;
  runId?: string;
  error?: string;
  metadata?: Record<string, JsonValue>;
  runtimeChat?: RuntimeChatMessageBinding;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export type WorkRunStatus =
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

export type WorkCompletionOutcome = "completed" | "needs_review" | "failed";
export type WorkPlanOrigin = "model" | "recovered";
export type WorkVerificationStatus = "passed" | "failed" | "unavailable" | "invalid";

export interface WorkCompletionAssessment {
  outcome: WorkCompletionOutcome;
  planOrigin: WorkPlanOrigin;
  verification: {
    status: WorkVerificationStatus;
    notes: string[];
    agent?: string;
    provider?: string;
    model?: string;
  };
  totalTasks: number;
  completedTasks: number;
  failedTasks: number;
  skippedTasks: number;
  notes: string[];
}

export interface WorkRun {
  id: string;
  projectId: string;
  threadId: string;
  mode: RunMode;
  sensitivity: Sensitivity;
  objective: string;
  status: WorkRunStatus;
  plan?: WorkPlan;
  result?: string;
  error?: string;
  provider?: string;
  model?: string;
  executionSnapshot: ExecutionSnapshot;
  requestedByMessageId?: string;
  approvalRequired: boolean;
  metadata?: Record<string, JsonValue>;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  startedAt?: IsoDateTime;
  approvedAt?: IsoDateTime;
  completedAt?: IsoDateTime;
  cancelRequestedAt?: IsoDateTime;
}

export type RunTaskStatus =
  | "pending"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "interrupted";

export interface RunTask {
  id: string;
  runId: string;
  parentTaskId?: string;
  title: string;
  description: string;
  role: Role;
  agent?: string;
  agentDefinitionId?: string;
  agentDefinitionRevision?: number;
  dependsOn: string[];
  status: RunTaskStatus;
  attempt: number;
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  result?: string;
  error?: string;
  metadata?: Record<string, JsonValue>;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  startedAt?: IsoDateTime;
  completedAt?: IsoDateTime;
}

export type RunEventType =
  | "run.created"
  | "run.updated"
  | "run.approved"
  | "run.cancelled"
  | "run.interrupted"
  | "task.created"
  | "task.updated"
  | "model.requested"
  | "model.responded"
  | "message"
  | (string & {});

export interface RunEvent {
  id: string;
  runId: string;
  taskId?: string;
  type: RunEventType;
  label?: string;
  message?: string;
  data?: Record<string, JsonValue>;
  createdAt: IsoDateTime;
}

/**
 * Persisted usage attempt. Token and cost values are omitted when their source
 * is unavailable; zero is reserved for an actual reported zero.
 */
export interface UsageEntry extends Partial<ModelUsage> {
  id: string;
  provider: string;
  model: string;
  threadId?: string;
  runId?: string;
  taskId?: string;
  /** Ari role that issued the provider call; never user content or credentials. */
  agentRole?: Role;
  latencyMs?: number;
  source?: UsageSource;
  costSource?: CostSource;
  usageEstimate?: EstimateMetadata;
  costEstimate?: EstimateMetadata;
  runtimeChat?: RuntimeChatUsageBinding;
  createdAt: IsoDateTime;
}

type UsageAttemptBase = Omit<
  UsageEntry,
  | "id"
  | "createdAt"
  | "runtimeChat"
  | "source"
  | "inputTokens"
  | "outputTokens"
  | "totalTokens"
  | "usageEstimate"
  | "costSource"
  | "estimatedCostUsd"
  | "costEstimate"
>;

type TokenUsageAttempt =
  | {
      source: "unavailable";
      inputTokens?: never;
      outputTokens?: never;
      totalTokens?: never;
      usageEstimate?: never;
    }
  | {
      source: "provider_reported" | "cli_reported";
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      usageEstimate?: never;
    }
  | {
      source: "estimated";
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      usageEstimate: EstimateMetadata;
    };

type CostUsageAttempt =
  | {
      costSource: "unavailable";
      estimatedCostUsd?: never;
      costEstimate?: never;
    }
  | {
      costSource: "provider_reported";
      estimatedCostUsd: number;
      costEstimate?: never;
    }
  | {
      costSource: "configured_estimate";
      estimatedCostUsd: number;
      costEstimate: EstimateMetadata;
    };

/** Strict shape accepted by all new generic Usage writes. */
export type UsageAttemptInput =
  UsageAttemptBase &
  TokenUsageAttempt &
  CostUsageAttempt;

export type ProviderHealth = "ready" | "degraded" | "unavailable" | "disabled";

export interface ProviderStatus extends ProviderReadiness {
  label: string;
  kind?: string;
  available: boolean;
  status: ProviderHealth;
  model?: string;
  detail?: string;
  costClass?: number | string;
  roles?: Role[];
  /** Supported user-selectable reasoning levels, keyed by model ID. */
  reasoningEfforts?: Record<string, ReasoningEffort[]>;
  latencyMs?: number;
  checkedAt?: IsoDateTime;
}

export type ThemePreference = "system" | "light" | "dark";
export type UiLanguage = "ko-KR" | "en-US";
export type FontScale = "normal" | "large" | "larger";
export type RoutingProfile = "auto" | "local-first" | "fast" | "deep";

/**
 * Safe, local UI preferences. Provider credentials and endpoint secrets are
 * intentionally not represented here and must never be persisted in Ari data.
 */
export interface AriSettings {
  theme: ThemePreference;
  language: UiLanguage;
  timezone: string;
  accessibility: {
    reducedMotion: boolean;
    highContrast: boolean;
    fontScale: FontScale;
  };
  routing: {
    profile: RoutingProfile;
    localOnly: boolean;
  };
  usage: {
    monthlyCostWarningUsd: number;
  };
  dataControls: {
    temporaryChatRetentionHours: number;
  };
  /** Read-only local tools only; an absent value keeps older v2 data on "ask". */
  localTools?: {
    systemInfo: "ask" | "auto" | "full" | "deny";
  };
  modelSelection?: { providerId?: string; model?: string; reasoningEffort?: ReasoningEffort };
  ui?: { lastActiveProjectId?: string };
}

export interface AriStoreData {
  version: 4;
  projects: Project[];
  threads: Thread[];
  messages: Message[];
  runs: WorkRun[];
  runTasks: RunTask[];
  runEvents: RunEvent[];
  usageEntries: UsageEntry[];
  providerStatuses: ProviderStatus[];
  providerConnections: ProviderConnection[];
  forgeConnections: ForgeConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
  agentSessions: AgentSession[];
  workspaceBindings: WorkspaceBinding[];
  registryEvents: RegistryAuditEvent[];
  settings: AriSettings;
}

import type {
  AgentDefinition,
  AgentSession,
  ExecutionSnapshot,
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

export interface ModelResponse {
  id: string;
  provider: string;
  model: string;
  text: string;
  finishReason: string;
  usage: ModelUsage;
  usageSource?: UsageSource;
  costSource?: CostSource;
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
  pinnedAt?: IsoDateTime;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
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

export interface Message extends ChatMessage {
  id: string;
  threadId: string;
  status: MessageStatus;
  provider?: string;
  model?: string;
  runId?: string;
  error?: string;
  metadata?: Record<string, JsonValue>;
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
  dependsOn: string[];
  status: RunTaskStatus;
  attempt: number;
  provider?: string;
  model?: string;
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

export interface UsageEntry extends ModelUsage {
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
  createdAt: IsoDateTime;
}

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
  version: 3;
  projects: Project[];
  threads: Thread[];
  messages: Message[];
  runs: WorkRun[];
  runTasks: RunTask[];
  runEvents: RunEvent[];
  usageEntries: UsageEntry[];
  providerStatuses: ProviderStatus[];
  providerConnections: ProviderConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
  agentSessions: AgentSession[];
  workspaceBindings: WorkspaceBinding[];
  registryEvents: RegistryAuditEvent[];
  settings: AriSettings;
}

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

export interface ModelResponse {
  id: string;
  provider: string;
  model: string;
  text: string;
  finishReason: string;
  usage: ModelUsage;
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
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
}

export type ThreadStatus = "active" | "archived";

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  mode: RunMode;
  status: ThreadStatus;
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
  latencyMs?: number;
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
  latencyMs?: number;
  checkedAt?: IsoDateTime;
}

export interface AriStoreData {
  version: 1;
  projects: Project[];
  threads: Thread[];
  messages: Message[];
  runs: WorkRun[];
  runTasks: RunTask[];
  runEvents: RunEvent[];
  usageEntries: UsageEntry[];
  providerStatuses: ProviderStatus[];
}

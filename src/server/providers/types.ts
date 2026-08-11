import type {
  ChatMessage,
  CostSource,
  ModelResponse,
  ModelUsage,
  ProviderReadiness,
  Role,
  ReasoningEffort,
  RunMode,
  Sensitivity,
  UsageSource,
} from "@/core/types";

export type ProviderId = "local" | "openai" | "gemini" | "codex" | "antigravity" | "demo" | (string & {});

export type ProviderCapability =
  | "text"
  | "json"
  | "streaming"
  | "workspace"
  | "vision";

export type CostClass = 0 | 1 | 2 | 3 | 4;

export const ALL_ROLES: readonly Role[] = [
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

export interface CompleteRequest {
  messages: readonly ChatMessage[];
  role: Role;
  mode: RunMode;
  sensitivity: Sensitivity;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  responseFormat?: "text" | "json";
  schema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
  requestId?: string;
  workspaceDir?: string;
  /** Server-validated tool identifiers frozen from the selected Agent revision. */
  toolAllowlist?: readonly string[];
  signal?: AbortSignal;
}

export interface StreamChunk {
  type: "text-delta" | "done";
  delta?: string;
  response?: ModelResponse;
}

export interface ReadinessOptions {
  /** Perform a network/process probe. Configuration-only checks are the default. */
  probe?: boolean;
}

export interface ProviderDescriptor {
  id: ProviderId;
  label: string;
  model: string;
  remote: boolean;
  costClass: CostClass;
  inputCostUsdPerMillion?: number;
  outputCostUsdPerMillion?: number;
  maxSensitivity: Sensitivity;
  capabilities: ReadonlySet<ProviderCapability>;
  roles: ReadonlySet<Role>;
  qualityByRole: Readonly<Partial<Record<Role, number>>>;
  reasoningEfforts?: Record<string, ReasoningEffort[]>;
}

export interface ModelProvider {
  readonly descriptor: ProviderDescriptor;
  readiness(options?: ReadinessOptions): Promise<ProviderReadiness>;
  complete(request: CompleteRequest): Promise<ModelResponse>;
  stream?(request: CompleteRequest): AsyncIterable<StreamChunk>;
}

export interface ProviderEnvironment {
  local: {
    enabled: boolean;
    baseUrl: string;
    chatPath: string;
    modelsPath: string;
    apiKey?: string;
    model: string;
    timeoutMs: number;
  };
  openai: {
    apiKey?: string;
    baseUrl: string;
    model: string;
    timeoutMs: number;
    maxSensitivity: Sensitivity;
    inputCostUsdPerMillion?: number;
    outputCostUsdPerMillion?: number;
  };
  gemini: {
    apiKey?: string;
    baseUrl: string;
    model: string;
    timeoutMs: number;
    maxSensitivity: Sensitivity;
    inputCostUsdPerMillion?: number;
    outputCostUsdPerMillion?: number;
  };
  codex: {
    enabled: boolean;
    executable: string;
    model?: string;
    models: string[];
    workspaceRoot: string;
    timeoutMs: number;
    maxSensitivity: Sensitivity;
  };
  antigravity: {
    enabled: boolean;
    executable: string;
    model?: string;
    workspaceRoot: string;
    timeoutMs: number;
  };
  demo: {
    enabled: boolean;
  };
}

export class ProviderError extends Error {
  readonly provider: ProviderId;
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(options: {
    provider: ProviderId;
    code: string;
    message: string;
    retryable?: boolean;
    status?: number;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = "ProviderError";
    this.provider = options.provider;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export type {
  ChatMessage,
  CostSource,
  ModelResponse,
  ModelUsage,
  ProviderReadiness,
  Role,
  RunMode,
  Sensitivity,
  UsageSource,
};

import type { AgentRole, RuntimeCapability, RuntimeProfile } from "./registry";

export type ApiConnectionKind = "openai-compatible" | "openai-api" | "gemini-api" | "anthropic-api";
export type CliConnectionKind = Extract<
  RuntimeProfile["kind"],
  "codex-cli" | "gemini-cli" | "claude-code-cli" | "antigravity-cli"
>;
export type ConnectionKind = ApiConnectionKind | CliConnectionKind;

export interface ProviderAdapterManifest {
  kind: ConnectionKind;
  surface: "api" | "cli";
  label: string;
  shortLabel: string;
  description: string;
  authentication: "api-key" | "optional-api-key" | "cli-owned";
  authenticationLabel: string;
  docsUrl: string;
  installCommand?: string;
  loginCommand?: string;
  alternateLoginCommand?: string;
  commandRef?: string;
  catalog: "provider" | "verified-or-manual";
  dispatchSupport: "ready" | "registration-only";
  dispatchDetail: string;
  runtimePreset?: {
    supportedRoles: AgentRole[];
    capabilities: RuntimeCapability[];
    workspaceMode: "none" | "scoped-folder";
    inputProtocol: "argv" | "stdin" | "jsonl";
    outputProtocol: "text" | "json" | "jsonl";
  };
}

const LEGACY_DISPATCH_ROLES: AgentRole[] = [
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

const CODEX_DISPATCH_ROLES: AgentRole[] = [...LEGACY_DISPATCH_ROLES];
const REGISTRATION_ONLY_ROLES: AgentRole[] = ["custom"];

export const PROVIDER_ADAPTER_MANIFESTS: readonly ProviderAdapterManifest[] = [
  {
    kind: "openai-compatible",
    surface: "api",
    label: "사내 / OpenAI 호환 API",
    shortLabel: "OpenAI 호환",
    description: "고정 Base URL의 사내 또는 자체 호스팅 모델 서버",
    authentication: "optional-api-key",
    authenticationLabel: "Bearer token 선택",
    docsUrl: "https://platform.openai.com/docs/api-reference/models/list",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "등록 후 Ari의 direct model adapter에서 사용할 수 있습니다.",
  },
  {
    kind: "openai-api",
    surface: "api",
    label: "OpenAI API",
    shortLabel: "OpenAI",
    description: "OpenAI Platform 프로젝트 API key로 연결",
    authentication: "api-key",
    authenticationLabel: "API key",
    docsUrl: "https://platform.openai.com/docs/overview",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "ChatGPT 구독과 별도인 OpenAI API 사용량으로 실행됩니다.",
  },
  {
    kind: "gemini-api",
    surface: "api",
    label: "Gemini API",
    shortLabel: "Gemini API",
    description: "Google AI Studio 또는 Google Cloud API key로 연결",
    authentication: "api-key",
    authenticationLabel: "API key",
    docsUrl: "https://ai.google.dev/gemini-api/docs/api-key",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "Google AI Pro 구독과 별도인 Gemini API 사용량으로 실행됩니다.",
  },
  {
    kind: "anthropic-api",
    surface: "api",
    label: "Anthropic API",
    shortLabel: "Anthropic",
    description: "Anthropic Console API key로 Claude 모델에 연결",
    authentication: "api-key",
    authenticationLabel: "API key",
    docsUrl: "https://docs.anthropic.com/en/api/getting-started",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "Claude 구독과 별도인 Anthropic API 사용량으로 실행됩니다.",
  },
  {
    kind: "codex-cli",
    surface: "cli",
    label: "Codex CLI",
    shortLabel: "Codex",
    description: "서버 PC의 Codex CLI와 ChatGPT 또는 API 계정 로그인 사용",
    authentication: "cli-owned",
    authenticationLabel: "CLI 계정",
    docsUrl: "https://learn.chatgpt.com/docs/auth",
    installCommand: "npm install --global @openai/codex",
    loginCommand: "codex login",
    alternateLoginCommand: "codex login --device-auth",
    commandRef: "server-command:codex",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "현재 Ari의 Codex worker adapter에서 실행할 수 있습니다.",
    runtimePreset: {
      supportedRoles: CODEX_DISPATCH_ROLES,
      capabilities: ["chat", "json", "tools", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    },
  },
  {
    kind: "gemini-cli",
    surface: "cli",
    label: "Gemini CLI",
    shortLabel: "Gemini CLI",
    description: "서버 PC의 Gemini CLI와 Google 계정 로그인 사용",
    authentication: "cli-owned",
    authenticationLabel: "CLI 계정",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    installCommand: "npm install --global @google/gemini-cli",
    loginCommand: "gemini",
    commandRef: "server-command:gemini-cli",
    catalog: "verified-or-manual",
    dispatchSupport: "registration-only",
    dispatchDetail: "설치·등록 진단만 지원합니다. 실제 대화 실행은 AC-03 Runtime adapter 대상입니다.",
    runtimePreset: {
      supportedRoles: REGISTRATION_ONLY_ROLES,
      capabilities: ["chat", "tools", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    },
  },
  {
    kind: "claude-code-cli",
    surface: "cli",
    label: "Claude Code",
    shortLabel: "Claude Code",
    description: "서버 PC의 Claude Code CLI 자체 로그인 사용",
    authentication: "cli-owned",
    authenticationLabel: "CLI 계정",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/getting-started",
    installCommand: "npm install --global @anthropic-ai/claude-code",
    loginCommand: "claude auth login",
    commandRef: "server-command:claude-code",
    catalog: "verified-or-manual",
    dispatchSupport: "registration-only",
    dispatchDetail: "설치·등록 진단만 지원합니다. 실제 대화 실행은 AC-03 Runtime adapter 대상입니다.",
    runtimePreset: {
      supportedRoles: REGISTRATION_ONLY_ROLES,
      capabilities: ["chat", "tools", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    },
  },
  {
    kind: "antigravity-cli",
    surface: "cli",
    label: "Antigravity CLI",
    shortLabel: "Antigravity",
    description: "서버 PC의 공식 AGY CLI와 운영체제 계정 저장소 사용",
    authentication: "cli-owned",
    authenticationLabel: "CLI 계정",
    docsUrl: "https://antigravity.google/docs/cli-install",
    installCommand: "winget install Google.AntigravityCLI",
    loginCommand: "agy",
    commandRef: "server-command:antigravity",
    catalog: "provider",
    dispatchSupport: "ready",
    dispatchDetail: "현재 Ari의 Antigravity worker adapter에서 실행할 수 있습니다.",
    runtimePreset: {
      supportedRoles: LEGACY_DISPATCH_ROLES,
      capabilities: ["chat", "tools", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    },
  },
] as const;

export function providerAdapterManifest(kind: ConnectionKind | string | undefined) {
  return PROVIDER_ADAPTER_MANIFESTS.find((item) => item.kind === kind);
}

export function runtimeDispatchSupported(kind: RuntimeProfile["kind"]): boolean {
  return providerAdapterManifest(kind)?.dispatchSupport === "ready";
}

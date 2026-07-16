import type { ProviderEnvironment, Sensitivity } from "./types";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const SENSITIVITIES = new Set<Sensitivity>(["public", "internal", "confidential"]);

function booleanValue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return TRUE_VALUES.has(value.trim().toLowerCase());
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function optionalNonNegativeNumber(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function sensitivityValue(
  value: string | undefined,
  fallback: Sensitivity,
): Sensitivity {
  return value && SENSITIVITIES.has(value as Sensitivity)
    ? (value as Sensitivity)
    : fallback;
}

function optionalSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function modelList(value: string | undefined, fallback: string[] = []): string[] {
  const models = (value ?? "").split(",").map((model) => model.trim()).filter(Boolean);
  return models.length ? [...new Set(models)] : fallback;
}

export function readProviderEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProviderEnvironment {
  return {
    local: {
      enabled: booleanValue(env.LOCAL_LLM_ENABLED, false),
      baseUrl: env.LOCAL_LLM_BASE_URL?.trim() ?? "",
      chatPath: env.LOCAL_LLM_CHAT_PATH?.trim() || "/v1/chat/completions",
      modelsPath: env.LOCAL_LLM_MODELS_PATH?.trim() || "/v1/models",
      apiKey: optionalSecret(env.LOCAL_LLM_API_KEY),
      model: env.LOCAL_LLM_MODEL?.trim() ?? "",
      timeoutMs: positiveInteger(env.LOCAL_LLM_TIMEOUT_MS, 120_000),
    },
    openai: {
      apiKey: optionalSecret(env.OPENAI_API_KEY),
      baseUrl: env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1",
      model: env.OPENAI_MODEL?.trim() || "gpt-5.6-terra",
      timeoutMs: positiveInteger(env.OPENAI_TIMEOUT_MS, 120_000),
      maxSensitivity: sensitivityValue(env.OPENAI_MAX_SENSITIVITY, "public"),
      inputCostUsdPerMillion: optionalNonNegativeNumber(
        env.OPENAI_INPUT_COST_USD_PER_MILLION,
      ),
      outputCostUsdPerMillion: optionalNonNegativeNumber(
        env.OPENAI_OUTPUT_COST_USD_PER_MILLION,
      ),
    },
    gemini: {
      apiKey: optionalSecret(env.GEMINI_API_KEY),
      baseUrl:
        env.GEMINI_BASE_URL?.trim() ||
        "https://generativelanguage.googleapis.com/v1beta",
      model: env.GEMINI_MODEL?.trim() ?? "",
      timeoutMs: positiveInteger(env.GEMINI_TIMEOUT_MS, 120_000),
      maxSensitivity: sensitivityValue(env.GEMINI_MAX_SENSITIVITY, "public"),
      inputCostUsdPerMillion: optionalNonNegativeNumber(
        env.GEMINI_INPUT_COST_USD_PER_MILLION,
      ),
      outputCostUsdPerMillion: optionalNonNegativeNumber(
        env.GEMINI_OUTPUT_COST_USD_PER_MILLION,
      ),
    },
    codex: {
      enabled: booleanValue(env.CODEX_WORKER_ENABLED, false),
      executable: env.CODEX_EXECUTABLE?.trim() || "codex",
      model: optionalSecret(env.CODEX_WORKER_MODEL),
      models: modelList(env.CODEX_WORKER_MODELS),
      workspaceRoot: env.CODEX_WORKSPACE_ROOT?.trim() || "./storage/workspaces",
      timeoutMs: positiveInteger(env.CODEX_WORKER_TIMEOUT_MS, 600_000),
      maxSensitivity: sensitivityValue(env.CODEX_MAX_SENSITIVITY, "public"),
    },
    antigravity: {
      enabled: booleanValue(env.ANTIGRAVITY_WORKER_ENABLED, false),
      executable: env.ANTIGRAVITY_EXECUTABLE?.trim() || "agy",
      model: optionalSecret(env.ANTIGRAVITY_WORKER_MODEL),
      workspaceRoot: env.ANTIGRAVITY_WORKSPACE_ROOT?.trim() || "./storage/workspaces",
      timeoutMs: positiveInteger(env.ANTIGRAVITY_WORKER_TIMEOUT_MS, 600_000),
    },
    demo: {
      enabled: booleanValue(env.ARI_DEMO_MODE, false),
    },
  };
}

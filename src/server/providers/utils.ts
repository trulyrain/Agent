import type {
  ChatMessage,
  CostSource,
  ModelResponse,
  ModelUsage,
  ProviderId,
  UsageSource,
} from "./types";
import { redactText } from "../security";
import { ProviderError } from "./types";

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateMessageTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message.content) + 4, 0);
}

export function emptyUsage(): ModelUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
}

export function normalizedUsage(options: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
}): ModelUsage {
  const inputTokens = nonNegativeInteger(options.inputTokens);
  const outputTokens = nonNegativeInteger(options.outputTokens);
  return {
    inputTokens,
    outputTokens,
    totalTokens: nonNegativeInteger(options.totalTokens) || inputTokens + outputTokens,
    estimatedCostUsd: finiteNonNegative(options.estimatedCostUsd),
  };
}

export function estimatedCost(options: {
  inputTokens: number;
  outputTokens: number;
  inputCostUsdPerMillion?: number;
  outputCostUsdPerMillion?: number;
}): number {
  if (
    options.inputCostUsdPerMillion === undefined ||
    options.outputCostUsdPerMillion === undefined
  ) {
    return 0;
  }
  return (
    (options.inputTokens * options.inputCostUsdPerMillion +
      options.outputTokens * options.outputCostUsdPerMillion) /
    1_000_000
  );
}

export function makeResponse(options: {
  id?: string;
  provider: ProviderId;
  model: string;
  text: string;
  finishReason?: string;
  usage?: ModelUsage;
  usageSource?: UsageSource;
  costSource?: CostSource;
  usageEstimate?: ModelResponse["usageEstimate"];
  costEstimate?: ModelResponse["costEstimate"];
  evidence?: ModelResponse["evidence"];
  runtimeSession?: ModelResponse["runtimeSession"];
  raw?: unknown;
}): ModelResponse {
  return {
    id: options.id || crypto.randomUUID(),
    provider: options.provider,
    model: options.model,
    text: options.text,
    finishReason: options.finishReason || "stop",
    usage: options.usage || emptyUsage(),
    usageSource: options.usageSource ?? "unavailable",
    costSource: options.costSource ?? "unavailable",
    ...(options.usageEstimate
      ? { usageEstimate: options.usageEstimate }
      : {}),
    ...(options.costEstimate ? { costEstimate: options.costEstimate } : {}),
    ...(options.evidence?.length ? { evidence: options.evidence } : {}),
    ...(options.runtimeSession ? { runtimeSession: options.runtimeSession } : {}),
    raw: options.raw,
  };
}

export function parseJsonText<T>(text: string): T {
  const trimmed = text.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  try {
    return JSON.parse(unfenced) as T;
  } catch (cause) {
    throw new Error("Model returned invalid JSON.", { cause });
  }
}

export async function fetchJson<T>(options: {
  provider: ProviderId;
  url: string;
  init: RequestInit;
  timeoutMs: number;
  signal?: AbortSignal;
  secretValues?: readonly (string | undefined)[];
}): Promise<{ response: Response; body: T }> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(
    () => {
      timedOut = true;
      controller.abort(new Error("Provider request timed out."));
    },
    options.timeoutMs,
  );
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });

  try {
    const response = await fetch(options.url, {
      ...options.init,
      redirect: "error",
      signal: controller.signal,
    });
    const raw = await response.text();
    let body: T;
    try {
      body = (raw ? JSON.parse(raw) : {}) as T;
    } catch (cause) {
      throw new ProviderError({
        provider: options.provider,
        code: "invalid_response",
        message: `${options.provider} returned a non-JSON response.`,
        retryable: response.status >= 500,
        status: response.status,
        cause,
      });
    }
    if (!response.ok) {
      throw new ProviderError({
        provider: options.provider,
        code: `http_${response.status}`,
        message: safeProviderErrorMessage(
          options.provider,
          body,
          response.status,
          options.secretValues,
        ),
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
        status: response.status,
      });
    }
    return { response, body };
  } catch (cause) {
    if (cause instanceof ProviderError) throw cause;
    const aborted = controller.signal.aborted;
    const externallyAborted = options.signal?.aborted ?? false;
    throw new ProviderError({
      provider: options.provider,
      code: externallyAborted ? "aborted" : timedOut ? "timeout" : "network_error",
      message: externallyAborted
        ? `${options.provider} request was cancelled.`
        : timedOut
          ? `${options.provider} request timed out.`
        : `${options.provider} could not be reached.`,
      retryable: !externallyAborted && (timedOut || !aborted),
      cause,
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function openAiContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      const candidate = part as { text?: unknown };
      return typeof candidate.text === "string" ? candidate.text : "";
    })
    .join("");
}

function safeProviderErrorMessage(
  provider: ProviderId,
  body: unknown,
  status: number,
  secretValues: readonly (string | undefined)[] = [],
): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const error = record.error;
    if (error && typeof error === "object") {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string") {
        return redactText(
          `${provider} request failed (${status}): ${message.slice(0, 500)}`,
          secretValues,
        );
      }
    }
    if (typeof record.message === "string") {
      return redactText(
        `${provider} request failed (${status}): ${record.message.slice(0, 500)}`,
        secretValues,
      );
    }
  }
  return `${provider} request failed with HTTP ${status}.`;
}

function nonNegativeInteger(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0
    ? Math.floor(value as number)
    : 0;
}

function finiteNonNegative(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
}

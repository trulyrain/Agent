import type { ProviderEnvironment } from "./types";
import { validateProviderBaseUrl } from "../security";
import {
  ALL_ROLES,
  type CompleteRequest,
  type ModelProvider,
  type ProviderDescriptor,
  ProviderError,
  type ProviderReadiness,
} from "./types";
import {
  estimateMessageTokens,
  estimatedCost,
  fetchJson,
  joinUrl,
  makeResponse,
  normalizedUsage,
} from "./utils";

interface GeminiResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string }> };
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
}

interface GeminiModelsResponse {
  models?: Array<{ name?: string }>;
}

export class GeminiNativeProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["gemini"];
  private readonly configuredModels: string[];

  constructor(config: ProviderEnvironment["gemini"], identity: { id?: string; label?: string; models?: string[]; reasoningEfforts?: ProviderDescriptor["reasoningEfforts"] } = {}) {
    this.config = config;
    this.configuredModels = identity.models?.length ? identity.models : [config.model];
    this.descriptor = {
      id: identity.id ?? "gemini",
      label: identity.label ?? "Gemini Native",
      model: config.model,
      remote: true,
      costClass: 2,
      inputCostUsdPerMillion: config.inputCostUsdPerMillion,
      outputCostUsdPerMillion: config.outputCostUsdPerMillion,
      maxSensitivity: config.maxSensitivity,
      capabilities: new Set(["text", "json", "streaming", "vision"]),
      roles: new Set(ALL_ROLES),
      qualityByRole: {
        main: 89,
        planner: 89,
        researcher: 96,
        coder: 84,
        tester: 87,
        architect: 91,
        "usage-monitor": 93,
        deployer: 89,
        analyst: 92,
        verifier: 88,
        synthesizer: 92,
      },
      reasoningEfforts: identity.reasoningEfforts,
    };
  }

  async readiness(options: { probe?: boolean } = {}): Promise<ProviderReadiness> {
    if (!this.config.apiKey || !this.config.model) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: "GEMINI_API_KEY and GEMINI_MODEL are required.",
      };
    }
    const url = validateProviderBaseUrl(this.config.baseUrl, "gemini");
    if (!url.ok) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: url.reason,
      };
    }
    if (!options.probe) {
      return {
        id: this.descriptor.id,
        configured: true,
        ready: true,
        models: this.configuredModels,
      };
    }
    try {
      const { body } = await fetchJson<GeminiModelsResponse>({
        provider: this.descriptor.id,
        url: joinUrl(this.config.baseUrl, "/models"),
        init: { method: "GET", headers: this.headers() },
        timeoutMs: Math.min(this.config.timeoutMs, 10_000),
      });
      const models = (body.models ?? [])
        .map((model) => model.name?.replace(/^models\//, ""))
        .filter((model): model is string => Boolean(model));
      return {
        id: this.descriptor.id,
        configured: true,
        ready: models.length === 0 || models.includes(this.config.model),
        models: models.length ? models : this.configuredModels,
      };
    } catch (error) {
      return {
        id: this.descriptor.id,
        configured: true,
        ready: false,
        reason: error instanceof Error ? error.message : "Gemini probe failed.",
      };
    }
  }

  async complete(request: CompleteRequest) {
    const url = validateProviderBaseUrl(this.config.baseUrl, "gemini");
    if (!url.ok || !url.normalized) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "unsafe_base_url",
        message: url.reason || "Gemini base URL is not allowed.",
      });
    }
    const model = request.model || this.config.model;
    const system = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const contents = request.messages
      .filter((message) => message.role !== "system")
      .map((message) => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }],
      }));
    const { body } = await fetchJson<GeminiResponse>({
      provider: this.descriptor.id,
      url: joinUrl(
        url.normalized,
        `/models/${encodeURIComponent(model)}:generateContent`,
      ),
      init: {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          ...(system
            ? { systemInstruction: { parts: [{ text: system }] } }
            : {}),
          contents,
          generationConfig: {
            ...(request.maxOutputTokens
              ? { maxOutputTokens: request.maxOutputTokens }
              : {}),
            ...(request.temperature !== undefined
              ? { temperature: request.temperature }
              : {}),
            ...(request.responseFormat === "json"
              ? {
                  responseMimeType: "application/json",
                  ...(request.schema
                    ? { responseJsonSchema: request.schema }
                    : {}),
                }
              : {}),
          },
        }),
      },
      timeoutMs: this.config.timeoutMs,
      signal: request.signal,
      secretValues: [this.config.apiKey],
    });

    const text = (body.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? "")
      .join("");
    const inputTokens =
      body.usageMetadata?.promptTokenCount ?? estimateMessageTokens(request.messages);
    const outputTokens =
      body.usageMetadata?.candidatesTokenCount ?? Math.ceil(text.length / 4);
    return makeResponse({
      id: body.responseId,
      provider: this.descriptor.id,
      model: body.modelVersion || model,
      text,
      finishReason:
        body.promptFeedback?.blockReason ||
        body.candidates?.[0]?.finishReason ||
        "stop",
      usage: normalizedUsage({
        inputTokens,
        outputTokens,
        totalTokens: body.usageMetadata?.totalTokenCount,
        estimatedCostUsd: estimatedCost({
          inputTokens,
          outputTokens,
          inputCostUsdPerMillion: this.config.inputCostUsdPerMillion,
          outputCostUsdPerMillion: this.config.outputCostUsdPerMillion,
        }),
      }),
      usageSource: body.usageMetadata ? "provider_reported" : "estimated",
      costSource:
        this.config.inputCostUsdPerMillion !== undefined &&
        this.config.outputCostUsdPerMillion !== undefined
          ? "configured_estimate"
          : "unavailable",
      raw: body,
    });
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-goog-api-key": this.config.apiKey ?? "",
    };
  }
}

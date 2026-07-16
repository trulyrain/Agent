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
  openAiContentText,
} from "./utils";

interface ChatCompletionsResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: unknown };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

interface ModelsResponse {
  data?: Array<{ id?: string }>;
}

export class LocalOpenAICompatibleProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["local"];

  constructor(config: ProviderEnvironment["local"]) {
    this.config = config;
    this.descriptor = {
      id: "local",
      label: "Local LLM",
      model: config.model,
      remote: validateProviderBaseUrl(config.baseUrl, "local").remote,
      costClass: 0,
      maxSensitivity: "confidential",
      capabilities: new Set(["text", "json", "streaming"]),
      roles: new Set(ALL_ROLES),
      qualityByRole: {
        main: 66,
        planner: 58,
        researcher: 54,
        coder: 62,
        analyst: 64,
        verifier: 57,
        synthesizer: 66,
      },
    };
  }

  async readiness(options: { probe?: boolean } = {}): Promise<ProviderReadiness> {
    if (!this.config.enabled) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: "LOCAL_LLM_ENABLED is false.",
      };
    }
    if (!this.config.baseUrl || !this.config.model) {
      return {
        id: this.descriptor.id,
        configured: false,
        ready: false,
        reason: "LOCAL_LLM_BASE_URL and LOCAL_LLM_MODEL are required.",
      };
    }
    const url = validateProviderBaseUrl(this.config.baseUrl, "local");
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
        models: [this.config.model],
      };
    }

    try {
      const { body } = await fetchJson<ModelsResponse>({
        provider: this.descriptor.id,
        url: joinUrl(this.config.baseUrl, this.config.modelsPath),
        init: { method: "GET", headers: this.headers() },
        timeoutMs: Math.min(this.config.timeoutMs, 10_000),
      });
      const models = (body.data ?? [])
        .map((model) => model.id)
        .filter((model): model is string => Boolean(model));
      const available = models.length === 0 || models.includes(this.config.model);
      return {
        id: this.descriptor.id,
        configured: true,
        ready: available,
        reason: available ? undefined : `Configured local model '${this.config.model}' was not listed.`,
        models: models.length ? models : [this.config.model],
      };
    } catch (error) {
      return {
        id: this.descriptor.id,
        configured: true,
        ready: false,
        reason: error instanceof Error ? error.message : "Local LLM probe failed.",
      };
    }
  }

  async complete(request: CompleteRequest) {
    const url = validateProviderBaseUrl(this.config.baseUrl, "local");
    if (!url.ok || !url.normalized) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "unsafe_base_url",
        message: url.reason || "Local provider base URL is not allowed.",
      });
    }
    const model = request.model || this.config.model;
    const { body } = await fetchJson<ChatCompletionsResponse>({
      provider: this.descriptor.id,
      url: joinUrl(url.normalized, this.config.chatPath),
      init: {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model,
          messages: request.messages.map((message) => ({
            role: message.role,
            content: message.content,
            ...(message.name ? { name: message.name } : {}),
            ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
          })),
          stream: false,
          ...(request.maxOutputTokens
            ? { max_tokens: request.maxOutputTokens }
            : {}),
          ...(request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
          ...(request.responseFormat === "json"
            ? { response_format: { type: "json_object" } }
            : {}),
        }),
      },
      timeoutMs: this.config.timeoutMs,
      signal: request.signal,
      secretValues: [this.config.apiKey],
    });

    const text = openAiContentText(body.choices?.[0]?.message?.content);
    const inputTokens = body.usage?.prompt_tokens ?? estimateMessageTokens(request.messages);
    const outputTokens = body.usage?.completion_tokens ?? Math.ceil(text.length / 4);
    const usage = normalizedUsage({
      inputTokens,
      outputTokens,
      totalTokens: body.usage?.total_tokens,
      estimatedCostUsd: estimatedCost({ inputTokens, outputTokens }),
    });
    return makeResponse({
      id: body.id,
      provider: this.descriptor.id,
      model: body.model || model,
      text,
      finishReason: body.choices?.[0]?.finish_reason,
      usage,
      usageSource: body.usage ? "provider_reported" : "estimated",
      raw: body,
    });
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      ...(this.config.apiKey
        ? { authorization: `Bearer ${this.config.apiKey}` }
        : {}),
    };
  }
}

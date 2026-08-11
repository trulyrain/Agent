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

interface OpenAIResponse {
  id?: string;
  model?: string;
  status?: string;
  output_text?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  incomplete_details?: { reason?: string };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

interface OpenAIModelsResponse {
  data?: Array<{ id?: string }>;
}

export class OpenAIResponsesProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  private readonly config: ProviderEnvironment["openai"];
  private readonly configuredModels: string[];

  constructor(config: ProviderEnvironment["openai"], identity: { id?: string; label?: string; models?: string[]; reasoningEfforts?: ProviderDescriptor["reasoningEfforts"] } = {}) {
    this.config = config;
    this.configuredModels = identity.models?.length ? identity.models : [config.model];
    this.descriptor = {
      id: identity.id ?? "openai",
      label: identity.label ?? "OpenAI Responses",
      model: config.model,
      remote: true,
      costClass: 3,
      inputCostUsdPerMillion: config.inputCostUsdPerMillion,
      outputCostUsdPerMillion: config.outputCostUsdPerMillion,
      maxSensitivity: config.maxSensitivity,
      capabilities: new Set(["text", "json", "streaming", "vision"]),
      roles: new Set(ALL_ROLES),
      qualityByRole: {
        main: 94,
        planner: 97,
        researcher: 84,
        coder: 93,
        tester: 95,
        architect: 97,
        "usage-monitor": 96,
        deployer: 95,
        analyst: 93,
        verifier: 97,
        synthesizer: 97,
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
        reason: "OPENAI_API_KEY and OPENAI_MODEL are required.",
      };
    }
    const url = validateProviderBaseUrl(this.config.baseUrl, "openai");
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
      const { body } = await fetchJson<OpenAIModelsResponse>({
        provider: this.descriptor.id,
        url: joinUrl(this.config.baseUrl, "/models"),
        init: { method: "GET", headers: this.headers() },
        timeoutMs: Math.min(this.config.timeoutMs, 10_000),
      });
      const models = (body.data ?? [])
        .map((model) => model.id)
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
        reason: error instanceof Error ? error.message : "OpenAI probe failed.",
      };
    }
  }

  async complete(request: CompleteRequest) {
    const url = validateProviderBaseUrl(this.config.baseUrl, "openai");
    if (!url.ok || !url.normalized) {
      throw new ProviderError({
        provider: this.descriptor.id,
        code: "unsafe_base_url",
        message: url.reason || "OpenAI base URL is not allowed.",
      });
    }
    const model = request.model || this.config.model;
    const textFormat =
      request.responseFormat === "json"
        ? request.schema
          ? {
              format: {
                type: "json_schema",
                name: "ari_response",
                strict: true,
                schema: request.schema,
              },
            }
          : { format: { type: "json_object" } }
        : undefined;
    const { body } = await fetchJson<OpenAIResponse>({
      provider: this.descriptor.id,
      url: joinUrl(url.normalized, "/responses"),
      init: {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model,
          input: request.messages.map((message) => ({
            role: message.role === "tool" ? "user" : message.role,
            content: message.content,
          })),
          store: false,
          ...(request.maxOutputTokens
            ? { max_output_tokens: request.maxOutputTokens }
            : {}),
          ...(request.temperature !== undefined
            ? { temperature: request.temperature }
            : {}),
          ...(request.reasoningEffort && request.reasoningEffort !== "auto"
            ? { reasoning: { effort: request.reasoningEffort } }
            : {}),
          ...(textFormat ? { text: textFormat } : {}),
        }),
      },
      timeoutMs: this.config.timeoutMs,
      signal: request.signal,
      secretValues: [this.config.apiKey],
    });

    const text = responseText(body);
    const inputTokens = body.usage?.input_tokens ?? estimateMessageTokens(request.messages);
    const outputTokens = body.usage?.output_tokens ?? Math.ceil(text.length / 4);
    return makeResponse({
      id: body.id,
      provider: this.descriptor.id,
      model: body.model || model,
      text,
      finishReason:
        body.incomplete_details?.reason ||
        (body.status === "completed" ? "stop" : body.status),
      usage: normalizedUsage({
        inputTokens,
        outputTokens,
        totalTokens: body.usage?.total_tokens,
        estimatedCostUsd: estimatedCost({
          inputTokens,
          outputTokens,
          inputCostUsdPerMillion: this.config.inputCostUsdPerMillion,
          outputCostUsdPerMillion: this.config.outputCostUsdPerMillion,
        }),
      }),
      usageSource: body.usage ? "provider_reported" : "estimated",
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
      authorization: `Bearer ${this.config.apiKey}`,
      "content-type": "application/json",
    };
  }
}

function responseText(response: OpenAIResponse): string {
  if (typeof response.output_text === "string") return response.output_text;
  return (response.output ?? [])
    .filter((item) => item.type === "message" || item.content)
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text" || typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("");
}

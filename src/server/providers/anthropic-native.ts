import type { Sensitivity } from "@/core/types";
import { ALL_ROLES, type CompleteRequest, type ModelProvider, type ProviderDescriptor, ProviderError, type ProviderReadiness } from "./types";
import { estimateMessageTokens, estimatedCost, fetchJson, joinUrl, makeResponse, normalizedUsage } from "./utils";

interface AnthropicConfig { apiKey?: string; baseUrl: string; model: string; timeoutMs: number; maxSensitivity?: Sensitivity; }
interface AnthropicResponse { id?: string; model?: string; stop_reason?: string; content?: Array<{ type?: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number }; }

export class AnthropicNativeProvider implements ModelProvider {
  readonly descriptor: ProviderDescriptor;
  constructor(private readonly config: AnthropicConfig, private readonly identity: { id: string; label: string; models?: string[]; reasoningEfforts?: ProviderDescriptor["reasoningEfforts"] }) {
    this.descriptor = { id: identity.id, label: identity.label, model: config.model, remote: true, costClass: 3, maxSensitivity: config.maxSensitivity ?? "public", capabilities: new Set(["text", "json", "streaming", "vision"]), roles: new Set(ALL_ROLES), qualityByRole: { main: 92, planner: 94, researcher: 88, coder: 94, tester: 95, architect: 97, "usage-monitor": 95, deployer: 96, analyst: 92, verifier: 94, synthesizer: 93 }, reasoningEfforts: identity.reasoningEfforts };
  }
  async readiness(): Promise<ProviderReadiness> {
    const valid = this.config.baseUrl.startsWith("https://api.anthropic.com/") || this.config.baseUrl === "https://api.anthropic.com";
    return this.config.apiKey && this.config.model && valid
      ? { id: this.descriptor.id, configured: true, ready: true, models: this.identity.models?.length ? this.identity.models : [this.config.model] }
      : { id: this.descriptor.id, configured: false, ready: false, reason: "Anthropic credential, model, or official origin is missing." };
  }
  async complete(request: CompleteRequest) {
    const valid = this.config.baseUrl.startsWith("https://api.anthropic.com/") || this.config.baseUrl === "https://api.anthropic.com";
    if (!valid) throw new ProviderError({ provider: this.descriptor.id, code: "unsafe_base_url", message: "Anthropic credentials may only be sent to the official API origin." });
    const model = request.model || this.config.model;
    const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const messages = request.messages.filter((message) => message.role !== "system").map((message) => ({ role: message.role === "assistant" ? "assistant" : "user", content: message.content }));
    const { body } = await fetchJson<AnthropicResponse>({ provider: this.descriptor.id, url: joinUrl(this.config.baseUrl, "/messages"), init: { method: "POST", headers: { "content-type": "application/json", "x-api-key": this.config.apiKey ?? "", "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, ...(system ? { system } : {}), messages, max_tokens: request.maxOutputTokens ?? 4096 }) }, timeoutMs: this.config.timeoutMs, signal: request.signal, secretValues: [this.config.apiKey] });
    const text = (body.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
    const inputTokens = body.usage?.input_tokens ?? estimateMessageTokens(request.messages); const outputTokens = body.usage?.output_tokens ?? Math.ceil(text.length / 4);
    return makeResponse({ id: body.id, provider: this.descriptor.id, model: body.model || model, text, finishReason: body.stop_reason, usage: normalizedUsage({ inputTokens, outputTokens, estimatedCostUsd: estimatedCost({ inputTokens, outputTokens }) }), usageSource: body.usage ? "provider_reported" : "estimated", raw: body });
  }
}

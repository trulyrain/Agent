import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { ChatMessage, CostSource, ModelResponse, UsageSource } from "@/core/types";
import type { ManagedToolInvocationPrepareParams } from "@/agent-host/protocol";

import type { ManagedToolOrchestrator } from "./managed-tool-orchestrator";

const id = z.string().min(2).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const callSchema = z.object({
  callId: id,
  toolId: id,
  operation: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u),
  arguments: z.record(z.string().min(1).max(120), z.unknown()),
}).strict();
const decisionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("final"), text: z.string().min(1).max(100_000) }).strict(),
  z.object({ type: z.literal("tool_calls"), calls: z.array(callSchema).min(1).max(4) }).strict(),
]);

export class ManagedToolRoundTrip {
  constructor(private readonly tools: ManagedToolOrchestrator) {}

  async run(input: {
    messages: readonly ChatMessage[];
    invokeModel: (messages: readonly ChatMessage[]) => Promise<ModelResponse>;
    allowed: ReadonlyMap<string, ReadonlySet<string>>;
    provenance: ManagedToolInvocationPrepareParams["provenance"];
    maxRounds?: number;
  }): Promise<{ response: ModelResponse; toolInvocationIds: string[]; modelRequestCount: number; modelUsage: Array<{ response: ModelResponse; latencyMs: number }> }> {
    const messages = [...input.messages];
    const invocationIds: string[] = [];
    const modelResponses: ModelResponse[] = [];
    const modelUsage: Array<{ response: ModelResponse; latencyMs: number }> = [];
    const maxRounds = Math.min(5, Math.max(1, input.maxRounds ?? 3));
    for (let round = 0; round < maxRounds; round += 1) {
      const startedAt = Date.now();
      const response = await input.invokeModel(messages);
      modelResponses.push(response);
      modelUsage.push({ response, latencyMs: Math.max(0, Date.now() - startedAt) });
      const decision = parseDecision(response.text);
      if (decision.type === "final") return { response: aggregateResponses(modelResponses, decision.text), toolInvocationIds: invocationIds, modelRequestCount: modelResponses.length, modelUsage };
      const seen = new Set<string>();
      for (const call of decision.calls) {
        if (seen.has(call.callId)) throw new Error("The model returned duplicate managed Tool call identifiers.");
        seen.add(call.callId);
        if (!input.allowed.get(call.toolId)?.has(call.operation)) throw new Error("The model requested a managed Tool operation outside its exact allowlist.");
      }
      messages.push({ role: "assistant", content: response.text });
      const results = await Promise.all(decision.calls.map(async (call) => {
        const invocationId = `tool-invocation:${randomUUID()}`;
        invocationIds.push(invocationId);
        const dispatched = await this.tools.dispatchWithResult({
          invocationId,
          idempotencyKey: `model-tool:${invocationId}`,
          toolId: call.toolId,
          operation: call.operation,
          arguments: call.arguments,
          provenance: input.provenance,
          timestamp: new Date().toISOString(),
        });
        if (dispatched.result.text.length > 128_000) throw new Error("Managed Tool result exceeds the model round-trip limit.");
        return { call, result: dispatched.result };
      }));
      for (const { call, result } of results) {
        messages.push({
          role: "tool",
          name: call.toolId,
          toolCallId: call.callId,
          content: JSON.stringify({ mediaType: result.mediaType, sha256: result.sha256, byteCount: result.byteCount, content: result.text }),
        });
      }
    }
    throw new Error("The model exceeded the managed Tool round-trip limit without a final answer.");
  }
}

function aggregateResponses(responses: readonly ModelResponse[], text: string): ModelResponse {
  const final = responses.at(-1);
  if (!final) throw new Error("The managed Tool round-trip produced no model response.");
  if (responses.some((item) => item.provider !== final.provider || item.model !== final.model)) {
    throw new Error("A managed Tool round-trip cannot change Provider or model mid-attempt.");
  }
  const usageSource = exactSource(responses.map((item) => item.usageSource ?? "unavailable"));
  const costSource = exactCostSource(responses.map((item) => item.costSource ?? "unavailable"));
  return {
    ...final,
    text,
    usage: responses.reduce((total, item) => ({
      inputTokens: total.inputTokens + item.usage.inputTokens,
      outputTokens: total.outputTokens + item.usage.outputTokens,
      totalTokens: total.totalTokens + item.usage.totalTokens,
      estimatedCostUsd: total.estimatedCostUsd + item.usage.estimatedCostUsd,
    }), { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 }),
    usageSource,
    costSource,
    evidence: responses.flatMap((item) => item.evidence ?? []),
    ...(usageSource === "unavailable" ? { usageEstimate: undefined } : {}),
    ...(costSource === "unavailable" ? { costEstimate: undefined } : {}),
  };
}

function exactSource(values: readonly UsageSource[]): UsageSource {
  return values.every((item) => item === values[0]) ? values[0]! : "unavailable";
}

function exactCostSource(values: readonly CostSource[]): CostSource {
  return values.every((item) => item === values[0]) ? values[0]! : "unavailable";
}

function parseDecision(text: string) {
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { throw new Error("The model returned an invalid managed Tool decision."); }
  return decisionSchema.parse(value);
}

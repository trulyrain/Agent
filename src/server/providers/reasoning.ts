import type { ReasoningEffort } from "@/core/types";

/**
 * The Codex CLI does not provide a non-interactive account capability endpoint
 * for reasoning levels. Keep the locally exposed catalogue conservative and
 * only present levels that the installed Codex surface documents for these
 * model families. "auto" deliberately means that no CLI override is sent.
 */
const CODEX_REASONING_EFFORTS: Readonly<Record<string, readonly ReasoningEffort[]>> = {
  "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
  "gpt-5.6-terra": ["low", "medium", "high"],
  "gpt-5.6-luna": ["low", "medium", "high"],
  "gpt-5.5": ["low", "medium", "high"],
  "gpt-5.4": ["low", "medium", "high"],
  "gpt-5.4-mini": ["minimal", "low", "medium"],
};

export const REASONING_EFFORTS = [
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const satisfies readonly ReasoningEffort[];

export function reasoningEffortsForModel(
  providerId: string,
  model: string,
): readonly ReasoningEffort[] {
  if (providerId === "codex") return CODEX_REASONING_EFFORTS[model] ?? [];
  if (providerId === "openai" && (/^o\d/i.test(model) || /^gpt-5(?:[.-]|$)/i.test(model))) {
    return ["low", "medium", "high"];
  }
  return [];
}

export function reasoningEffortsForModels(
  providerId: string,
  models: readonly string[],
): Record<string, ReasoningEffort[]> | undefined {
  const catalogue: Record<string, ReasoningEffort[]> = {};
  for (const model of models) {
    const efforts = reasoningEffortsForModel(providerId, model);
    if (efforts.length > 0) catalogue[model] = [...efforts];
  }
  return Object.keys(catalogue).length ? catalogue : undefined;
}

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}

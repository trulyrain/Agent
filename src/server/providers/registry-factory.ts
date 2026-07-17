import type { RegistryCollections } from "@/core/registry";
import type { SecretStore } from "../secrets/store";
import { isLikelyChatModel } from "../registry/model-qualification";
import { AnthropicNativeProvider } from "./anthropic-native";
import { AntigravityCliProvider } from "./antigravity-cli";
import { CodexCliProvider } from "./codex-cli";
import { readProviderEnvironment } from "./env";
import { GeminiNativeProvider } from "./gemini-native";
import { LocalOpenAICompatibleProvider } from "./local-openai-compatible";
import type { ModelProvider } from "./types";
import { OpenAIResponsesProvider } from "./openai-responses";

export async function createRegistryHttpProviders(registry: RegistryCollections, secrets: SecretStore): Promise<ModelProvider[]> {
  const providers: ModelProvider[] = [];
  for (const connection of registry.providerConnections) {
    try {
      if (connection.managedBy !== "user" || !connection.enabled || connection.userDisabled || connection.health !== "ready" || !connection.baseUrl) continue;
      const models = registry.modelProfiles.filter((item) =>
        item.providerConnectionId === connection.id &&
        item.enabled &&
        !item.userDisabled &&
        item.availability === "verified" &&
        item.capabilities.includes("chat") &&
        isLikelyChatModel(connection.kind, item.modelId));
      const model = models[0]?.modelId;
      if (!model) continue;
      const apiKey = connection.secretRef?.kind === "windows-dpapi" ? await secrets.get(connection.secretRef.reference) : undefined;
      if (connection.kind !== "openai-compatible" && !apiKey) continue;
      const maxSensitivity = connection.maxSensitivity ?? "public";
      const identity = { id: connection.id, label: connection.displayName, models: models.map((item) => item.modelId), reasoningEfforts: Object.fromEntries(models.filter((item) => item.reasoningEfforts.length).map((item) => [item.modelId, item.reasoningEfforts])), maxSensitivity };
      if (connection.kind === "openai-compatible") {
        const versioned = /\/v\d+(?:beta)?\/?$/i.test(new URL(connection.baseUrl).pathname);
        providers.push(new LocalOpenAICompatibleProvider({ enabled: true, baseUrl: connection.baseUrl, chatPath: versioned ? "/chat/completions" : "/v1/chat/completions", modelsPath: versioned ? "/models" : "/v1/models", apiKey, model, timeoutMs: 120_000 }, identity));
      } else if (connection.kind === "openai-api") {
        providers.push(new OpenAIResponsesProvider({ apiKey, baseUrl: connection.baseUrl, model, timeoutMs: 120_000, maxSensitivity }, identity));
      } else if (connection.kind === "gemini-api") {
        providers.push(new GeminiNativeProvider({ apiKey, baseUrl: connection.baseUrl, model, timeoutMs: 120_000, maxSensitivity }, identity));
      } else {
        providers.push(new AnthropicNativeProvider({ apiKey, baseUrl: connection.baseUrl, model, timeoutMs: 120_000, maxSensitivity }, identity));
      }
    } catch {
      // A broken credential reference or adapter configuration must not hide
      // other independently registered providers from the active catalog.
      continue;
    }
  }
  const environment = readProviderEnvironment();
  for (const runtime of registry.runtimeProfiles) {
    try {
      if (runtime.managedBy !== "user" || !runtime.enabled || runtime.userDisabled || runtime.availability !== "ready") continue;
      const profiles = registry.modelProfiles.filter((item) =>
        item.runtimeProfileId === runtime.id &&
        item.enabled &&
        !item.userDisabled &&
        item.availability === "verified" &&
        item.capabilities.includes("chat") &&
        isLikelyChatModel(runtime.kind, item.modelId));
      const models = profiles.map((item) => item.modelId);
      if (!models.length) continue;
      const maxSensitivity = runtime.maxSensitivity ?? "public";
      if (runtime.kind === "codex-cli") {
        const reasoningEfforts = Object.fromEntries(
          profiles.filter((item) => item.reasoningEfforts.length).map((item) => [item.modelId, item.reasoningEfforts]),
        );
        providers.push(new CodexCliProvider(
          { enabled: true, executable: environment.codex.executable, model: models[0], models, workspaceRoot: environment.codex.workspaceRoot, timeoutMs: environment.codex.timeoutMs, maxSensitivity },
          { id: runtime.id, label: runtime.displayName, reasoningEfforts },
        ));
      } else if (runtime.kind === "antigravity-cli") {
        providers.push(new AntigravityCliProvider(
          { enabled: true, executable: environment.antigravity.executable, model: models[0], workspaceRoot: environment.antigravity.workspaceRoot, timeoutMs: environment.antigravity.timeoutMs },
          { id: runtime.id, label: runtime.displayName, models, maxSensitivity },
        ));
      }
    } catch {
      continue;
    }
  }
  return providers;
}

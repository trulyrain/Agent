import { CodexCliProvider } from "./codex-cli";
import { AntigravityCliProvider } from "./antigravity-cli";
import { AnthropicNativeProvider } from "./anthropic-native";
import { DemoProvider } from "./demo";
import { readProviderEnvironment } from "./env";
import { ProviderGateway } from "./gateway";
import { GeminiNativeProvider } from "./gemini-native";
import { LocalOpenAICompatibleProvider } from "./local-openai-compatible";
import { OpenAIResponsesProvider } from "./openai-responses";

export * from "./types";
export * from "./env";
export * from "./gateway";
export * from "./local-openai-compatible";
export * from "./openai-responses";
export * from "./gemini-native";
export * from "./codex-cli";
export * from "./antigravity-cli";
export * from "./anthropic-native";
export * from "./demo";
export { parseJsonText } from "./utils";

export function createProviderGateway(
  env: NodeJS.ProcessEnv = process.env,
): ProviderGateway {
  const config = readProviderEnvironment(env);
  return new ProviderGateway([
    new LocalOpenAICompatibleProvider(config.local),
    new OpenAIResponsesProvider(config.openai),
    new GeminiNativeProvider(config.gemini),
    new CodexCliProvider(config.codex),
    new AntigravityCliProvider(config.antigravity),
    new DemoProvider(config.demo),
  ]);
}

import { afterEach, describe, expect, it, vi } from "vitest";

import { AntigravityCliProvider, antigravityCompleteArguments, parseAntigravityStream } from "./antigravity-cli";
import { readProviderEnvironment } from "./env";
import { GeminiNativeProvider } from "./gemini-native";
import { LocalOpenAICompatibleProvider } from "./local-openai-compatible";
import { OpenAIResponsesProvider } from "./openai-responses";
import type { CompleteRequest } from "./types";

const request: CompleteRequest = {
  messages: [{ role: "user", content: "hello" }],
  role: "main",
  mode: "chat",
  sensitivity: "public",
  responseFormat: "text",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider environment", () => {
  it("passes the Antigravity prompt exactly once without conflicting aliases", () => {
    const args = antigravityCompleteArguments("Gemini 3.6 Flash (High)", "C:\\workspace", "research this");

    expect(args).toEqual([
      "--mode", "plan",
      "--sandbox",
      "--model", "Gemini 3.6 Flash (High)",
      "--add-dir", "C:\\workspace",
      "--prompt", "research this",
    ]);
    expect(args).not.toContain("--print");
  });

  it("parses Antigravity Web Search evidence and CLI-reported usage", () => {
    const stream = [
      JSON.stringify({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "search_web" } }),
      JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "[Release](https://github.com/CesiumGS/cesium/releases/tag/1.144)", usage: { input_tokens: 41, output_tokens: 9, total_tokens: 50 } } }),
    ].join("\n");

    expect(parseAntigravityStream(stream)).toEqual({
      text: "[Release](https://github.com/CesiumGS/cesium/releases/tag/1.144)",
      usage: { inputTokens: 41, outputTokens: 9, totalTokens: 50, estimatedCostUsd: 0 },
      evidence: [{
        kind: "web-search",
        status: "completed",
        sources: [{ url: "https://github.com/CesiumGS/cesium/releases/tag/1.144", domain: "github.com" }],
      }],
    });
    expect(antigravityCompleteArguments("model", "C:\\workspace", "research", true))
      .toContain("stream-json");
    expect(antigravityCompleteArguments("model", "C:\\workspace", "research", true))
      .not.toContain("--add-dir");
  });

  it("recovers an Antigravity final answer from stream text deltas", () => {
    const stream = [
      JSON.stringify({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "search_web" } }),
      JSON.stringify({ event: "step_update", step_update: { state: "DONE", step_type: "agent_response", text_delta: "https://cesium.com/downloads/" } }),
    ].join("\n");

    expect(parseAntigravityStream(stream)).toMatchObject({
      text: "https://cesium.com/downloads/",
      evidence: [{
        kind: "web-search",
        status: "completed",
        sources: [{ url: "https://cesium.com/downloads/", domain: "cesium.com" }],
      }],
    });
  });

  it("records cited sources when Antigravity reads an official URL without a separate search", () => {
    const stream = [
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "done",
          step_type: "tool",
          tool_name: "read_url_content",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: [
            "Official release: `https://github.com/CesiumGS/cesium/releases/tag/1.144`",
            "https://github.com/CesiumGS/cesium/blob/1.144/CHANGES.md",
          ].join("\n"),
        },
      }),
    ].join("\n");

    expect(parseAntigravityStream(stream)).toMatchObject({
      evidence: [{
        kind: "web-search",
        status: "completed",
        sources: [
          {
            url: "https://github.com/CesiumGS/cesium/releases/tag/1.144",
            domain: "github.com",
          },
          {
            url: "https://github.com/CesiumGS/cesium/blob/1.144/CHANGES.md",
            domain: "github.com",
          },
        ],
      }],
    });
  });

  it("does not mark missing credentials as configured", async () => {
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      LOCAL_LLM_ENABLED: "true",
      LOCAL_LLM_BASE_URL: "https://local.invalid/llm",
      LOCAL_LLM_MODEL: "local-model",
    });
    expect((await new LocalOpenAICompatibleProvider(config.local).readiness()).ready).toBe(
      true,
    );
    expect((await new OpenAIResponsesProvider(config.openai).readiness()).ready).toBe(
      false,
    );
    expect((await new GeminiNativeProvider(config.gemini).readiness()).ready).toBe(
      false,
    );
  });

  it("keeps every registered Antigravity model in configuration readiness", async () => {
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      ANTIGRAVITY_WORKER_ENABLED: "true",
      ANTIGRAVITY_WORKER_MODEL: "agy-model-a",
    });
    const provider = new AntigravityCliProvider(config.antigravity, {
      id: "runtime:user:antigravity-test",
      label: "Registered Antigravity",
      models: ["agy-model-a", "agy-model-b", "agy-model-a"],
    });

    await expect(provider.readiness()).resolves.toMatchObject({
      id: "runtime:user:antigravity-test",
      configured: true,
      ready: true,
      models: ["agy-model-a", "agy-model-b"],
    });
  });
});

describe("canonical provider completion", () => {
  it("normalizes an OpenAI-compatible local response", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "local-1",
        model: "local-model",
        choices: [{ finish_reason: "stop", message: { content: "local answer" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      LOCAL_LLM_ENABLED: "true",
      LOCAL_LLM_BASE_URL: "https://local.invalid/llm",
      LOCAL_LLM_CHAT_PATH: "/v1/chat/completions",
      LOCAL_LLM_MODEL: "local-model",
      LOCAL_LLM_API_KEY: "test-only",
    });
    const response = await new LocalOpenAICompatibleProvider(config.local).complete(
      request,
    );

    expect(response).toMatchObject({
      id: "local-1",
      provider: "local",
      model: "local-model",
      text: "local answer",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://local.invalid/llm/v1/chat/completions");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer test-only",
    );
  });

  it("redacts a credential echoed by an upstream error", async () => {
    const secret = "opaque-canary-credential-value";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { message: `upstream accidentally echoed ${secret}` } },
          { status: 500 },
        ),
      ),
    );
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      LOCAL_LLM_ENABLED: "true",
      LOCAL_LLM_BASE_URL: "https://local.invalid/llm",
      LOCAL_LLM_MODEL: "local-model",
      LOCAL_LLM_API_KEY: secret,
    });

    let message = "";
    try {
      await new LocalOpenAICompatibleProvider(config.local).complete(request);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("[redacted]");
    expect(message).not.toContain(secret);
  });

  it("maps canonical messages to the OpenAI Responses API", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "resp-1",
        model: "gpt-test",
        status: "completed",
        output_text: "openai answer",
        usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      OPENAI_API_KEY: "test-only",
      OPENAI_MODEL: "gpt-test",
    });
    const response = await new OpenAIResponsesProvider(config.openai).complete({
      ...request,
      responseFormat: "json",
      reasoningEffort: "high",
    });

    expect(response.provider).toBe("openai");
    expect(response.text).toBe("openai answer");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(body).toMatchObject({ model: "gpt-test", store: false });
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.text).toEqual({ format: { type: "json_object" } });
  });

  it("uses Gemini's native header and normalizes usage", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        responseId: "gem-1",
        modelVersion: "gemini-test",
        candidates: [
          { finishReason: "STOP", content: { parts: [{ text: "gemini answer" }] } },
        ],
        usageMetadata: {
          promptTokenCount: 5,
          candidatesTokenCount: 2,
          totalTokenCount: 7,
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const config = readProviderEnvironment({
      NODE_ENV: "test",
      GEMINI_API_KEY: "test-only",
      GEMINI_MODEL: "gemini-test",
    });
    const response = await new GeminiNativeProvider(config.gemini).complete(request);

    expect(response).toMatchObject({
      id: "gem-1",
      provider: "gemini",
      text: "gemini answer",
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/models/gemini-test:generateContent");
    expect(url).not.toContain("test-only");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe(
      "test-only",
    );
  });
});

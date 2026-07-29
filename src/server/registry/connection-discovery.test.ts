import { describe, expect, it, vi } from "vitest";

import {
  classifyNonChatModel,
  connectionDiscoverySchema,
  discoverApiConnection,
  discoverCliConnection,
  type CommandRunner,
} from "./connection-discovery";

describe("provider connection discovery", () => {
  it("accepts only a persisted provider reference and rejects raw credentials at the Web boundary", () => {
    expect(connectionDiscoverySchema.safeParse({
      surface: "api",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      providerId: "provider:user:test",
    }).success).toBe(true);
    expect(connectionDiscoverySchema.safeParse({
      surface: "api",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      providerId: "provider:user:test",
      credential: "test-only-placeholder",
    }).success).toBe(false);
  });

  it("authenticates an API connection and returns provider models before persistence", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-only-placeholder");
      return new Response(JSON.stringify({ data: [{ id: "gpt-5" }, { id: "chat-basic" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const result = await discoverApiConnection({ kind: "openai-api", baseUrl: "https://api.openai.com/v1", credential: "test-only-placeholder", fetchImpl });
    expect(result).toMatchObject({
      status: "ready",
      modelDiscovery: "provider",
      setup: {
        runtime: { status: "not-applicable" },
        authentication: { status: "ready" },
        catalog: { status: "ready" },
      },
    });
    expect(result.models).toEqual([
      expect.objectContaining({ modelId: "gpt-5", reasoningEfforts: ["low", "medium", "high"] }),
      expect.objectContaining({ modelId: "chat-basic", reasoningEfforts: [] }),
    ]);
    expect(JSON.stringify(result)).not.toContain("test-only-placeholder");
  });

  it("keeps generative All4land models and classifies retrieval or reranking models out of Chat", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "b200/bge-m3" },
        { id: "b200/exaone-4.5-33b" },
        { id: "b200/gemma-4-31b" },
        { id: "b200/gpt-oss-120b" },
        { id: "b200/jina-v4-retrieval" },
        { id: "b200/jina-v5-omni" },
        { id: "b200/kure-v1" },
        { id: "b200/minimax-m3" },
        { id: "b200/qwen-3.6-27b" },
        { id: "jina-reranker-v2" },
        { id: "qwen3-reranker" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    const result = await discoverApiConnection({
      kind: "openai-compatible",
      baseUrl: "https://llm.example.test/v1",
      credential: "test-only-placeholder",
      fetchImpl,
    });

    expect(result.models.map((model) => model.modelId)).toEqual([
      "b200/exaone-4.5-33b",
      "b200/gemma-4-31b",
      "b200/gpt-oss-120b",
      "b200/minimax-m3",
      "b200/qwen-3.6-27b",
    ]);
    expect(result.models.every((model) =>
      model.capabilities.includes("chat") && model.capabilities.includes("json"),
    )).toBe(true);
    expect(result.excludedModels).toEqual([
      expect.objectContaining({ modelId: "b200/bge-m3", category: "embedding" }),
      expect.objectContaining({ modelId: "b200/jina-v4-retrieval", category: "embedding" }),
      expect.objectContaining({ modelId: "b200/jina-v5-omni", category: "embedding" }),
      expect.objectContaining({ modelId: "b200/kure-v1", category: "embedding" }),
      expect.objectContaining({ modelId: "jina-reranker-v2", category: "reranking" }),
      expect.objectContaining({ modelId: "qwen3-reranker", category: "reranking" }),
    ]);
    expect(result.detail).toContain("Chat 후보 5개");
    expect(result.detail).toContain("6개를 제외");
  });

  it("does not classify generative model names as non-Chat models", () => {
    expect(classifyNonChatModel("openai-compatible", "gpt-oss-120b-med")).toBeUndefined();
    expect(classifyNonChatModel("openai-compatible", "gemma-4-31b")).toBeUndefined();
    expect(classifyNonChatModel("openai-compatible", "qwen-3.6-27b")).toBeUndefined();
  });

  it("parses the authenticated Codex model catalog including per-model reasoning", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_kind, _executable, args) => {
      calls.push(args);
      if (args[0] === "--version") return { code: 0, stderr: "", stdout: "codex-test 1.0.0" };
      if (args[0] === "login") return { code: 0, stderr: "", stdout: "Logged in" };
      return { code: 0, stderr: "", stdout: JSON.stringify({ models: [{ slug: "gpt-test", display_name: "GPT Test", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "not-valid" }] }] }) };
    };
    const result = await discoverCliConnection("codex-cli", { CODEX_EXECUTABLE: "codex-test" }, runner);
    expect(calls).toEqual([["--version"], ["login", "status"], ["debug", "models"]]);
    expect(result).toMatchObject({
      status: "ready",
      version: "codex-test 1.0.0",
      setup: {
        runtime: { status: "ready" },
        authentication: { status: "ready" },
        catalog: { status: "ready" },
      },
      models: [{ modelId: "gpt-test", displayName: "GPT Test", reasoningEfforts: ["low", "high"] }],
    });
  });

  it("reports a verified CLI connection honestly when no non-interactive catalog exists", async () => {
    const runner: CommandRunner = async () => ({ code: 0, stdout: "gemini 1.0.0", stderr: "" });
    const result = await discoverCliConnection("gemini-cli", { GEMINI_CLI_EXECUTABLE: "gemini-test" }, runner);
    expect(result).toMatchObject({
      status: "ready",
      modelDiscovery: "unavailable",
      setup: {
        runtime: { status: "ready" },
        authentication: { status: "not-verified" },
        catalog: { status: "not-verified" },
      },
      models: [],
    });
    expect(result.detail).toContain("자동 조회할 수 없습니다");
  });

  it("separates an installed CLI from an account that still needs login", async () => {
    const runner: CommandRunner = async (_kind, _executable, args) => args[0] === "--version"
      ? { code: 0, stdout: "codex-test 1.0.0", stderr: "" }
      : { code: 1, stdout: "", stderr: "not logged in" };
    const result = await discoverCliConnection("codex-cli", { CODEX_EXECUTABLE: "codex-test" }, runner);

    expect(result).toMatchObject({
      status: "unavailable",
      version: "codex-test 1.0.0",
      setup: {
        runtime: { status: "ready" },
        authentication: { status: "action-required" },
        catalog: { status: "not-verified" },
      },
    });
  });
});

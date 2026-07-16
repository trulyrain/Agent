import { describe, expect, it } from "vitest";

import { createProviderGateway } from "./providers";
import { DeterministicModelRouter } from "./router";

function configuredEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    LOCAL_LLM_ENABLED: "true",
    LOCAL_LLM_BASE_URL: "https://local.invalid/llm",
    LOCAL_LLM_MODEL: "local-model",
    OPENAI_API_KEY: "test-only",
    OPENAI_MODEL: "gpt-test",
    GEMINI_API_KEY: "test-only",
    GEMINI_MODEL: "gemini-test",
    CODEX_WORKER_ENABLED: "true",
    CODEX_WORKER_MODELS: "gpt-5.6-terra",
    CODEX_WORKSPACE_ROOT: "./storage/workspaces",
    ARI_DEMO_MODE: "true",
  };
}

describe("DeterministicModelRouter", () => {
  it("keeps confidential work on the local provider", async () => {
    const router = new DeterministicModelRouter(
      createProviderGateway(configuredEnvironment()),
      "quality",
    );
    const decision = await router.route({
      role: "planner",
      mode: "work",
      sensitivity: "confidential",
      requiredCapabilities: ["json"],
    });
    expect(decision.providerId).toBe("local");
  });

  it("selects the workspace specialist for coding", async () => {
    const router = new DeterministicModelRouter(
      createProviderGateway(configuredEnvironment()),
      "balanced",
    );
    const decision = await router.route({
      role: "coder",
      mode: "work",
      sensitivity: "public",
      requiredCapabilities: ["workspace"],
    });
    expect(decision.providerId).toBe("codex");
  });

  it("uses role fit deterministically", async () => {
    const router = new DeterministicModelRouter(
      createProviderGateway(configuredEnvironment()),
      "quality",
    );
    const research = await router.route({
      role: "researcher",
      mode: "work",
      sensitivity: "public",
    });
    const planning = await router.route({
      role: "planner",
      mode: "work",
      sensitivity: "public",
    });
    expect(research.providerId).toBe("gemini");
    expect(planning.providerId).toBe("openai");
  });

  it("prefers zero marginal-cost local inference in economy mode", async () => {
    const router = new DeterministicModelRouter(
      createProviderGateway(configuredEnvironment()),
      "economy",
    );
    const decision = await router.route({
      role: "main",
      mode: "chat",
      sensitivity: "public",
      budgetUsd: 0,
    });
    expect(decision.providerId).toBe("local");
  });

  it("rejects an unsupported model and reasoning combination before dispatch", async () => {
    const router = new DeterministicModelRouter(
      createProviderGateway(configuredEnvironment()),
      "balanced",
    );

    await expect(
      router.route({
        role: "coder",
        mode: "work",
        sensitivity: "public",
        requiredCapabilities: ["workspace"],
        preferredProvider: "codex",
        preferredModel: "gpt-5.6-terra",
        reasoningEffort: "ultra",
      }),
    ).rejects.toMatchObject({
      candidates: expect.arrayContaining([
        expect.objectContaining({
          providerId: "codex",
          eligible: false,
          reasons: expect.arrayContaining([
            expect.stringContaining("Reasoning effort 'ultra' is not supported"),
          ]),
        }),
      ]),
    });
  });
});

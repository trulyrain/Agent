import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ProviderStatus } from "@/core/types";
import { AriJsonStore } from "../store";
import { diagnoseRuntimeProfiles, type VersionProbeRunner } from "./probe";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("Runtime registry diagnostics", () => {
  it("isolates each CLI probe failure and synchronizes verified models without secrets", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-runtime-probe-"));
    tempDirs.push(directory);
    const environment = {
      LOCAL_LLM_ENABLED: "true",
      LOCAL_LLM_BASE_URL: "https://llm.example.test/v1",
      LOCAL_LLM_API_KEY: "test-runtime-probe-secret",
      LOCAL_LLM_MODEL: "local-default",
      CODEX_WORKER_ENABLED: "true",
      CODEX_EXECUTABLE: "codex-test",
      CODEX_WORKER_MODELS: "gpt-5.6-terra",
      ANTIGRAVITY_WORKER_ENABLED: "true",
      ANTIGRAVITY_EXECUTABLE: "antigravity-test",
      GEMINI_CLI_ENABLED: "true",
      GEMINI_CLI_EXECUTABLE: "gemini-test",
      CLAUDE_CODE_ENABLED: "true",
      CLAUDE_CODE_EXECUTABLE: "claude-test",
      ARI_DEMO_MODE: "false",
    };
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: environment });
    await store.initialize();
    const seenEnvironments: NodeJS.ProcessEnv[] = [];
    const runner: VersionProbeRunner = async (input) => {
      seenEnvironments.push(input.env);
      if (input.executable === "gemini-test") throw new Error("gemini executable missing");
      if (input.executable === "antigravity-test") {
        return { code: 1, stdout: "", stderr: "not logged in" };
      }
      return { code: 0, stdout: `${input.executable} 1.2.3\n`, stderr: "" };
    };
    const providers: ProviderStatus[] = [
      providerStatus("local", "Local LLM", "ready", ["local-default", "local-discovered"]),
      providerStatus("codex", "Codex", "ready", ["gpt-5.6-terra"]),
      providerStatus("antigravity", "Antigravity", "unavailable", []),
    ];

    const results = await diagnoseRuntimeProfiles({
      store,
      providerStatuses: providers,
      environment,
      runner,
    });

    expect(results.find((item) => item.kind === "codex-cli")).toMatchObject({
      status: "ready",
      version: "codex-test 1.2.3",
    });
    expect(results.find((item) => item.kind === "gemini-cli")).toMatchObject({
      status: "unavailable",
      detail: "gemini executable missing",
    });
    expect(results.find((item) => item.kind === "claude-code-cli")).toMatchObject({
      status: "ready",
    });
    expect(results.find((item) => item.kind === "antigravity-cli")).toMatchObject({
      status: "unavailable",
    });
    expect(results).toHaveLength((await store.registrySnapshot()).runtimeProfiles.length);
    expect(JSON.stringify(seenEnvironments)).not.toContain("test-runtime-probe-secret");
    expect(seenEnvironments.every((env) => env.LOCAL_LLM_API_KEY === undefined)).toBe(true);

    const registry = await store.registrySnapshot();
    expect(registry.modelProfiles.find((item) => item.modelId === "local-discovered")).toMatchObject({
      availability: "verified",
      enabled: true,
    });
    expect(registry.providerConnections.find((item) => item.id === "provider:env:local")).toMatchObject({
      health: "ready",
    });
  });
});

function providerStatus(
  id: string,
  label: string,
  status: ProviderStatus["status"],
  models: string[],
): ProviderStatus {
  return {
    id,
    label,
    configured: status !== "disabled",
    ready: status === "ready",
    available: status === "ready",
    status,
    models,
    model: models[0],
    checkedAt: "2026-07-16T00:00:00.000Z",
  };
}

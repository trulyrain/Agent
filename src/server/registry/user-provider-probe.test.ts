import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemorySecretStore } from "../secrets/store";
import { AriJsonStore } from "../store";
import { RegistryService } from "./service";
import { diagnoseUserProviderConnections } from "./user-provider-probe";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("user provider diagnostics", () => {
  it("uses the server secret without exposing it and synchronizes discovered models", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-user-provider-probe-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "true" } });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({ displayName: "Test compatible", kind: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", enabled: true, networkPolicy: "local-only", discovery: "endpoint" });
    const secrets = new MemorySecretStore();
    const reference = `ari:provider:${provider.id}`;
    await secrets.set(reference, "unit-test-placeholder");
    await service.setProviderCredential(provider.id, reference, true);
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer unit-test-placeholder");
      return new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "text-embedding-test" }, { id: "model-b" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const results = await diagnoseUserProviderConnections({ store, secrets, fetchImpl });
    expect(results[0]).toMatchObject({ id: provider.id, status: "ready", models: ["model-a", "model-b"] });
    const snapshot = await store.registrySnapshot();
    expect(snapshot.providerConnections.find((item) => item.id === provider.id)?.health).toBe("ready");
    expect(snapshot.modelProfiles.filter((item) => item.providerConnectionId === provider.id).map((item) => ({ modelId: item.modelId, enabled: item.enabled }))).toEqual([{ modelId: "model-a", enabled: false }, { modelId: "model-b", enabled: false }]);
    expect(JSON.stringify(snapshot)).not.toContain("unit-test-placeholder");
  });

  it("removes stale All4land retrieval records while preserving generative siblings", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-user-provider-qualification-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "false" } });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({
      displayName: "All4land-shaped fixture",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    const stale = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "b200/bge-m3",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: [],
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "b200/bge-m3" },
        { id: "b200/jina-v4-retrieval" },
        { id: "b200/jina-v5-omni" },
        { id: "b200/kure-v1" },
        { id: "jina-reranker-v2" },
        { id: "qwen3-reranker" },
        { id: "b200/minimax-m3" },
        { id: "b200/qwen-3.6-27b" },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

    const [result] = await diagnoseUserProviderConnections({
      store,
      secrets: new MemorySecretStore(),
      fetchImpl,
    });

    expect(result).toMatchObject({
      status: "ready",
      models: ["b200/minimax-m3", "b200/qwen-3.6-27b"],
    });
    const snapshot = await store.registrySnapshot();
    expect(snapshot.modelProfiles.find((model) => model.id === stale.id)).toMatchObject({
      enabled: false,
      userDisabled: true,
      availability: "unavailable",
    });
    expect(snapshot.modelProfiles
      .filter((model) => model.providerConnectionId === provider.id && model.enabled)
      .map((model) => model.modelId))
      .toEqual([]);
  });
});

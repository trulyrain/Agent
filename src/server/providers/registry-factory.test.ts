import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RegistryService } from "../registry/service";
import { MemorySecretStore } from "../secrets/store";
import type { SecretStore } from "../secrets/store";
import { AriJsonStore } from "../store";
import { createRegistryHttpProviders } from "./registry-factory";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("registry provider activation", () => {
  it("does not route a user provider until its connection probe is ready", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-factory-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "true" } });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({ displayName: "Probe gated", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9999/v1", enabled: true, networkPolicy: "local-only", discovery: "endpoint" });
    await service.createModel({ ownerType: "provider", ownerId: provider.id, modelId: "probe-model", enabled: true, capabilities: ["chat"], reasoningEfforts: ["medium"] });
    const secrets = new MemorySecretStore();
    const reference = `ari:provider:${provider.id}`;
    await secrets.set(reference, "factory-test-placeholder");
    await service.setProviderCredential(provider.id, reference, true);
    expect(await createRegistryHttpProviders(await store.registrySnapshot(), secrets)).toHaveLength(0);
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.providerConnectionId === provider.id)!.availability = "verified";
    });
    const active = await createRegistryHttpProviders(await store.registrySnapshot(), secrets);
    expect(active.map((item) => item.descriptor.id)).toEqual([provider.id]);
    expect(active[0]?.descriptor.maxSensitivity).toBe("internal");
  });

  it("passes server-discovered Codex reasoning levels into the active adapter", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-factory-codex-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "true" } });
    await store.initialize();
    const service = new RegistryService(store);
    const runtime = await service.createRuntime({
      displayName: "Codex catalog test",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["custom"],
      capabilities: ["chat"],
      workspaceMode: "none",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
    });
    await service.createModel({
      ownerType: "runtime",
      ownerId: runtime.id,
      modelId: "gpt-future-catalog-model",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: ["low", "xhigh"],
    });
    await store.mutateRegistry((registry) => {
      registry.runtimeProfiles.find((item) => item.id === runtime.id)!.availability = "ready";
      registry.modelProfiles.find((item) => item.runtimeProfileId === runtime.id)!.availability = "verified";
    });

    const active = await createRegistryHttpProviders(await store.registrySnapshot(), new MemorySecretStore());
    expect(active).toHaveLength(1);
    expect(active[0]?.descriptor.maxSensitivity).toBe("internal");
    expect(active[0]?.descriptor.reasoningEfforts).toEqual({
      "gpt-future-catalog-model": ["low", "xhigh"],
    });
  });

  it("keeps healthy providers active when another credential reference fails", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-factory-partial-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "false" } });
    await store.initialize();
    const service = new RegistryService(store);
    const bad = await service.createProvider({ displayName: "Broken secret", kind: "openai-api", baseUrl: "https://api.openai.com/v1", enabled: true, networkPolicy: "fixed-origin", discovery: "endpoint" });
    const good = await service.createProvider({ displayName: "Healthy secret", kind: "openai-api", baseUrl: "https://api.openai.com/v1", enabled: true, networkPolicy: "fixed-origin", discovery: "endpoint" });
    await service.createModel({ ownerType: "provider", ownerId: bad.id, modelId: "bad-model", enabled: true, capabilities: ["chat"], reasoningEfforts: [] });
    await service.createModel({ ownerType: "provider", ownerId: good.id, modelId: "good-model", enabled: true, capabilities: ["chat"], reasoningEfforts: [] });
    const badReference = `ari:provider:${bad.id}`;
    const goodReference = `ari:provider:${good.id}`;
    await service.setProviderCredential(bad.id, badReference, true);
    await service.setProviderCredential(good.id, goodReference, true);
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === bad.id)!.health = "ready";
      registry.providerConnections.find((item) => item.id === good.id)!.health = "ready";
      for (const model of registry.modelProfiles.filter((item) => item.providerConnectionId === bad.id || item.providerConnectionId === good.id)) {
        model.availability = "verified";
      }
    });
    const secrets: SecretStore = {
      kind: "memory",
      available: () => true,
      set: async () => undefined,
      get: async (reference) => {
        if (reference === badReference) throw new Error("isolated credential failure");
        return reference === goodReference ? "healthy-fixture-credential" : undefined;
      },
      has: async () => false,
      delete: async () => undefined,
    };

    const active = await createRegistryHttpProviders(await store.registrySnapshot(), secrets);
    expect(active.map((item) => item.descriptor.id)).toEqual([good.id]);
  });

  it("keeps stale non-Chat model records out of active Provider adapters", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-factory-non-chat-")); directories.push(directory);
    const store = new AriJsonStore({ dataDir: directory, registryEnvironment: { ARI_DEMO_MODE: "false" } });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({
      displayName: "Stale catalog fixture",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "b200/bge-m3",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: [],
    });
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });

    expect(await createRegistryHttpProviders(
      await store.registrySnapshot(),
      new MemorySecretStore(),
    )).toEqual([]);
  });
});

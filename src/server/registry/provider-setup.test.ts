import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { DiscoveredConnectionModel } from "./connection-discovery";
import {
  discardProviderSetup,
  PROVIDER_SETUP_TTL_MS,
  readProviderSetup,
  stageProviderSetup,
} from "./provider-setup";
import { toPublicRegistrySnapshot } from "./public";
import { RegistryService } from "./service";
import { MemorySecretStore } from "../secrets/store";
import { AriJsonStore, StoreConflictError } from "../store";

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-setup-"));
  tempDirs.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    defaultProjectName: "Provider setup test",
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  return {
    store,
    service: new RegistryService(store),
    secrets: new MemorySecretStore(),
  };
}

function discoveredModel(modelId: string): DiscoveredConnectionModel {
  return {
    modelId,
    displayName: modelId,
    capabilities: ["chat", "tools"],
    reasoningEfforts: ["low", "medium"],
    reasoningSource: "provider",
  };
}

describe("Provider setup staging", () => {
  it("keeps a staged credential out of both the registry and its public DTO", async () => {
    const { store, secrets } = await fixture();
    const credential = "fixture-private-provider-credential";
    const token = await stageProviderSetup(secrets, {
      displayName: "Staged provider",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      credential,
    });

    const registry = await store.registrySnapshot();
    const publicRegistry = toPublicRegistrySnapshot(registry);

    expect(JSON.stringify(registry)).not.toContain(credential);
    expect(JSON.stringify(registry)).not.toContain(token);
    expect(JSON.stringify(publicRegistry)).not.toContain(credential);
    expect(JSON.stringify(publicRegistry)).not.toContain(token);
    expect(await readProviderSetup(secrets, token)).toMatchObject({
      displayName: "Staged provider",
      credential,
    });

    await discardProviderSetup(secrets, token);
  });

  it("discards only the selected setup and leaves other staged or committed secrets intact", async () => {
    const secrets = new MemorySecretStore();
    const committedReference = "ari:provider:committed-fixture";
    await secrets.set(committedReference, "fixture-committed-credential");
    const first = await stageProviderSetup(secrets, {
      displayName: "First setup",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      credential: "fixture-first-credential",
    });
    const second = await stageProviderSetup(secrets, {
      displayName: "Second setup",
      kind: "anthropic-api",
      baseUrl: "https://api.anthropic.com/v1",
      credential: "fixture-second-credential",
    });

    await discardProviderSetup(secrets, first);

    await expect(readProviderSetup(secrets, first)).rejects.toBeInstanceOf(StoreConflictError);
    expect(await readProviderSetup(secrets, second)).toMatchObject({
      credential: "fixture-second-credential",
    });
    expect(await secrets.get(committedReference)).toBe("fixture-committed-credential");

    await discardProviderSetup(secrets, second);
  });

  it("expires a setup without deleting a committed provider credential", async () => {
    const secrets = new MemorySecretStore();
    const committedReference = "ari:provider:expiry-control";
    await secrets.set(committedReference, "fixture-committed-control");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T00:00:00.000Z"));
    const token = await stageProviderSetup(secrets, {
      displayName: "Expiring setup",
      kind: "gemini-api",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      credential: "fixture-expiring-credential",
    });

    vi.advanceTimersByTime(PROVIDER_SETUP_TTL_MS + 1);

    await expect(readProviderSetup(secrets, token)).rejects.toThrow("만료");
    expect(await secrets.get(`ari:provider:setup:${token}`)).toBeUndefined();
    expect(await secrets.get(committedReference)).toBe("fixture-committed-control");
  });
});

describe("RegistryService connection commit atomicity", () => {
  it("commits a Provider and discovered models without storing the raw credential", async () => {
    const { store, service, secrets } = await fixture();
    const credential = "fixture-provider-commit-credential";
    const setupToken = await stageProviderSetup(secrets, {
      displayName: "Atomic provider",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      credential,
    });
    const setup = await readProviderSetup(secrets, setupToken);
    const providerId = "provider:user:atomic-create";
    const credentialReference = "ari:provider:atomic-create";
    await secrets.set(credentialReference, setup.credential!);

    await service.syncConnectionModels({
      ownerType: "provider",
      ownerId: providerId,
      discoveredModels: [discoveredModel("provider-model-a")],
      selectedModelIds: ["provider-model-a"],
      manualModelIds: [],
      enabled: true,
      providerCommit: {
        createIfMissing: true,
        displayName: setup.displayName,
        kind: setup.kind,
        baseUrl: setup.baseUrl,
        networkPolicy: "fixed-origin",
        credentialConfigured: true,
        secretReference: credentialReference,
      },
    });
    await discardProviderSetup(secrets, setupToken);

    const registry = await store.registrySnapshot();
    const provider = registry.providerConnections.find((item) => item.id === providerId);
    expect(provider).toMatchObject({
      revision: 1,
      enabled: true,
      health: "ready",
      secretConfigured: true,
      secretRef: { kind: "windows-dpapi", reference: credentialReference },
    });
    expect(registry.modelProfiles.find((item) => item.providerConnectionId === providerId)).toMatchObject({
      modelId: "provider-model-a",
      enabled: true,
      availability: "verified",
    });
    expect(JSON.stringify(registry)).not.toContain(credential);
    expect(JSON.stringify(toPublicRegistrySnapshot(registry))).not.toContain(credentialReference);
    expect(JSON.stringify(toPublicRegistrySnapshot(registry))).not.toContain(credential);
  });

  it("preserves all existing Provider metadata when a commit conflicts after applying its draft", async () => {
    const { store, service, secrets } = await fixture();
    const oldReference = "ari:provider:atomic-existing-old";
    await secrets.set(oldReference, "fixture-existing-credential");
    const provider = await service.createProvider({
      displayName: "Existing provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    await service.setProviderCredential(provider.id, oldReference, true);
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "existing-provider-model",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: ["low"],
    });
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    await service.createAgent({
      displayName: "Provider dependent Agent",
      roles: ["custom"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "low",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    const before = await store.registrySnapshot();

    await expect(service.syncConnectionModels({
      ownerType: "provider",
      ownerId: provider.id,
      discoveredModels: [discoveredModel("replacement-provider-model")],
      selectedModelIds: ["replacement-provider-model"],
      manualModelIds: [],
      enabled: true,
      providerCommit: {
        createIfMissing: false,
        displayName: "Uncommitted replacement name",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:9090/v1",
        networkPolicy: "local-only",
        credentialConfigured: true,
        secretReference: "ari:provider:atomic-existing-new",
      },
    })).rejects.toThrow("활성 Agent");

    expect(await store.registrySnapshot()).toEqual(before);
    expect(await secrets.get(oldReference)).toBe("fixture-existing-credential");
  });

  it("creates a Runtime from the server manifest and its model in one commit", async () => {
    const { store, service } = await fixture();
    const runtimeId = "runtime:user:atomic-create";

    await service.syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtimeId,
      discoveredModels: [discoveredModel("runtime-model-a")],
      selectedModelIds: ["runtime-model-a"],
      manualModelIds: [],
      enabled: true,
      version: "fixture-version-1",
      runtimeCommit: {
        createIfMissing: true,
        displayName: "Atomic Codex Runtime",
        kind: "codex-cli",
      },
    });

    const registry = await store.registrySnapshot();
    expect(registry.runtimeProfiles.find((item) => item.id === runtimeId)).toMatchObject({
      revision: 1,
      enabled: true,
      availability: "ready",
      version: "fixture-version-1",
      commandRef: "server-command:codex",
      workspaceMode: "scoped-folder",
    });
    expect(registry.modelProfiles.find((item) => item.runtimeProfileId === runtimeId)).toMatchObject({
      modelId: "runtime-model-a",
      enabled: true,
      availability: "verified",
    });
  });

  it("preserves all existing Runtime metadata when a commit conflicts after applying its draft", async () => {
    const { store, service } = await fixture();
    const runtime = await service.createRuntime({
      displayName: "Existing Codex Runtime",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["coder"],
      capabilities: ["chat"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    });
    await store.mutateRegistry((registry) => {
      registry.runtimeProfiles.find((item) => item.id === runtime.id)!.availability = "ready";
    });
    const model = await service.createModel({
      ownerType: "runtime",
      ownerId: runtime.id,
      modelId: "existing-runtime-model",
      enabled: true,
      capabilities: ["chat", "tools"],
      reasoningEfforts: ["low"],
    });
    await store.mutateRegistry((registry) => {
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    await service.createAgent({
      displayName: "Runtime dependent Agent",
      roles: ["coder"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [runtime.id],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "low",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    const before = await store.registrySnapshot();

    await expect(service.syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtime.id,
      discoveredModels: [discoveredModel("replacement-runtime-model")],
      selectedModelIds: ["replacement-runtime-model"],
      manualModelIds: [],
      enabled: true,
      version: "uncommitted-version",
      runtimeCommit: {
        createIfMissing: false,
        displayName: "Uncommitted Runtime name",
        kind: "codex-cli",
      },
    })).rejects.toThrow("활성 Agent");

    expect(await store.registrySnapshot()).toEqual(before);
  });
});

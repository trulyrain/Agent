import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AriJsonStore, StoreConflictError } from "../store";
import { toPublicRegistrySnapshot } from "./public";
import {
  providerCreateSchema,
  RegistryService,
} from "./service";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-registry-service-"));
  tempDirs.push(directory);
  const store = new AriJsonStore({
    dataDir: directory,
    defaultProjectName: "Registry test",
    registryEnvironment: { ARI_DEMO_MODE: "true" },
  });
  await store.initialize();
  return { directory, store, service: new RegistryService(store) };
}

describe("RegistryService", () => {
  it("creates, updates, disables, and soft-deletes user registry records atomically", async () => {
    const { store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Loopback LLM",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "local-test-model",
      displayName: "Local test model",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low", "medium"],
    });
    const runtime = await service.createRuntime({
      displayName: "Configured custom CLI",
      enabled: false,
      commandRef: "server-command:custom:test",
      supportedRoles: ["coder"],
      capabilities: ["chat", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "argv",
      outputProtocol: "text",
    });
    const agent = await service.createAgent({
      displayName: "My coding Agent",
      roles: ["coder"],
      enabled: true,
      allowedRuntimeIds: [runtime.id],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "medium",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });

    await service.updateProvider(provider.id, { displayName: "Renamed loopback" });
    await service.updateModel(model.id, { enabled: false });
    const nextAgent = await service.updateAgent(agent.id, {
      displayName: "My coding Agent v2",
      defaultReasoning: "low",
    });
    await service.delete("runtimes", runtime.id);

    const snapshot = await store.registrySnapshot();
    expect(snapshot.providerConnections.find((item) => item.id === provider.id)).toMatchObject({
      displayName: "Renamed loopback",
      revision: 2,
    });
    expect(snapshot.modelProfiles.find((item) => item.id === model.id)).toMatchObject({
      enabled: false,
      revision: 2,
    });
    expect(snapshot.runtimeProfiles.find((item) => item.id === runtime.id)).toMatchObject({
      enabled: false,
      userDisabled: true,
      revision: 2,
    });
    expect(snapshot.agentDefinitions.find((item) => item.id === agent.id)).toMatchObject({
      isCurrent: false,
      enabled: false,
    });
    expect(nextAgent).toMatchObject({
      familyId: agent.familyId,
      isCurrent: true,
      revision: 2,
      displayName: "My coding Agent v2",
      defaultReasoning: "low",
    });
    expect(snapshot.registryEvents.map((event) => event.action)).toEqual(
      expect.arrayContaining(["created", "updated", "disabled", "versioned", "deleted"]),
    );
  });

  it("keeps environment records immutable except for a persistent user disable override", async () => {
    const { directory, store, service } = await fixture();
    const environmentProvider = (await store.registrySnapshot()).providerConnections.find(
      (item) => item.id === "provider:env:local",
    )!;

    await expect(
      service.updateProvider(environmentProvider.id, { displayName: "Do not rename" }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    await service.updateProvider(environmentProvider.id, { enabled: false });

    const restarted = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: {
        LOCAL_LLM_ENABLED: "true",
        LOCAL_LLM_BASE_URL: "https://llm.example.test/v1",
        LOCAL_LLM_MODEL: "local-model",
      },
    });
    await restarted.initialize();
    expect(
      (await restarted.registrySnapshot()).providerConnections.find(
        (item) => item.id === environmentProvider.id,
      ),
    ).toMatchObject({ enabled: false, userDisabled: true });
  });

  it("rejects unsafe origins and raw credential-shaped API input", async () => {
    const { service } = await fixture();
    await expect(
      service.createProvider({
        displayName: "Unsafe",
        kind: "openai-compatible",
        baseUrl: "http://example.com/v1",
        enabled: false,
        networkPolicy: "fixed-origin",
        discovery: "configured",
      }),
    ).rejects.toBeInstanceOf(StoreConflictError);
    expect(
      providerCreateSchema.safeParse({
        displayName: "Raw secret",
        kind: "openai-compatible",
        baseUrl: "https://example.com/v1",
        apiKey: "must-not-be-accepted",
      }).success,
    ).toBe(false);
  });

  it("never exposes environment secret references in the public snapshot", async () => {
    const { store } = await fixture();
    const internal = await store.registrySnapshot();
    const publicSnapshot = toPublicRegistrySnapshot(internal);

    expect(JSON.stringify(publicSnapshot)).not.toContain("LOCAL_LLM_API_KEY");
    expect(publicSnapshot.providerConnections.every((item) => !("secretRef" in item))).toBe(true);
  });
});

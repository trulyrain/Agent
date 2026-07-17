import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProviderGateway } from "../providers";
import { AriRuntime } from "../runtime";
import { MemorySecretStore } from "../secrets/store";
import { AriJsonStore } from "../store";
import { RegistryService } from "./service";

const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("registered provider restart persistence", () => {
  it("restores a verified Provider, Main Agent default, dispatch provenance, and assistant metadata", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-provider-restart-"));
    directories.push(directory);
    const registryEnvironment = { ARI_DEMO_MODE: "false" };
    const providerId = "provider:user:restart-persistence";
    const providerModelId = "restart-chat-model";
    const secretReference = `ari:provider:${providerId}:restart-fixture`;
    const secrets = new MemorySecretStore();
    await secrets.set(secretReference, "restart-fixture-credential");

    const firstStore = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Provider restart persistence",
      registryEnvironment,
    });
    await firstStore.initialize();
    const firstService = new RegistryService(firstStore);
    await firstService.syncConnectionModels({
      ownerType: "provider",
      ownerId: providerId,
      discoveredModels: [{
        modelId: providerModelId,
        displayName: "Restart Chat Model",
        reasoningEfforts: ["low", "medium"],
        capabilities: ["chat"],
        reasoningSource: "provider-default",
      }],
      selectedModelIds: [providerModelId],
      manualModelIds: [],
      enabled: true,
      providerCommit: {
        createIfMissing: true,
        displayName: "Restart Provider",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:9999/v1",
        networkPolicy: "local-only",
        credentialConfigured: true,
        secretReference,
        maxSensitivity: "internal",
      },
    });

    const firstRegistry = await firstStore.registrySnapshot();
    const persistedProvider = firstRegistry.providerConnections.find(
      (item) => item.id === providerId,
    );
    const persistedModel = firstRegistry.modelProfiles.find(
      (item) =>
        item.providerConnectionId === providerId &&
        item.modelId === providerModelId,
    );
    expect(persistedProvider).toMatchObject({
      enabled: true,
      health: "ready",
      secretConfigured: true,
      maxSensitivity: "internal",
    });
    expect(persistedModel).toMatchObject({
      enabled: true,
      availability: "verified",
      capabilities: ["chat"],
      reasoningEfforts: ["low", "medium"],
    });
    expect(JSON.stringify(firstRegistry)).not.toContain("restart-fixture-credential");

    const mainAgent = await firstService.createAgent({
      displayName: "Restart Main Agent",
      roles: ["main"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [persistedModel!.id],
      selectionMode: "manual",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "medium",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });

    const restartedStore = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Provider restart persistence",
      registryEnvironment,
    });
    await restartedStore.initialize();
    const restartedRuntime = new AriRuntime({
      store: restartedStore,
      gateway: new ProviderGateway([]),
      secrets,
    });
    await restartedRuntime.initialize();

    const restartedRegistry = await restartedStore.registrySnapshot();
    expect(restartedRegistry.providerConnections.find((item) => item.id === providerId))
      .toMatchObject({ enabled: true, health: "ready" });
    expect(restartedRegistry.modelProfiles.find((item) => item.id === persistedModel!.id))
      .toMatchObject({ enabled: true, availability: "verified" });
    expect(restartedRegistry.agentDefinitions.find((item) => item.id === mainAgent.id))
      .toMatchObject({
        enabled: true,
        isCurrent: true,
        roles: ["main"],
        modelSelector: {
          mode: "manual",
          allowedModelIds: [persistedModel!.id],
        },
      });

    expect(await restartedRuntime.selectableModelCatalog()).toEqual([{
      id: providerId,
      label: "Restart Provider",
      ownerType: "provider",
      kind: "openai-compatible",
      source: "registered",
      maxSensitivity: "internal",
      models: [{
        id: providerModelId,
        label: "Restart Chat Model",
        reasoningEfforts: ["low", "medium"],
        modes: ["chat"],
      }],
    }]);
    const defaultSelection = await restartedRuntime.defaultModelSelection({
      mode: "chat",
      sensitivity: "internal",
    });
    expect(defaultSelection).toMatchObject({
      providerId,
      model: providerModelId,
      reasoningEffort: "medium",
      source: "agent",
      agentDefinitionId: mainAgent.id,
      agentDefinitionRevision: mainAgent.revision,
    });

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new URL(String(url)).pathname).toBe("/v1/chat/completions");
      expect(new Headers(init?.headers).get("authorization"))
        .toBe("Bearer restart-fixture-credential");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({ model: providerModelId });
      return Response.json({
        id: "chatcmpl-restart-fixture",
        model: providerModelId,
        choices: [{
          finish_reason: "stop",
          message: { content: "restart persistence response" },
        }],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 4,
          total_tokens: 16,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [project] = await restartedStore.listProjects();
    const thread = await restartedStore.createThread({
      projectId: project!.id,
      mode: "chat",
      title: "Restart persistence dispatch",
    });
    const result = await restartedRuntime.orchestrator.chat({
      projectId: project!.id,
      threadId: thread.id,
      userMessage: "Verify the restored provider.",
      sensitivity: "internal",
      preferredProvider: defaultSelection!.providerId,
      preferredModel: defaultSelection!.model,
      reasoningEffort: defaultSelection!.reasoningEffort,
      agentDefinitionId: defaultSelection!.agentDefinitionId,
      agentDefinitionRevision: defaultSelection!.agentDefinitionRevision,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.response).toMatchObject({
      provider: providerId,
      model: providerModelId,
      text: "restart persistence response",
    });
    expect(result.executionSnapshot).toMatchObject({
      resolutionStatus: "resolved",
      agentDefinitionId: mainAgent.id,
      agentDefinitionRevision: mainAgent.revision,
      modelProfileId: persistedModel!.id,
      modelProfileRevision: persistedModel!.revision,
      requestedProviderId: providerId,
      resolvedProviderId: providerId,
      requestedModel: providerModelId,
      resolvedModel: providerModelId,
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
    });

    const finalStore = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Provider restart persistence",
      registryEnvironment,
    });
    await finalStore.initialize();
    const assistant = (await finalStore.listMessages(thread.id)).find(
      (message) => message.role === "assistant",
    );
    expect(assistant).toMatchObject({
      status: "completed",
      provider: providerId,
      model: providerModelId,
      content: "restart persistence response",
      metadata: {
        requestedProvider: providerId,
        requestedModel: providerModelId,
        actualProvider: providerId,
        actualModel: providerModelId,
        reasoningEffort: "medium",
        executionSnapshot: {
          agentDefinitionId: mainAgent.id,
          modelProfileId: persistedModel!.id,
          requestedProviderId: providerId,
          resolvedProviderId: providerId,
          requestedModel: providerModelId,
          resolvedModel: providerModelId,
          requestedReasoning: "medium",
          resolvedReasoning: "medium",
        },
      },
    });
  });
});

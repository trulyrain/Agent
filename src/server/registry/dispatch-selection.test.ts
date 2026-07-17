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

describe("registered model dispatch selection", () => {
  it("hot-activates a user model and preserves exact provider/model/reasoning provenance", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dispatch-selection-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({
      displayName: "Registered OpenAI fixture",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      networkPolicy: "fixed-origin",
      discovery: "endpoint",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "gpt-5-fixture",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low", "high"],
    });
    const secrets = new MemorySecretStore();
    const reference = `ari:provider:${provider.id}`;
    await secrets.set(reference, "fixture-credential");
    await service.setProviderCredential(provider.id, reference, true);
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    const agent = await service.createAgent({
      displayName: "Main fixture",
      roles: ["main"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [model.id],
      selectionMode: "manual",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "high",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    const fetchMock = vi.fn(async () => Response.json({
      id: "response-fixture",
      model: "gpt-5-fixture",
      status: "completed",
      output_text: "registered response",
      usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets,
    });
    await runtime.initialize();

    expect(await runtime.selectableModelCatalog()).toEqual([{
      id: provider.id,
      label: "Registered OpenAI fixture",
      ownerType: "provider",
      kind: "openai-api",
      source: "registered",
      maxSensitivity: "internal",
      models: [{
        id: "gpt-5-fixture",
        label: "gpt-5-fixture",
        reasoningEfforts: ["low", "high"],
        modes: ["chat", "work"],
      }],
    }]);
    expect(await runtime.defaultModelSelection()).toMatchObject({
      providerId: provider.id,
      model: "gpt-5-fixture",
      reasoningEffort: "high",
      source: "agent",
      agentDefinitionId: agent.id,
    });
    expect(await runtime.defaultModelSelection({ mode: "chat", sensitivity: "internal" }))
      .toMatchObject({ providerId: provider.id, model: "gpt-5-fixture" });
    await expect(runtime.assertSelectableModel(
      provider.id,
      "gpt-5-fixture",
      "high",
      { mode: "chat", sensitivity: "confidential" },
    )).rejects.toThrow("프로젝트 데이터를 처리하도록 허용되지 않았습니다");
    await expect(runtime.assertSelectableModel(
      provider.id,
      "gpt-5-fixture",
      "high",
      { mode: "work", sensitivity: "public" },
    )).resolves.toBeUndefined();

    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project!.id, mode: "chat" });
    const result = await runtime.orchestrator.chat({
      projectId: project!.id,
      threadId: thread.id,
      userMessage: "Use the registered model",
      sensitivity: "public",
      preferredProvider: provider.id,
      preferredModel: "gpt-5-fixture",
      reasoningEffort: "high",
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
    });

    expect(result.response).toMatchObject({
      provider: provider.id,
      model: "gpt-5-fixture",
      text: "registered response",
    });
    expect(result.executionSnapshot).toMatchObject({
      resolutionStatus: "resolved",
      agentDefinitionId: agent.id,
      modelProfileId: model.id,
      modelProfileRevision: model.revision,
      requestedProviderId: provider.id,
      resolvedProviderId: provider.id,
      requestedModel: "gpt-5-fixture",
      resolvedModel: "gpt-5-fixture",
      requestedReasoning: "high",
      resolvedReasoning: "high",
    });
    const [, requestInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(requestInit.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: "gpt-5-fixture",
      reasoning: { effort: "high" },
    });
    const assistant = (await store.listMessages(thread.id)).find((item) => item.role === "assistant");
    expect(assistant?.metadata?.executionSnapshot).toMatchObject({
      modelProfileId: model.id,
      resolvedProviderId: provider.id,
      resolvedModel: "gpt-5-fixture",
    });

    const explicitThread = await store.createThread({ projectId: project!.id, mode: "chat" });
    const explicitResult = await runtime.orchestrator.chat({
      projectId: project!.id,
      threadId: explicitThread.id,
      userMessage: "Explicit composer override",
      sensitivity: "public",
      preferredProvider: provider.id,
      preferredModel: "gpt-5-fixture",
      reasoningEffort: "low",
    });
    expect(explicitResult.executionSnapshot.agentDefinitionId).toBeUndefined();
    expect(explicitResult.executionSnapshot.agentDefinitionRevision).toBeUndefined();

    const disabledAgent = await service.updateAgent(agent.id, { enabled: false });
    expect(disabledAgent.enabled).toBe(false);
    await service.updateProvider(provider.id, { enabled: false });
    await runtime.syncRegisteredProviders();
    expect(await runtime.selectableModelCatalog()).toEqual([]);
    await expect(runtime.assertSelectableModel(provider.id, model.modelId))
      .rejects.toThrow("등록되어 있지 않거나");
  });

  it("keeps two registered providers, multiple models, and reasoning exact across ten mixed dispatches", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dispatch-mixed-ten-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const secrets = new MemorySecretStore();
    const providerA = await service.createProvider({
      displayName: "Registered OpenAI fixture A",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      networkPolicy: "fixed-origin",
      discovery: "endpoint",
    });
    const providerB = await service.createProvider({
      displayName: "Registered OpenAI fixture B",
      kind: "openai-api",
      baseUrl: "https://api.openai.com/v1",
      enabled: true,
      networkPolicy: "fixed-origin",
      discovery: "endpoint",
    });
    const modelA1 = await service.createModel({
      ownerType: "provider",
      ownerId: providerA.id,
      modelId: "mixed-a-reasoning",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low", "high"],
    });
    const modelA2 = await service.createModel({
      ownerType: "provider",
      ownerId: providerA.id,
      modelId: "mixed-a-balanced",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["medium"],
    });
    const modelB1 = await service.createModel({
      ownerType: "provider",
      ownerId: providerB.id,
      modelId: "mixed-b-reasoning",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low", "medium", "high"],
    });
    const modelB2 = await service.createModel({
      ownerType: "provider",
      ownerId: providerB.id,
      modelId: "mixed-b-fast",
      enabled: true,
      capabilities: ["chat", "json"],
      reasoningEfforts: ["low"],
    });
    const credentialA = "fixture-provider-a-credential";
    const credentialB = "fixture-provider-b-credential";
    const referenceA = `ari:provider:${providerA.id}`;
    const referenceB = `ari:provider:${providerB.id}`;
    await secrets.set(referenceA, credentialA);
    await secrets.set(referenceB, credentialB);
    await service.setProviderCredential(providerA.id, referenceA, true);
    await service.setProviderCredential(providerB.id, referenceB, true);
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === providerA.id)!.health = "ready";
      registry.providerConnections.find((item) => item.id === providerB.id)!.health = "ready";
      for (const model of [modelA1, modelA2, modelB1, modelB2]) {
        registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
      }
    });

    const adapterCalls: Array<{
      providerId: string;
      body: Record<string, unknown>;
    }> = [];
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      const providerId = authorization === `Bearer ${credentialA}`
        ? providerA.id
        : authorization === `Bearer ${credentialB}`
          ? providerB.id
          : undefined;
      if (!providerId) throw new Error("Unexpected provider credential in mixed dispatch fixture.");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      adapterCalls.push({ providerId, body });
      return Response.json({
        id: `response-${adapterCalls.length}`,
        model: body.model,
        status: "completed",
        output_text: `${providerId}:${String(body.model)}:${adapterCalls.length}`,
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets,
    });
    await runtime.initialize();
    const [project] = await store.listProjects();
    const thread = await store.createThread({ projectId: project!.id, mode: "chat" });
    const modelProfileById = new Map([
      [modelA1.modelId, modelA1],
      [modelA2.modelId, modelA2],
      [modelB1.modelId, modelB1],
      [modelB2.modelId, modelB2],
    ]);
    const sequence = [
      { providerId: providerA.id, model: modelA1.modelId, reasoning: "low" },
      { providerId: providerB.id, model: modelB1.modelId, reasoning: "medium" },
      { providerId: providerA.id, model: modelA2.modelId, reasoning: "medium" },
      { providerId: providerB.id, model: modelB2.modelId, reasoning: "low" },
      { providerId: providerA.id, model: modelA1.modelId, reasoning: "high" },
      { providerId: providerB.id, model: modelB1.modelId, reasoning: "high" },
      { providerId: providerA.id, model: modelA2.modelId, reasoning: "auto" },
      { providerId: providerB.id, model: modelB1.modelId, reasoning: "low" },
      { providerId: providerA.id, model: modelA1.modelId, reasoning: "auto" },
      { providerId: providerB.id, model: modelB2.modelId, reasoning: "auto" },
    ] as const;
    const callsByProvider = new Map<string, number>([
      [providerA.id, 0],
      [providerB.id, 0],
    ]);

    for (const [index, expected] of sequence.entries()) {
      const otherProviderId = expected.providerId === providerA.id ? providerB.id : providerA.id;
      const selectedBefore = callsByProvider.get(expected.providerId) ?? 0;
      const otherBefore = callsByProvider.get(otherProviderId) ?? 0;
      const result = await runtime.orchestrator.chat({
        projectId: project!.id,
        threadId: thread.id,
        userMessage: `Mixed dispatch ${index + 1}`,
        sensitivity: "public",
        preferredProvider: expected.providerId,
        preferredModel: expected.model,
        reasoningEffort: expected.reasoning,
      }).catch((error: unknown) => {
        throw new Error(
          `Mixed dispatch ${index + 1} failed for ${expected.providerId}/${expected.model}/${expected.reasoning}.`,
          { cause: error },
        );
      });
      const adapterCall = adapterCalls.at(-1)!;
      callsByProvider.set(adapterCall.providerId, (callsByProvider.get(adapterCall.providerId) ?? 0) + 1);

      expect(adapterCalls).toHaveLength(index + 1);
      expect(adapterCall.providerId).toBe(expected.providerId);
      expect(adapterCall.body.model).toBe(expected.model);
      if (expected.reasoning === "auto") {
        expect(adapterCall.body).not.toHaveProperty("reasoning");
      } else {
        expect(adapterCall.body.reasoning).toEqual({ effort: expected.reasoning });
      }
      expect(callsByProvider.get(expected.providerId)).toBe(selectedBefore + 1);
      expect(callsByProvider.get(otherProviderId)).toBe(otherBefore);

      expect(result.response).toMatchObject({
        provider: expected.providerId,
        model: expected.model,
        text: `${expected.providerId}:${expected.model}:${index + 1}`,
      });
      expect(result.executionSnapshot).toMatchObject({
        resolutionStatus: "resolved",
        modelProfileId: modelProfileById.get(expected.model)!.id,
        requestedProviderId: expected.providerId,
        resolvedProviderId: expected.providerId,
        requestedModel: expected.model,
        resolvedModel: expected.model,
        requestedReasoning: expected.reasoning,
        resolvedReasoning: expected.reasoning,
      });

      const assistant = (await store.listMessages(thread.id))
        .filter((message) => message.role === "assistant")
        .at(-1);
      expect(assistant).toMatchObject({
        status: "completed",
        provider: expected.providerId,
        model: expected.model,
        metadata: {
          requestedProvider: expected.providerId,
          requestedModel: expected.model,
          actualProvider: expected.providerId,
          actualModel: expected.model,
          reasoningEffort: expected.reasoning,
          executionSnapshot: {
            modelProfileId: modelProfileById.get(expected.model)!.id,
            requestedProviderId: expected.providerId,
            resolvedProviderId: expected.providerId,
            requestedModel: expected.model,
            resolvedModel: expected.model,
            requestedReasoning: expected.reasoning,
            resolvedReasoning: expected.reasoning,
          },
        },
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(callsByProvider).toEqual(new Map([
      [providerA.id, 5],
      [providerB.id, 5],
    ]));
    const assistants = (await store.listMessages(thread.id))
      .filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(10);
    expect(assistants.map((message) => ({
      provider: message.provider,
      model: message.model,
      reasoning: message.metadata?.reasoningEffort,
    }))).toEqual(sequence.map((item) => ({
      provider: item.providerId,
      model: item.model,
      reasoning: item.reasoning,
    })));
  });

  it("rejects environment adapters that were not registered by the user", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dispatch-unregistered-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    expect(await runtime.selectableModelCatalog()).toEqual([]);
    await expect(runtime.assertSelectableModel("openai", "gpt-unregistered"))
      .rejects.toThrow("등록되어 있지 않거나");
  });

  it("keeps stale non-Chat Registry records out of the Composer catalog", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dispatch-non-chat-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({
      displayName: "Stale non-Chat fixture",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "qwen3-reranker",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: [],
    });
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    expect(await runtime.selectableModelCatalog()).toEqual([]);
    await expect(runtime.assertSelectableModel(provider.id, model.modelId))
      .rejects.toThrow("등록되어 있지 않거나");
  });

  it("keeps a Chat-only registered model out of Work dispatch", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dispatch-chat-only-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const provider = await service.createProvider({
      displayName: "Chat-only fixture",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "endpoint",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "chat-only-model",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: [],
    });
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    const catalog = await runtime.selectableModelCatalog();
    expect(catalog[0]?.models[0]?.modes).toEqual(["chat"]);
    await expect(runtime.assertSelectableModel(
      provider.id,
      "chat-only-model",
      "auto",
      { mode: "work", sensitivity: "confidential" },
    )).rejects.toThrow("Work 계획·검증");
  });
});

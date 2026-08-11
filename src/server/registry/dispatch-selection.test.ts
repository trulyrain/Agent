import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_HOST_PROTOCOL_VERSION } from "@/agent-host/protocol";
import { DemoProvider, ProviderGateway } from "../providers";
import { AriRuntime } from "../runtime";
import { MemorySecretStore } from "../secrets/store";
import { AriJsonStore } from "../store";
import { RegistryService } from "./service";
import { LocalWorkspaceBackend } from "../workspaces/backend";
import { requireAgentHostClient } from "../agent-host/client";
import type { AgentHostClient } from "../agent-host/client";
import { scheduledBindingPermissionPolicyHash } from "../agent-host/scheduled-binding-policy";

const directories: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("registered model dispatch selection", () => {
  it("resolves only an explicit single-role user Agent as the dedicated planner", async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-dedicated-planner-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([new DemoProvider({ enabled: true })]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    expect(await runtime.resolveDedicatedAgentModelSelection("planner", {
      mode: "work",
      sensitivity: "public",
    })).toBeUndefined();

    const service = new RegistryService(store);
    const planner = await service.createAgent({
      displayName: "My Planning Agent",
      roles: ["planner"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "policy-routed",
      defaultReasoning: "auto",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 1,
    });

    await expect(runtime.resolveDedicatedAgentModelSelection("planner", {
      mode: "work",
      sensitivity: "public",
    })).resolves.toMatchObject({
      agentDefinitionId: planner.id,
      agentDefinitionRevision: planner.revision,
      agentDisplayName: "My Planning Agent",
      providerId: "demo",
      model: "ari-demo-v1",
    });
  });

  it("resolves every frozen scheduled binding field and rejects drift", async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-scheduled-binding-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const digest = "7".repeat(64);
    const agent = await service.createPackagedAgent({
      displayName: "Scheduled Research Agent",
      roles: ["researcher"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "policy-routed",
      defaultReasoning: "auto",
      toolAllowlist: [],
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 1,
    }, {
      packageId: "ari.scheduled.research",
      version: "1.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      instructionsRef: `blobs/sha256/77/${digest}`,
      instructionsHash: digest,
    });
    let status: "published" | "retired" = "published";
    const version = () => ({
      schemaVersion: 1 as const,
      packageId: "ari.scheduled.research",
      version: "1.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      sourceKind: "local-folder" as const,
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
      instructionsSha256: digest,
      instructionsBlobRef: `blobs/sha256/77/${digest}`,
      declaredRisk: "R0" as const,
      workspaceAccess: "read" as const,
      requestedTools: [],
      requestedRuntimeCapabilities: ["chat"],
      evaluation: {
        status: "passed" as const,
        evaluationId: "evaluation:scheduled",
        resultDigestSha256: "8".repeat(64),
        evaluatedAt: "2026-08-05T00:00:00.000Z",
      },
      approvalId: "11111111-1111-4111-8111-111111111111",
      publishedAt: "2026-08-05T00:00:00.000Z",
      status,
    });
    const catalog = () => ({
      schemaVersion: 1 as const,
      packageId: "ari.scheduled.research",
      catalogVersion: 3,
      defaultDigestSha256: status === "published" ? digest : undefined,
      updatedAt: "2026-08-05T00:00:00.000Z",
      versions: [version()],
    });
    const host = {
      listAgentPackages: async () => ({ catalogs: [catalog()] }),
      getAgentPackage: async () => ({ catalog: catalog() }),
      claimScheduledExecutions: async () => ({
        consumerId: "ari-web-scheduled-work-v1",
        executions: [],
      }),
      orchestrationCommand: async () => ({}),
      orchestrationSnapshot: async () => ({}),
    } as unknown as AgentHostClient;
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([new DemoProvider({ enabled: true })]),
      secrets: new MemorySecretStore(),
      agentHostClient: host,
    });
    await runtime.initialize();
    const selected = await runtime.resolveAgentModelSelection("researcher", {
      mode: "work",
      sensitivity: "public",
    });
    expect(selected?.packageBinding?.digestSha256).toBe(digest);
    const binding = {
      role: "researcher",
      agentDefinitionId: selected!.agentDefinitionId,
      agentDefinitionRevision: selected!.agentDefinitionRevision,
      packageId: selected!.packageBinding!.packageId,
      packageCatalogVersion: 3,
      packageDigestSha256: selected!.packageBinding!.digestSha256,
      providerConnectionId: selected!.ownerProfileId,
      providerConnectionRevision: selected!.ownerProfileRevision,
      modelProfileId: selected!.modelProfileId,
      modelProfileRevision: selected!.modelProfileRevision,
      ...(selected!.runtimeProfileId
        ? {
            runtimeProfileId: selected!.runtimeProfileId,
            runtimeProfileRevision: selected!.runtimeProfileRevision!,
          }
        : {}),
      reasoningEffort: selected!.reasoningEffort,
      permissionPolicyId: selected!.permissionPolicyId,
      permissionPolicyHash: scheduledBindingPermissionPolicyHash({
        ...selected!,
        packageBinding: selected!.packageBinding!,
      }),
    };

    await expect(runtime.resolveScheduledAgentBinding(binding, {
      sensitivity: "public",
    })).resolves.toMatchObject({
      agentDefinitionId: agent.id,
      modelProfileId: selected!.modelProfileId,
      fallbackPolicy: "none",
    });
    await expect(runtime.resolveScheduledAgentBinding({
      ...binding,
      modelProfileRevision: binding.modelProfileRevision + 1,
    }, { sensitivity: "public" })).rejects.toThrow(/stale or unavailable/u);
    await expect(runtime.resolveScheduledAgentBinding({
      ...binding,
      permissionPolicyHash: "f".repeat(64),
    }, { sensitivity: "public" })).rejects.toThrow(/stale or unavailable/u);
    status = "retired";
    await expect(runtime.resolveScheduledAgentBinding(binding, {
      sensitivity: "public",
    })).rejects.toThrow(/stale or unavailable/u);
  });

  it("fails package-backed Agents closed until the Host proves the exact default", async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-package-dispatch-"));
    directories.push(directory);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const digest = "a".repeat(64);
    const agent = await service.createPackagedAgent({
      displayName: "Package Research Agent",
      roles: ["researcher"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "auto",
      toolAllowlist: [],
      permissionPolicyId: "policy:default:auto-safe",
      workspaceAccess: "read",
      concurrency: 2,
      timeoutMs: 60_000,
      retryLimit: 2,
      budgetUsd: 4.5,
    }, {
      packageId: "ari.research",
      version: "1.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      instructionsRef: `blobs/sha256/aa/${digest}`,
      instructionsHash: digest,
    });
    const runtime = new AriRuntime({
      store,
      gateway: new ProviderGateway([new DemoProvider({ enabled: true })]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();
    await expect(runtime.resolveAgentModelSelection("researcher"))
      .resolves.not.toMatchObject({ agentDefinitionId: agent.id });

    vi.stubEnv("ARI_AGENT_HOST_URL", "http://127.0.0.1:3210");
    vi.stubEnv("ARI_AGENT_HOST_TOKEN", "t".repeat(32));
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      return Response.json({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: request.requestId,
        ok: true,
        result: {
          catalogs: [{
            schemaVersion: 1,
            packageId: "ari.research",
            catalogVersion: 3,
            defaultDigestSha256: digest,
            updatedAt: "2026-08-02T00:00:00.000Z",
            versions: [{
              schemaVersion: 1,
              packageId: "ari.research",
              version: "1.0.0",
              digestSha256: digest,
              publisherId: "publisher:local",
              sourceKind: "local-folder",
              agentDefinitionId: agent.id,
              agentDefinitionRevision: agent.revision,
              instructionsSha256: digest,
              instructionsBlobRef: `blobs/sha256/aa/${digest}`,
              declaredRisk: "R0",
              workspaceAccess: "read",
              requestedTools: [],
              requestedRuntimeCapabilities: ["chat"],
              evaluation: {
                status: "passed",
                evaluationId: "evaluation:fixture",
                resultDigestSha256: "b".repeat(64),
                evaluatedAt: "2026-08-02T00:00:00.000Z",
              },
              approvalId: "11111111-1111-4111-8111-111111111111",
              publishedAt: "2026-08-02T00:00:00.000Z",
              status: "published",
            }],
          }],
        },
      });
    }));
    await expect(requireAgentHostClient().listAgentPackages()).resolves.toMatchObject({
      catalogs: [{ defaultDigestSha256: digest }],
    });
    expect((await store.registrySnapshot()).agentDefinitions.find((item) => item.id === agent.id)).toMatchObject({
      enabled: true,
      isCurrent: true,
      roles: ["researcher"],
      modelSelector: { requiredCapabilities: ["chat"] },
    });
    await expect(runtime.selectableModelCatalog()).resolves.toMatchObject([
      { id: "demo", models: [{ id: "ari-demo-v1" }] },
    ]);
    await expect(runtime.resolveAgentModelSelection("researcher"))
      .resolves.toMatchObject({
        agentDefinitionId: agent.id,
        packageBinding: { packageId: "ari.research", digestSha256: digest },
        fallbackPolicy: "none",
        permissionPolicyId: "policy:default:auto-safe",
        concurrency: 2,
        timeoutMs: 60_000,
        retryLimit: 2,
        budgetUsd: 4.5,
      });

    const secondDigest = "c".repeat(64);
    const secondAgent = await service.createPackagedAgent({
      displayName: "Package Research Agent v2",
      roles: ["researcher"],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto",
      requiredCapabilities: ["chat"],
      fallbackPolicy: "policy-routed",
      defaultReasoning: "auto",
      toolAllowlist: [],
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    }, {
      packageId: "ari.research",
      version: "2.0.0",
      digestSha256: secondDigest,
      publisherId: "publisher:local",
      instructionsRef: `blobs/sha256/cc/${secondDigest}`,
      instructionsHash: secondDigest,
    });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      const version = (target: typeof agent, targetDigest: string, semanticVersion: string, status: "published" | "retired") => ({
        schemaVersion: 1,
        packageId: "ari.research",
        version: semanticVersion,
        digestSha256: targetDigest,
        publisherId: "publisher:local",
        sourceKind: "local-folder",
        agentDefinitionId: target.id,
        agentDefinitionRevision: target.revision,
        instructionsSha256: targetDigest,
        instructionsBlobRef: `blobs/sha256/${targetDigest.slice(0, 2)}/${targetDigest}`,
        declaredRisk: "R0",
        workspaceAccess: "read",
        requestedTools: [],
        requestedRuntimeCapabilities: ["chat"],
        evaluation: {
          status: "passed",
          evaluationId: `evaluation:${semanticVersion.replaceAll(".", "-")}`,
          resultDigestSha256: "d".repeat(64),
          evaluatedAt: "2026-08-02T00:00:00.000Z",
        },
        approvalId: "11111111-1111-4111-8111-111111111111",
        publishedAt: "2026-08-02T00:00:00.000Z",
        status,
      });
      return Response.json({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: request.requestId,
        ok: true,
        result: {
          catalogs: [{
            schemaVersion: 1,
            packageId: "ari.research",
            catalogVersion: 6,
            defaultDigestSha256: secondDigest,
            updatedAt: "2026-08-02T00:00:00.000Z",
            versions: [
              version(agent, digest, "1.0.0", "retired"),
              version(secondAgent, secondDigest, "2.0.0", "published"),
            ],
          }],
        },
      });
    }));
    await expect(runtime.resolveAgentModelSelection("researcher"))
      .resolves.toMatchObject({
        agentDefinitionId: secondAgent.id,
        packageBinding: { digestSha256: secondDigest },
      });
    const pinnedProject = await store.createProject({
      name: "Pinned research project",
      agentTemplateBinding: {
        schemaVersion: 1,
        projectTemplateId: "project:research",
        projectTemplateVersion: 1,
        teamTemplateId: "team:research",
        teamTemplateVersion: 1,
        rolePackages: [{ role: "researcher", packageId: "ari.research", digestSha256: digest }],
      },
    });
    await expect(runtime.resolveAgentModelSelection("researcher", { projectId: pinnedProject.id }))
      .resolves.toMatchObject({
        agentDefinitionId: agent.id,
        packageBinding: { digestSha256: digest },
      });
  });

  it("binds a registered Codex Research Agent to an exact managed Host Runtime", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-host-work-selection-"));
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "ari-host-workspace-"));
    directories.push(directory, workspaceRoot);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const runtimeProfile = await service.createRuntime({
      displayName: "Registered Codex Host Runtime",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["researcher"],
      capabilities: ["chat", "tools", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
    });
    const model = await service.createModel({
      ownerType: "runtime",
      ownerId: runtimeProfile.id,
      modelId: "gpt-5.6-terra",
      enabled: true,
      capabilities: ["chat", "tools"],
      reasoningEfforts: ["low", "medium"],
    });
    await store.mutateRegistry((registry) => {
      registry.runtimeProfiles.find((item) => item.id === runtimeProfile.id)!.availability = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    const agent = await service.createAgent({
      displayName: "Host Research Agent",
      roles: ["researcher"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [runtimeProfile.id],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat", "tools"],
      fallbackPolicy: "none",
      defaultReasoning: "auto",
      toolAllowlist: ["web-search"],
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    const [project] = await store.listProjects();
    const workspace = await new LocalWorkspaceBackend(store, { workspaceRoot })
      .bindProject({ projectId: project!.id, kind: "managed" });
    const ari = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets: new MemorySecretStore(),
      hostWorkRuntimeEnabled: true,
    });
    await ari.initialize();

    await expect(ari.resolveAgentModelSelection("researcher", {
      mode: "work",
      sensitivity: "public",
      projectId: project!.id,
    })).resolves.toMatchObject({
      agentDefinitionId: agent.id,
      providerId: runtimeProfile.id,
      model: "gpt-5.6-terra",
      toolAllowlist: ["web-search"],
      runtimeExecution: {
        runtimeKind: "codex-cli",
        runtimeProfileId: runtimeProfile.id,
        runtimeProfileRevision: runtimeProfile.revision,
        modelProfileId: model.id,
        modelProfileRevision: model.revision,
        workspaceBindingId: workspace.id,
        workspaceBindingRevision: workspace.revision,
        permissionPolicyId: "policy:default:ask",
        permissionPolicyHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        agentDefinitionId: agent.id,
        requestedReasoning: "auto",
        resolvedReasoning: "medium",
        toolGrant: ["web-search"],
      },
    });
  });

  it("selects Coder materialization only with an explicit grant and both workspace roles", async () => {
    vi.stubEnv("ARI_WINDOWS_RUNTIME_LAUNCH", "1");
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-coder-work-selection-"),
    );
    const workspaceRoot = await mkdtemp(
      path.join(os.tmpdir(), "ari-coder-workspace-"),
    );
    const sourceRoot = await mkdtemp(
      path.join(os.tmpdir(), "ari-coder-source-"),
    );
    directories.push(directory, workspaceRoot, sourceRoot);
    const store = new AriJsonStore({
      dataDir: directory,
      registryEnvironment: { ARI_DEMO_MODE: "false" },
    });
    await store.initialize();
    const service = new RegistryService(store);
    const runtimeProfile = await service.createRuntime({
      displayName: "Coder Codex Runtime",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["coder"],
      capabilities: ["chat", "workspace-read"],
      workspaceMode: "scoped-folder",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
    });
    const model = await service.createModel({
      ownerType: "runtime",
      ownerId: runtimeProfile.id,
      modelId: "gpt-5.6-terra",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: ["medium"],
    });
    await store.mutateRegistry((registry) => {
      registry.runtimeProfiles.find(
        (item) => item.id === runtimeProfile.id,
      )!.availability = "ready";
      registry.modelProfiles.find(
        (item) => item.id === model.id,
      )!.availability = "verified";
    });
    const agent = await service.createAgent({
      displayName: "Host Coder Agent",
      roles: ["coder"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [runtimeProfile.id],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "medium",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "git-worktree",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    const [project] = await store.listProjects();
    const backend = new LocalWorkspaceBackend(store, {
      workspaceRoot,
    });
    const managed = await backend.bindProject({
      projectId: project!.id,
      kind: "managed",
    });
    const source = await backend.bindProject({
      projectId: project!.id,
      kind: "linked-folder",
      linkedRoot: sourceRoot,
    });
    const ari = new AriRuntime({
      store,
      gateway: new ProviderGateway([]),
      secrets: new MemorySecretStore(),
    });
    await ari.initialize();

    await expect(
      ari.resolveAgentModelSelection("coder", {
        mode: "work",
        sensitivity: "public",
        projectId: project!.id,
      }),
    ).resolves.toMatchObject({
      agentDefinitionId: agent.id,
      runtimeExecution: {
        workspaceBindingId: managed.id,
        worktree: {
          sourceWorkspaceBindingId: source.id,
          sourceWorkspaceBindingRevision: source.revision,
          sourceRepositoryRelativePath: "",
        },
      },
    });
  });

  it("resolves the built-in Research Agent to the exact Demo adapter model", async () => {
    vi.stubEnv("ARI_DEMO_MODE", "true");
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-demo-research-agent-"));
    directories.push(directory);
    const runtime = new AriRuntime({
      store: new AriJsonStore({
        dataDir: directory,
        registryEnvironment: { ARI_DEMO_MODE: "true" },
      }),
      gateway: new ProviderGateway([new DemoProvider({ enabled: true })]),
      secrets: new MemorySecretStore(),
    });
    await runtime.initialize();

    expect(await runtime.selectableModelCatalog()).toEqual([
      expect.objectContaining({
        id: "demo",
        models: [expect.objectContaining({ id: "ari-demo-v1", modes: ["chat", "work"] })],
      }),
    ]);
    const registry = await runtime.store.registrySnapshot();
    expect(registry.modelProfiles).toContainEqual(expect.objectContaining({
      providerConnectionId: "provider:system:demo",
      modelId: "ari-demo-v1",
      enabled: true,
    }));

    await expect(runtime.resolveAgentModelSelection("researcher", {
      mode: "work",
      sensitivity: "internal",
    })).resolves.toMatchObject({
      agentDisplayName: "Research Agent",
      providerId: "demo",
      model: "ari-demo-v1",
    });
    await expect(runtime.resolveAgentModelSelection("verifier", {
      mode: "work",
      sensitivity: "internal",
    })).resolves.toMatchObject({
      agentDisplayName: "Verification Agent",
      providerId: "demo",
      model: "ari-demo-v1",
    });
  });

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
    await expect(runtime.resolveAgentForModelSelection("main", {
      providerId: provider.id,
      model: "gpt-5-fixture",
      reasoningEffort: "high",
    }, {
      mode: "work",
      sensitivity: "public",
    })).resolves.toMatchObject({
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
      agentDisplayName: "Main fixture",
      providerId: provider.id,
      model: "gpt-5-fixture",
      reasoningEffort: "high",
    });
    await expect(runtime.resolveAgentForModelSelection("main", {
      providerId: provider.id,
      model: "gpt-not-allowed",
      reasoningEffort: "high",
    }, {
      mode: "work",
      sensitivity: "public",
    })).resolves.toBeUndefined();
    await expect(store.resolveExecutionSnapshot({
      role: "planner",
      sensitivity: "public",
      policy: "balanced",
      requiredCapabilities: ["json"],
      requestedProviderId: provider.id,
      requestedModel: "gpt-5-fixture",
      requestedReasoning: "high",
      resolvedProviderId: provider.id,
      resolvedModel: "gpt-5-fixture",
      resolvedReasoning: "high",
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
    })).resolves.toMatchObject({
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
      resolvedProviderId: provider.id,
      resolvedModel: "gpt-5-fixture",
    });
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

import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AriJsonStore, StoreConflictError } from "../store";
import { toPublicRegistrySnapshot } from "./public";
import {
  agentPatchSchema,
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
  it("does not inject create defaults into a partial Agent update", () => {
    expect(
      agentPatchSchema.parse({ workspaceAccess: "git-worktree" }),
    ).toEqual({ workspaceAccess: "git-worktree" });
  });

  it("creates immutable package-backed Agent revisions idempotently", async () => {
    const { store, service } = await fixture();
    const input = {
      displayName: "Packaged Research Agent",
      roles: ["researcher" as const],
      enabled: true,
      allowedRuntimeIds: [],
      allowedModelIds: [],
      selectionMode: "auto" as const,
      requiredCapabilities: ["chat" as const, "tools" as const],
      fallbackPolicy: "policy-routed" as const,
      defaultReasoning: "auto" as const,
      toolAllowlist: ["web-search" as const],
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read" as const,
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
      budgetUsd: 2.5,
    };
    const binding = {
      packageId: "ari.research",
      version: "1.0.0",
      digestSha256: "a".repeat(64),
      publisherId: "publisher:local",
      instructionsRef: `blobs/sha256/aa/${"a".repeat(64)}`,
      instructionsHash: "b".repeat(64),
    };
    const created = await service.createPackagedAgent(input, binding);
    const replayed = await service.createPackagedAgent(input, binding);
    expect(replayed).toEqual(created);
    expect(created).toMatchObject({
      revision: 1,
      instructionsHash: binding.instructionsHash,
      packageBinding: {
        packageId: binding.packageId,
        digestSha256: binding.digestSha256,
      },
      budgetUsd: 2.5,
    });
    expect((await store.registrySnapshot()).agentDefinitions.filter(
      (item) => item.packageBinding?.digestSha256 === binding.digestSha256,
    )).toHaveLength(1);

    const second = await service.createPackagedAgent(input, {
      ...binding,
      version: "2.0.0",
      digestSha256: "c".repeat(64),
      instructionsRef: `blobs/sha256/cc/${"c".repeat(64)}`,
      instructionsHash: "d".repeat(64),
    });
    const family = (await store.registrySnapshot()).agentDefinitions.filter(
      (item) => item.familyId === created.familyId,
    );
    expect(second).toMatchObject({ revision: 2, isCurrent: true, enabled: true });
    expect(family.find((item) => item.id === created.id)).toMatchObject({
      isCurrent: false,
      enabled: true,
    });
  });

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
      workspaceAccess: "git-worktree",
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
      workspaceAccess: "git-worktree",
    });
    await expect(
      service.createAgent({
        displayName: "Analyst with Coder worktree grant",
        roles: ["analyst"],
        enabled: true,
        allowedRuntimeIds: [],
        allowedModelIds: [],
        requiredCapabilities: ["chat"],
        fallbackPolicy: "policy-routed",
        defaultReasoning: "auto",
        permissionPolicyId: "policy:default:ask",
        workspaceAccess: "git-worktree",
        concurrency: 1,
        timeoutMs: 60_000,
        retryLimit: 0,
      }),
    ).rejects.toThrow("only available to a Coder Agent");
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

  it("defaults new user connections to internal and audits explicit policy updates across restart", async () => {
    const { directory, store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Policy provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: false,
      networkPolicy: "local-only",
      discovery: "configured",
    });
    const runtime = await service.createRuntime({
      displayName: "Policy Runtime",
      kind: "generic-cli",
      enabled: false,
      commandRef: "server-command:custom:policy",
      supportedRoles: ["custom"],
      capabilities: ["chat"],
      workspaceMode: "none",
      inputProtocol: "argv",
      outputProtocol: "text",
    });

    expect(provider).toMatchObject({ schemaVersion: 2, maxSensitivity: "internal" });
    expect(runtime).toMatchObject({ schemaVersion: 2, maxSensitivity: "internal" });
    await service.updateProvider(provider.id, { maxSensitivity: "confidential" });
    await service.updateRuntime(runtime.id, { maxSensitivity: "public" });

    const beforeRestart = await store.registrySnapshot();
    expect(beforeRestart.providerConnections.find((item) => item.id === provider.id))
      .toMatchObject({ revision: 2, maxSensitivity: "confidential" });
    expect(beforeRestart.runtimeProfiles.find((item) => item.id === runtime.id))
      .toMatchObject({ revision: 2, maxSensitivity: "public" });
    expect(beforeRestart.registryEvents.filter((event) =>
      (event.entityId === provider.id || event.entityId === runtime.id) &&
      event.changedFields.includes("maxSensitivity")))
      .toHaveLength(2);

    const restarted = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Registry test",
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await restarted.initialize();
    const afterRestart = await restarted.registrySnapshot();
    expect(afterRestart.providerConnections.find((item) => item.id === provider.id))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "confidential" });
    expect(afterRestart.runtimeProfiles.find((item) => item.id === runtime.id))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "public" });
  });

  it("persists an explicit sensitivity policy through the connection model sync contract", async () => {
    const { store, service } = await fixture();
    const providerId = "provider:user:sync-policy";
    const runtimeId = "runtime:user:sync-policy";
    await service.syncConnectionModels({
      ownerType: "provider",
      ownerId: providerId,
      discoveredModels: [{
        modelId: "sync-provider-model",
        displayName: "Sync Provider Model",
        reasoningEfforts: [],
        capabilities: ["chat"],
        reasoningSource: "provider",
      }],
      selectedModelIds: ["sync-provider-model"],
      manualModelIds: [],
      enabled: true,
      providerCommit: {
        createIfMissing: true,
        displayName: "Sync policy provider",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        networkPolicy: "local-only",
        credentialConfigured: false,
        maxSensitivity: "confidential",
      },
    });
    await service.syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtimeId,
      discoveredModels: [{
        modelId: "sync-runtime-model",
        displayName: "Sync Runtime Model",
        reasoningEfforts: ["medium"],
        capabilities: ["chat", "json"],
        reasoningSource: "provider",
      }],
      selectedModelIds: ["sync-runtime-model"],
      manualModelIds: [],
      enabled: true,
      runtimeCommit: {
        createIfMissing: true,
        displayName: "Sync policy Runtime",
        kind: "codex-cli",
        maxSensitivity: "internal",
      },
    });

    const snapshot = await store.registrySnapshot();
    expect(snapshot.providerConnections.find((item) => item.id === providerId))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "confidential" });
    expect(snapshot.runtimeProfiles.find((item) => item.id === runtimeId))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "internal" });
    expect(snapshot.registryEvents.filter((event) =>
      (event.entityId === providerId || event.entityId === runtimeId) &&
      event.changedFields.includes("maxSensitivity")))
      .toHaveLength(2);
  });

  it("preserves an Antigravity Agent binding when a legacy display model becomes a canonical CLI id", async () => {
    const { store, service } = await fixture();
    const runtimeId = "runtime:user:antigravity-alias";
    const legacyId = "Gemini 3.5 Flash (High)";
    const model = (await service.syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtimeId,
      discoveredModels: [{
        modelId: legacyId,
        displayName: legacyId,
        reasoningEfforts: [],
        capabilities: ["chat", "tools"],
        reasoningSource: "provider-default",
      }],
      selectedModelIds: [legacyId],
      manualModelIds: [],
      enabled: true,
      runtimeCommit: {
        createIfMissing: true,
        displayName: "Antigravity",
        kind: "antigravity-cli",
        maxSensitivity: "internal",
      },
    }).then(() => store.registrySnapshot())).modelProfiles.find((item) => item.runtimeProfileId === runtimeId)!;
    await service.createAgent({
      displayName: "Research Agent",
      roles: ["researcher"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [runtimeId],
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

    await service.syncConnectionModels({
      ownerType: "runtime",
      ownerId: runtimeId,
      discoveredModels: [
        {
          modelId: "gemini-3.5-flash-high",
          displayName: "Gemini 3.5 Flash High",
          reasoningEfforts: [],
          capabilities: ["chat", "tools"],
          reasoningSource: "provider-default",
        },
        {
          modelId: "gemini-3.6-flash-high",
          displayName: "Gemini 3.6 Flash High",
          reasoningEfforts: [],
          capabilities: ["chat", "tools"],
          reasoningSource: "provider-default",
        },
      ],
      selectedModelIds: ["gemini-3.5-flash-high", "gemini-3.6-flash-high"],
      manualModelIds: [],
      enabled: true,
    });

    const snapshot = await store.registrySnapshot();
    expect(snapshot.modelProfiles.find((item) => item.id === model.id)).toMatchObject({
      modelId: "gemini-3.5-flash-high",
      availability: "verified",
      enabled: true,
    });
    expect(snapshot.modelProfiles).toContainEqual(expect.objectContaining({
      runtimeProfileId: runtimeId,
      modelId: "gemini-3.6-flash-high",
      availability: "verified",
      enabled: true,
    }));
    expect(snapshot.agentDefinitions.find((item) => item.isCurrent && item.displayName === "Research Agent" && item.managedBy === "user")
      ?.modelSelector.allowedModelIds).toContain(model.id);
  });

  it("migrates legacy user and environment sensitivity once and keeps the result after restart", async () => {
    const { directory, store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Legacy policy provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: false,
      networkPolicy: "local-only",
      discovery: "configured",
      maxSensitivity: "confidential",
    });
    const runtime = await service.createRuntime({
      displayName: "Legacy policy Runtime",
      kind: "generic-cli",
      enabled: false,
      commandRef: "server-command:custom:legacy-policy",
      supportedRoles: ["custom"],
      capabilities: ["chat"],
      workspaceMode: "none",
      inputProtocol: "argv",
      outputProtocol: "text",
      maxSensitivity: "confidential",
    });
    const environmentProviderId = "provider:env:local";
    const environmentRuntimeId = "runtime:env:codex";
    const migratedIds = [provider.id, runtime.id, environmentProviderId, environmentRuntimeId];
    await store.mutateRegistry((registry) => {
      const records = [
        registry.providerConnections.find((item) => item.id === provider.id)!,
        registry.runtimeProfiles.find((item) => item.id === runtime.id)!,
        registry.providerConnections.find((item) => item.id === environmentProviderId)!,
        registry.runtimeProfiles.find((item) => item.id === environmentRuntimeId)!,
      ];
      for (const record of records) {
        const legacy = record as unknown as {
          schemaVersion: 1 | 2;
          maxSensitivity?: "public" | "internal" | "confidential";
        };
        legacy.schemaVersion = 1;
        delete legacy.maxSensitivity;
      }
    });

    const restarted = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Registry test",
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await restarted.initialize();
    expect(restarted.lastMigrationBackupPath).toContain("registry-connection-v1-backup");
    const backup = JSON.parse(
      await readFile(restarted.lastMigrationBackupPath!, "utf8"),
    ) as {
      providerConnections: Array<{ id: string; schemaVersion: number; maxSensitivity?: string }>;
      runtimeProfiles: Array<{ id: string; schemaVersion: number; maxSensitivity?: string }>;
    };
    expect(backup.providerConnections.find((item) => item.id === provider.id))
      .toMatchObject({ schemaVersion: 1 });
    expect(backup.providerConnections.find((item) => item.id === provider.id))
      .not.toHaveProperty("maxSensitivity");
    expect(backup.runtimeProfiles.find((item) => item.id === runtime.id))
      .toMatchObject({ schemaVersion: 1 });
    expect(backup.runtimeProfiles.find((item) => item.id === runtime.id))
      .not.toHaveProperty("maxSensitivity");
    const migrated = await restarted.registrySnapshot();
    expect(migrated.providerConnections.find((item) => item.id === provider.id))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "internal" });
    expect(migrated.runtimeProfiles.find((item) => item.id === runtime.id))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "internal" });
    expect(migrated.providerConnections.find((item) => item.id === environmentProviderId))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "confidential" });
    expect(migrated.runtimeProfiles.find((item) => item.id === environmentRuntimeId))
      .toMatchObject({ schemaVersion: 2, revision: 2, maxSensitivity: "public" });
    const migrationEvents = migrated.registryEvents.filter((event) =>
      event.action === "versioned" && migratedIds.includes(event.entityId));
    expect(migrationEvents).toHaveLength(4);
    expect(migrationEvents.every((event) =>
      event.changedFields.includes("schemaVersion") &&
      event.changedFields.includes("maxSensitivity")))
      .toBe(true);

    const restartedAgain = new AriJsonStore({
      dataDir: directory,
      defaultProjectName: "Registry test",
      registryEnvironment: { ARI_DEMO_MODE: "true" },
    });
    await restartedAgain.initialize();
    expect(restartedAgain.lastMigrationBackupPath).toBeUndefined();
    const roundTrip = await restartedAgain.registrySnapshot();
    expect(roundTrip.providerConnections.find((item) => item.id === provider.id)?.revision).toBe(2);
    expect(roundTrip.runtimeProfiles.find((item) => item.id === runtime.id)?.revision).toBe(2);
    expect(roundTrip.registryEvents.filter((event) =>
      event.action === "versioned" && migratedIds.includes(event.entityId)))
      .toHaveLength(4);
  });

  it("rejects a manual Agent reasoning effort that its selected model does not support", async () => {
    const { store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Reasoning provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "configured",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "reasoning-test-model",
      displayName: "Reasoning test model",
      enabled: true,
      capabilities: ["chat"],
      reasoningEfforts: ["low"],
    });
    await store.mutateRegistry((registry) => {
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });

    await expect(service.createAgent({
      displayName: "Invalid reasoning Agent",
      roles: ["custom"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "high",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    })).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("versions a Research Agent Web Search grant and rejects unsafe role or capability combinations", async () => {
    const { store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Search provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
      enabled: true,
      networkPolicy: "local-only",
      discovery: "configured",
    });
    const model = await service.createModel({
      ownerType: "provider",
      ownerId: provider.id,
      modelId: "search-capable-model",
      enabled: true,
      capabilities: ["chat", "tools"],
      reasoningEfforts: ["low"],
    });
    await store.mutateRegistry((registry) => {
      registry.providerConnections.find((item) => item.id === provider.id)!.health = "ready";
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    const common = {
      enabled: true,
      selectionMode: "manual" as const,
      allowedRuntimeIds: [],
      allowedModelIds: [model.id],
      fallbackPolicy: "none" as const,
      defaultReasoning: "low" as const,
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read" as const,
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    };

    const agent = await service.createAgent({
      ...common,
      displayName: "Web Research Agent",
      roles: ["researcher"],
      requiredCapabilities: ["chat", "tools"],
      toolAllowlist: ["web-search"],
    });
    expect(agent.toolAllowlist).toEqual(["web-search"]);
    const next = await service.updateAgent(agent.id, { displayName: "Web Research Agent v2" });
    expect(next).toMatchObject({ revision: 2, toolAllowlist: ["web-search"] });

    await expect(service.createAgent({
      ...common,
      displayName: "Analyst with unsafe search grant",
      roles: ["analyst"],
      requiredCapabilities: ["chat", "tools"],
      toolAllowlist: ["web-search"],
    })).rejects.toThrow("researcher role");
    await expect(service.createAgent({
      ...common,
      displayName: "Research without tools capability",
      roles: ["researcher"],
      requiredCapabilities: ["chat"],
      toolAllowlist: ["web-search"],
    })).rejects.toThrow("tools model capability");
  });

  it("uses server-owned Runtime capabilities and rejects unsupported custom Agent roles", async () => {
    const { store, service } = await fixture();
    const runtime = await service.createRuntime({
      displayName: "Codex test Runtime",
      kind: "codex-cli",
      enabled: true,
      supportedRoles: ["custom"],
      capabilities: ["workspace-write", "shell", "git"],
      workspaceMode: "none",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
    });
    expect(runtime).toMatchObject({
      supportedRoles: ["main", "planner", "researcher", "coder", "tester", "architect", "usage-monitor", "deployer", "analyst", "verifier", "synthesizer"],
      capabilities: ["chat", "json", "tools", "workspace-read"],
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
      modelId: "codex-test-model",
      enabled: true,
      capabilities: ["chat", "tools"],
      reasoningEfforts: ["low"],
    });
    await store.mutateRegistry((registry) => {
      registry.modelProfiles.find((item) => item.id === model.id)!.availability = "verified";
    });
    await expect(service.createAgent({
      displayName: "Unsupported custom Agent",
      roles: ["custom"],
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
    })).rejects.toThrow("does not support every configured Agent role");
  });

  it("rejects a stale non-Chat model from manual Agent selection", async () => {
    const { store, service } = await fixture();
    const provider = await service.createProvider({
      displayName: "Stale embedding provider",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8080/v1",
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

    await expect(service.createAgent({
      displayName: "Invalid embedding Agent",
      roles: ["custom"],
      enabled: true,
      selectionMode: "manual",
      allowedRuntimeIds: [],
      allowedModelIds: [model.id],
      requiredCapabilities: ["chat"],
      fallbackPolicy: "none",
      defaultReasoning: "auto",
      permissionPolicyId: "policy:default:ask",
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    })).rejects.toThrow("not a Chat response model");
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

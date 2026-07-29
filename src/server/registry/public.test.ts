import { describe, expect, it } from "vitest";

import type {
  AgentDefinition,
  ModelProfile,
  RuntimeProfile,
} from "@/core/registry";

import { createRegistrySeed } from "./environment";
import { toPublicRegistrySnapshot } from "./public";

const NOW = "2026-07-18T00:00:00.000Z";

describe("Registry public projection", () => {
  it("copies only known Settings fields and removes passthrough credentials and Host references", () => {
    const seed = createRegistrySeed({ ARI_DEMO_MODE: "true" }, NOW);
    const canary = "registry-public-sensitive-canary";
    const modelSource = seed.modelProfiles[0]!;
    const runtimeSource = seed.runtimeProfiles[0]!;
    const agentSource = seed.agentDefinitions[0]!;
    const model = {
      ...modelSource,
      apiKey: canary,
      metadata: { credential: canary },
    } as unknown as ModelProfile;
    const runtime = {
      ...runtimeSource,
      commandRef: `C:\\private\\${canary}\\runtime.exe`,
      accessToken: canary,
      metadata: { secret: canary },
    } as unknown as RuntimeProfile;
    const agent = {
      ...agentSource,
      instructionsRef: `internal:${canary}`,
      instructionsHash: canary,
      password: canary,
      runtimeSelector: {
        ...agentSource.runtimeSelector,
        credential: canary,
      },
      modelSelector: {
        ...agentSource.modelSelector,
        secret: canary,
      },
    } as unknown as AgentDefinition;

    const projected = toPublicRegistrySnapshot({
      providerConnections: seed.providerConnections,
      forgeConnections: [],
      modelProfiles: [model],
      runtimeProfiles: [runtime],
      agentDefinitions: [agent],
    });
    const publicModel = projected.modelProfiles[0]!;
    const publicRuntime = projected.runtimeProfiles[0]!;
    const publicAgent = projected.agentDefinitions[0]!;
    const serialized = JSON.stringify(projected);

    expect(serialized).not.toContain(canary);
    expect(publicModel).toMatchObject({
      id: model.id,
      revision: model.revision,
      displayName: model.displayName,
      enabled: model.enabled,
      managedBy: model.managedBy,
      modelId: model.modelId,
      capabilities: model.capabilities,
      reasoningEfforts: model.reasoningEfforts,
      availability: model.availability,
      usageSource: model.usageSource,
    });
    expect(publicModel).not.toHaveProperty("apiKey");
    expect(publicModel).not.toHaveProperty("metadata");

    expect(publicRuntime).toMatchObject({
      id: runtime.id,
      revision: runtime.revision,
      displayName: runtime.displayName,
      enabled: runtime.enabled,
      managedBy: runtime.managedBy,
      kind: runtime.kind,
      availability: runtime.availability,
      supportedRoles: runtime.supportedRoles,
      capabilities: runtime.capabilities,
      maxSensitivity: runtime.maxSensitivity,
    });
    expect(publicRuntime.version).toBe(runtime.version);
    expect(publicRuntime).not.toHaveProperty("commandRef");
    expect(publicRuntime).not.toHaveProperty("accessToken");
    expect(publicRuntime).not.toHaveProperty("metadata");

    expect(publicAgent).toMatchObject({
      id: agent.id,
      revision: agent.revision,
      displayName: agent.displayName,
      enabled: agent.enabled,
      managedBy: agent.managedBy,
      familyId: agent.familyId,
      isCurrent: agent.isCurrent,
      instructionsRef: "redacted",
      instructionsHash: "redacted",
      roles: agent.roles,
      runtimeSelector: {
        allowedRuntimeIds: agent.runtimeSelector.allowedRuntimeIds,
        allowedKinds: agent.runtimeSelector.allowedKinds,
      },
      modelSelector: {
        mode: agent.modelSelector.mode,
        allowedModelIds: agent.modelSelector.allowedModelIds,
        requiredCapabilities: agent.modelSelector.requiredCapabilities,
        fallbackPolicy: agent.modelSelector.fallbackPolicy,
      },
      defaultReasoning: agent.defaultReasoning,
      permissionPolicyId: agent.permissionPolicyId,
      workspaceAccess: agent.workspaceAccess,
      concurrency: agent.concurrency,
      timeoutMs: agent.timeoutMs,
      retryLimit: agent.retryLimit,
    });
    expect(publicAgent).not.toHaveProperty("password");
    expect(publicAgent.runtimeSelector).not.toHaveProperty("credential");
    expect(publicAgent.modelSelector).not.toHaveProperty("secret");

    expect(publicModel.capabilities).not.toBe(model.capabilities);
    expect(publicRuntime.supportedRoles).not.toBe(runtime.supportedRoles);
    expect(publicAgent.runtimeSelector.allowedRuntimeIds).not.toBe(
      agent.runtimeSelector.allowedRuntimeIds,
    );
  });
});

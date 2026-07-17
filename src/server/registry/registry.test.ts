import { describe, expect, it } from "vitest";

import {
  agentDefinitionSchema,
  modelProfileSchema,
  providerConnectionSchema,
  registryCollectionsSchema,
  runtimeProfileSchema,
} from "@/core/registry";
import type { RegistryCollections } from "@/core/registry";
import { createRegistrySeed, reconcileRegistryCollections } from "./environment";
import { toPublicProviderConnection } from "./public";

const now = "2026-07-16T00:00:00.000Z";

describe("Agent Cloud registry contracts", () => {
  it("keeps Provider, Model, Runtime, and Agent records separate and versioned", () => {
    const seed = createRegistrySeed(
      {
        LOCAL_LLM_ENABLED: "true",
        LOCAL_LLM_BASE_URL: "https://llm.example.test/api",
        LOCAL_LLM_API_KEY: "test-local-secret-value",
        LOCAL_LLM_MODEL: "local-model-a",
        CODEX_WORKER_ENABLED: "true",
        CODEX_WORKER_MODELS: "gpt-5.6-terra,gpt-5.6-luna",
      },
      now,
    );
    const parsed = registryCollectionsSchema.safeParse({
      ...seed,
      agentSessions: [],
      workspaceBindings: [],
      registryEvents: [],
    });

    expect(parsed.success).toBe(true);
    expect(seed.providerConnections.every((item) => item.schemaVersion === 2)).toBe(true);
    expect(seed.modelProfiles.every((item) => item.schemaVersion === 1)).toBe(true);
    expect(seed.runtimeProfiles.every((item) => item.schemaVersion === 2)).toBe(true);
    expect(seed.agentDefinitions.every((item) => item.schemaVersion === 2)).toBe(true);
    expect(seed.providerConnections.find((item) => item.id === "provider:env:local"))
      .toMatchObject({ maxSensitivity: "confidential" });
    expect(seed.runtimeProfiles.find((item) => item.id === "runtime:env:codex"))
      .toMatchObject({ maxSensitivity: "public" });
    expect(seed.runtimeProfiles.find((item) => item.kind === "codex-cli")).toBeDefined();
    expect(seed.modelProfiles.some((item) => item.modelId === "gpt-5.6-terra")).toBe(true);
  });

  it("accepts legacy AgentDefinition v1 records while new definitions use v2", () => {
    const current = createRegistrySeed({ ARI_DEMO_MODE: "true" }, now).agentDefinitions[0]!;
    const legacy = {
      ...current,
      schemaVersion: 1,
      modelSelector: {
        allowedModelIds: current.modelSelector.allowedModelIds,
        requiredCapabilities: current.modelSelector.requiredCapabilities,
        fallbackPolicy: current.modelSelector.fallbackPolicy,
      },
    };
    expect(agentDefinitionSchema.safeParse(legacy).success).toBe(true);
    expect(current.schemaVersion).toBe(2);
  });

  it("stores only an environment reference and redacts it from the public provider DTO", () => {
    const secret = "test-local-secret-value";
    const seed = createRegistrySeed(
      {
        LOCAL_LLM_ENABLED: "true",
        LOCAL_LLM_BASE_URL: "https://llm.example.test/api",
        LOCAL_LLM_API_KEY: secret,
        LOCAL_LLM_MODEL: "local-model-a",
      },
      now,
    );
    const local = seed.providerConnections.find((item) => item.id === "provider:env:local")!;
    const publicProvider = toPublicProviderConnection(local);

    expect(JSON.stringify(seed)).not.toContain(secret);
    expect(local.secretRef).toEqual({ kind: "environment", reference: "LOCAL_LLM_API_KEY" });
    expect(publicProvider).toMatchObject({
      credentialKind: "environment",
      originConfigured: true,
      schemaVersion: 2,
      maxSensitivity: "confidential",
    });
    expect(publicProvider).not.toHaveProperty("secretRef");
    expect(publicProvider).not.toHaveProperty("baseUrl");
    expect(JSON.stringify(publicProvider)).not.toContain("LOCAL_LLM_API_KEY");
  });

  it("rejects raw credentials and ambiguous model ownership", () => {
    const seed = createRegistrySeed({}, now);
    const provider = seed.providerConnections[0];
    expect(providerConnectionSchema.safeParse({ ...provider, apiKey: "not-allowed" }).success).toBe(
      false,
    );
    expect(providerConnectionSchema.safeParse({
      ...provider,
      secretRef: {
        kind: "environment",
        reference: "SAFE_REFERENCE",
        apiKey: "not-allowed",
      },
    }).success).toBe(false);
    expect(providerConnectionSchema.safeParse({
      ...provider,
      metadata: { authentication: { password: "not-allowed" } },
    }).success).toBe(false);
    expect(runtimeProfileSchema.safeParse({
      ...seed.runtimeProfiles[0],
      metadata: { accessToken: "not-allowed" },
    }).success).toBe(false);

    const modelSeed = createRegistrySeed(
      { LOCAL_LLM_MODEL: "local-model-a", CODEX_WORKER_MODELS: "gpt-5.6-terra" },
      now,
    );
    const model = modelSeed.modelProfiles[0];
    expect(
      modelProfileSchema.safeParse({
        ...model,
        providerConnectionId: "provider:env:local",
        runtimeProfileId: "runtime:env:codex",
      }).success,
    ).toBe(false);
  });

  it("disables stale environment models instead of deleting history", () => {
    const first = createRegistrySeed(
      { LOCAL_LLM_ENABLED: "true", LOCAL_LLM_MODEL: "local-model-a" },
      now,
    );
    const collections = {
      ...structuredClone(first),
      agentSessions: [],
      workspaceBindings: [],
      registryEvents: [],
    };
    const second = createRegistrySeed(
      { LOCAL_LLM_ENABLED: "true", LOCAL_LLM_MODEL: "local-model-b" },
      "2026-07-16T01:00:00.000Z",
    );

    expect(
      reconcileRegistryCollections(collections, second, "2026-07-16T01:00:00.000Z"),
    ).toBe(true);
    expect(
      collections.modelProfiles.find((item) => item.modelId === "local-model-a"),
    ).toMatchObject({ enabled: false, availability: "unavailable", revision: 2 });
    expect(
      collections.modelProfiles.find((item) => item.modelId === "local-model-b"),
    ).toMatchObject({ enabled: true, availability: "configured" });
  });

  it("versions legacy Provider and Runtime sensitivity using user and seed policies", () => {
    const seed = createRegistrySeed(
      {
        OPENAI_MAX_SENSITIVITY: "public",
        CODEX_MAX_SENSITIVITY: "confidential",
      },
      now,
    );
    const environmentProvider = seed.providerConnections.find(
      (item) => item.id === "provider:env:openai",
    )!;
    const environmentRuntime = seed.runtimeProfiles.find(
      (item) => item.id === "runtime:env:codex",
    )!;
    const userProvider = {
      ...environmentProvider,
      id: "provider:user:legacy",
      displayName: "Legacy user provider",
      managedBy: "user" as const,
    };
    const userRuntime = {
      ...environmentRuntime,
      id: "runtime:user:legacy",
      displayName: "Legacy user Runtime",
      managedBy: "user" as const,
    };
    const collections = {
      providerConnections: [
        legacySensitivityRecord(environmentProvider),
        legacySensitivityRecord(userProvider),
      ],
      modelProfiles: [],
      runtimeProfiles: [
        legacySensitivityRecord(environmentRuntime),
        legacySensitivityRecord(userRuntime),
      ],
      agentDefinitions: [],
      agentSessions: [],
      workspaceBindings: [],
      registryEvents: [],
    } as unknown as RegistryCollections;
    const migratedAt = "2026-07-16T01:00:00.000Z";

    expect(reconcileRegistryCollections(collections, seed, migratedAt)).toBe(true);
    expect(collections.providerConnections.find((item) => item.id === environmentProvider.id))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "public", revision: 2 });
    expect(collections.runtimeProfiles.find((item) => item.id === environmentRuntime.id))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "confidential", revision: 2 });
    expect(collections.providerConnections.find((item) => item.id === userProvider.id))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "internal", revision: 2 });
    expect(collections.runtimeProfiles.find((item) => item.id === userRuntime.id))
      .toMatchObject({ schemaVersion: 2, maxSensitivity: "internal", revision: 2 });
    expect(collections.registryEvents.filter((event) => event.action === "versioned"))
      .toHaveLength(4);
    expect(collections.registryEvents.every((event) =>
      event.changedFields.includes("schemaVersion") &&
      event.changedFields.includes("maxSensitivity")))
      .toBe(true);
  });
});

function legacySensitivityRecord<T extends {
  schemaVersion: 2;
  maxSensitivity: string;
}>(record: T) {
  const { maxSensitivity: _maxSensitivity, schemaVersion: _schemaVersion, ...legacy } = record;
  return { ...legacy, schemaVersion: 1 as const };
}

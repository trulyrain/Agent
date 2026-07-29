import { describe, expect, it, vi } from "vitest";

import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import {
  registryCollectionsSchema,
  type RegistryCollections,
} from "@/core/registry";
import type { RuntimeChatExecutionBinding } from "@/core/types";
import type { AriJsonStore } from "@/server/store";
import {
  assertRuntimeCancellationPolicy,
  cancelRuntimeSessionWithPolicy,
} from "./cancel-policy";
import { AgentHostClientError } from "./client";
import { createReadOnlyChatRuntimePolicy } from "./runtime-policy";

const now = "2026-07-18T00:00:00.000Z";

describe("Runtime cancellation policy provenance", () => {
  it("keeps a captured Work v1 AgentSession compatible", async () => {
    const fixture = createWorkV1Fixture();

    await expect(
      assertRuntimeCancellationPolicy(
        fixture.hostSession,
        fixture.binding,
        registryStore(fixture.registry),
      ),
    ).resolves.toBeUndefined();
  });

  it("joins a Chat v2 session to Host, binding, workspace and canonical policy hash", async () => {
    const fixture = createChatV2Fixture();

    await expect(
      assertRuntimeCancellationPolicy(
        fixture.hostSession,
        fixture.binding,
        registryStore(fixture.registry),
      ),
    ).resolves.toBeUndefined();
  });

  it("uses the stored safe snapshot when a system definition advances in place", async () => {
    const fixture = createChatV2Fixture();
    const definition = fixture.registry.agentDefinitions[0];
    if (!definition) throw new Error("fixture");
    definition.revision += 1;
    definition.instructionsHash = "advanced-system-instructions";

    await expect(
      assertRuntimeCancellationPolicy(
        fixture.hostSession,
        fixture.binding,
        registryStore(fixture.registry),
      ),
    ).resolves.toBeUndefined();
  });

  it("fails closed for every Chat v2 revision and policy boundary", async () => {
    const mismatches: Array<{
      name: string;
      mutate: (fixture: ChatV2Fixture) => void;
    }> = [
      {
        name: "thread",
        mutate: (fixture) => {
          fixture.hostSession.threadId = "thread:other";
        },
      },
      {
        name: "current thread ownership",
        mutate: (fixture) => {
          const session = fixture.registry.agentSessions[0];
          if (session?.schemaVersion !== 2) throw new Error("fixture");
          session.projectId = "project:other";
        },
      },
      {
        name: "execution project",
        mutate: (fixture) => {
          if (fixture.binding.schemaVersion !== 2) throw new Error("fixture");
          fixture.binding.executionProjectId = "project:other";
        },
      },
      {
        name: "runtime revision",
        mutate: (fixture) => {
          fixture.hostSession.runtimeProfileRevision += 1;
        },
      },
      {
        name: "model revision",
        mutate: (fixture) => {
          fixture.hostSession.modelProfileRevision += 1;
        },
      },
      {
        name: "workspace revision",
        mutate: (fixture) => {
          if (fixture.binding.schemaVersion !== 2) throw new Error("fixture");
          fixture.binding.workspaceBindingRevision += 1;
        },
      },
      {
        name: "registered workspace revision",
        mutate: (fixture) => {
          const workspace = fixture.registry.workspaceBindings[0];
          if (!workspace) throw new Error("fixture");
          workspace.revision += 1;
        },
      },
      {
        name: "AgentDefinition revision",
        mutate: (fixture) => {
          if (fixture.binding.schemaVersion !== 2) throw new Error("fixture");
          fixture.binding.agentDefinitionRevision += 1;
        },
      },
      {
        name: "canonical permission policy hash",
        mutate: (fixture) => {
          const forgedHash = "c".repeat(64);
          fixture.hostSession.permissionPolicyHash = forgedHash;
          fixture.binding.permissionPolicyHash = forgedHash;
          const session = fixture.registry.agentSessions[0];
          if (session?.schemaVersion !== 2) throw new Error("fixture");
          session.permissionPolicyHash = forgedHash;
        },
      },
    ];

    for (const mismatch of mismatches) {
      const fixture = createChatV2Fixture();
      mismatch.mutate(fixture);
      await expect(
        assertRuntimeCancellationPolicy(
          fixture.hostSession,
          fixture.binding,
          registryStore(fixture.registry),
        ),
        mismatch.name,
      ).rejects.toThrow();
    }
  });

  it("allows exact emergency cancellation after the current Agent is disabled", async () => {
    const fixture = createChatV2Fixture();
    const current = fixture.registry.agentDefinitions[0];
    if (!current) throw new Error("fixture");
    current.enabled = false;

    await expect(
      assertRuntimeCancellationPolicy(
        fixture.hostSession,
        fixture.binding,
        registryStore(fixture.registry),
      ),
    ).resolves.toBeUndefined();
  });

  it("allows a captured Chat policy snapshot after its definition is retired", async () => {
    const fixture = createChatV2Fixture();
    fixture.registry.agentDefinitions = [];

    await expect(
      assertRuntimeCancellationPolicy(
        fixture.hostSession,
        fixture.binding,
        registryStore(fixture.registry),
      ),
    ).resolves.toBeUndefined();
  });

  it("keeps every post-dispatch Host failure frozen under one idempotency key", async () => {
    const fixture = createChatV2Fixture();
    const snapshot = await registryStore(fixture.registry).snapshot();
    const intent = {
      schemaVersion: 1 as const,
      intentId: "runtime-cancel-intent:test",
      runtimeSessionId: fixture.hostSession.sessionId,
      generation: fixture.hostSession.generation,
      expectedHostSessionVersion: fixture.hostSession.version,
      agentSessionId: fixture.hostSession.agentSessionId!,
      assistantMessageId: "assistant:cancel-test",
      currentAgentDefinitionId: fixture.registry.agentDefinitions[0]!.id,
      currentAgentDefinitionRevision:
        fixture.registry.agentDefinitions[0]!.revision,
      policyProofHash: "f".repeat(64),
      state: "reserved" as const,
      reservedAt: now,
    };
    const rollback = vi.fn(async () => ({
      replayed: false,
      rolledBack: true,
    }));
    const finalize = vi.fn(async () => ({
      replayed: false,
      intent: {
        ...intent,
        state: "applied" as const,
        appliedAt: now,
      },
    }));
    const idempotencyKeys: string[] = [];
    const store = {
      reserveRuntimeCancellation: async (
        _input: unknown,
        assertPolicy: (
          value: typeof snapshot,
          binding: RuntimeChatExecutionBinding,
        ) => unknown,
      ) => {
        assertPolicy(snapshot, fixture.binding);
        return {
          intent,
          binding: fixture.binding,
          threadId: fixture.hostSession.threadId,
          projectId: fixture.hostSession.projectId,
          responseId: "response:1",
          replayed: false,
        };
      },
      markRuntimeCancellationDispatched: async () => ({
        intent: {
          ...intent,
          state: "dispatched" as const,
          dispatchedAt: now,
        },
        replayed: false,
      }),
      rollbackRuntimeCancellation: rollback,
      finalizeRuntimeCancellation: finalize,
    } as unknown as AriJsonStore;

    await expect(
      cancelRuntimeSessionWithPolicy({
        session: fixture.hostSession,
        store,
        client: {
          cancelRuntimeSession: async (_params, idempotencyKey) => {
            idempotencyKeys.push(idempotencyKey);
            throw new AgentHostClientError(
              "unavailable",
              "ambiguous transport failure",
              503,
            );
          },
        },
      }),
    ).rejects.toThrow("ambiguous transport failure");
    expect(rollback).not.toHaveBeenCalled();

    await expect(
      cancelRuntimeSessionWithPolicy({
        session: fixture.hostSession,
        store,
        client: {
          cancelRuntimeSession: async (_params, idempotencyKey) => {
            idempotencyKeys.push(idempotencyKey);
            throw new AgentHostClientError(
              "conflict",
              "definitive Host rejection",
              409,
            );
          },
        },
      }),
    ).rejects.toThrow("definitive Host rejection");
    expect(rollback).not.toHaveBeenCalled();
    expect(new Set(idempotencyKeys).size).toBe(1);
    expect(idempotencyKeys[0]).toMatch(/^runtime-cancel:[a-f0-9]{64}$/);

    await expect(
      cancelRuntimeSessionWithPolicy({
        session: fixture.hostSession,
        store,
        client: {
          cancelRuntimeSession: async (_params, idempotencyKey) => {
            idempotencyKeys.push(idempotencyKey);
            return {
              cancellationRequested: false,
              session: {
                ...fixture.hostSession,
                state: "interrupted",
                version: fixture.hostSession.version + 1,
                failureCode: "host_restarted_before_start",
              },
            };
          },
        },
      }),
    ).resolves.toMatchObject({
      cancellationRequested: false,
      session: { state: "interrupted" },
    });
    expect(finalize).toHaveBeenCalledOnce();
    expect(new Set(idempotencyKeys).size).toBe(1);
  });
});

interface ChatV2Fixture {
  registry: RegistryCollections;
  binding: RuntimeChatExecutionBinding;
  hostSession: RuntimeSessionRecordDto;
}

function createChatV2Fixture(): ChatV2Fixture {
  const definition = agentDefinition();
  const policy = createReadOnlyChatRuntimePolicy(definition);
  const binding: RuntimeChatExecutionBinding = {
    schemaVersion: 2,
    runtimeSessionId: "runtime-session:chat:1",
    generation: 1,
    runtimeKind: "codex-cli",
    agentSessionId: "agent-session:chat:1",
    executionProjectId: "project:1",
    agentDefinitionId: definition.id,
    agentDefinitionRevision: definition.revision,
    runtimeProfileId: "runtime:codex:1",
    runtimeProfileRevision: 3,
    modelProfileId: "model:codex:terra",
    modelProfileRevision: 4,
    workspaceBindingId: "workspace:project:1",
    workspaceBindingRevision: 2,
    permissionPolicyId: definition.permissionPolicyId,
    permissionPolicyHash: policy.permissionPolicyHash,
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: "b".repeat(64),
    promptByteCount: 18,
  };
  const registry: RegistryCollections = {
    providerConnections: [],
    forgeConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [definition],
    agentSessions: [
      {
        schemaVersion: 2,
        id: binding.agentSessionId,
        revision: 1,
        displayName: "Chat cancellation session",
        enabled: true,
        managedBy: "system",
        createdAt: now,
        updatedAt: now,
        projectId: "project:1",
        scope: "chat",
        executionProjectId: binding.executionProjectId,
        threadId: "thread:1",
        responseId: "response:1",
        agentFamilyId: definition.familyId,
        agentDefinitionId: binding.agentDefinitionId,
        agentDefinitionRevision: binding.agentDefinitionRevision,
        runtimeProfileId: binding.runtimeProfileId,
        runtimeProfileRevision: binding.runtimeProfileRevision,
        modelProfileId: binding.modelProfileId,
        modelProfileRevision: binding.modelProfileRevision,
        workspaceBindingId: binding.workspaceBindingId,
        workspaceBindingRevision: binding.workspaceBindingRevision,
        permissionPolicyId: policy.snapshot.permissionPolicyId,
        permissionPolicySnapshot: policy.snapshot,
        permissionPolicyHash: binding.permissionPolicyHash,
        state: "running",
        startedAt: now,
      },
    ],
    workspaceBindings: [
      {
        schemaVersion: 1,
        id: binding.workspaceBindingId,
        revision: binding.workspaceBindingRevision,
        displayName: "Project workspace",
        enabled: true,
        managedBy: "system",
        createdAt: now,
        updatedAt: now,
        projectId: "project:1",
        kind: "managed",
        rootPath: "fixture-workspace",
        access: "read",
        status: "ready",
      },
    ],
    registryEvents: [],
  };
  registryCollectionsSchema.parse(registry);

  return {
    registry,
    binding,
    hostSession: runtimeSession({
      binding,
      projectId: "project:1",
      threadId: "thread:1",
      agentSessionId: binding.agentSessionId,
    }),
  };
}

function createWorkV1Fixture(): ChatV2Fixture {
  const binding: RuntimeChatExecutionBinding = {
    schemaVersion: 1,
    runtimeSessionId: "runtime-session:work:1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime:codex:legacy",
    runtimeProfileRevision: 1,
    modelProfileId: "model:codex:legacy",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace:legacy",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: "a".repeat(64),
    providerId: "codex",
    requestedModel: "gpt-5.5",
    resolvedModel: "gpt-5.5",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: "b".repeat(64),
    promptByteCount: 18,
  };
  const definition = agentDefinition({
    id: "agent:work:legacy",
    familyId: "agent-family:work:legacy",
  });
  const registry: RegistryCollections = {
    providerConnections: [],
    forgeConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [definition],
    agentSessions: [
      {
        schemaVersion: 1,
        id: "agent-session:work:1",
        revision: 1,
        displayName: "Legacy Work cancellation session",
        enabled: true,
        managedBy: "system",
        createdAt: now,
        updatedAt: now,
        projectId: "project:1",
        runId: "run:1",
        agentDefinitionId: definition.id,
        agentDefinitionRevision: definition.revision,
        runtimeProfileId: binding.runtimeProfileId,
        runtimeProfileRevision: binding.runtimeProfileRevision,
        modelProfileId: binding.modelProfileId,
        modelProfileRevision: binding.modelProfileRevision,
        state: "running",
        startedAt: now,
      },
    ],
    workspaceBindings: [],
    registryEvents: [],
  };
  registryCollectionsSchema.parse(registry);

  return {
    registry,
    binding,
    hostSession: runtimeSession({
      binding,
      projectId: "project:1",
      threadId: "thread:legacy",
      agentSessionId: "agent-session:work:1",
    }),
  };
}

function agentDefinition(
  overrides: Partial<{
    id: string;
    familyId: string;
  }> = {},
) {
  return {
    schemaVersion: 2 as const,
    id: overrides.id ?? "agent:main:1",
    revision: 1,
    displayName: "Main Agent",
    enabled: true,
    managedBy: "system" as const,
    createdAt: now,
    updatedAt: now,
    familyId: overrides.familyId ?? "agent-family:main",
    isCurrent: true,
    instructionsRef: "instructions:main",
    instructionsHash: "instructions-hash-main",
    roles: ["main" as const],
    runtimeSelector: {
      allowedRuntimeIds: ["runtime:codex:1"],
      allowedKinds: ["codex-cli" as const],
    },
    modelSelector: {
      mode: "manual" as const,
      allowedModelIds: ["model:codex:terra"],
      requiredCapabilities: [],
      fallbackPolicy: "none" as const,
    },
    defaultReasoning: "medium" as const,
    toolAllowlist: [],
    permissionPolicyId: "policy:default:ask" as const,
    workspaceAccess: "read" as const,
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
  };
}

function runtimeSession(input: {
  binding: RuntimeChatExecutionBinding;
  projectId: string;
  threadId: string;
  agentSessionId: string;
}): RuntimeSessionRecordDto {
  return {
    sessionId: input.binding.runtimeSessionId,
    runtimeKind: input.binding.runtimeKind,
    resultConsumer: "ari-runtime-chat-v1",
    projectId: input.projectId,
    threadId: input.threadId,
    agentSessionId: input.agentSessionId,
    runtimeProfileId: input.binding.runtimeProfileId,
    runtimeProfileRevision: input.binding.runtimeProfileRevision,
    modelProfileId: input.binding.modelProfileId,
    modelProfileRevision: input.binding.modelProfileRevision,
    requestedModel: input.binding.requestedModel,
    resolvedModel: input.binding.resolvedModel,
    requestedReasoning: input.binding.requestedReasoning,
    resolvedReasoning: input.binding.resolvedReasoning,
    workspaceBindingId: input.binding.workspaceBindingId,
    permissionPolicyId: input.binding.permissionPolicyId,
    permissionPolicyHash: input.binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: input.binding.promptHash,
    promptByteCount: input.binding.promptByteCount,
    generation: input.binding.generation,
    state: "running",
    version: 1,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

function registryStore(
  registry: RegistryCollections,
): Pick<AriJsonStore, "snapshot"> {
  return {
    snapshot: async () => ({
      ...structuredClone(registry),
      threads: [
        {
            id: "thread:1",
            projectId: "project:1",
            title: "Chat cancellation",
            mode: "chat" as const,
            status: "active" as const,
            temporary: false,
            createdAt: now,
            updatedAt: now,
        },
      ],
    }) as never,
  };
}

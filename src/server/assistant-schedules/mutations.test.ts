import { describe, expect, it, vi } from "vitest";

import { assistantSchedulePolicySnapshotMatches } from "@/agent-host/schedules/assistant-schedule-policy";
import type { Role } from "@/core/types";
import type { ResolvedAgentModelSelection } from "@/server/runtime";

import {
  assistantScheduleCreateIntentHash,
  assistantScheduleCreateWebSchema,
  assistantScheduleId,
  assistantScheduleIdempotencyKey,
  assistantScheduleUpdateIntentHash,
  assistantScheduleUpdateWebSchema,
  captureAssistantScheduleComposition,
  captureAssistantScheduleScopeCommitment,
  encodeAssistantScheduleInstruction,
  sha256Bytes,
} from "./mutations";

const projectId = "11111111-1111-4111-8111-111111111111";
const threadId = "22222222-2222-4222-8222-222222222222";
const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("AC-10F-S2 Schedule Web mutation contract", () => {
  it("normalizes only safe user intent and derives deterministic operation identities", () => {
    const input = assistantScheduleCreateWebSchema.parse({
      operationId: operationId.toUpperCase(),
      displayName: "  정기 조사  ",
      projectId,
      threadId,
      instruction: "원문 유지",
      trigger: {
        kind: "weekly",
        daysOfWeek: [5, 1],
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      specialistRoles: ["analyst", "deployer", "usage-monitor", "architect", "tester", "researcher"],
    });
    expect(input).toMatchObject({
      operationId,
      displayName: "정기 조사",
      specialistRoles: ["researcher", "tester", "architect", "usage-monitor", "deployer", "analyst"],
      misfirePolicy: "skip",
    });
    expect(assistantScheduleId(input.operationId)).toBe(
      `schedule:web:${operationId}`,
    );
    expect(assistantScheduleIdempotencyKey("create", input.operationId)).toBe(
      `assistant-schedule-create:web:${operationId}`,
    );

    const instructionBytes = encodeAssistantScheduleInstruction(
      input.instruction,
    );
    const instructionSha256 = sha256Bytes(instructionBytes);
    const hash = assistantScheduleCreateIntentHash({
      operationId: input.operationId,
      displayName: input.displayName,
      projectId: input.projectId,
      threadId: input.threadId,
      trigger: input.trigger,
      misfirePolicy: input.misfirePolicy,
      specialistRoles: input.specialistRoles,
    }, instructionSha256);
    expect(hash).toMatch(/^[a-f0-9]{64}$/u);
    instructionBytes.fill(0);
  });

  it("rejects blank, oversized, invalid Unicode and caller-owned bindings", () => {
    const base = {
      operationId,
      displayName: "정기 조사",
      projectId,
      threadId,
      instruction: "업무",
      trigger: { kind: "once", at: "2026-08-06T00:00:00.000Z" },
      specialistRoles: ["researcher"],
    };
    expect(assistantScheduleCreateWebSchema.safeParse({
      ...base,
      instruction: " \n ",
    }).success).toBe(false);
    expect(assistantScheduleCreateWebSchema.safeParse({
      ...base,
      providerConnectionId: "provider:forged",
    }).success).toBe(false);
    expect(assistantScheduleCreateWebSchema.safeParse({
      ...base,
      publicIdentitySnapshot: {
        schemaVersion: 1,
        assignments: [],
      },
    }).success).toBe(false);
    expect(() => encodeAssistantScheduleInstruction("x".repeat(
      1024 * 1024 + 1,
    ))).toThrow(/1 MiB/iu);
    expect(() => encodeAssistantScheduleInstruction("\ud800"))
      .toThrow(/UTF-8/iu);
  });

  it("distinguishes preserved and replaced instruction commitments", () => {
    const retained = assistantScheduleUpdateWebSchema.parse({
      operationId,
      expectedVersion: 3,
      displayName: "새 이름",
    });
    const safe = {
      operationId: retained.operationId,
      expectedVersion: retained.expectedVersion,
      displayName: retained.displayName,
      bindingUpdate: retained.bindingUpdate,
    };
    const preserved = assistantScheduleUpdateIntentHash(
      "schedule:test",
      safe,
    );
    const replaced = assistantScheduleUpdateIntentHash(
      "schedule:test",
      safe,
      "a".repeat(64),
    );
    expect(preserved).not.toBe(replaced);
  });

  it("binds update intent to explicit refresh mode and canonical specialist roles", () => {
    const parseIntent = (bindingUpdate: unknown) => {
      const parsed = assistantScheduleUpdateWebSchema.parse({
        operationId,
        expectedVersion: 3,
        displayName: "새 이름",
        bindingUpdate,
      });
      const { instruction: _instruction, ...intent } = parsed;
      return assistantScheduleUpdateIntentHash("schedule:test", intent);
    };

    const retained = parseIntent({ mode: "retain" });
    const refreshed = parseIntent({
      mode: "refresh",
      specialistRoles: ["analyst", "deployer", "usage-monitor", "architect", "tester", "researcher"],
    });
    const sameCanonicalRefresh = parseIntent({
      mode: "refresh",
      specialistRoles: ["researcher", "tester", "architect", "usage-monitor", "deployer", "analyst"],
    });
    const differentRoles = parseIntent({
      mode: "refresh",
      specialistRoles: ["coder"],
    });

    expect(retained).not.toBe(refreshed);
    expect(refreshed).toBe(sameCanonicalRefresh);
    expect(refreshed).not.toBe(differentRoles);
  });

  it("captures exact evaluated Registry/package bindings without browser IDs", async () => {
    const resolve = vi.fn(async (role: Role) => selection(role));
    const frozenRegistry = registrySnapshot();
    const readRegistry = vi.fn(async () => frozenRegistry);
    const getAgentPackage = vi.fn(async (packageId: string) => ({
      catalog: catalog(packageId),
    }));
    const composition = await captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher", "analyst"],
    }, {
      runtime: {
        store: {
          getProject: vi.fn(async () => ({
            id: projectId,
            status: "active",
            sensitivity: "internal",
          })),
          getThread: vi.fn(async () => ({
            id: threadId,
            projectId,
            status: "active",
            mode: "work",
          })),
          registrySnapshot: readRegistry,
        },
        resolveAgentModelSelection: resolve,
      } as never,
      client: { getAgentPackage } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    });
    expect(resolve.mock.calls.map((call) => call[0])).toEqual([
      "main",
      "researcher",
      "analyst",
      "verifier",
    ]);
    expect(composition.assignments.map((item) => item.role)).toEqual([
      "main",
      "researcher",
      "analyst",
      "verifier",
    ]);
    expect(composition.assignments.every((item) =>
      item.packageCatalogVersion === 7 &&
      item.packageDigestSha256.length === 64 &&
      item.permissionPolicyHash.length === 64)).toBe(true);
    expect(readRegistry).toHaveBeenCalledTimes(1);
    expect(composition.schemaVersion).toBe(3);
    if (composition.schemaVersion !== 3) throw new Error("expected v3");
    expect(composition.sensitivity).toBe("internal");
    expect(composition.publicIdentitySnapshot.assignments).toEqual([
      {
        role: "main",
        agentDisplayName: "main Agent",
        ownerKind: "provider",
        ownerDisplayName: "Demo Provider",
        modelDisplayName: "main Model",
      },
      {
        role: "researcher",
        agentDisplayName: "researcher Agent",
        ownerKind: "provider",
        ownerDisplayName: "Demo Provider",
        modelDisplayName: "researcher Model",
      },
      {
        role: "analyst",
        agentDisplayName: "analyst Agent",
        ownerKind: "provider",
        ownerDisplayName: "Demo Provider",
        modelDisplayName: "analyst Model",
      },
      {
        role: "verifier",
        agentDisplayName: "verifier Agent",
        ownerKind: "provider",
        ownerDisplayName: "Demo Provider",
        modelDisplayName: "verifier Model",
      },
    ]);
    frozenRegistry.agentDefinitions[0]!.displayName = "Renamed after capture";
    frozenRegistry.providerConnections[0]!.displayName = "Renamed provider";
    expect(composition.publicIdentitySnapshot.assignments[0]).toMatchObject({
      agentDisplayName: "main Agent",
      ownerDisplayName: "Demo Provider",
    });
    expect(assistantSchedulePolicySnapshotMatches(composition)).toBe(true);
  });

  it("freezes CLI runtime identities separately from direct providers", async () => {
    const roles: Role[] = ["main", "researcher", "verifier"];
    const composition = await captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, {
      runtime: {
        store: {
          getProject: vi.fn(async () => ({
            id: projectId,
            status: "active",
            sensitivity: "internal",
          })),
          getThread: vi.fn(async () => ({
            id: threadId,
            projectId,
            status: "active",
            mode: "work",
          })),
          registrySnapshot: vi.fn(async () => registrySnapshot(true, roles)),
        },
        resolveAgentModelSelection: vi.fn(async (role: Role) =>
          selection(role, true)),
      } as never,
      client: {
        getAgentPackage: vi.fn(async (packageId: string) => ({
          catalog: catalog(packageId, true),
        })),
      } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    });
    if (composition.schemaVersion !== 3) throw new Error("expected v3");
    expect(composition.publicIdentitySnapshot.assignments.every((item) =>
      item.ownerKind === "runtime" &&
      item.ownerDisplayName === "Codex Runtime")).toBe(true);
    expect(composition.assignments.every((item) =>
      item.runtimeProfileId === "runtime:codex" &&
      item.providerConnectionId === "runtime:codex")).toBe(true);
  });

  it.each([
    {
      label: "revision mismatch",
      mutate: (registry: ReturnType<typeof registrySnapshot>) => {
        registry.modelProfiles[0]!.revision += 1;
      },
    },
    {
      label: "missing exact owner revision",
      mutate: (registry: ReturnType<typeof registrySnapshot>) => {
        registry.providerConnections[0]!.revision += 1;
      },
    },
    {
      label: "control character in a frozen name",
      mutate: (registry: ReturnType<typeof registrySnapshot>) => {
        registry.agentDefinitions[0]!.displayName = "unsafe\nname";
      },
    },
    {
      label: "bidirectional format character in a frozen name",
      mutate: (registry: ReturnType<typeof registrySnapshot>) => {
        registry.modelProfiles[0]!.displayName = "safe\u202Egpj.exe";
      },
    },
    {
      label: "C1 control character in a frozen name",
      mutate: (registry: ReturnType<typeof registrySnapshot>) => {
        registry.providerConnections[0]!.displayName = "unsafe\u0085name";
      },
    },
  ])("fails closed on Registry $label", async ({ mutate }) => {
    const registry = registrySnapshot();
    mutate(registry);
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, {
      runtime: {
        store: {
          getProject: vi.fn(async () => ({
            id: projectId,
            status: "active",
            sensitivity: "internal",
          })),
          getThread: vi.fn(async () => ({
            id: threadId,
            projectId,
            status: "active",
            mode: "work",
          })),
          registrySnapshot: vi.fn(async () => registry),
        },
        resolveAgentModelSelection: vi.fn(async (role: Role) =>
          selection(role)),
      } as never,
      client: { getAgentPackage: vi.fn() } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    })).rejects.toThrow(/Registry|표시 이름/iu);
  });

  it("passes the exact Project sensitivity to routing and fails closed when package-backed Agents are unavailable", async () => {
    const resolveAgentModelSelection = vi.fn(async () => undefined);
    const dependencies = (sensitivity: "public" | "internal" | "confidential") => ({
      runtime: {
        store: {
          getProject: vi.fn(async () => ({
            id: projectId,
            status: "active",
            sensitivity,
          })),
          getThread: vi.fn(async () => ({
            id: threadId,
            projectId,
            status: "active",
            mode: "work",
          })),
          registrySnapshot: vi.fn(async () => registrySnapshot()),
        },
        resolveAgentModelSelection,
      } as never,
      client: { getAgentPackage: vi.fn() } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    });
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, dependencies("public"))).rejects.toThrow(/패키지/iu);
    expect(resolveAgentModelSelection).toHaveBeenCalledWith(
      "main",
      expect.objectContaining({ sensitivity: "public" }),
    );
    resolveAgentModelSelection.mockClear();
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, dependencies("confidential"))).rejects.toThrow(/패키지/iu);
    expect(resolveAgentModelSelection).toHaveBeenCalledWith(
      "main",
      expect.objectContaining({ sensitivity: "confidential" }),
    );
  });

  it.each([
    {
      label: "temporary",
      thread: { temporary: true },
    },
    {
      label: "expiry-bearing",
      thread: {
        temporary: false,
        expiresAt: "2026-08-06T00:00:00.000Z",
      },
    },
  ])("rejects a $label Work thread before Agent/package resolution", async ({ thread }) => {
    const resolveAgentModelSelection = vi.fn(async (role: Role) =>
      selection(role));
    const getAgentPackage = vi.fn();
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, {
      runtime: {
        store: {
          getProject: vi.fn(async () => ({
            id: projectId,
            status: "active",
            sensitivity: "internal",
          })),
          getThread: vi.fn(async () => ({
            id: threadId,
            projectId,
            status: "active",
            mode: "work",
            ...thread,
          })),
        },
        resolveAgentModelSelection,
      } as never,
      client: { getAgentPackage } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    })).rejects.toThrow(/임시|만료/iu);
    expect(resolveAgentModelSelection).not.toHaveBeenCalled();
    expect(getAgentPackage).not.toHaveBeenCalled();
  });

  it("captures version-zero scope commitments without exposing Store content", async () => {
    const getAssistantScheduleScopeStatus = vi.fn(async () => ({}));
    const commitment = await captureAssistantScheduleScopeCommitment({
      projectId,
      threadId,
    }, {
      runtime: {
        store: {
          snapshot: vi.fn(async () => scopeStoreSnapshot()),
        },
      } as never,
      client: { getAssistantScheduleScopeStatus } as never,
    });
    expect(commitment).toMatchObject({
      project: { version: 0 },
      thread: { version: 0, projectId },
    });
    expect(commitment.project.eligibilityHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(commitment.thread?.eligibilityHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(JSON.stringify(commitment)).not.toContain("private instructions");
    expect(JSON.stringify(commitment)).not.toContain("private-workspace");
    expect(getAssistantScheduleScopeStatus).toHaveBeenCalledTimes(2);
  });

  it("uses matching Host generations and fails closed for a pending scope", async () => {
    const snapshot = scopeStoreSnapshot();
    const first = await captureAssistantScheduleScopeCommitment({
      projectId,
      threadId,
    }, {
      runtime: { store: { snapshot: vi.fn(async () => snapshot) } } as never,
      client: {
        getAssistantScheduleScopeStatus: vi.fn()
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({}),
      } as never,
    });
    const matchingStatus = vi.fn()
      .mockResolvedValueOnce({
        scope: {
          scopeKind: "project",
          scopeId: projectId,
          state: "active",
          eligible: true,
          eligibilityHash: first.project.eligibilityHash,
          version: 4,
        },
      })
      .mockResolvedValueOnce({
        scope: {
          scopeKind: "thread",
          scopeId: threadId,
          state: "active",
          eligible: true,
          eligibilityHash: first.thread!.eligibilityHash,
          projectId,
          version: 7,
        },
      });
    await expect(captureAssistantScheduleScopeCommitment({
      projectId,
      threadId,
    }, {
      runtime: { store: { snapshot: vi.fn(async () => snapshot) } } as never,
      client: {
        getAssistantScheduleScopeStatus: matchingStatus,
      } as never,
    })).resolves.toMatchObject({
      project: { version: 4 },
      thread: { version: 7, projectId },
    });

    const pendingStatus = vi.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        scope: {
          scopeKind: "thread",
          scopeId: threadId,
          state: "preparing",
          eligible: true,
          eligibilityHash: first.thread!.eligibilityHash,
          projectId,
          version: 8,
        },
      });
    await expect(captureAssistantScheduleScopeCommitment({
      projectId,
      threadId,
    }, {
      runtime: { store: { snapshot: vi.fn(async () => snapshot) } } as never,
      client: { getAssistantScheduleScopeStatus: pendingStatus } as never,
    })).rejects.toThrow(/수명주기/iu);
  });

  it("rejects missing, archived, temporary and otherwise ineligible current restore scopes before Host status reads", async () => {
    const cases = [
      {
        label: "missing project",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.projects = [];
          return snapshot;
        },
      },
      {
        label: "archived project",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.projects[0]!.status = "archived";
          return snapshot;
        },
      },
      {
        label: "missing thread",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.threads = [];
          return snapshot;
        },
      },
      {
        label: "archived thread",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.threads[0]!.status = "archived";
          return snapshot;
        },
      },
      {
        label: "temporary thread",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.threads[0]!.temporary = true;
          return snapshot;
        },
      },
      {
        label: "expiry-bearing thread",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.threads[0]!.expiresAt = "2026-08-06T00:00:00.000Z";
          return snapshot;
        },
      },
      {
        label: "chat thread",
        snapshot: () => {
          const snapshot = structuredClone(scopeStoreSnapshot());
          snapshot.threads[0]!.mode = "chat";
          return snapshot;
        },
      },
    ];

    for (const candidate of cases) {
      const getAssistantScheduleScopeStatus = vi.fn();
      await expect(captureAssistantScheduleScopeCommitment({
        projectId,
        threadId,
      }, {
        runtime: {
          store: { snapshot: vi.fn(async () => candidate.snapshot()) },
        } as never,
        client: { getAssistantScheduleScopeStatus } as never,
      }), candidate.label).rejects.toThrow();
      expect(getAssistantScheduleScopeStatus, candidate.label)
        .not.toHaveBeenCalled();
    }
  });
});

function scopeStoreSnapshot() {
  const now = "2026-08-05T00:00:00.000Z";
  return {
    projects: [{
      id: projectId,
      name: "Private project",
      description: "private description",
      instructions: "private instructions",
      sensitivity: "internal",
      status: "active",
      createdAt: now,
      updatedAt: now,
    }],
    threads: [{
      id: threadId,
      projectId,
      title: "Private thread",
      mode: "work",
      status: "active",
      temporary: false,
      expiresAt: undefined as string | undefined,
      createdAt: now,
      updatedAt: now,
    }],
    workspaceBindings: [{
      schemaVersion: 1,
      id: "workspace:test",
      revision: 1,
      displayName: "Private workspace",
      enabled: true,
      managedBy: "system",
      projectId,
      kind: "managed",
      rootPath: "C:\\private-workspace",
      access: "write",
      status: "ready",
      createdAt: now,
      updatedAt: now,
    }],
  };
}

function selection(
  role: Role,
  runtimeOwned = false,
): ResolvedAgentModelSelection {
  const suffix = ({
    main: "a",
    researcher: "b",
    analyst: "c",
    verifier: "d",
  } as Partial<Record<Role, string>>)[role]!;
  return {
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 2,
    agentDisplayName: role,
    providerId: runtimeOwned ? "codex" : "demo",
    model: `model-${role}`,
    reasoningEffort: "medium",
    modelProfileId: `model:${role}`,
    modelProfileRevision: 3,
    ownerProfileId: runtimeOwned ? "runtime:codex" : "provider:demo",
    ownerProfileRevision: 4,
    ...(runtimeOwned
      ? {
          runtimeProfileId: "runtime:codex",
          runtimeProfileRevision: 4,
        }
      : {}),
    capabilities: ["json"],
    reasoningEfforts: ["auto", "medium"],
    maxSensitivity: "internal",
    local: true,
    toolAllowlist: [],
    managedToolIds: [],
    fallbackPolicy: "none",
    permissionPolicyId: "permission:read-only",
    concurrency: 1,
    timeoutMs: 60_000,
    retryLimit: 0,
    packageBinding: {
      packageId: `package:${role}`,
      version: "1.0.0",
      digestSha256: suffix.repeat(64),
      publisherId: "publisher:test",
    },
  };
}

function catalog(packageId: string, runtimeOwned = false) {
  const role = packageId.slice("package:".length) as Role;
  const selected = selection(role, runtimeOwned);
  return {
    schemaVersion: 1 as const,
    packageId,
    catalogVersion: 7,
    defaultDigestSha256: selected.packageBinding!.digestSha256,
    versions: [{
      schemaVersion: 1 as const,
      packageId,
      version: "1.0.0",
      digestSha256: selected.packageBinding!.digestSha256,
      publisherId: "publisher:test",
      manifestHash: "e".repeat(64),
      agentDefinitionId: selected.agentDefinitionId,
      agentDefinitionRevision: selected.agentDefinitionRevision,
      instructionsSha256: "f".repeat(64),
      instructionsBlobRef: `blobs/sha256/ff/${"f".repeat(64)}`,
      declaredRisk: "R0" as const,
      workspaceAccess: "none" as const,
      requestedTools: [],
      requestedRuntimeCapabilities: [],
      evaluation: {
        status: "passed" as const,
        reportHashSha256: "1".repeat(64),
        evaluatedAt: "2026-08-05T00:00:00.000Z",
      },
      approvalId: "33333333-3333-4333-8333-333333333333",
      publishedAt: "2026-08-05T00:00:00.000Z",
      status: "published" as const,
    }],
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

function registrySnapshot(
  runtimeOwned = false,
  roles: Role[] = ["main", "researcher", "analyst", "verifier"],
) {
  return {
    providerConnections: runtimeOwned
      ? []
      : [{
          id: "provider:demo",
          revision: 4,
          displayName: "Demo Provider",
        }],
    forgeConnections: [],
    modelProfiles: roles.map((role) => ({
      id: `model:${role}`,
      revision: 3,
      displayName: `${role} Model`,
      ...(runtimeOwned
        ? { runtimeProfileId: "runtime:codex" }
        : { providerConnectionId: "provider:demo" }),
    })),
    runtimeProfiles: runtimeOwned
      ? [{
          id: "runtime:codex",
          revision: 4,
          displayName: "Codex Runtime",
        }]
      : [],
    agentDefinitions: roles.map((role) => ({
      id: `agent:${role}`,
      revision: 2,
      displayName: `${role} Agent`,
    })),
    agentSessions: [],
    workspaceBindings: [],
    registryEvents: [],
  };
}

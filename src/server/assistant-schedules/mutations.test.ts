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
      specialistRoles: ["analyst", "researcher"],
    });
    expect(input).toMatchObject({
      operationId,
      displayName: "정기 조사",
      specialistRoles: ["researcher", "analyst"],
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

  it("captures exact evaluated Registry/package bindings without browser IDs", async () => {
    const resolve = vi.fn(async (role: Role) => selection(role));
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
    expect(assistantSchedulePolicySnapshotMatches(composition)).toBe(true);
  });

  it("fails closed for non-internal projects and unavailable package-backed Agents", async () => {
    const dependencies = (sensitivity: "public" | "internal") => ({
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
        },
        resolveAgentModelSelection: vi.fn(async () => undefined),
      } as never,
      client: { getAgentPackage: vi.fn() } as never,
      now: () => "2026-08-05T00:00:00.000Z",
    });
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, dependencies("public"))).rejects.toThrow(/internal/iu);
    await expect(captureAssistantScheduleComposition({
      operationId,
      projectId,
      threadId,
      specialistRoles: ["researcher"],
    }, dependencies("internal"))).rejects.toThrow(/패키지/iu);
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
  } as never;
}

function selection(role: Role): ResolvedAgentModelSelection {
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
    providerId: "demo",
    model: `model-${role}`,
    reasoningEffort: "medium",
    modelProfileId: `model:${role}`,
    modelProfileRevision: 3,
    ownerProfileId: "provider:demo",
    ownerProfileRevision: 4,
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

function catalog(packageId: string) {
  const role = packageId.slice("package:".length) as Role;
  const selected = selection(role);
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

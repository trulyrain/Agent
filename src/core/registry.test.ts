import { describe, expect, it } from "vitest";

import {
  agentSessionSchema,
  canonicalizePermissionPolicySnapshot,
  chatAgentSessionV2Schema,
  permissionPolicySnapshotSchema,
  registryCollectionsSchema,
  workAgentSessionV1Schema,
} from "./registry";

const now = "2026-07-18T00:00:00.000Z";

function workSession() {
  return {
    schemaVersion: 1 as const,
    id: "agent-session:work:1",
    revision: 1,
    displayName: "Legacy Work session",
    enabled: true,
    managedBy: "system" as const,
    projectId: "project:1",
    runId: "run:1",
    taskId: "task:1",
    agentDefinitionId: "agent:system:coder:v1",
    agentDefinitionRevision: 1,
    runtimeProfileId: "runtime:env:codex",
    runtimeProfileRevision: 1,
    modelProfileId: "model:codex:terra",
    modelProfileRevision: 1,
    state: "running" as const,
    createdAt: now,
    updatedAt: now,
  };
}

function chatSession() {
  return {
    schemaVersion: 2 as const,
    id: "agent-session:chat:1",
    revision: 1 as const,
    displayName: "Chat Codex session",
    enabled: true as const,
    managedBy: "system" as const,
    projectId: "project:1",
    scope: "chat" as const,
    executionProjectId: "project:1",
    threadId: "thread:1",
    responseId: "response:1",
    agentFamilyId: "agent:system:coder",
    agentDefinitionId: "agent:system:coder:v1",
    agentDefinitionRevision: 1,
    runtimeProfileId: "runtime:env:codex",
    runtimeProfileRevision: 1,
    modelProfileId: "model:codex:terra",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace:project:1",
    workspaceBindingRevision: 1,
    permissionPolicyId: "policy:default:ask" as const,
    permissionPolicySnapshot: permissionSnapshot(),
    permissionPolicyHash: "a".repeat(64),
    state: "created" as const,
    createdAt: now,
    updatedAt: now,
  };
}

function permissionSnapshot() {
  return {
    schemaVersion: 1 as const,
    scope: "chat-runtime" as const,
    agentDefinitionId: "agent:system:coder:v1",
    agentDefinitionRevision: 1,
    permissionPolicyId: "policy:default:ask" as const,
    approvalMode: "ask" as const,
    workspaceAccess: "read" as const,
    toolAllowlist: ["workspace.read", "git.status"],
    effectiveSandbox: "read-only" as const,
  };
}

describe("AgentSession Registry schema", () => {
  it("keeps existing Work v1 records valid without rewriting their run scope", () => {
    const legacy = {
      ...workSession(),
      legacyMetadata: { retained: true },
    };

    expect(workAgentSessionV1Schema.safeParse(legacy).success).toBe(true);
    expect(agentSessionSchema.safeParse(legacy).success).toBe(true);
    expect(
      agentSessionSchema.safeParse({
        ...legacy,
        modelProfileRevision: undefined,
      }).success,
    ).toBe(true);
  });

  it("accepts and round-trips a strict Chat v2 authorization join", () => {
    const session = chatSession();
    const roundTripped = JSON.parse(JSON.stringify(session)) as unknown;

    expect(chatAgentSessionV2Schema.safeParse(session).success).toBe(true);
    expect(agentSessionSchema.safeParse(session).success).toBe(true);
    expect(agentSessionSchema.parse(roundTripped)).toEqual(session);
    expect(
      registryCollectionsSchema.safeParse({
        providerConnections: [],
        forgeConnections: [],
        modelProfiles: [],
        runtimeProfiles: [],
        agentDefinitions: [],
        agentSessions: [workSession(), session],
        workspaceBindings: [],
        registryEvents: [],
      }).success,
    ).toBe(true);
  });

  it("rejects Work references, prompt material, mutable ownership and invalid hashes in Chat v2", () => {
    const session = chatSession();

    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        runId: "run:must-not-be-in-chat",
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        prompt: "must-not-persist",
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        managedBy: "user",
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        workspaceBindingRevision: 0,
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        runtimeProfileRevision: Number.MAX_SAFE_INTEGER + 1,
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        permissionPolicyHash: "A".repeat(64),
      }).success,
    ).toBe(false);
  });

  it("allows lifecycle revision updates and interrupted while keeping authorization provenance fixed", () => {
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...chatSession(),
        revision: 2,
        state: "interrupted",
        startedAt: now,
        completedAt: now,
      }).success,
    ).toBe(true);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...chatSession(),
        state: "failed",
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...chatSession(),
        completedAt: now,
      }).success,
    ).toBe(false);
  });

  it("stores the safe canonical policy snapshot and rejects mismatched or unknown policy material", () => {
    const session = chatSession();

    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        permissionPolicySnapshot: {
          ...permissionSnapshot(),
          agentDefinitionRevision: 2,
        },
      }).success,
    ).toBe(false);
    expect(
      chatAgentSessionV2Schema.safeParse({
        ...session,
        permissionPolicyId: "policy:custom:unknown",
      }).success,
    ).toBe(false);
  });
});

describe("canonical Chat permission-policy snapshot", () => {
  it("serializes equivalent tool grants to one stable hash input", () => {
    const first = permissionSnapshot();
    const second = {
      ...permissionSnapshot(),
      toolAllowlist: [...permissionSnapshot().toolAllowlist].reverse(),
    };

    expect(canonicalizePermissionPolicySnapshot(first)).toBe(
      canonicalizePermissionPolicySnapshot(second),
    );
    expect(canonicalizePermissionPolicySnapshot(first)).toBe(
      '{"schemaVersion":1,"scope":"chat-runtime","agentDefinitionId":"agent:system:coder:v1","agentDefinitionRevision":1,"permissionPolicyId":"policy:default:ask","approvalMode":"ask","workspaceAccess":"read","toolAllowlist":["git.status","workspace.read"],"effectiveSandbox":"read-only"}',
    );
  });

  it("fails closed for mismatched, unknown, write-capable or ambiguous policies", () => {
    const snapshot = permissionSnapshot();

    expect(
      permissionPolicySnapshotSchema.safeParse({
        ...snapshot,
        approvalMode: "full",
      }).success,
    ).toBe(false);
    expect(
      permissionPolicySnapshotSchema.safeParse({
        ...snapshot,
        permissionPolicyId: "policy:custom:unknown",
      }).success,
    ).toBe(false);
    expect(
      permissionPolicySnapshotSchema.safeParse({
        ...snapshot,
        workspaceAccess: "write",
      }).success,
    ).toBe(false);
    expect(
      permissionPolicySnapshotSchema.safeParse({
        ...snapshot,
        toolAllowlist: ["workspace.read", "workspace.read"],
      }).success,
    ).toBe(false);
    expect(
      permissionPolicySnapshotSchema.safeParse({
        ...snapshot,
        credentialReference: "must-not-be-hashed",
      }).success,
    ).toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const runtimeMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  snapshot: vi.fn(),
  providerStatuses: vi.fn(),
  selectableModelCatalog: vi.fn(),
  defaultModelSelection: vi.fn(),
  enrichedRuns: vi.fn(),
  summarizeUsage: vi.fn(),
  toPublicRegistrySnapshot: vi.fn(),
  terminalStatus: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: {
    initialize: runtimeMocks.initialize,
    store: { snapshot: runtimeMocks.snapshot },
    providerStatuses: runtimeMocks.providerStatuses,
    selectableModelCatalog: runtimeMocks.selectableModelCatalog,
    defaultModelSelection: runtimeMocks.defaultModelSelection,
    enrichedRuns: runtimeMocks.enrichedRuns,
  },
  summarizeUsage: runtimeMocks.summarizeUsage,
}));

vi.mock("@/server/registry/public", () => ({
  toPublicRegistrySnapshot: runtimeMocks.toPublicRegistrySnapshot,
}));

vi.mock("@/server/agent-host/client", () => ({
  safeAgentHostTerminalStatus: runtimeMocks.terminalStatus,
}));

import { GET } from "./route";

describe("GET /api/bootstrap public message projection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeMocks.initialize.mockResolvedValue(undefined);
    runtimeMocks.providerStatuses.mockResolvedValue([]);
    runtimeMocks.selectableModelCatalog.mockResolvedValue([]);
    runtimeMocks.defaultModelSelection.mockResolvedValue(undefined);
    runtimeMocks.enrichedRuns.mockResolvedValue([]);
    runtimeMocks.summarizeUsage.mockReturnValue({
      totalTokens: 0,
      estimatedCostUsd: 0,
    });
    runtimeMocks.toPublicRegistrySnapshot.mockReturnValue({
      providerConnections: [],
      modelProfiles: [],
      runtimeProfiles: [],
      agentDefinitions: [],
      workspaceBindings: [],
    });
    runtimeMocks.terminalStatus.mockResolvedValue({
      protocolVersion: 1,
      status: "disabled",
      reasonCode: "runtime_not_activated",
    });
  });

  it("does not serialize internal Runtime Chat IDs or policy hashes", async () => {
    const timestamp = "2026-07-18T00:00:00.000Z";
    const snapshot = {
      projects: [
        {
          id: "project-public-projection",
          name: "Projection",
          description: "",
          instructions: "",
          sensitivity: "internal",
          status: "active",
          workspaceDir: "C:\\server\\project-top-level-private",
          credentialCanary: "project-top-level-credential",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      threads: [
        {
          id: "thread-public-projection",
          projectId: "project-public-projection",
          title: "Projection",
          mode: "chat",
          status: "active",
          temporary: false,
          workspaceBindingId: "thread-top-level-workspace",
          credentialCanary: "thread-top-level-credential",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      messages: [
        {
          id: "message-public-projection",
          threadId: "thread-public-projection",
          role: "assistant",
          content: "",
          status: "pending",
          provider: "codex",
          model: "model-public",
          workspaceDir: "C:\\server\\message-top-level-private",
          credentialCanary: "message-top-level-credential",
          metadata: {
            executionSnapshot: {
              policyHash: "metadata-policy-hash-must-not-reach-browser",
              environmentFingerprint:
                "environment-fingerprint-must-not-reach-browser",
            },
          },
          runtimeChat: {
            schemaVersion: 1,
            responseId: "response-internal-only",
            messageKind: "response",
            counterpartMessageId: "message-request-internal-only",
            execution: {
              schemaVersion: 1,
              runtimeSessionId: "runtime-session-internal-only",
              generation: 1,
              runtimeKind: "codex-cli",
              runtimeProfileId: "runtime-profile-internal-only",
              runtimeProfileRevision: 1,
              modelProfileId: "model-profile-internal-only",
              modelProfileRevision: 1,
              workspaceBindingId: "workspace-binding-internal-only",
              permissionPolicyId: "permission-policy-internal-only",
              permissionPolicyHash: "internal-policy-hash-must-not-reach-browser",
              providerId: "codex",
              requestedModel: "model-public",
              resolvedModel: "model-public",
              requestedReasoning: "medium",
              resolvedReasoning: "medium",
              promptHash: "internal-prompt-hash-must-not-reach-browser",
              promptByteCount: 23,
            },
          },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      runs: [],
      usageEntries: [],
      workspaceBindings: [
        {
          schemaVersion: 1,
          id: "workspace-public-projection",
          revision: 1,
          displayName: "Projection workspace",
          enabled: true,
          userDisabled: false,
          managedBy: "system",
          projectId: "project-public-projection",
          kind: "managed",
          rootPath: "C:\\server\\workspace-must-not-reach-browser",
          access: "write",
          status: "ready",
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      settings: {},
    };
    runtimeMocks.snapshot.mockResolvedValue(snapshot);
    runtimeMocks.enrichedRuns.mockResolvedValue([
      {
        id: "run-public-projection",
        projectId: "project-public-projection",
        threadId: "thread-public-projection",
        mode: "work",
        sensitivity: "internal",
        objective: "Projection",
        status: "completed",
        approvalRequired: true,
        executionSnapshot: {
          schemaVersion: 1,
          resolutionStatus: "resolved",
          policyVersion: "policy-v1",
          policyHash: "run-policy-hash-must-not-reach-browser",
          toolGrant: [],
          capturedAt: timestamp,
        },
        metadata: {
          workspaceDir: "C:\\server\\bootstrap-private-workspace",
        },
        workspaceDir: "C:\\server\\run-top-level-private",
        credentialCanary: "run-top-level-credential",
        tasks: [],
        events: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);

    const response = await GET(
      new Request("http://127.0.0.1:3100/api/bootstrap"),
    );
    const serialized = await response.text();
    const payload = JSON.parse(serialized) as {
      projects: Array<Record<string, unknown>>;
      threads: Array<Record<string, unknown>>;
      messages: Array<Record<string, unknown>>;
      terminal: Record<string, unknown>;
      terminalWorkspaces: Array<Record<string, unknown>>;
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(payload.messages).toHaveLength(1);
    expect(payload.terminal).toEqual({
      protocolVersion: 1,
      status: "disabled",
      reasonCode: "runtime_not_activated",
    });
    expect(payload.terminalWorkspaces).toEqual([
      {
        id: "workspace-public-projection",
        revision: 1,
        displayName: "Projection workspace",
        projectId: "project-public-projection",
        kind: "managed",
        access: "write",
        status: "ready",
        enabled: true,
        managedBy: "system",
      },
    ]);
    expect(payload.projects[0]).not.toHaveProperty("workspaceDir");
    expect(payload.threads[0]).not.toHaveProperty("workspaceBindingId");
    expect(payload.messages[0]).not.toHaveProperty("runtimeChat");
    expect(serialized).not.toContain("runtime-session-internal-only");
    expect(serialized).not.toContain(
      "internal-policy-hash-must-not-reach-browser",
    );
    expect(serialized).not.toContain(
      "internal-prompt-hash-must-not-reach-browser",
    );
    expect(serialized).not.toContain(
      "metadata-policy-hash-must-not-reach-browser",
    );
    expect(serialized).not.toContain(
      "environment-fingerprint-must-not-reach-browser",
    );
    expect(serialized).not.toContain(
      "run-policy-hash-must-not-reach-browser",
    );
    expect(serialized).not.toContain(
      "bootstrap-private-workspace",
    );
    expect(serialized).not.toContain("top-level-private");
    expect(serialized).not.toContain("top-level-workspace");
    expect(serialized).not.toContain("top-level-credential");
    expect(serialized).not.toContain("workspace-must-not-reach-browser");
    expect(snapshot.messages[0]).toHaveProperty("runtimeChat");
  });
});

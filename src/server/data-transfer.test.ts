import { describe, expect, it } from "vitest";

import type {
  AriStoreData,
  Message,
  RuntimeChatExecutionBinding,
} from "@/core/types";
import {
  type AriExportBundle,
  exportProject,
  exportThread,
  materializeImport,
  prepareImport,
  renderExportMarkdown,
} from "./data-transfer";
import { StoreConflictError } from "./store";

const TIMESTAMP = "2026-07-18T00:00:00.000Z";
const POLICY_HASH = "a1".repeat(32);
const PROMPT_HASH = "b2".repeat(32);

describe("Runtime Chat data-transfer boundary", () => {
  it.each(["pending", "streaming"] as const)(
    "fails closed when a selected export contains an active %s Runtime Chat",
    (status) => {
      const data = fixture(runtimeMessages({ status }));

      expect(() => exportThread(data, "thread-export")).toThrow(
        StoreConflictError,
      );
      expect(() => exportProject(data, "project-export")).toThrow(
        "An active response cannot be exported.",
      );
    },
  );

  it("exports terminal history without Runtime Chat bindings or internal provenance", () => {
    const data = fixture(runtimeMessages({ status: "completed" }));
    data.runs.push({
      id: "run-export",
      projectId: "project-export",
      threadId: "thread-export",
      mode: "work",
      sensitivity: "internal",
      objective: "Portable run",
      status: "completed",
      approvalRequired: true,
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "resolved",
        policyVersion: "policy-v1",
        policyHash: "run-policy-hash-internal-export",
        toolGrant: [],
        capturedAt: TIMESTAMP,
      },
      metadata: {
        workspaceDir: "C:\\server\\private-workspace",
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    });

    const bundle = exportThread(data, "thread-export");
    const serialized = JSON.stringify(bundle);
    const markdown = renderExportMarkdown(bundle);

    expect(bundle.messages).toHaveLength(2);
    expect(
      bundle.messages.every((message) => !("runtimeChat" in message)),
    ).toBe(true);
    expect(serialized).not.toContain("runtime-session-export");
    expect(serialized).not.toContain(POLICY_HASH);
    expect(serialized).not.toContain(PROMPT_HASH);
    expect(serialized).not.toContain("run-policy-hash-internal-export");
    expect(serialized).not.toContain("private-workspace");
    expect(bundle.runs[0].executionSnapshot.resolutionStatus).toBe(
      "legacy-unresolved",
    );
    expect(markdown).not.toContain("runtime-session-export");
    expect(data.messages.every((message) => message.runtimeChat !== undefined)).toBe(
      true,
    );
  });

  it("ignores an injected Runtime Chat binding during import and materialization", () => {
    const exported = exportThread(
      fixture(runtimeMessages({ status: "completed" })),
      "thread-export",
    );
    const injected = structuredClone(exported) as unknown as {
      messages: Array<Record<string, unknown>>;
    };
    injected.messages[0].runtimeChat = {
      schemaVersion: 1,
      runtimeSessionId: "stale-runtime-session",
      permissionPolicyHash: "stale-policy-hash",
    };

    const parsed = prepareImport(injected).bundle;
    const destination = fixture([]);
    const imported = materializeImport(destination, parsed);
    const importedThreadIds = new Set(
      destination.threads
        .filter((thread) => thread.projectId === imported.project.id)
        .map((thread) => thread.id),
    );
    const importedMessages = destination.messages.filter((message) =>
      importedThreadIds.has(message.threadId),
    );

    expect(parsed.messages[0]).not.toHaveProperty("runtimeChat");
    expect(importedMessages).toHaveLength(2);
    expect(
      importedMessages.every((message) => message.runtimeChat === undefined),
    ).toBe(true);

    const directDestination = fixture([]);
    const directImport = materializeImport(
      directDestination,
      injected as unknown as AriExportBundle,
    );
    const directThreadIds = new Set(
      directDestination.threads
        .filter((thread) => thread.projectId === directImport.project.id)
        .map((thread) => thread.id),
    );
    expect(
      directDestination.messages
        .filter((message) => directThreadIds.has(message.threadId))
        .every((message) => message.runtimeChat === undefined),
    ).toBe(true);
  });

  it.each(["pending", "streaming"] as const)(
    "rejects an injected %s response instead of creating a stale portable execution",
    (status) => {
      const exported = exportThread(
        fixture(runtimeMessages({ status: "completed" })),
        "thread-export",
      );
      const injected = structuredClone(exported) as unknown as {
        messages: Array<Record<string, unknown>>;
      };
      injected.messages[1].status = status;
      injected.messages[1].runtimeChat = {
        schemaVersion: 1,
        runtimeSessionId: "stale-runtime-session",
      };

      expect(() => prepareImport(injected)).toThrow(
        "Active response state cannot be imported",
      );
      const destination = fixture([]);
      expect(() =>
        materializeImport(
          destination,
          injected as unknown as AriExportBundle,
        ),
      ).toThrow("Active response state cannot be imported");
      expect(destination.projects).toHaveLength(1);
    },
  );

  it("replaces imported execution provenance with an unresolved portable snapshot", () => {
    const exported = exportThread(
      fixture(runtimeMessages({ status: "completed" })),
      "thread-export",
    );
    exported.runs.push({
      id: "run-forged-import",
      projectId: exported.project.id,
      threadId: exported.threads[0].id,
      mode: "work",
      sensitivity: "internal",
      objective: "Forged provenance",
      status: "completed",
      approvalRequired: true,
      executionSnapshot: {
        schemaVersion: 1,
        resolutionStatus: "resolved",
        policyVersion: "forged",
        policyHash: "forged-policy-hash",
        toolGrant: ["shell"],
        environmentFingerprint: "forged-environment",
        capturedAt: TIMESTAMP,
        promptHash: "forged-prompt-hash",
        permissionPolicyHash: "forged-permission-policy-hash",
      } as never,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    });

    const prepared = prepareImport(exported).bundle;
    expect(prepared.runs[0].executionSnapshot).toMatchObject({
      resolutionStatus: "legacy-unresolved",
      policyHash: "legacy-unresolved",
      toolGrant: [],
    });
    expect(JSON.stringify(prepared)).not.toContain("forged-prompt-hash");

    const destination = fixture([]);
    const imported = materializeImport(destination, exported);
    const importedRun = destination.runs.find(
      (run) => run.projectId === imported.project.id,
    );
    expect(importedRun?.executionSnapshot).toMatchObject({
      resolutionStatus: "legacy-unresolved",
      policyHash: "legacy-unresolved",
      toolGrant: [],
    });
  });

  it("round-trips immutable Project Agent template package pins", () => {
    const source = fixture([]);
    source.projects[0].agentTemplateBinding = {
      schemaVersion: 1,
      projectTemplateId: "project:research",
      projectTemplateVersion: 2,
      teamTemplateId: "team:research",
      teamTemplateVersion: 3,
      rolePackages: [{
        role: "researcher",
        packageId: "ari.research",
        digestSha256: "d".repeat(64),
      }],
    };
    const exported = exportProject(source, "project-export");
    const parsed = prepareImport(JSON.parse(JSON.stringify(exported))).bundle;
    const destination = fixture([]);
    const imported = materializeImport(destination, parsed);
    expect(imported.project.agentTemplateBinding).toEqual(
      source.projects[0].agentTemplateBinding,
    );
  });
});

function fixture(messages: Message[]): AriStoreData {
  const terminalAssistant = messages.find(
    (message) =>
      message.role === "assistant" &&
      message.runtimeChat?.messageKind === "response" &&
      message.runtimeChat.terminal,
  );
  return {
    version: 4,
    projects: [
      {
        id: "project-export",
        name: "Portable history",
        description: "",
        instructions: "",
        sensitivity: "internal",
        status: "active",
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ],
    threads: [
      {
        id: "thread-export",
        projectId: "project-export",
        title: "Runtime history",
        mode: "chat",
        status: "active",
        temporary: false,
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ],
    messages,
    runs: [],
    runTasks: [],
    runEvents: [],
    usageEntries: terminalAssistant?.runtimeChat
      ? [
          {
            id: "usage-export",
            provider:
              terminalAssistant.runtimeChat.execution.providerId,
            model:
              terminalAssistant.runtimeChat.execution.resolvedModel,
            threadId: terminalAssistant.threadId,
            source: "unavailable",
            costSource: "unavailable",
            runtimeChat: {
              schemaVersion: 1,
              responseId: terminalAssistant.runtimeChat.responseId,
              runtimeSessionId:
                terminalAssistant.runtimeChat.execution.runtimeSessionId,
              generation:
                terminalAssistant.runtimeChat.execution.generation,
              assistantMessageId: terminalAssistant.id,
            },
            createdAt: TIMESTAMP,
          },
        ]
      : [],
    providerStatuses: [],
    providerConnections: [],
    forgeConnections: [],
    modelProfiles: [],
    runtimeProfiles: [],
    agentDefinitions: [],
    agentSessions: [],
    workspaceBindings: [],
    registryEvents: [],
    settings: {
      theme: "system",
      language: "ko-KR",
      timezone: "UTC",
      accessibility: {
        reducedMotion: false,
        highContrast: false,
        fontScale: "normal",
      },
      routing: { profile: "auto", localOnly: false },
      usage: { monthlyCostWarningUsd: 20 },
      dataControls: { temporaryChatRetentionHours: 24 },
    },
  };
}

function runtimeMessages({
  status,
}: {
  status: "pending" | "streaming" | "completed";
}): Message[] {
  const execution: RuntimeChatExecutionBinding = {
    schemaVersion: 1,
    runtimeSessionId: "runtime-session-export",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-export",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-export",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-binding-export",
    permissionPolicyId: "permission-policy-export",
    permissionPolicyHash: POLICY_HASH,
    providerId: "codex",
    requestedModel: "model-export",
    resolvedModel: "model-export",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: PROMPT_HASH,
    promptByteCount: 16,
  };
  return [
    {
      id: "message-request-export",
      threadId: "thread-export",
      role: "user",
      content: "portable request",
      status: "completed",
      runtimeChat: {
        schemaVersion: 1,
        responseId: "response-export",
        messageKind: "request",
        counterpartMessageId: "message-response-export",
        execution,
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
    {
      id: "message-response-export",
      threadId: "thread-export",
      role: "assistant",
      content: status === "completed" ? "portable response" : "",
      status,
      provider: "codex",
      model: "model-export",
      metadata: {
        executionSnapshot: {
          policyHash: "metadata-policy-hash-internal-export",
          environmentFingerprint:
            "metadata-environment-fingerprint-internal-export",
        },
      },
      runtimeChat: {
        schemaVersion: 1,
        responseId: "response-export",
        messageKind: "response",
        counterpartMessageId: "message-request-export",
        execution,
        ...(status === "completed"
          ? {
              terminal: {
                schemaVersion: 1 as const,
                outboxEventId: "outbox-export",
                terminalSessionVersion: 2,
                state: "completed" as const,
                usage: { source: "unavailable" as const },
                usageRecorded: true,
              },
            }
          : {}),
      },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
    },
  ];
}

import { describe, expect, it } from "vitest";

import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import type { RuntimeChatExecutionBinding } from "@/core/types";
import { runtimeSessionMatchesBinding } from "./runtime-session-provenance";

describe("Runtime session/binding provenance", () => {
  it("retains legacy v1 matching without an AgentSession binding field", () => {
    const binding = runtimeBinding(1);
    const session = runtimeSession(binding, "legacy-agent-session");

    expect(
      runtimeSessionMatchesBinding(session, binding, {
        projectId: "project:1",
        threadId: "thread:1",
      }),
    ).toBe(true);
  });

  it("requires the Chat v2 AgentSession ID in addition to common provenance", () => {
    const binding = runtimeBinding(2);
    const session = runtimeSession(binding, binding.agentSessionId);

    expect(
      runtimeSessionMatchesBinding(session, binding, {
        projectId: "project:1",
        threadId: "thread:1",
      }),
    ).toBe(true);
    expect(
      runtimeSessionMatchesBinding(session, binding, {
        projectId: "project:current-after-move",
        threadId: "thread:1",
      }),
    ).toBe(true);
    expect(
      runtimeSessionMatchesBinding(
        { ...session, agentSessionId: "agent-session:other" },
        binding,
        {
          projectId: "project:1",
          threadId: "thread:1",
        },
      ),
    ).toBe(false);
  });

  it("fails closed when any Host-visible immutable field differs", () => {
    const binding = runtimeBinding(2);
    const session = runtimeSession(binding, binding.agentSessionId);

    expect(
      runtimeSessionMatchesBinding(
        { ...session, permissionPolicyHash: "c".repeat(64) },
        binding,
        {
          projectId: "project:1",
          threadId: "thread:1",
        },
      ),
    ).toBe(false);
    expect(
      runtimeSessionMatchesBinding(
        { ...session, projectId: "project:other" },
        binding,
        {
          projectId: "project:1",
          threadId: "thread:1",
        },
      ),
    ).toBe(false);
    expect(
      runtimeSessionMatchesBinding(
        { ...session, resultConsumer: "none" },
        binding,
        {
          projectId: "project:1",
          threadId: "thread:1",
        },
      ),
    ).toBe(false);
  });
});

function runtimeBinding(
  schemaVersion: 1,
): RuntimeChatExecutionBinding;
function runtimeBinding(
  schemaVersion: 2,
): Extract<RuntimeChatExecutionBinding, { schemaVersion: 2 }>;
function runtimeBinding(
  schemaVersion: 1 | 2,
): RuntimeChatExecutionBinding {
  const common = {
    runtimeSessionId: "runtime-session:1",
    generation: 1,
    runtimeKind: "codex-cli" as const,
    runtimeProfileId: "runtime:codex:1",
    runtimeProfileRevision: 3,
    modelProfileId: "model:codex:terra",
    modelProfileRevision: 4,
    workspaceBindingId: "workspace:project:1",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: "a".repeat(64),
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium" as const,
    resolvedReasoning: "medium" as const,
    promptHash: "b".repeat(64),
    promptByteCount: 18,
  };
  return schemaVersion === 1
    ? { ...common, schemaVersion: 1 }
    : {
        ...common,
        schemaVersion: 2,
        agentSessionId: "agent-session:chat:1",
        executionProjectId: "project:1",
        agentDefinitionId: "agent:main:1",
        agentDefinitionRevision: 1,
        workspaceBindingRevision: 2,
      };
}

function runtimeSession(
  binding: RuntimeChatExecutionBinding,
  agentSessionId: string,
): RuntimeSessionRecordDto {
  return {
    sessionId: binding.runtimeSessionId,
    runtimeKind: binding.runtimeKind,
    resultConsumer: "ari-runtime-chat-v1",
    projectId: "project:1",
    threadId: "thread:1",
    agentSessionId,
    runtimeProfileId: binding.runtimeProfileId,
    runtimeProfileRevision: binding.runtimeProfileRevision,
    modelProfileId: binding.modelProfileId,
    modelProfileRevision: binding.modelProfileRevision,
    requestedModel: binding.requestedModel,
    resolvedModel: binding.resolvedModel,
    requestedReasoning: binding.requestedReasoning,
    resolvedReasoning: binding.resolvedReasoning,
    workspaceBindingId: binding.workspaceBindingId,
    permissionPolicyId: binding.permissionPolicyId,
    permissionPolicyHash: binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: binding.promptHash,
    promptByteCount: binding.promptByteCount,
    generation: binding.generation,
    state: "running",
    version: 1,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T00:00:00.000Z",
  };
}

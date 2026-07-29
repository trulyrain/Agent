import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { payloadHash, sha256 } from "@/agent-host/canonical";
import type { RuntimeStageMetadata } from "@/agent-host/runtime/stage-coordinator";

import {
  AgentHostClient,
  type AgentHostClientError,
} from "./client";

const TOKEN = "runtime-stage-client-token-000000000000000000000";

describe("AgentHostClient Runtime stage provenance", () => {
  it.each([
    {
      boundary: "canonical workspace hash",
      patch: { canonicalWorkspaceHash: sha256("other-workspace") },
    },
    {
      boundary: "canonical workspace byte count",
      patch: { canonicalWorkspaceByteCount: 1 },
    },
  ])(
    "rejects a structurally valid receipt with a mismatched $boundary",
    async ({ patch }) => {
      const metadata = stageMetadata();
      const prompt = Buffer.from(
        "client-stage-prompt-is-not-returned",
        "utf8",
      );
      const client = new AgentHostClient({
        baseUrl: "http://127.0.0.1:45001",
        token: TOKEN,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              schemaVersion: 1,
              ok: true,
              result: {
                receipt: {
                  schemaVersion: 2,
                  sessionId: metadata.start.sessionId,
                  responseId: metadata.responseId,
                  generation: metadata.generation,
                  agentDefinitionId:
                    metadata.agentDefinitionId,
                  agentDefinitionRevision:
                    metadata.agentDefinitionRevision,
                  workspaceBindingId:
                    metadata.start.workspaceBindingId,
                  workspaceBindingRevision:
                    metadata.workspaceBindingRevision,
                  metadataHash: payloadHash(metadata),
                  promptHash: metadata.start.promptHash,
                  promptByteCount:
                    metadata.start.promptByteCount,
                  canonicalWorkspaceHash: sha256(
                    metadata.workspacePath,
                  ),
                  canonicalWorkspaceByteCount: Buffer.byteLength(
                    metadata.workspacePath,
                    "utf8",
                  ),
                  expiresAtMs: Date.now() + 60_000,
                  ...patch,
                },
                replayed: false,
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          )) as typeof fetch,
      });

      const error = await captureError(
        client.stageRuntimeSession(metadata, prompt),
      );

      expect(error).toMatchObject({
        code: "protocol_error",
        status: 502,
      } satisfies Partial<AgentHostClientError>);
      expect(String(error)).not.toContain(metadata.workspacePath);
      expect(String(error)).not.toContain(prompt.toString("utf8"));
      prompt.fill(0);
    },
  );
});

function stageMetadata(): RuntimeStageMetadata {
  const workspacePath = path.join(
    os.tmpdir(),
    "ari-client-stage-workspace",
    "projects",
    "project-client-stage",
  );
  const prompt = "client-stage-prompt-is-not-returned";
  return {
    schemaVersion: 1,
    start: {
      sessionId: "runtime-client-stage-1",
      runtimeKind: "codex-cli",
      resultConsumer: "none",
      projectId: "project-client-stage",
      threadId: "thread-client-stage",
      attemptId: "response-client-stage",
      agentSessionId: "agent-session-client-stage",
      runtimeProfileId: "runtime-profile-client-stage",
      runtimeProfileRevision: 1,
      modelProfileId: "model-profile-client-stage",
      modelProfileRevision: 1,
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
      workspaceBindingId: "workspace-binding-client-stage",
      permissionPolicyId: "permission-policy-client-stage",
      permissionPolicyHash: sha256("read-only"),
      effectiveSandbox: "read-only",
      promptHash: sha256(prompt),
      promptByteCount: Buffer.byteLength(prompt, "utf8"),
    },
    generation: 1,
    responseId: "response-client-stage",
    agentDefinitionId: "agent-definition-client-stage",
    agentDefinitionRevision: 1,
    workspaceBindingRevision: 1,
    workspacePath,
  };
}

async function captureError(promise: Promise<unknown>) {
  try {
    await promise;
    throw new Error("Expected rejection.");
  } catch (error) {
    return error;
  }
}

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  AgentHostClient,
  type AgentHostClientError,
} from "./client";
import type { SafeTerminalLaunchSpec } from "@/agent-host/terminal/terminal-supervisor";

const TOKEN = "terminal-stage-client-token-000000000000000000000";

describe("AgentHostClient terminal stage provenance", () => {
  it.each([
    {
      boundary: "workspace hash",
      patch: { canonicalWorkspaceHash: "0".repeat(64) },
    },
    {
      boundary: "workspace byte count",
      patch: { canonicalWorkspaceByteCount: 1 },
    },
    {
      boundary: "workspace revision",
      patch: { workspaceBindingRevision: 99 },
    },
  ])(
    "rejects a structurally valid receipt with a mismatched $boundary",
    async ({ patch }) => {
      const launch = terminalLaunch();
      const workspacePath =
        "E:\\private-managed-root\\projects\\project-terminal-client";
      const expectedHash = createHash("sha256")
        .update(workspacePath, "utf8")
        .digest("hex");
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
                  schemaVersion: 1,
                  terminalSessionId: launch.terminalSessionId,
                  generation: launch.generation,
                  workspaceBindingId: launch.workspaceBindingId,
                  workspaceBindingRevision:
                    launch.workspaceBindingRevision,
                  canonicalWorkspaceHash: expectedHash,
                  canonicalWorkspaceByteCount: Buffer.byteLength(
                    workspacePath,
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
        client.stageTerminalWorkspace(launch, workspacePath),
      );

      expect(error).toMatchObject({
        code: "protocol_error",
        status: 502,
      } satisfies Partial<AgentHostClientError>);
      expect(String(error)).not.toContain(workspacePath);
    },
  );
});

function terminalLaunch(): SafeTerminalLaunchSpec {
  return {
    terminalSessionId: "terminal-client-stage-one",
    generation: 1,
    projectId: "project-terminal-client",
    workspaceBindingId: "workspace-terminal-client",
    workspaceBindingRevision: 4,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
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

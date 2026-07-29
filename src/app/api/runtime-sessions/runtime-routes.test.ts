import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const runtimeRouteMocks = vi.hoisted(() => ({
  wakeRuntimeCancellationRecovery: vi.fn(),
}));

vi.mock("@/server/runtime", () => ({
  ariRuntime: (() => {
    const snapshot = () => ({
      threads: [
        {
          id: "thread-1",
          projectId: "project-1",
        },
      ],
      messages: [
        "runtime-route-1",
        "runtime-policy-missing-1",
        "runtime-terminal-uncommitted-1",
      ].map((sessionId) => ({
        id: `assistant-${sessionId}`,
        threadId: "thread-1",
        role: "assistant",
        content: "",
        status: "pending",
        runtimeChat: {
          schemaVersion: 1,
          responseId: `response-${sessionId}`,
          messageKind: "response",
          counterpartMessageId: `user-${sessionId}`,
          execution: {
            schemaVersion: 1,
            runtimeSessionId: sessionId,
            generation: 1,
            runtimeKind: "codex-cli",
            runtimeProfileId: "runtime-profile-1",
            runtimeProfileRevision: 1,
            modelProfileId: "model-profile-1",
            modelProfileRevision: 1,
            workspaceBindingId: "workspace-binding-1",
            permissionPolicyId: "policy:default:ask",
            permissionPolicyHash: "a".repeat(64),
            providerId: "codex",
            requestedModel: "gpt-5.6-terra",
            resolvedModel: "gpt-5.6-terra",
            requestedReasoning: "medium",
            resolvedReasoning: "medium",
            promptHash:
              "1bb7478e86731b6cfe0400d298aa2952446b4860d7d103364d704fdb7a6a079e",
            promptByteCount: Buffer.byteLength(
              "route prompt remains outside RPC",
            ),
          },
        },
        createdAt: "2026-07-18T00:00:00.000Z",
        updatedAt: "2026-07-18T00:00:00.000Z",
      })),
      agentSessions: [
        {
          schemaVersion: 1,
          id: "agent-session-1",
          projectId: "project-1",
          agentDefinitionId: "agent-definition-1",
          agentDefinitionRevision: 1,
          runtimeProfileId: "runtime-profile-1",
          runtimeProfileRevision: 1,
          modelProfileId: "model-profile-1",
          modelProfileRevision: 1,
        },
      ],
      agentDefinitions: [
        {
          id: "agent-definition-1",
          revision: 1,
          familyId: "agent-family-1",
          isCurrent: true,
          enabled: true,
          userDisabled: false,
          permissionPolicyId: "policy:default:ask",
        },
      ],
      workspaceBindings: [],
    });
    const intents = new Map<string, Record<string, unknown>>();
    return {
      initialize: async () => undefined,
      wakeRuntimeCancellationRecovery:
        runtimeRouteMocks.wakeRuntimeCancellationRecovery,
      store: {
        snapshot: async () => snapshot(),
        registrySnapshot: async () => snapshot(),
        reserveRuntimeCancellation: async (
          input: {
            session: {
              sessionId: string;
              generation: number;
              version: number;
              agentSessionId?: string;
            };
          },
          assertPolicy: (
            value: ReturnType<typeof snapshot>,
            binding: Record<string, unknown>,
          ) => {
            currentAgentDefinitionId: string;
            currentAgentDefinitionRevision: number;
          },
        ) => {
          const value = snapshot();
          const assistant = value.messages.find(
            (message) =>
              message.runtimeChat.execution.runtimeSessionId ===
                input.session.sessionId &&
              message.runtimeChat.execution.generation ===
                input.session.generation,
          );
          if (!assistant) throw new Error("fixture binding missing");
          const policy = assertPolicy(value, assistant.runtimeChat.execution);
          const intent = intents.get(input.session.sessionId) ?? {
            schemaVersion: 1,
            intentId: `runtime-cancel-intent:${input.session.sessionId}`,
            runtimeSessionId: input.session.sessionId,
            generation: input.session.generation,
            expectedHostSessionVersion: input.session.version,
            agentSessionId: input.session.agentSessionId ?? "",
            assistantMessageId: assistant.id,
            currentAgentDefinitionId: policy.currentAgentDefinitionId,
            currentAgentDefinitionRevision:
              policy.currentAgentDefinitionRevision,
            policyProofHash: "f".repeat(64),
            state: "reserved",
            reservedAt: "2026-07-18T00:00:00.000Z",
          };
          intents.set(input.session.sessionId, intent);
          return {
            intent,
            binding: assistant.runtimeChat.execution,
            threadId: assistant.threadId,
            projectId: "project-1",
            responseId: assistant.runtimeChat.responseId,
            replayed: false,
          };
        },
        markRuntimeCancellationDispatched: async (input: {
          runtimeSessionId: string;
        }) => {
          const intent = intents.get(input.runtimeSessionId);
          if (!intent) throw new Error("fixture intent missing");
          Object.assign(intent, {
            state: "dispatched",
            dispatchedAt: "2026-07-18T00:00:01.000Z",
          });
          return { intent, replayed: false };
        },
        finalizeRuntimeCancellation: async (input: {
          runtimeSessionId: string;
        }) => {
          const intent = intents.get(input.runtimeSessionId);
          if (!intent) throw new Error("fixture intent missing");
          Object.assign(intent, {
            state: "applied",
            appliedAt: "2026-07-18T00:00:02.000Z",
          });
          return { intent, replayed: false };
        },
        rollbackRuntimeCancellation: async () => ({
          replayed: false,
          rolledBack: true,
        }),
      },
    };
  })(),
}));

import { AgentHostDatabase } from "@/agent-host/database";
import { sha256 } from "@/agent-host/canonical";
import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import { AgentHostServer } from "@/agent-host/server";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "@/agent-host/runtime/supervisor";
import * as agentHostClientModule from "@/server/agent-host/client";

import { POST as cancelSession } from "./[sessionId]/cancel/route";
import { GET as getOutput } from "./[sessionId]/output/route";
import { GET as getSession } from "./[sessionId]/route";

const TOKEN = "runtime-route-test-token-00000000000000000000000";
const previousEnvironment = {
  url: process.env.ARI_AGENT_HOST_URL,
  token: process.env.ARI_AGENT_HOST_TOKEN,
};
const resources: Array<{
  server?: AgentHostServer;
  database?: AgentHostDatabase;
  directory?: string;
}> = [];

afterEach(async () => {
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    if (resource.server) await resource.server.close();
    resource.database?.close();
    if (resource.directory) {
      await rm(resource.directory, { recursive: true, force: true });
    }
  }
  restoreEnvironment("ARI_AGENT_HOST_URL", previousEnvironment.url);
  restoreEnvironment("ARI_AGENT_HOST_TOKEN", previousEnvironment.token);
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("runtime session Web routes", () => {
  it("reads status/output and cancels through same-origin routes without Host fences", async () => {
    const fake = new FakeSupervisor();
    const { server } = await runningServer(fake);
    process.env.ARI_AGENT_HOST_URL = server.url;
    process.env.ARI_AGENT_HOST_TOKEN = TOKEN;
    const client = new agentHostClientModule.AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
    });
    const sessionId = "runtime-route-1";
    await client.startRuntimeSession(startParams(sessionId), "route-start-0001");

    const headers = {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
    };
    const statusResponse = await getSession(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}`,
        { headers },
      ),
      { params: Promise.resolve({ sessionId }) },
    );
    expect(statusResponse.status).toBe(200);
    const statusText = await statusResponse.text();
    expect(statusText).not.toContain("ownerId");
    expect(statusText).not.toContain("schedulerEpoch");
    expect(JSON.parse(statusText)).toMatchObject({
      session: { sessionId, state: "running", generation: 1 },
    });

    const outputResponse = await getOutput(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}/output?generation=1&afterSequence=0&limit=20`,
        { headers },
      ),
      { params: Promise.resolve({ sessionId }) },
    );
    expect(outputResponse.status).toBe(200);
    const outputText = await outputResponse.text();
    expect(outputText).not.toContain("HOST_INTERNAL_STDERR_CANARY");
    const outputJson = JSON.parse(outputText);
    expect(outputJson).toMatchObject({
      sessionId,
      generation: 1,
      hasMore: false,
      suppressedFrameCount: 1,
    });
    expect(outputJson).not.toHaveProperty("cursor");
    expect(outputJson.scannedThroughSequence).toBeGreaterThan(0);
    expect(
      outputJson.frames.every(
        (frame: { kind?: unknown; payload?: unknown }) =>
          ["status", "message", "usage", "terminal"].includes(
            String(frame.kind),
          ) &&
          frame.payload !== null &&
          typeof frame.payload === "object",
      ),
    ).toBe(true);

    const cancelResponse = await cancelSession(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}/cancel`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ generation: 1 }),
        },
      ),
      { params: Promise.resolve({ sessionId }) },
    );
    expect(cancelResponse.status).toBe(200);
    expect(await cancelResponse.json()).toMatchObject({
      cancellationRequested: true,
      session: { sessionId, state: "cancelling" },
    });
    expect(fake.cancelCount).toBe(1);
    expect(
      runtimeRouteMocks.wakeRuntimeCancellationRecovery,
    ).toHaveBeenCalledTimes(1);
  });

  it("rejects cross-origin cancellation before contacting Agent Host", async () => {
    const sessionId = "runtime-cross-origin-1";
    const response = await cancelSession(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}/cancel`,
        {
          method: "POST",
          headers: {
            host: "127.0.0.1:3100",
            origin: "https://attacker.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ generation: 1 }),
        },
      ),
      { params: Promise.resolve({ sessionId }) },
    );
    expect(response.status).toBe(409);
  });

  it("does not expose or advance past a terminal-only frame while the authoritative Host session is still running", async () => {
    const sessionId = "runtime-terminal-uncommitted-1";
    const timestamp = "2026-07-18T00:00:00.000Z";
    const session = {
      sessionId,
      runtimeKind: "codex-cli",
      resultConsumer: "ari-runtime-chat-v1",
      projectId: "project-1",
      threadId: "thread-1",
      attemptId: `response-${sessionId}`,
      agentSessionId: "agent-session-1",
      runtimeProfileId: "runtime-profile-1",
      runtimeProfileRevision: 1,
      modelProfileId: "model-profile-1",
      modelProfileRevision: 1,
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "medium",
      resolvedReasoning: "medium",
      workspaceBindingId: "workspace-binding-1",
      permissionPolicyId: "policy:default:ask",
      permissionPolicyHash: "a".repeat(64),
      effectiveSandbox: "read-only",
      promptHash:
        "1bb7478e86731b6cfe0400d298aa2952446b4860d7d103364d704fdb7a6a079e",
      promptByteCount: Buffer.byteLength(
        "route prompt remains outside RPC",
      ),
      generation: 1,
      state: "running",
      version: 2,
      processId: 6102,
      lastOutputSequence: 3,
      outputCheckpoint: {
        sequence: 3,
        hash: "b".repeat(64),
      },
      createdAt: timestamp,
      updatedAt: timestamp,
      startedAt: timestamp,
    } satisfies RuntimeSessionRecordDto;
    const terminalPayload = JSON.stringify({
      state: "completed",
      exitCode: 0,
    });
    const getRuntimeSession = vi.fn(async () => ({ session }));
    const readRuntimeOutput = vi.fn(async () => ({
      sessionId,
      generation: 1,
      frames: [
        {
          sessionId,
          generation: 1,
          sequence: 4,
          kind: "terminal" as const,
          byteLength: Buffer.byteLength(terminalPayload),
          sha256: sha256(terminalPayload),
          payload: terminalPayload,
        },
      ],
      cursor: {
        sessionId,
        generation: 1,
        sequence: 4,
      },
      nextSequence: 5,
      hasMore: false,
      tornTail: false,
    }));
    vi.spyOn(
      agentHostClientModule,
      "requireAgentHostClient",
    ).mockReturnValue({
      getRuntimeSession,
      readRuntimeOutput,
    } as unknown as agentHostClientModule.AgentHostClient);

    const response = await getOutput(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}/output?generation=1&afterSequence=3&limit=20`,
        {
          headers: {
            host: "127.0.0.1:3100",
            origin: "http://127.0.0.1:3100",
            "sec-fetch-site": "same-origin",
          },
        },
      ),
      { params: Promise.resolve({ sessionId }) },
    );

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toEqual({
      error: "Runtime output terminal state is not authoritative yet.",
    });
    expect(body).not.toHaveProperty("cursor");
    expect(body).not.toHaveProperty("scannedThroughSequence");
    expect(body).not.toHaveProperty("nextSequence");
    expect(readRuntimeOutput).toHaveBeenCalledWith({
      sessionId,
      generation: 1,
      afterSequence: 3,
      limit: 20,
    });
    expect(getRuntimeSession).toHaveBeenCalledTimes(2);
  });

  it("fails closed when a runtime session is not bound to a current Agent policy", async () => {
    const fake = new FakeSupervisor();
    const { server } = await runningServer(fake);
    process.env.ARI_AGENT_HOST_URL = server.url;
    process.env.ARI_AGENT_HOST_TOKEN = TOKEN;
    const client = new agentHostClientModule.AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
    });
    const sessionId = "runtime-policy-missing-1";
    const params = {
      ...startParams(sessionId),
      resultConsumer: "none" as const,
    };
    delete (params as { agentSessionId?: string }).agentSessionId;
    await client.startRuntimeSession(params, "route-policy-start-0001");

    const response = await cancelSession(
      new Request(
        `http://127.0.0.1:3100/api/runtime-sessions/${sessionId}/cancel`,
        {
          method: "POST",
          headers: {
            host: "127.0.0.1:3100",
            origin: "http://127.0.0.1:3100",
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ generation: 1 }),
        },
      ),
      { params: Promise.resolve({ sessionId }) },
    );
    expect(response.status).toBe(409);
    expect(fake.cancelCount).toBe(0);
    expect(
      runtimeRouteMocks.wakeRuntimeCancellationRecovery,
    ).toHaveBeenCalledTimes(1);
  });
});

class FakeSupervisor implements RuntimeProcessSupervisor {
  cancelCount = 0;
  private completionResolve?: (exit: RuntimeProcessExit) => void;

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    const canonicalWorkspace = path.join(
      os.tmpdir(),
      "ari-route-runtime-workspace",
    );
    sink.registerSensitiveInput({
      promptBytes: Buffer.from(
        "route prompt remains outside RPC",
        "utf8",
      ),
      workspace: {
        sessionId: launch.sessionId,
        generation: launch.generation,
        canonicalWorkspace,
        canonicalWorkspaceHash: sha256(canonicalWorkspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          canonicalWorkspace,
          "utf8",
        ),
      },
    });
    await sink.stdout(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "Route test output.",
        },
      })}\n`,
    );
    await sink.stderr("HOST_INTERNAL_STDERR_CANARY");
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.completionResolve = resolve;
    });
    return {
      processId: 6101,
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        this.completionResolve?.({ exitCode: 130 });
      },
    };
  }
}

async function runningServer(supervisor: RuntimeProcessSupervisor) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-route-runtime-"));
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-route-runtime",
    port: 0,
    leaseTtlMs: 60_000,
    runtimeDirectory: path.join(directory, "runtime"),
    runtimeSupervisor: supervisor,
  });
  resources.push({ server, database, directory });
  await server.start();
  return { server };
}

function startParams(sessionId: string) {
  const prompt = "route prompt remains outside RPC";
  return {
    sessionId,
    runtimeKind: "codex-cli" as const,
    resultConsumer: "ari-runtime-chat-v1" as const,
    projectId: "project-1",
    threadId: "thread-1",
    attemptId: `response-${sessionId}`,
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 1,
    agentSessionId: "agent-session-1",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium" as const,
    resolvedReasoning: "medium" as const,
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: "a".repeat(64),
    effectiveSandbox: "read-only" as const,
    promptHash:
      "1bb7478e86731b6cfe0400d298aa2952446b4860d7d103364d704fdb7a6a079e",
    promptByteCount: Buffer.byteLength(prompt),
  };
}

function restoreEnvironment(
  key: "ARI_AGENT_HOST_URL" | "ARI_AGENT_HOST_TOKEN",
  value: string | undefined,
) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

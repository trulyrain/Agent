import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient, AgentHostClientError } from "@/server/agent-host/client";

import { sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import {
  type RuntimeSessionGetResult,
  type RuntimeSessionStartParams,
} from "./protocol";
import { AgentHostServer } from "./server";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./runtime/supervisor";

const TOKEN = "runtime-server-test-token-0000000000000000000000";
const TEST_CLIENT_TIMEOUT_MS = 30_000;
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
});

describe("AgentHostServer runtime RPC", () => {
  it("keeps one process across ten starts and Gateway recreation with bounded output", async () => {
    const fake = new FakeSupervisor();
    const { server } = await runningServer(fake);
    const firstGateway = new AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
      timeoutMs: TEST_CLIENT_TIMEOUT_MS,
    });
    const params = startParams();
    const starts = await Promise.all(
      Array.from({ length: 10 }, () =>
        firstGateway.startRuntimeSession(
          params,
          "runtime-http-start-0001",
        ),
      ),
    );
    expect(fake.startCount).toBe(1);
    expect(starts.filter((item) => !item.replayed)).toHaveLength(1);
    expect(JSON.stringify(starts)).not.toContain("ownerId");
    expect(JSON.stringify(starts)).not.toContain("schedulerEpoch");

    const restartedGateway = new AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
      timeoutMs: TEST_CLIENT_TIMEOUT_MS,
    });
    const attached = await restartedGateway.getRuntimeSession({
      sessionId: params.sessionId,
    });
    expect(attached.session).toMatchObject({
      sessionId: params.sessionId,
      state: "running",
      generation: 1,
      processId: 5101,
      resolvedModel: params.resolvedModel,
      resolvedReasoning: params.resolvedReasoning,
    });
    const output = await restartedGateway.readRuntimeOutput({
      sessionId: params.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 2,
    });
    expect(output.frames).toHaveLength(2);
    expect(output.hasMore).toBe(true);

    fake.complete({ exitCode: 0 });
    const completed = await waitForState(
      restartedGateway,
      params.sessionId,
      "completed",
    );
    expect(completed.session).toMatchObject({
      state: "completed",
      sanitizedFinalResponse: {
        text: "Host RPC fake response.",
        finishReason: "stop",
      },
      sanitizedReportedUsage: {
        source: "cli_reported",
        inputTokens: 20,
        outputTokens: 5,
        totalTokens: 25,
      },
    });
  });

  it("rejects prompt and process-policy smuggling before creating a session", async () => {
    const fake = new FakeSupervisor();
    const { server, database } = await runningServer(fake);
    const client = new AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
      timeoutMs: TEST_CLIENT_TIMEOUT_MS,
    });
    const params = {
      ...startParams({ sessionId: "runtime-smuggle-1" }),
      prompt: "must not cross Agent Host RPC",
      argv: ["exec", "--dangerously-bypass-approvals-and-sandbox"],
      cwd: "C:\\outside",
    };
    await expect(
      client.rpc(
        "runtime.session.start",
        params,
        "runtime-http-smuggle-0001",
      ),
    ).rejects.toBeInstanceOf(AgentHostClientError);
    expect(fake.startCount).toBe(0);
    expect(database.getRuntimeSession("runtime-smuggle-1")).toBeUndefined();
    expect(database.getJob("runtime:runtime-smuggle-1")).toBeUndefined();
  });

  it("rejects a malformed or version-mismatched Host response envelope", async () => {
    const client = new AgentHostClient({
      baseUrl: "http://127.0.0.1:3210",
      token: TOKEN,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            requestId: "wrong-request",
            ok: true,
            result: {},
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    });
    await expect(client.rpc("host.status")).rejects.toMatchObject({
      code: "protocol_error",
    });
  });

  it("drains owned handles before releasing and reacquiring the scheduler epoch", async () => {
    const fake = new FakeSupervisor();
    const { server } = await runningServer(fake);
    const client = new AgentHostClient({
      baseUrl: server.url,
      token: TOKEN,
      timeoutMs: TEST_CLIENT_TIMEOUT_MS,
    });
    const params = startParams({ sessionId: "runtime-lease-loss-1" });
    await client.startRuntimeSession(params, "runtime-lease-start-0001");

    await expect(
      client.rpc("lease.release", { leaseName: "scheduler", epoch: 1 }),
    ).resolves.toEqual({ released: true });
    expect(fake.cancelCount).toBe(1);
    await expect(client.rpc("host.status")).resolves.toMatchObject({
      status: "degraded",
      database: "degraded",
      lease: { held: false },
    });

    const acquired = await client.rpc("lease.acquire", {
      leaseName: "scheduler",
      ttlMs: 60_000,
    });
    expect(acquired).toMatchObject({ acquired: true, epoch: 2 });
    await expect(client.rpc("host.status")).resolves.toMatchObject({
      status: "ok",
      database: "ready",
      lease: { held: true, epoch: 2 },
    });
    await expect(
      client.getRuntimeSession({ sessionId: params.sessionId }),
    ).resolves.toMatchObject({
      session: {
        state: "failed",
        generation: 1,
        failureCode: "runtime_cancelled",
      },
    });
    expect(fake.startCount).toBe(1);

    const resumed = startParams({
      sessionId: "runtime-lease-reacquired-2",
    });
    await expect(
      client.startRuntimeSession(
        resumed,
        "runtime-lease-reacquired-start-0001",
      ),
    ).resolves.toMatchObject({
      session: { state: "running", generation: 1 },
    });
    expect(fake.startCount).toBe(2);
  });
});

class FakeSupervisor implements RuntimeProcessSupervisor {
  startCount = 0;
  cancelCount = 0;
  private completionResolve?: (exit: RuntimeProcessExit) => void;

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    this.startCount += 1;
    const canonicalWorkspace = path.join(
      os.tmpdir(),
      "ari-server-runtime-workspace",
    );
    sink.registerSensitiveInput({
      promptBytes: Buffer.from("prompt remains outside RPC", "utf8"),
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
        type: "thread.started",
        thread_id: "server-runtime-thread",
      })}\n`,
    );
    await sink.stdout(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          id: "server-message-1",
          type: "agent_message",
          text: "Host RPC fake response.",
        },
      })}\n`,
    );
    await sink.stdout(
      `${JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 20,
          output_tokens: 5,
          total_tokens: 25,
        },
      })}\n`,
    );
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.completionResolve = resolve;
    });
    return {
      processId: 5100 + this.startCount,
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        this.completionResolve?.({
          exitCode: 130,
          failureCode: "runtime_cancelled",
        });
      },
    };
  }

  complete(exit: RuntimeProcessExit): void {
    this.completionResolve?.(exit);
  }
}

async function runningServer(supervisor: RuntimeProcessSupervisor) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-runtime-rpc-"));
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-runtime-rpc",
    port: 0,
    leaseTtlMs: 60_000,
    runtimeDirectory: path.join(directory, "runtime"),
    runtimeSupervisor: supervisor,
  });
  resources.push({ server, database, directory });
  await server.start();
  return { server, database };
}

function startParams(
  overrides: Partial<RuntimeSessionStartParams> = {},
): RuntimeSessionStartParams {
  return {
    sessionId: "runtime-http-1",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    agentSessionId: "agent-session-1",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 4,
    requestedModel: "gpt-5.6-sol",
    resolvedModel: "gpt-5.6-sol",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("permission-policy"),
    effectiveSandbox: "read-only",
    promptHash: sha256("prompt remains outside RPC"),
    promptByteCount: Buffer.byteLength("prompt remains outside RPC"),
    ...overrides,
  };
}

async function waitForState(
  client: AgentHostClient,
  sessionId: string,
  state: "completed",
): Promise<RuntimeSessionGetResult> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await client.getRuntimeSession({ sessionId });
    if (result.session.state === state) return result;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Runtime session did not reach '${state}'.`);
}

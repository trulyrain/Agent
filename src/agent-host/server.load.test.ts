import http, { type IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "@/server/agent-host/client";

import { sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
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

const TOKEN = "runtime-load-test-token-000000000000000000000000";
const CLIENT_TIMEOUT_MS = 30_000;
const ISOLATION_DEADLINE_MS = 5_000;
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

describe("AgentHostServer load isolation", () => {
  it("does not let a slow session start block another session or Host status", async () => {
    const slowSessionId = "runtime-parallel-slow-1";
    const supervisor = new LoadSupervisor({ blockedSessionId: slowSessionId });
    const { server } = await runningServer(supervisor);
    const client = gateway(server);

    const slowStart = client.startRuntimeSession(
      startParams("slow-1", { sessionId: slowSessionId }),
      "runtime-parallel-slow-start-0001",
    );
    await withDeadline(supervisor.blockedStartEntered.promise);

    const [status, independent] = await withDeadline(
      Promise.all([
        client.rpc("host.status"),
        client.startRuntimeSession(
          startParams("independent-2"),
          "runtime-parallel-independent-start-0001",
        ),
      ]),
    );
    expect(status).toMatchObject({ status: "ok", database: "ready" });
    expect(independent.session).toMatchObject({
      sessionId: "runtime-independent-2",
      state: "running",
      generation: 1,
    });

    supervisor.releaseBlockedStart();
    await expect(withDeadline(slowStart)).resolves.toMatchObject({
      session: { sessionId: slowSessionId, state: "running", generation: 1 },
    });
    expect(supervisor.startCount).toBe(2);
  });

  it("keeps other sessions responsive while a browser leaves a bounded output page unread", async () => {
    const burstSessionId = "runtime-slow-reader-burst-1";
    const supervisor = new LoadSupervisor({
      burstSessionId,
      burstFrameCount: 80,
    });
    const { server } = await runningServer(supervisor);
    const client = gateway(server);
    await client.startRuntimeSession(
      startParams("slow-reader-burst-1", { sessionId: burstSessionId }),
      "runtime-slow-reader-burst-start-0001",
    );

    const unreadResponse = await withDeadline(
      openPausedOutputResponse(server.url, burstSessionId),
    );
    try {
      expect(unreadResponse.statusCode).toBe(200);
      expect(Number(unreadResponse.headers["content-length"] ?? 0)).toBeGreaterThan(
        16 * 1024,
      );

      const [status, independent] = await withDeadline(
        Promise.all([
          client.rpc("host.status"),
          client.startRuntimeSession(
            startParams("after-slow-reader-2"),
            "runtime-after-slow-reader-start-0001",
          ),
        ]),
      );
      expect(status).toMatchObject({ status: "ok", database: "ready" });
      expect(independent.session).toMatchObject({
        sessionId: "runtime-after-slow-reader-2",
        state: "running",
      });
    } finally {
      unreadResponse.destroy();
    }
  });
});

class LoadSupervisor implements RuntimeProcessSupervisor {
  startCount = 0;
  readonly blockedStartEntered = deferred<void>();
  private readonly blockedStartRelease = deferred<void>();
  private readonly completions = new Map<
    string,
    (exit: RuntimeProcessExit) => void
  >();
  private readonly blockedSessionId?: string;
  private readonly burstSessionId?: string;
  private readonly burstFrameCount: number;

  constructor(options: {
    blockedSessionId?: string;
    burstSessionId?: string;
    burstFrameCount?: number;
  }) {
    this.blockedSessionId = options.blockedSessionId;
    this.burstSessionId = options.burstSessionId;
    this.burstFrameCount = options.burstFrameCount ?? 0;
  }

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
      "ari-server-load-workspace",
      launch.sessionId,
    );
    sink.registerSensitiveInput({
      promptBytes: Buffer.from("load-test prompt stays outside RPC", "utf8"),
      workspace: {
        sessionId: launch.sessionId,
        generation: launch.generation,
        canonicalWorkspace,
        canonicalWorkspaceHash: sha256(canonicalWorkspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(canonicalWorkspace, "utf8"),
      },
    });

    if (launch.sessionId === this.blockedSessionId) {
      this.blockedStartEntered.resolve();
      await this.blockedStartRelease.promise;
    }

    const frameCount =
      launch.sessionId === this.burstSessionId ? this.burstFrameCount : 1;
    for (let index = 0; index < frameCount; index += 1) {
      await sink.stdout(
        `${JSON.stringify({
          type: "thread.started",
          thread_id: `load-thread-${index}-${"x".repeat(150)}`,
        })}\n`,
      );
    }

    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.completions.set(launch.sessionId, resolve);
    }).finally(() => {
      this.completions.delete(launch.sessionId);
    });
    return {
      processId: 6100 + this.startCount,
      completion,
      cancel: async () => {
        this.completions.get(launch.sessionId)?.({
          exitCode: 130,
          failureCode: "runtime_cancelled",
        });
      },
    };
  }

  releaseBlockedStart(): void {
    this.blockedStartRelease.resolve();
  }
}

async function runningServer(supervisor: RuntimeProcessSupervisor) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-runtime-load-"));
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const server = new AgentHostServer({
    database,
    token: TOKEN,
    hostId: "host-runtime-load",
    port: 0,
    leaseTtlMs: 60_000,
    runtimeDirectory: path.join(directory, "runtime"),
    runtimeSupervisor: supervisor,
  });
  resources.push({ server, database, directory });
  await server.start();
  return { server, database };
}

function gateway(server: AgentHostServer): AgentHostClient {
  return new AgentHostClient({
    baseUrl: server.url,
    token: TOKEN,
    timeoutMs: CLIENT_TIMEOUT_MS,
  });
}

function startParams(
  suffix: string,
  overrides: Partial<RuntimeSessionStartParams> = {},
): RuntimeSessionStartParams {
  const prompt = "load-test prompt stays outside RPC";
  return {
    sessionId: `runtime-${suffix}`,
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    projectId: `project-${suffix}`,
    threadId: `thread-${suffix}`,
    runId: `run-${suffix}`,
    taskId: `task-${suffix}`,
    attemptId: `attempt-${suffix}`,
    agentSessionId: `agent-session-${suffix}`,
    runtimeProfileId: "runtime-profile-load",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-load",
    modelProfileRevision: 1,
    requestedModel: "gpt-load-test",
    resolvedModel: "gpt-load-test",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    workspaceBindingId: `workspace-binding-${suffix}`,
    permissionPolicyId: "permission-policy-load",
    permissionPolicyHash: sha256("permission-policy-load"),
    effectiveSandbox: "read-only",
    promptHash: sha256(prompt),
    promptByteCount: Buffer.byteLength(prompt, "utf8"),
    ...overrides,
  };
}

function openPausedOutputResponse(
  baseUrl: string,
  sessionId: string,
): Promise<IncomingMessage> {
  const body = JSON.stringify({
    protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
    requestId: "runtime-slow-reader-output-0001",
    method: "runtime.session.output",
    params: {
      sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 500,
    },
  });
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = http.request(
      new URL("/rpc", baseUrl),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body, "utf8"),
        },
      },
      (response) => {
        response.pause();
        resolve(response);
      },
    );
    request.once("error", reject);
    request.end(body);
  });
}

async function withDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Load isolation deadline exceeded.")),
          ISOLATION_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

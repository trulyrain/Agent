import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import { AgentHostDatabase } from "../database";
import {
  RuntimeSessionRuntime,
  type RuntimeStartRequest,
} from "./session-runtime";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./supervisor";

const resources: Array<{
  runtime?: RuntimeSessionRuntime;
  database?: AgentHostDatabase;
  directory?: string;
}> = [];

afterEach(async () => {
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    await resource.runtime?.shutdown();
    resource.database?.close();
    if (resource.directory) {
      await rm(resource.directory, { recursive: true, force: true });
    }
  }
});

describe("RuntimeSessionRuntime", () => {
  it("replays ten starts as one job/process and persists sequenced output and exact usage", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({ type: "thread.started", thread_id: "codex-thread-1" }),
        event({
          type: "item.completed",
          item: {
            id: "message-1",
            type: "agent_message",
            text: "Fake Codex completed safely.",
          },
        }),
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            total_tokens: 150,
          },
        }),
      ],
    });
    const { runtime, database, directory } = await fixture(fake);
    const request = startRequest();

    const starts = await Promise.all(
      Array.from({ length: 10 }, () =>
        runtime.start(request, "runtime-start-idempotency-0001"),
      ),
    );
    expect(fake.startCount).toBe(1);
    expect(starts.filter((item) => !item.replayed)).toHaveLength(1);
    expect(
      new Set(starts.map((item) => item.session.sessionId)),
    ).toEqual(new Set([request.sessionId]));
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "running",
      recoveryPolicy: "interrupt",
      attemptCount: 1,
    });

    const running = runtime.get(request.sessionId);
    expect(running).toMatchObject({
      state: "running",
      processId: 4101,
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "high",
      resolvedReasoning: "high",
      effectiveSandbox: "read-only",
    });
    const firstPage = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 2,
    });
    expect(firstPage.frames).toHaveLength(2);
    expect(firstPage.hasMore).toBe(true);
    const secondPage = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: firstPage.cursor.sequence,
      limit: 20,
    });
    expect(
      [...firstPage.frames, ...secondPage.frames].map((frame) => frame.kind),
    ).toEqual(
      expect.arrayContaining(["status", "message", "usage"]),
    );

    fake.complete({ exitCode: 0 });
    const completed = await waitForState(runtime, request.sessionId, "completed");
    expect(completed).toMatchObject({
      sanitizedFinalResponse: {
        text: "Fake Codex completed safely.",
        finishReason: "stop",
      },
      sanitizedReportedUsage: {
        source: "cli_reported",
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
      },
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "completed",
      attemptCount: 1,
    });

    const databaseBytes = await readFile(database.filePath);
    expect(databaseBytes.includes(Buffer.from("raw prompt must never persist"))).toBe(
      false,
    );
    const runtimeFiles = await readFile(
      path.join(directory, "runtime", `${sha256(request.sessionId)}.frames`),
      "utf8",
    );
    expect(runtimeFiles).not.toContain("raw prompt must never persist");
  });

  it("cancels only the current owned generation and reaches a terminal cancelled state", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({ type: "thread.started", thread_id: "cancel-thread" }),
        event({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "A partial response must not become a cancelled final answer.",
          },
        }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({ sessionId: "runtime-cancel-1" });
    await runtime.start(request, "runtime-cancel-start-0001");

    await expect(
      runtime.cancel(request.sessionId, 2),
    ).rejects.toThrow(/generation changed/);
    const cancellation = await runtime.cancel(request.sessionId, 1);
    expect(cancellation).toMatchObject({
      cancellationRequested: true,
      session: { state: "cancelling" },
    });
    expect(fake.cancelCount).toBe(1);
    const cancelled = await waitForState(
      runtime,
      request.sessionId,
      "cancelled",
    );
    expect(cancelled).toMatchObject({
      state: "cancelled",
      exitCode: 130,
      sanitizedReportedUsage: { source: "unavailable" },
    });
    expect(cancelled.sanitizedFinalResponse).toBeUndefined();
    await expect(runtime.cancel(request.sessionId, 1)).resolves.toMatchObject({
      cancellationRequested: false,
      session: { state: "cancelled" },
    });
  });

  it("moves to failed atomically when the supervisor rejects cancellation", async () => {
    const fake = new FakeSupervisor({
      cancelError: new Error("simulated cancellation failure"),
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({ sessionId: "runtime-cancel-failed-1" });
    await runtime.start(request, "runtime-cancel-failed-start-0001");

    await expect(runtime.cancel(request.sessionId, 1)).rejects.toMatchObject({
      code: "runtime_cancel_failed",
      status: 503,
    });
    const failed = await waitForState(
      runtime,
      request.sessionId,
      "failed",
    );
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "cancel_failed",
      exitCode: -1,
      sanitizedReportedUsage: { source: "unavailable" },
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "failed",
      recoveryPolicy: "interrupt",
      attemptCount: 1,
    });
  });

  it("does not report a natural exit during cancelling as cancelled", async () => {
    const fake = new FakeSupervisor({
      cancelExit: null,
      stdout: [
        event({
          type: "item.completed",
          item: {
            type: "agent_message",
            text: "The process completed while cancellation was pending.",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({ sessionId: "runtime-cancel-natural-1" });
    await runtime.start(request, "runtime-cancel-natural-start-0001");
    await expect(runtime.cancel(request.sessionId, 1)).resolves.toMatchObject({
      session: { state: "cancelling" },
      cancellationRequested: true,
    });

    fake.complete({ exitCode: 0 });
    const failed = await waitForState(
      runtime,
      request.sessionId,
      "failed",
    );
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "cancel_not_confirmed",
      exitCode: 0,
    });
    expect(failed.sanitizedFinalResponse).toBeUndefined();
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "failed",
    });
  });

  it("prioritizes Codex turn.failed over a confirmed cancellation exit", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "turn.failed",
          error: {
            code: "upstream_failure",
            message: "Codex reported an authoritative failure.",
          },
        }),
      ],
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-authoritative-failure-1",
    });
    await runtime.start(
      request,
      "runtime-authoritative-failure-start-0001",
    );
    await runtime.cancel(request.sessionId, 1);

    const failed = await waitForState(
      runtime,
      request.sessionId,
      "failed",
    );
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "upstream_failure",
      sanitizedFailureDetail:
        "Codex reported an authoritative failure.",
      exitCode: 130,
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "failed",
    });
  });

  it("rejects an unavailable supervisor before creating a ghost session or job", async () => {
    const { runtime, database } = await fixture(undefined);
    const request = startRequest({ sessionId: "runtime-disabled-1" });
    await expect(
      runtime.start(request, "runtime-disabled-start-0001"),
    ).rejects.toMatchObject({ code: "runtime_unavailable", status: 503 });
    expect(database.getRuntimeSession(request.sessionId)).toBeUndefined();
    expect(database.getJob(`runtime:${request.sessionId}`)).toBeUndefined();
  });

  it("reports an authoritative generation mismatch without reading another log", async () => {
    const fake = new FakeSupervisor();
    const { runtime } = await fixture(fake);
    const request = startRequest({ sessionId: "runtime-generation-1" });
    await runtime.start(request, "runtime-generation-start-0001");
    const page = await runtime.output({
      sessionId: request.sessionId,
      generation: 99,
      afterSequence: 0,
      limit: 20,
    });
    expect(page).toMatchObject({
      generation: 1,
      frames: [],
      gap: {
        reason: "generation-mismatch",
        expectedGeneration: 99,
        actualGeneration: 1,
      },
    });
  });
});

class FakeSupervisor implements RuntimeProcessSupervisor {
  startCount = 0;
  cancelCount = 0;
  launches: SafeRuntimeLaunchSpec[] = [];
  private completionResolve?: (exit: RuntimeProcessExit) => void;
  private readonly stdout: string[];
  private readonly stderr: string[];
  private readonly cancelError?: Error;
  private readonly cancelExit: RuntimeProcessExit | null;

  constructor(
    output: {
      stdout?: string[];
      stderr?: string[];
      cancelError?: Error;
      cancelExit?: RuntimeProcessExit | null;
    } = {},
  ) {
    this.stdout = output.stdout ?? [];
    this.stderr = output.stderr ?? [];
    this.cancelError = output.cancelError;
    this.cancelExit =
      output.cancelExit === undefined ? { exitCode: 130 } : output.cancelExit;
  }

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    this.startCount += 1;
    this.launches.push(launch);
    for (const chunk of this.stdout) await sink.stdout(chunk);
    for (const chunk of this.stderr) await sink.stderr(chunk);
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.completionResolve = resolve;
    });
    return {
      processId: 4100 + this.startCount,
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        if (this.cancelError) throw this.cancelError;
        if (this.cancelExit) this.completionResolve?.(this.cancelExit);
      },
    };
  }

  complete(exit: RuntimeProcessExit): void {
    this.completionResolve?.(exit);
  }
}

async function fixture(supervisor?: RuntimeProcessSupervisor) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-runtime-session-"),
  );
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  const lease = database.acquireLease("scheduler", "host-runtime-1", 60_000);
  const runtime = new RuntimeSessionRuntime({
    database,
    hostId: "host-runtime-1",
    schedulerLeaseName: "scheduler",
    runtimeDirectory: path.join(directory, "runtime"),
    supervisor,
    leaseEpoch: () => lease.epoch,
  });
  resources.push({ runtime, database, directory });
  return { runtime, database, directory };
}

function startRequest(
  overrides: Partial<RuntimeStartRequest> = {},
): RuntimeStartRequest {
  const prompt = "raw prompt must never persist";
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 4,
    projectId: "project-1",
    threadId: "thread-1",
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    agentSessionId: "agent-session-1",
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("read-only-policy"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    promptHash: sha256(prompt),
    promptByteCount: Buffer.byteLength(prompt),
    generation: 1,
    ...overrides,
  };
}

function event(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

async function waitForState(
  runtime: RuntimeSessionRuntime,
  sessionId: string,
  state: "completed" | "cancelled" | "failed",
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const session = runtime.get(sessionId);
    if (session.state === state) return session;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Runtime session did not reach '${state}'.`);
}

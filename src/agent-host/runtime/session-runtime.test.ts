import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../canonical";
import {
  AgentHostDatabase,
  type RuntimeSessionStartInput,
  type RuntimeSessionTransitionInput,
} from "../database";
import { AgentHostError } from "../errors";
import { FramedAppendLog } from "./framed-log";
import {
  RuntimeSessionRuntime,
  type RuntimeCancelRequest,
  type RuntimeStartRequest,
} from "./session-runtime";
import type {
  RuntimeCanonicalWorkspaceProof,
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./supervisor";
import { RuntimePreSpawnError } from "./supervisor";

const resources: Array<{
  runtime?: RuntimeSessionRuntime;
  database?: AgentHostDatabase;
  directory?: string;
  skipShutdown?: boolean;
}> = [];
const DEFAULT_TEST_PROMPT = "raw prompt must never persist";
const DEFAULT_TEST_WORKSPACE = path.join(
  os.tmpdir(),
  "ari-runtime-sensitive-workspace",
  "projects",
  "project-1",
);
const SUBSTITUTE_TEST_WORKSPACE = path.join(
  os.tmpdir(),
  "ari-runtime-sensitive-workspace",
  "projects",
  "project-substitution",
);

function durableRuntimeSessionStart(
  overrides: Partial<RuntimeSessionStartInput> = {},
): RuntimeSessionStartInput {
  return {
    sessionId: "runtime-session-recovery",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
    runtimeProfileId: "runtime-profile-recovery",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-recovery",
    modelProfileRevision: 1,
    projectId: "project-recovery",
    threadId: "thread-recovery",
    runId: "run-recovery",
    taskId: "task-recovery",
    attemptId: "attempt-recovery",
    agentSessionId: "agent-session-recovery",
    workspaceBindingId: "workspace-recovery",
    permissionPolicyId: "policy-recovery",
    permissionPolicyHash: sha256("policy-recovery"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: sha256("recovery test prompt"),
    promptByteCount: Buffer.byteLength(
      "recovery test prompt",
      "utf8",
    ),
    schedulerLeaseName: "scheduler",
    ownerId: "host-before-replacement",
    schedulerEpoch: 1,
    generation: 1,
    idempotencyKey: "runtime-recovery-create-0001",
    nowMs: 1_000,
    ...overrides,
  };
}

function durableRuntimeTransition(
  overrides: Partial<RuntimeSessionTransitionInput> &
    Pick<
      RuntimeSessionTransitionInput,
      "expectedState" | "nextState" | "idempotencyKey"
    >,
): RuntimeSessionTransitionInput {
  return {
    sessionId: "runtime-session-recovery",
    schedulerLeaseName: "scheduler",
    ownerId: "host-before-replacement",
    schedulerEpoch: 1,
    generation: 1,
    nowMs: 1_001,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    if (!resource.skipShutdown) {
      await resource.runtime?.shutdown();
    }
    resource.database?.close();
    if (resource.directory) {
      await rm(resource.directory, { recursive: true, force: true });
    }
  }
});

describe("RuntimeSessionRuntime", () => {
  it("interrupts only a controller-free pre-spawn session older than an authenticated Broker replacement", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-runtime-broker-replacement-"),
    );
    const filePath = path.join(directory, "host.db");
    let database = new AgentHostDatabase(filePath);
    const firstLease = database.acquireLease(
      "scheduler",
      "host-before-replacement",
      5_000,
      1_000,
    );
    const created = database.createRuntimeSession(
      durableRuntimeSessionStart({
        sessionId: "runtime-pre-spawn-broker-replacement-1",
        ownerId: "host-before-replacement",
        schedulerEpoch: firstLease.epoch!,
        idempotencyKey:
          "runtime-pre-spawn-broker-replacement-create-0001",
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: created.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-before-replacement",
      epoch: firstLease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    database.transitionRuntimeSession(
      durableRuntimeTransition({
        sessionId: created.session.sessionId,
        ownerId: "host-before-replacement",
        schedulerEpoch: firstLease.epoch!,
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey:
          "runtime-pre-spawn-broker-replacement-starting-0001",
        nowMs: 1_001,
      }),
    );
    database.close();

    database = new AgentHostDatabase(filePath);
    const takeover = database.acquireLease(
      "scheduler",
      "host-after-replacement",
      5_000,
      6_001,
    );
    const supervisor: RuntimeProcessSupervisor = {
      available: () => true,
      recoverStaleControllers: async () => Object.freeze({
        kind: "windows-runtime-broker-replacement-v1",
        brokerStartedAtMs: 5_500,
        observedAtMs: 6_001,
      }),
      start: async () => {
        throw new Error("not used");
      },
    };
    const runtime = new RuntimeSessionRuntime({
      database,
      hostId: "host-after-replacement",
      hostCreationTime: new Date(6_000).toISOString(),
      schedulerLeaseName: "scheduler",
      runtimeDirectory: path.join(directory, "runtime"),
      supervisor,
      leaseEpoch: () => takeover.epoch,
      now: () => 6_001,
    });
    resources.push({ runtime, database, directory });

    await expect(runtime.reconcile(takeover.epoch!)).resolves.toMatchObject([
      {
        sessionId: created.session.sessionId,
        state: "interrupted",
        failureCode: "runtime_tree_termination_confirmed",
      },
    ]);
    expect(database.getJob(created.jobId)).toMatchObject({
      state: "failed",
      recoveryPolicy: "interrupt",
    });
  });

  it("does not use a Broker replacement barrier for a session that crossed the process boundary", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-runtime-broker-replacement-running-"),
    );
    const filePath = path.join(directory, "host.db");
    let database = new AgentHostDatabase(filePath);
    const firstLease = database.acquireLease(
      "scheduler",
      "host-running-before",
      5_000,
      1_000,
    );
    const created = database.createRuntimeSession(
      durableRuntimeSessionStart({
        sessionId: "runtime-running-broker-replacement-1",
        ownerId: "host-running-before",
        schedulerEpoch: firstLease.epoch!,
        idempotencyKey:
          "runtime-running-broker-replacement-create-0001",
        nowMs: 1_000,
      }),
    );
    database.claimJob({
      jobId: created.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-running-before",
      epoch: firstLease.epoch!,
      jobLeaseMs: 2_000,
      nowMs: 1_000,
    });
    database.transitionRuntimeSession(
      durableRuntimeTransition({
        sessionId: created.session.sessionId,
        ownerId: "host-running-before",
        schedulerEpoch: firstLease.epoch!,
        expectedState: "queued",
        nextState: "starting",
        idempotencyKey:
          "runtime-running-broker-replacement-starting-0001",
        nowMs: 1_001,
      }),
    );
    database.transitionRuntimeSession(
      durableRuntimeTransition({
        sessionId: created.session.sessionId,
        ownerId: "host-running-before",
        schedulerEpoch: firstLease.epoch!,
        expectedState: "starting",
        nextState: "running",
        processId: 9_876,
        idempotencyKey:
          "runtime-running-broker-replacement-running-0001",
        nowMs: 1_002,
      }),
    );
    database.close();

    database = new AgentHostDatabase(filePath);
    const takeover = database.acquireLease(
      "scheduler",
      "host-running-after",
      5_000,
      6_001,
    );
    const runtime = new RuntimeSessionRuntime({
      database,
      hostId: "host-running-after",
      hostCreationTime: new Date(6_000).toISOString(),
      schedulerLeaseName: "scheduler",
      runtimeDirectory: path.join(directory, "runtime"),
      supervisor: {
        available: () => true,
        recoverStaleControllers: async () => Object.freeze({
          kind: "windows-runtime-broker-replacement-v1",
          brokerStartedAtMs: 5_500,
          observedAtMs: 6_001,
        }),
        start: async () => {
          throw new Error("not used");
        },
      },
      leaseEpoch: () => takeover.epoch,
      now: () => 6_001,
    });
    resources.push({
      runtime,
      database,
      directory,
      skipShutdown: true,
    });

    await expect(runtime.reconcile(takeover.epoch!)).rejects.toMatchObject({
      code: "runtime_process_recovery_required",
      status: 503,
    });
    expect(database.getRuntimeSession(created.session.sessionId))
      .toMatchObject({ state: "running", processId: 9_876 });
  });

  it("recovers an exact empty pre-spawn terminal envelope without opening an unavailable journal", async () => {
    const fake = new FakeSupervisor();
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-pre-spawn-no-log-1",
    });
    const open = vi
      .spyOn(FramedAppendLog, "open")
      .mockRejectedValueOnce(new Error("synthetic journal open failure"));
    const originalTransition =
      database.transitionRuntimeSession.bind(database);
    let failTerminalTransition = true;
    const transition = vi
      .spyOn(database, "transitionRuntimeSession")
      .mockImplementation((input) => {
        if (
          failTerminalTransition &&
          input.nextState === "failed" &&
          input.terminalCommitHash
        ) {
          failTerminalTransition = false;
          throw new Error("synthetic pre-spawn commit gap");
        }
        return originalTransition(input);
      });

    await expect(
      runtime.start(
        request,
        "runtime-pre-spawn-no-log-start-0001",
      ),
    ).rejects.toThrow("synthetic pre-spawn commit gap");
    expect(fake.startCount).toBe(0);
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toHaveLength(1);

    await expect(
      runtime.reconcile(1),
    ).resolves.toEqual([]);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "failed",
      failureCode: "runtime_output_failed",
      lastOutputSequence: 0,
      outputCheckpoint: { sequence: 0 },
    });
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toEqual([]);
    open.mockRestore();
    transition.mockRestore();
  });

  it("interrupts a proven-empty pre-spawn failure when terminal sealing never began", async () => {
    const fake = new FakeSupervisor();
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-pre-spawn-seal-failure-1",
    });
    const open = vi
      .spyOn(FramedAppendLog, "open")
      .mockRejectedValueOnce(new Error("synthetic journal open failure"));
    const seal = vi
      .spyOn(database, "sealRuntimeTerminalCommit")
      .mockImplementationOnce(() => {
        throw new Error("synthetic terminal seal failure");
      });

    await expect(
      runtime.start(
        request,
        "runtime-pre-spawn-seal-failure-start-0001",
      ),
    ).rejects.toThrow("synthetic terminal seal failure");
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toEqual([]);
    expect(runtime.ownershipRecoveryPending()).toBe(true);

    await expect(runtime.reconcile(1)).resolves.toMatchObject([
      {
        sessionId: request.sessionId,
        state: "interrupted",
        failureCode: "runtime_terminal_commit_unavailable",
      },
    ]);
    expect(runtime.ownershipRecoveryPending()).toBe(false);
    expect(database.getJob(`runtime:${request.sessionId}`))
      .toMatchObject({ state: "failed" });
    open.mockRestore();
    seal.mockRestore();
  });

  it("does not consume an empty-tree receipt while its pre-spawn terminal commit is still preparing", async () => {
    const terminalStarted = deferred<void>();
    const releaseTerminal = deferred<void>();
    const supervisor: RuntimeProcessSupervisor = {
      available: () => true,
      start: async (launch, sink) => {
        sink.registerSensitiveInput({
          promptBytes: Buffer.from(DEFAULT_TEST_PROMPT, "utf8"),
          workspace: {
            sessionId: launch.sessionId,
            generation: launch.generation,
            canonicalWorkspace: DEFAULT_TEST_WORKSPACE,
            canonicalWorkspaceHash: sha256(DEFAULT_TEST_WORKSPACE),
            canonicalWorkspaceByteCount: Buffer.byteLength(
              DEFAULT_TEST_WORKSPACE,
              "utf8",
            ),
          },
        });
        throw new RuntimePreSpawnError(
          "runtime_process_start_failed",
          "Synthetic pre-spawn failure.",
          503,
        );
      },
    };
    const { runtime } = await fixture(supervisor);
    const request = startRequest({
      sessionId: "runtime-pre-spawn-pending-receipt-1",
    });
    const originalAppend = FramedAppendLog.prototype.append;
    const append = vi
      .spyOn(FramedAppendLog.prototype, "append")
      .mockImplementation(async function (
        this: FramedAppendLog,
        kind,
        payload,
      ) {
        if (kind === "terminal") {
          terminalStarted.resolve();
          await releaseTerminal.promise;
        }
        return originalAppend.call(this, kind, payload);
      });

    const start = runtime.start(
      request,
      "runtime-pre-spawn-pending-receipt-start-0001",
    );
    await terminalStarted.promise;
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "starting",
    });

    await expect(runtime.reconcile(1)).resolves.toEqual([]);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "starting",
    });

    releaseTerminal.resolve();
    await expect(start).rejects.toMatchObject({
      code: "runtime_start_failed",
      status: 503,
    });
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "failed",
      failureCode: "runtime_start_failed",
    });
    expect(runtime.ownershipRecoveryPending()).toBe(false);
    append.mockRestore();
  });

  it.each(["before-claim", "after-claim"] as const)(
    "resumes an exact queued replay after a %s failure",
    async (failurePoint) => {
      const fake = new FakeSupervisor();
      const { runtime, database } = await fixture(fake);
      const request = startRequest({
        sessionId: `runtime-queued-replay-${failurePoint}`,
      });
      const originalClaim = database.claimJob.bind(database);
      let rejectClaimOnce = true;
      vi.spyOn(database, "claimJob").mockImplementation((input) => {
        if (!rejectClaimOnce) return originalClaim(input);
        rejectClaimOnce = false;
        if (failurePoint === "after-claim") {
          originalClaim(input);
        }
        throw new Error(`synthetic ${failurePoint} failure`);
      });

      await expect(
        runtime.start(
          request,
          `runtime-queued-replay-${failurePoint}-start-0001`,
        ),
      ).rejects.toThrow(`synthetic ${failurePoint} failure`);
      expect(runtime.get(request.sessionId)).toMatchObject({
        state: "queued",
        schedulerEpoch: 1,
      });

      await expect(
        runtime.start(
          request,
          `runtime-queued-replay-${failurePoint}-start-0001`,
        ),
      ).resolves.toMatchObject({
        replayed: true,
        session: { state: "running" },
      });
      expect(fake.startCount).toBe(1);
    },
  );

  it("replays an exact claimed queued job after its job lease deadline without stranding it", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-runtime-expired-queued-replay-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    let now = 1_000;
    const lease = database.acquireLease(
      "scheduler",
      "host-expired-queued",
      24 * 60 * 60 * 1_000,
      now,
    );
    const fake = new FakeSupervisor();
    const runtime = new RuntimeSessionRuntime({
      database,
      hostId: "host-expired-queued",
      schedulerLeaseName: "scheduler",
      runtimeDirectory: path.join(directory, "runtime"),
      supervisor: fake,
      leaseEpoch: () => lease.epoch,
      now: () => now,
    });
    resources.push({ runtime, database, directory });
    const request = startRequest({
      sessionId: "runtime-expired-queued-replay-1",
    });
    const originalClaim = database.claimJob.bind(database);
    let rejectAfterClaim = true;
    vi.spyOn(database, "claimJob").mockImplementation((input) => {
      const claimed = originalClaim(input);
      if (rejectAfterClaim) {
        rejectAfterClaim = false;
        throw new Error("synthetic crash after claimed queued job");
      }
      return claimed;
    });

    await expect(
      runtime.start(
        request,
        "runtime-expired-queued-replay-start-0001",
      ),
    ).rejects.toThrow("synthetic crash after claimed queued job");
    now = 12 * 60 * 60 * 1_000;
    expect(
      database.renewLease(
        "scheduler",
        "host-expired-queued",
        lease.epoch!,
        24 * 60 * 60 * 1_000,
        now,
      ),
    ).toMatchObject({ acquired: true, epoch: lease.epoch });
    now = 24 * 60 * 60 * 1_000 + 2_000;
    expect(
      database.recoverExpiredJobs({
        schedulerLeaseName: "scheduler",
        ownerId: "host-expired-queued",
        epoch: lease.epoch!,
        nowMs: now,
      }),
    ).toBe(0);
    expect(database.getJob(`runtime:${request.sessionId}`))
      .toMatchObject({ state: "running" });

    await expect(
      runtime.start(
        request,
        "runtime-expired-queued-replay-start-0001",
      ),
    ).resolves.toMatchObject({
      replayed: true,
      session: { state: "running" },
    });
    expect(
      Date.parse(
        database.getJob(`runtime:${request.sessionId}`)!
          .leaseExpiresAt!,
      ),
    ).toBeGreaterThan(now);
    expect(fake.startCount).toBe(1);
  });

  it("never converts a generic post-call rejection into an empty-tree receipt during lease loss", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-runtime-unsafe-rejection-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const lease = database.acquireLease(
      "scheduler",
      "host-unsafe-rejection",
      60_000,
      1_000,
    );
    const entered = deferred<void>();
    const reject = deferred<void>();
    const supervisor: RuntimeProcessSupervisor = {
      available: () => true,
      start: async () => {
        entered.resolve();
        await reject.promise;
        throw new AgentHostError(
          "runtime_process_recovery_required",
          "A generic rejection cannot prove that no child exists.",
          503,
        );
      },
    };
    const runtime = new RuntimeSessionRuntime({
      database,
      hostId: "host-unsafe-rejection",
      schedulerLeaseName: "scheduler",
      runtimeDirectory: path.join(directory, "runtime"),
      supervisor,
      leaseEpoch: () => lease.epoch,
      now: () => 1_000,
    });
    try {
      const request = startRequest({
        sessionId: "runtime-unsafe-rejection-1",
      });
      const start = runtime.start(
        request,
        "runtime-unsafe-rejection-start-0001",
      );
      await entered.promise;
      const quiesce = runtime.quiesceLostLease(lease.epoch!);
      reject.resolve();

      await expect(start).rejects.toMatchObject({
        code: "runtime_process_ownership_unknown",
        status: 503,
      });
      await expect(quiesce).resolves.toMatchObject({
        complete: false,
        remaining: 1,
        receipts: [],
      });
      expect(runtime.ownershipRecoveryPending()).toBe(true);
      expect(runtime.get(request.sessionId)).toMatchObject({
        state: "starting",
      });
    } finally {
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("degrades then interrupts a tree-empty runtime whose terminal log is poisoned", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "poisoned-terminal-message",
            type: "agent_message",
            text: "This terminal cannot be durably sealed.",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-terminal-poison-1",
    });
    await runtime.start(
      request,
      "runtime-terminal-poison-start-0001",
    );
    const originalAppend = FramedAppendLog.prototype.append;
    const append = vi
      .spyOn(FramedAppendLog.prototype, "append")
      .mockImplementation(function (
        this: FramedAppendLog,
        kind,
        payload,
      ) {
        if (kind === "terminal") {
          return Promise.reject(
            new Error("synthetic terminal append failure"),
          );
        }
        return originalAppend.call(this, kind, payload);
      });

    fake.complete({ exitCode: 0 });
    for (
      let attempt = 0;
      attempt < 100 && !runtime.ownershipRecoveryPending();
      attempt += 1
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    expect(runtime.ownershipRecoveryPending()).toBe(true);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "running",
    });

    let recovered: Awaited<ReturnType<typeof runtime.reconcile>> = [];
    for (
      let attempt = 0;
      attempt < 100 && recovered.length === 0;
      attempt += 1
    ) {
      recovered = await runtime.reconcile(1);
      if (recovered.length === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }
    expect(recovered).toMatchObject([
      {
        sessionId: request.sessionId,
        state: "interrupted",
        failureCode: "runtime_terminal_commit_unavailable",
      },
    ]);
    expect(runtime.ownershipRecoveryPending()).toBe(false);
    append.mockRestore();
  });

  it("replays ten starts as one job/process and persists sequenced output and exact usage", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({ type: "thread.started", thread_id: "codex-thread-1" }),
        event({
          type: "item.started",
          item: { id: "search-1", type: "web_search", query: DEFAULT_TEST_PROMPT },
        }),
        event({
          type: "item.completed",
          item: {
            id: "search-1",
            type: "web_search",
            query: DEFAULT_TEST_PROMPT,
            sources: [{ url: "https://cesium.com/blog/releases/?tracking=removed" }],
          },
        }),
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
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 900,
            output_tokens: 99,
            total_tokens: 999,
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
      expect.arrayContaining(["status", "web-search", "usage"]),
    );
    expect(
      [...firstPage.frames, ...secondPage.frames].some(
        (frame) => frame.kind === "message",
      ),
    ).toBe(false);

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
    const completedOutput = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 100,
    });
    expect(
      completedOutput.frames.filter((frame) => frame.kind === "message"),
    ).toHaveLength(1);
    const searchFrames = completedOutput.frames.filter((frame) => frame.kind === "web-search");
    expect(searchFrames).toHaveLength(2);
    expect(JSON.parse(searchFrames[1]!.payload)).toEqual({
      state: "completed",
      itemId: "search-1",
      sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com" }],
    });
    expect(JSON.stringify(searchFrames)).not.toContain(DEFAULT_TEST_PROMPT);

    const databaseFiles = await Promise.all(
      [
        database.filePath,
        `${database.filePath}-wal`,
        `${database.filePath}-shm`,
      ].map(readIfPresent),
    );
    expect(
      databaseFiles.some((bytes) =>
        bytes.includes(Buffer.from("raw prompt must never persist")),
      ),
    ).toBe(false);
    const runtimeFiles = await readFile(
      path.join(directory, "runtime", `${sha256(request.sessionId)}.frames`),
      "utf8",
    );
    expect(runtimeFiles).not.toContain("raw prompt must never persist");
  });

  it("never commits a contradictory zero exit with failure metadata as completed", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "contradictory-exit-message",
            type: "agent_message",
            text: "This response must not be committed as successful.",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-contradictory-zero-exit-1",
    });
    await runtime.start(
      request,
      "runtime-contradictory-zero-exit-start-0001",
    );

    fake.complete({
      exitCode: 0,
      failureCode: "runtime_process_error",
      sanitizedFailureDetail: "Contradictory success metadata.",
    });

    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      state: "failed",
      exitCode: -1,
      failureCode: "runtime_process_error",
    });
  });

  it("terminalizes an invalid supervisor completion payload as a failure", async () => {
    const fake = new FakeSupervisor();
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-invalid-completion-payload-1",
    });
    await runtime.start(
      request,
      "runtime-invalid-completion-payload-start-0001",
    );

    fake.complete(null as unknown as RuntimeProcessExit);

    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      state: "failed",
      exitCode: -1,
      failureCode: "runtime_process_failed",
    });
  });

  it("retains terminal ownership and retries one failed DB commit exactly once", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "message-terminal-retry",
            type: "agent_message",
            text: "Terminal retry completed safely.",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-terminal-retry-1",
    });
    await runtime.start(
      request,
      "runtime-terminal-retry-start-0001",
    );
    const originalTransition =
      database.transitionRuntimeSession.bind(database);
    let remainingTerminalFailures = 1;
    const transitionSpy = vi
      .spyOn(database, "transitionRuntimeSession")
      .mockImplementation((input) => {
        if (
          remainingTerminalFailures > 0 &&
          (input.nextState === "completed" ||
            input.nextState === "failed" ||
            input.nextState === "cancelled")
        ) {
          remainingTerminalFailures -= 1;
          throw new Error("synthetic terminal commit failure");
        }
        return originalTransition(input);
      });

    fake.complete({ exitCode: 0 });
    const completed = await waitForState(
      runtime,
      request.sessionId,
      "completed",
    );

    expect(completed).toMatchObject({
      state: "completed",
      exitCode: 0,
      sanitizedFinalResponse: {
        text: "Terminal retry completed safely.",
      },
    });
    expect(
      transitionSpy.mock.calls.filter(
        ([input]) => input.nextState === "completed",
      ),
    ).toHaveLength(2);
    expect(
      database
        .listOutbox(0, 100)
        .filter(
          (eventRecord) =>
            eventRecord.eventType ===
            "runtime.session.completed",
        ),
    ).toHaveLength(1);
  });

  it("verifies the durable framed log before recovering a sealed terminal result after restart", async () => {
    const recovery = await sealedTerminalRecoveryFixture(
      "runtime-sealed-restart-1",
    );
    const takeover = recovery.database.acquireLease(
      "scheduler",
      "host-runtime-b",
      5_000,
      6_001,
    );
    const runtime = new RuntimeSessionRuntime({
      database: recovery.database,
      hostId: "host-runtime-b",
      schedulerLeaseName: "scheduler",
      runtimeDirectory: recovery.runtimeDirectory,
      leaseEpoch: () => takeover.epoch,
      now: () => 6_001,
    });
    resources.push({
      runtime,
      database: recovery.database,
      directory: recovery.directory,
    });

    await expect(runtime.reconcile(takeover.epoch!)).resolves.toEqual([]);
    expect(runtime.get(recovery.sessionId)).toMatchObject({
      state: "completed",
      version: 4,
      exitCode: 0,
      sanitizedFinalResponse: {
        text: "Recovered after restart.",
      },
    });
    expect(
      recovery.database.listPendingRuntimeTerminalCommits(
        "scheduler",
      ),
    ).toEqual([]);
    expect(
      recovery.database
        .listOutbox()
        .filter(
          (record) =>
            record.eventType === "runtime.session.completed",
        ),
    ).toHaveLength(1);
  });

  it("fails closed on terminal log tampering without interrupting or consuming the envelope", async () => {
    const recovery = await sealedTerminalRecoveryFixture(
      "runtime-sealed-tamper-1",
    );
    await appendFile(
      recovery.logPath,
      "not-a-valid-framed-log-record\n",
      "utf8",
    );
    const takeover = recovery.database.acquireLease(
      "scheduler",
      "host-runtime-b",
      5_000,
      6_001,
    );
    const runtime = new RuntimeSessionRuntime({
      database: recovery.database,
      hostId: "host-runtime-b",
      schedulerLeaseName: "scheduler",
      runtimeDirectory: recovery.runtimeDirectory,
      leaseEpoch: () => takeover.epoch,
      now: () => 6_001,
    });
    resources.push({
      runtime,
      database: recovery.database,
      directory: recovery.directory,
      skipShutdown: true,
    });

    await expect(runtime.reconcile(takeover.epoch!)).rejects.toMatchObject({
      name: "AgentHostIntegrityError",
    });
    expect(runtime.get(recovery.sessionId)).toMatchObject({
      state: "running",
      version: 3,
    });
    expect(
      recovery.database.listPendingRuntimeTerminalCommits(
        "scheduler",
      ),
    ).toHaveLength(1);
    expect(
      recovery.database
        .listOutbox()
        .filter(
          (record) =>
            record.eventType ===
              "runtime.session.completed" ||
            record.eventType ===
              "runtime.session.interrupted",
        ),
    ).toHaveLength(0);
  });

  it("retains a spawned handle when running commit and first cleanup attempt fail", async () => {
    const fake = new FakeSupervisor({
      cancelError: new Error("first cleanup attempt failed"),
      cancelFailures: 1,
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-bootstrap-owned-cleanup-1",
    });
    const originalTransition =
      database.transitionRuntimeSession.bind(database);
    let rejectRunning = true;
    vi.spyOn(database, "transitionRuntimeSession").mockImplementation(
      (input) => {
        if (rejectRunning && input.nextState === "running") {
          rejectRunning = false;
          throw new Error("synthetic running commit failure");
        }
        return originalTransition(input);
      },
    );

    await expect(
      runtime.start(
        request,
        "runtime-bootstrap-owned-cleanup-start-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_start_failed",
      status: 503,
    });
    expect(fake.startCount).toBe(1);
    expect(fake.cancelCount).toBe(1);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "starting",
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "running",
    });

    await expect(
      runtime.cancel(cancelRequest(request, { expectedVersion: 2 })),
    ).resolves.toMatchObject({
      cancellationRequested: true,
      session: { state: "cancelling" },
    });
    expect(fake.cancelCount).toBe(2);
    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      state: "failed",
      failureCode: "runtime_start_failed",
      exitCode: 130,
    });
  });

  it("retains an atomically owned invalid-PID handle until cleanup is confirmed", async () => {
    const fake = new FakeSupervisor({
      processId: 0,
      cancelError: new Error("first invalid-pid cleanup failed"),
      cancelFailures: 1,
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-invalid-pid-owned-1",
    });

    await expect(
      runtime.start(
        request,
        "runtime-invalid-pid-owned-start-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_start_failed",
      status: 503,
    });
    expect(fake.cancelCount).toBe(1);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "starting",
      version: 2,
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "running",
    });

    await expect(
      runtime.cancel(
        cancelRequest(request, { expectedVersion: 2 }),
      ),
    ).resolves.toMatchObject({
      cancellationRequested: true,
      session: { state: "cancelling" },
    });
    expect(fake.cancelCount).toBe(2);
    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      state: "failed",
      failureCode: "runtime_start_failed",
      exitCode: 130,
    });
  });

  it("never publishes running for a supervisor-owned startup failure", async () => {
    const fake = new FakeSupervisor({
      startupFailure: {
        exitCode: -1,
        failureCode: "runtime_stdin_failed",
        sanitizedFailureDetail:
          "The runtime input could not be delivered.",
      },
      cancelError: new Error("first startup cleanup failed"),
      cancelFailures: 1,
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-startup-failure-owned-1",
    });

    await expect(
      runtime.start(
        request,
        "runtime-startup-failure-owned-start-0001",
      ),
    ).rejects.toMatchObject({
      code: "runtime_stdin_failed",
      status: 503,
    });
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "starting",
      version: 2,
    });
    expect(
      database
        .listOutbox(0, 100)
        .some((item) => item.eventType === "runtime.session.running"),
    ).toBe(false);

    await expect(
      runtime.cancel(
        cancelRequest(request, {
          expectedVersion: 2,
          idempotencyKey:
            "runtime-startup-failure-cleanup-cancel-0001",
        }),
      ),
    ).resolves.toMatchObject({
      cancellationRequested: true,
      session: { state: "cancelling" },
    });
    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      failureCode: "runtime_stdin_failed",
    });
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
      runtime.cancel(cancelRequest(request, { generation: 2 })),
    ).rejects.toThrow(/generation changed/);
    const originalCancellation = cancelRequest(request);
    const cancellation = await runtime.cancel(originalCancellation);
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
    await expect(runtime.cancel(originalCancellation)).resolves.toMatchObject({
      cancellationRequested: false,
      session: {
        state: "cancelled",
        version: cancelled.version,
        exitCode: 130,
      },
    });
    await expect(
      runtime.cancel(
        cancelRequest(request, {
          expectedVersion: cancelled.version,
          idempotencyKey: "runtime-cancel-after-terminal-0001",
        }),
      ),
    ).resolves.toMatchObject({
      cancellationRequested: false,
      session: { state: "cancelled" },
    });
  });

  it("keeps ownership and retries cancellation after a transient supervisor failure", async () => {
    const fake = new FakeSupervisor({
      cancelError: new Error("simulated cancellation failure"),
      cancelFailures: 1,
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({ sessionId: "runtime-cancel-failed-1" });
    await runtime.start(request, "runtime-cancel-failed-start-0001");

    await expect(runtime.cancel(cancelRequest(request))).rejects.toMatchObject({
      code: "runtime_cancel_failed",
      status: 503,
    });
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "cancelling",
    });
    expect(runtime.get(request.sessionId)).not.toHaveProperty(
      "exitCode",
    );
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "running",
      recoveryPolicy: "interrupt",
      attemptCount: 1,
    });
    await expect(
      runtime.cancel(cancelRequest(request)),
    ).resolves.toMatchObject({
      cancellationRequested: true,
      session: { state: "cancelling" },
    });
    expect(fake.cancelCount).toBe(2);
    await expect(
      waitForState(runtime, request.sessionId, "cancelled"),
    ).resolves.toMatchObject({
      state: "cancelled",
      exitCode: 130,
    });
  });

  it("fails shutdown without discarding ownership and succeeds after termination retry", async () => {
    const fake = new FakeSupervisor({
      cancelError: new Error("transient shutdown termination failure"),
      cancelFailures: 1,
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-shutdown-retry-1",
    });
    await runtime.start(
      request,
      "runtime-shutdown-retry-start-0001",
    );

    await expect(runtime.shutdown()).rejects.toMatchObject({
      code: "runtime_suspend_failed",
      status: 503,
    });
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "running",
      processId: 4101,
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "running",
    });

    await expect(runtime.shutdown()).resolves.toBeUndefined();
    expect(fake.cancelCount).toBe(2);
    expect(runtime.get(request.sessionId)).toMatchObject({
      state: "failed",
      failureCode: "runtime_cancelled",
      exitCode: 130,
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
    await expect(runtime.cancel(cancelRequest(request))).resolves.toMatchObject({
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
    await runtime.cancel(cancelRequest(request));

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

  it("redacts the registered prompt and canonical workspace from the completed response and output", async () => {
    const prompt = "runtime stdout prompt canary";
    const workspace = path.join(
      os.tmpdir(),
      "ari-runtime-redaction-root",
      "projects",
      "project-redaction-1",
    );
    const fake = new FakeSupervisor({
      prompt,
      workspace,
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "redacted-message-1",
            type: "agent_message",
            text: `Completed ${prompt} from ${workspace}.`,
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime, database, directory } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-sensitive-output-1",
      promptHash: sha256(prompt),
      promptByteCount: Buffer.byteLength(prompt),
    });

    await runtime.start(request, "runtime-sensitive-output-start-0001");
    fake.complete({ exitCode: 0 });

    const completed = await waitForState(
      runtime,
      request.sessionId,
      "completed",
    );
    expect(completed.sanitizedFinalResponse).toEqual({
      text: "Completed [redacted] from [redacted].",
      finishReason: "stop",
    });
    const output = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 100,
    });
    const projection = JSON.stringify(output.frames);
    expect(projection).not.toContain(prompt);
    expect(projection).not.toContain(workspace);
    expect(projection).toContain("[redacted]");
    const wire = await readFile(
      path.join(
        directory,
        "runtime",
        `${sha256(request.sessionId)}.frames`,
      ),
      "utf8",
    );
    const databaseFiles = await Promise.all(
      [
        database.filePath,
        `${database.filePath}-wal`,
        `${database.filePath}-shm`,
      ].map(readIfPresent),
    );
    for (const canary of [prompt, workspace]) {
      expect(wire).not.toContain(canary);
      expect(wire).not.toContain(
        Buffer.from(canary, "utf8").toString("base64"),
      );
      expect(
        databaseFiles.some((bytes) =>
          bytes.includes(Buffer.from(canary, "utf8")),
        ),
      ).toBe(false);
    }
  });

  it("redacts registered values from Codex failure status and suppresses raw stderr credentials", async () => {
    const prompt = "runtime failure prompt canary";
    const workspace = path.join(
      os.tmpdir(),
      "ari-runtime-failure-root",
      "projects",
      "project-failure-1",
    );
    const stderrCredential = "Bearer stderrStaticCredential1234";
    const stderrChunks = [
      `diagnostic ${stderrCredential.slice(0, 14)}`,
      stderrCredential.slice(14),
    ];
    const fake = new FakeSupervisor({
      prompt,
      workspace,
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "failure-candidate-1",
            type: "agent_message",
            text: "This candidate must not survive turn.failed.",
          },
        }),
        event({
          type: "turn.failed",
          error: {
            code: "upstream_failure",
            message: `Failure for ${prompt} in ${workspace}.`,
          },
        }),
      ],
      stderr: stderrChunks,
    });
    const { runtime, directory } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-sensitive-failure-1",
      promptHash: sha256(prompt),
      promptByteCount: Buffer.byteLength(prompt),
    });

    await runtime.start(request, "runtime-sensitive-failure-start-0001");
    fake.complete({ exitCode: 1 });

    const failed = await waitForState(runtime, request.sessionId, "failed");
    expect(failed).toMatchObject({
      failureCode: "upstream_failure",
      sanitizedFailureDetail: "Failure for [redacted] in [redacted].",
    });
    expect(failed.sanitizedFinalResponse).toBeUndefined();
    const output = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 100,
    });
    const projection = JSON.stringify(output.frames);
    expect(projection).not.toContain(prompt);
    expect(projection).not.toContain(workspace);
    expect(projection).not.toContain("stderrStaticCredential1234");
    expect(
      output.frames.some((frame) => frame.kind === "message"),
    ).toBe(false);
    expect(
      output.frames.some(
        (frame) =>
          frame.kind === "stderr" &&
          frame.payload.includes("runtime_stderr_suppressed"),
      ),
    ).toBe(true);
    const wire = await readFile(
      path.join(
        directory,
        "runtime",
        `${sha256(request.sessionId)}.frames`,
      ),
      "utf8",
    );
    expect(wire).not.toContain(stderrCredential);
    expect(wire).not.toContain(
      Buffer.from(stderrCredential, "utf8").toString("base64"),
    );
    for (const chunk of stderrChunks) {
      expect(wire).not.toContain(chunk);
      expect(wire).not.toContain(
        Buffer.from(chunk, "utf8").toString("base64"),
      );
    }
  });

  it("redacts an exact short prompt instead of skipping the confidentiality boundary", async () => {
    const prompt = "hi";
    const fake = new FakeSupervisor({
      prompt,
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "short-prompt-message-1",
            type: "agent_message",
            text: `echo=${prompt}`,
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-short-prompt-1",
      promptHash: sha256(prompt),
      promptByteCount: Buffer.byteLength(prompt),
    });

    await runtime.start(request, "runtime-short-prompt-start-0001");
    fake.complete({ exitCode: 0 });

    const completed = await waitForState(
      runtime,
      request.sessionId,
      "completed",
    );
    expect(completed.sanitizedFinalResponse).toEqual({
      text: "echo=[redacted]",
      finishReason: "stop",
    });
  });

  it("does not promote an agent message without turn.completed to the final response", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "unconfirmed-message-1",
            type: "agent_message",
            text: "This message was not confirmed by turn.completed.",
          },
        }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-unconfirmed-message-1",
    });

    await runtime.start(request, "runtime-unconfirmed-message-start-0001");
    fake.complete({ exitCode: 0 });

    const failed = await waitForState(runtime, request.sessionId, "failed");
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "empty_response",
    });
    expect(failed.sanitizedFinalResponse).toBeUndefined();
  });

  it("fails a completed turn whose final agent message is blank", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "blank-message-1",
            type: "agent_message",
            text: " \r\n\t ",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-blank-message-1",
    });

    await runtime.start(
      request,
      "runtime-blank-message-start-0001",
    );
    fake.complete({ exitCode: 0 });

    const failed = await waitForState(
      runtime,
      request.sessionId,
      "failed",
    );
    expect(failed).toMatchObject({
      failureCode: "empty_response",
    });
    expect(failed.sanitizedFinalResponse).toBeUndefined();
  });

  it("revokes a completed candidate when trailing structured output is malformed", async () => {
    const fake = new FakeSupervisor({
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "malformed-trailing-message-1",
            type: "agent_message",
            text: "This candidate must be revoked.",
          },
        }),
        event({ type: "turn.completed" }),
        '{"type":"item.completed"',
      ],
    });
    const { runtime } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-malformed-trailing-output-1",
    });

    await runtime.start(
      request,
      "runtime-malformed-trailing-output-start-0001",
    );
    fake.complete({ exitCode: 0 });

    const failed = await waitForState(runtime, request.sessionId, "failed");
    expect(failed).toMatchObject({
      state: "failed",
      failureCode: "runtime_output_invalid",
      sanitizedFailureDetail:
        "The runtime output failed structured validation.",
    });
    expect(failed.sanitizedFinalResponse).toBeUndefined();
    const output = await runtime.output({
      sessionId: request.sessionId,
      generation: 1,
      afterSequence: 0,
      limit: 100,
    });
    expect(
      output.frames.some((frame) => frame.kind === "message"),
    ).toBe(false);
  });

  it("fails closed when a supervisor emits output without registering sensitive input", async () => {
    const fake = new FakeSupervisor({
      registerSensitiveInput: false,
      stdout: [
        event({
          type: "item.completed",
          item: {
            id: "unregistered-message-1",
            type: "agent_message",
            text: "Output must not be accepted before redaction is configured.",
          },
        }),
        event({ type: "turn.completed" }),
      ],
    });
    const { runtime, database } = await fixture(fake);
    const request = startRequest({
      sessionId: "runtime-unregistered-output-1",
    });

    await expect(
      runtime.start(request, "runtime-unregistered-output-start-0001"),
    ).rejects.toMatchObject({
      code: "runtime_start_failed",
      status: 503,
    });
    await expect(
      waitForState(runtime, request.sessionId, "failed"),
    ).resolves.toMatchObject({
      state: "failed",
      failureCode: "runtime_start_failed",
    });
    expect(database.getJob(`runtime:${request.sessionId}`)).toMatchObject({
      state: "failed",
    });
  });

  it.each([
    [
      "session",
      { sessionId: "runtime-proof-wrong-session" },
    ],
    ["generation", { generation: 2 }],
    [
      "hash",
      { canonicalWorkspaceHash: "a".repeat(64) },
    ],
    ["byte-count", { canonicalWorkspaceByteCount: 1 }],
    [
      "coherent-path-substitution",
      {
        canonicalWorkspace: SUBSTITUTE_TEST_WORKSPACE,
        canonicalWorkspaceHash: sha256(
          SUBSTITUTE_TEST_WORKSPACE,
        ),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          SUBSTITUTE_TEST_WORKSPACE,
          "utf8",
        ),
      },
    ],
  ] satisfies Array<
    [
      string,
      Partial<RuntimeCanonicalWorkspaceProof>,
    ]
  >)(
    "rejects a mismatched canonical workspace %s proof before output",
    async (label, workspaceProofOverride) => {
      const fake = new FakeSupervisor({ workspaceProofOverride });
      const { runtime, database } = await fixture(fake);
      const request = startRequest({
        sessionId: `runtime-workspace-proof-${label}`,
      });

      await expect(
        runtime.start(
          request,
          `runtime-workspace-proof-${label}-start-0001`,
          {
            sessionId: request.sessionId,
            generation: 1,
            canonicalWorkspaceHash: sha256(
              DEFAULT_TEST_WORKSPACE,
            ),
            canonicalWorkspaceByteCount: Buffer.byteLength(
              DEFAULT_TEST_WORKSPACE,
              "utf8",
            ),
          },
        ),
      ).rejects.toMatchObject({
        code: "runtime_start_failed",
        status: 503,
      });
      await expect(
        waitForState(runtime, request.sessionId, "failed"),
      ).resolves.toMatchObject({
        state: "failed",
        failureCode: "runtime_start_failed",
      });
      expect(
        database.getJob(`runtime:${request.sessionId}`),
      ).toMatchObject({ state: "failed" });
    },
  );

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
  private remainingCancelFailures: number;
  private readonly cancelExit: RuntimeProcessExit | null;
  private readonly prompt: string;
  private readonly workspace: string;
  private readonly workspaceProofOverride?: Partial<
    RuntimeCanonicalWorkspaceProof
  >;
  private readonly shouldRegisterSensitiveInput: boolean;
  private readonly processId?: number;
  private readonly startupFailure?: RuntimeProcessExit;

  constructor(
    output: {
      stdout?: string[];
      stderr?: string[];
      cancelError?: Error;
      cancelFailures?: number;
      cancelExit?: RuntimeProcessExit | null;
      prompt?: string;
      workspace?: string;
      workspaceProofOverride?: Partial<RuntimeCanonicalWorkspaceProof>;
      registerSensitiveInput?: boolean;
      processId?: number;
      startupFailure?: RuntimeProcessExit;
    } = {},
  ) {
    this.stdout = output.stdout ?? [];
    this.stderr = output.stderr ?? [];
    this.cancelError = output.cancelError;
    this.remainingCancelFailures =
      output.cancelFailures ??
      (output.cancelError ? Number.POSITIVE_INFINITY : 0);
    this.cancelExit =
      output.cancelExit === undefined
        ? {
            exitCode: 130,
            failureCode: "runtime_cancelled",
          }
        : output.cancelExit;
    this.prompt = output.prompt ?? DEFAULT_TEST_PROMPT;
    this.workspace = output.workspace ?? DEFAULT_TEST_WORKSPACE;
    this.workspaceProofOverride = output.workspaceProofOverride;
    this.shouldRegisterSensitiveInput =
      output.registerSensitiveInput !== false;
    this.processId = output.processId;
    this.startupFailure = output.startupFailure;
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
    try {
      if (this.shouldRegisterSensitiveInput) {
        sink.registerSensitiveInput({
          promptBytes: Buffer.from(this.prompt, "utf8"),
          workspace: {
            sessionId: launch.sessionId,
            generation: launch.generation,
            canonicalWorkspace: this.workspace,
            canonicalWorkspaceHash: sha256(this.workspace),
            canonicalWorkspaceByteCount: Buffer.byteLength(
              this.workspace,
              "utf8",
            ),
            ...this.workspaceProofOverride,
          },
        });
      }
      for (const chunk of this.stdout) await sink.stdout(chunk);
      for (const chunk of this.stderr) await sink.stderr(chunk);
    } catch (error) {
      throw new RuntimePreSpawnError(
        "runtime_fake_pre_spawn_failed",
        "The fake runtime failed before creating a process.",
        503,
        { cause: error },
      );
    }
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.completionResolve = resolve;
    });
    return {
      processId: this.processId ?? 4100 + this.startCount,
      ...(this.startupFailure
        ? { startupFailure: this.startupFailure }
        : {}),
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        if (
          this.cancelError &&
          this.remainingCancelFailures > 0
        ) {
          this.remainingCancelFailures -= 1;
          throw this.cancelError;
        }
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

async function sealedTerminalRecoveryFixture(
  sessionId: string,
) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-runtime-terminal-recovery-"),
  );
  const databasePath = path.join(directory, "host.db");
  const runtimeDirectory = path.join(directory, "runtime");
  let database = new AgentHostDatabase(databasePath);
  const lease = database.acquireLease(
    "scheduler",
    "host-runtime-a",
    5_000,
    1_000,
  );
  const request = startRequest({ sessionId });
  const start = database.createRuntimeSession({
    ...request,
    schedulerLeaseName: "scheduler",
    ownerId: "host-runtime-a",
    schedulerEpoch: lease.epoch!,
    idempotencyKey: `runtime-recovery-start-${sessionId}`,
    nowMs: 1_000,
  });
  database.claimJob({
    jobId: start.jobId,
    schedulerLeaseName: "scheduler",
    ownerId: "host-runtime-a",
    epoch: lease.epoch!,
    jobLeaseMs: 2_000,
    nowMs: 1_000,
  });
  database.transitionRuntimeSession({
    sessionId,
    expectedState: "queued",
    nextState: "starting",
    schedulerLeaseName: "scheduler",
    ownerId: "host-runtime-a",
    schedulerEpoch: lease.epoch!,
    generation: 1,
    idempotencyKey: `runtime-recovery-starting-${sessionId}`,
    nowMs: 1_100,
  });
  database.transitionRuntimeSession({
    sessionId,
    expectedState: "starting",
    nextState: "running",
    schedulerLeaseName: "scheduler",
    ownerId: "host-runtime-a",
    schedulerEpoch: lease.epoch!,
    generation: 1,
    processId: 4455,
    idempotencyKey: `runtime-recovery-running-${sessionId}`,
    nowMs: 1_200,
  });
  const logPath = path.join(
    runtimeDirectory,
    `${sha256(sessionId)}.frames`,
  );
  const log = await FramedAppendLog.open({
    filePath: logPath,
    sessionId,
    generation: 1,
  });
  const terminalFrame = await log.append(
    "terminal",
    JSON.stringify({ state: "completed", exitCode: 0 }),
  );
  const checkpoint = await log.checkpoint();
  log.dispose();
  const sealed = database.sealRuntimeTerminalCommit({
    sessionId,
    expectedState: "running",
    nextState: "completed",
    schedulerLeaseName: "scheduler",
    ownerId: "host-runtime-a",
    schedulerEpoch: lease.epoch!,
    generation: 1,
    expectedVersion: 3,
    exitCode: 0,
    lastOutputSequence: checkpoint.sequence,
    outputCheckpoint: checkpoint,
    terminalFrameSequence: terminalFrame.sequence,
    terminalFrameHash: terminalFrame.sha256,
    sanitizedFinalResponse: {
      text: "Recovered after restart.",
      finishReason: "stop",
    },
    sanitizedReportedUsage: { source: "unavailable" },
    nowMs: 2_000,
  });
  database.close();
  database = new AgentHostDatabase(databasePath);
  return {
    directory,
    database,
    runtimeDirectory,
    sessionId,
    logPath,
    sealed,
  };
}

function startRequest(
  overrides: Partial<RuntimeStartRequest> = {},
): RuntimeStartRequest {
  const prompt = DEFAULT_TEST_PROMPT;
  return {
    sessionId: "runtime-session-1",
    runtimeKind: "codex-cli",
    resultConsumer: "none",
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

function cancelRequest(
  request: RuntimeStartRequest,
  overrides: Partial<RuntimeCancelRequest> = {},
): RuntimeCancelRequest {
  return {
    sessionId: request.sessionId,
    generation: request.generation ?? 1,
    expectedVersion: 3,
    ...(request.agentSessionId
      ? { expectedAgentSessionId: request.agentSessionId }
      : {}),
    expectedPermissionPolicyHash:
      request.permissionPolicyHash,
    expectedWorkspaceBindingId:
      request.workspaceBindingId,
    idempotencyKey:
      `runtime-cancel-${request.sessionId}-${request.generation ?? 1}`,
    ...overrides,
  };
}

function event(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitForState(
  runtime: RuntimeSessionRuntime,
  sessionId: string,
  state: "completed" | "cancelled" | "failed",
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const session = runtime.get(sessionId);
    if (session.state === state) return session;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Runtime session did not reach '${state}'.`);
}

async function readIfPresent(filePath: string): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return Buffer.alloc(0);
    }
    throw error;
  }
}

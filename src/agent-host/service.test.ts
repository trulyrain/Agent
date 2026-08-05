import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentHostDatabase } from "./database";
import { sha256 } from "./canonical";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  outboxListResultSchema,
  rpcRequestSchema,
  runtimeTerminalAckResultSchema,
  runtimeTerminalClaimDueResultSchema,
  runtimeTerminalConsumerStatusResultSchema,
  runtimeTerminalDeferResultSchema,
} from "./protocol";
import { AgentHostService } from "./service";
import { assistantSchedulePolicySnapshotHash } from "./schedules/assistant-schedule-policy";
import type {
  RuntimeOutputSink,
  RuntimeProcessExit,
  RuntimeProcessHandle,
  RuntimeProcessSupervisor,
  SafeRuntimeLaunchSpec,
} from "./runtime/supervisor";
import { RuntimePreSpawnError } from "./runtime/supervisor";

const resources: Array<{
  database: AgentHostDatabase;
  directory: string;
  stop?: () => Promise<void>;
}> = [];

afterEach(async () => {
  while (resources.length) {
    const resource = resources.pop();
    if (!resource) continue;
    await resource.stop?.().catch(() => undefined);
    resource.database.close();
    await rm(resource.directory, { recursive: true, force: true });
  }
});

describe("AgentHostService terminal runtime outbox projection", () => {
  it("rejects an unsafe generic outbox page before it crosses RPC", async () => {
    const { database, service } = await serviceFixture();
    const canary = "generic-service-credential-canary";
    appendEvent(database, {
      aggregateType: "run",
      aggregateId: "run-unsafe",
      eventType: "run.updated",
      eventPayload: {
        credential: canary,
      },
      command: 1,
    });

    const error = await captureError(() =>
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "generic-outbox-service-unsafe",
          method: "outbox.list",
          params: { afterSequence: 0, limit: 100 },
        }),
      ),
    );
    expect(String(error)).toContain(
      "The outbox payload is not a bounded safe JSON value.",
    );
    expect(String(error)).not.toContain(canary);
  });

  it("filters unrelated unsafe events and includes acknowledged terminal events", async () => {
    const { database, service } = await serviceFixture();
    const canary = "unrelated-service-prompt-canary";
    appendEvent(database, {
      aggregateType: "run",
      aggregateId: "run-unrelated",
      eventType: "run.updated",
      eventPayload: { prompt: canary },
      command: 1,
    });
    const publishedAt = "2026-07-18T01:02:03.000Z";
    vi.spyOn(database, "listTerminalRuntimeOutbox")
      .mockReturnValue([
        {
          sequence: 3,
          eventId: "runtime-terminal-completed-3",
          aggregateType: "runtime-session",
          aggregateId: "runtime-completed",
          aggregateVersion: 4,
          eventType: "runtime.session.completed",
          payload: {
            sessionId: "runtime-completed",
            state: "completed",
            generation: 1,
            exitCode: 0,
          },
          createdAt: "2026-07-18T01:02:02.000Z",
          publishedAt,
        },
      ]);

    const result = outboxListResultSchema.parse(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-outbox-service-list",
          method: "runtime.outbox.listTerminal",
          params: {},
        }),
      ),
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      sequence: 3,
      aggregateType: "runtime-session",
      eventType: "runtime.session.completed",
      publishedAt,
    });
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("keeps unsafe terminal payloads behind the strict RPC projection", async () => {
    const { database, service } = await serviceFixture();
    const canary = "terminal-service-credential-canary";
    vi.spyOn(database, "listTerminalRuntimeOutbox")
      .mockReturnValue([
        {
          sequence: 1,
          eventId: "runtime-terminal-unsafe-1",
          aggregateType: "runtime-session",
          aggregateId: "runtime-unsafe",
          aggregateVersion: 4,
          eventType: "runtime.session.failed",
          payload: {
            sessionId: "runtime-unsafe",
            state: "failed",
            generation: 1,
            failureCode: "runtime_failed",
            credential: canary,
          },
          createdAt: "2026-07-18T01:02:03.000Z",
        },
      ] as never);

    const error = await captureError(() =>
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-outbox-service-unsafe",
          method: "runtime.outbox.listTerminal",
          params: { afterSequence: 0, limit: 100 },
        }),
      ),
    );
    expect(String(error)).toContain(
      "The outbox payload is not a bounded safe JSON value.",
    );
    expect(String(error)).not.toContain(canary);
  });
});

describe("AgentHostService Runtime terminal consumer RPC", () => {
  it("claims due deliveries and reports consumer status through the dedicated ledger", async () => {
    const nowMs = Date.parse("2026-07-19T01:02:03.000Z");
    const { service } = await serviceFixture(() => nowMs);

    const claimed = runtimeTerminalClaimDueResultSchema.parse(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-consumer-claim-empty",
          method: "runtime.terminal.claimDue",
          params: {
            consumerId: "ari-runtime-chat-v1",
            workerOwnerId: "gateway-worker-1",
          },
        }),
      ),
    );
    expect(claimed).toEqual({
      protocolVersion: 1,
      consumerId: "ari-runtime-chat-v1",
      consumerVersion: 1,
      deliveries: [],
    });

    const status = runtimeTerminalConsumerStatusResultSchema.parse(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-consumer-status-empty",
          method: "runtime.terminal.consumerStatus",
          params: { consumerId: "ari-runtime-chat-v1" },
        }),
      ),
    );
    expect(status).toMatchObject({
      protocolVersion: 1,
      consumerId: "ari-runtime-chat-v1",
      consumerState: "active",
      counts: {
        pending: 0,
        claimed: 0,
        deferred: 0,
        acknowledged: 0,
      },
      failureCounts: {
        binding_missing: 0,
        malformed_payload: 0,
        provenance_mismatch: 0,
        store_io_transient: 0,
        version_mismatch: 0,
      },
    });
  });

  it("passes the exact claim capability and Host-owned time to ack and defer", async () => {
    const nowMs = Date.parse("2026-07-19T02:03:04.000Z");
    const { database, service } = await serviceFixture(() => nowMs);
    const tuple = terminalClaimTuple();
    const acknowledge = vi
      .spyOn(database, "acknowledgeRuntimeTerminalDelivery")
      .mockReturnValue({
        acknowledged: true,
        replayed: false,
        deliveryVersion: 4,
      });
    const defer = vi
      .spyOn(database, "deferRuntimeTerminalDelivery")
      .mockReturnValue({
        deferred: true,
        replayed: false,
        deliveryVersion: 4,
        attemptCount: 1,
        nextAttemptAt: "2026-07-19T02:03:09.000Z",
        failureCode: "store_io_transient",
      });

    const acknowledged = runtimeTerminalAckResultSchema.parse(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-consumer-ack",
          method: "runtime.terminal.ack",
          params: tuple,
        }),
      ),
    );
    const deferred = runtimeTerminalDeferResultSchema.parse(
      await service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-consumer-defer",
          method: "runtime.terminal.defer",
          params: {
            ...tuple,
            failureCode: "store_io_transient",
          },
        }),
      ),
    );

    expect(acknowledged).toEqual({
      acknowledged: true,
      replayed: false,
      deliveryVersion: 4,
    });
    expect(deferred).toMatchObject({
      deferred: true,
      replayed: false,
      failureCode: "store_io_transient",
    });
    expect(acknowledge).toHaveBeenCalledWith({
      ...tuple,
      nowMs,
    });
    expect(defer).toHaveBeenCalledWith({
      ...tuple,
      failureCode: "store_io_transient",
      nowMs,
    });
  });

  it("rejects a non-strict database result before it crosses RPC", async () => {
    const { database, service } = await serviceFixture();
    const canary = "terminal-consumer-private-canary";
    vi.spyOn(
      database,
      "claimRuntimeTerminalDeliveries",
    ).mockReturnValue({
      protocolVersion: 1,
      consumerId: "ari-runtime-chat-v1",
      consumerVersion: 1,
      deliveries: [],
      credential: canary,
    } as never);

    const error = await captureError(() =>
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "terminal-consumer-invalid-result",
          method: "runtime.terminal.claimDue",
          params: {
            consumerId: "ari-runtime-chat-v1",
            workerOwnerId: "gateway-worker-1",
          },
        }),
      ),
    );
    expect(String(error)).not.toContain(canary);
  });
});

describe("AgentHostService scheduler lease-loss containment", () => {
  it("queues a due assistant schedule from the Host heartbeat after lease recovery", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-schedule-"),
    );
    const database = new AgentHostDatabase(path.join(directory, "host.db"));
    const resource: (typeof resources)[number] = { database, directory };
    resources.push(resource);
    let nowMs = Date.parse("2026-08-04T00:30:00.000Z");
    const service = new AgentHostService(database, {
      hostId: "host-schedule",
      schedulerLeaseTtlMs: 1_000,
      runtimeDirectory: path.join(directory, "runtime"),
      now: () => nowMs,
    });
    resource.stop = () => service.stop();
    await service.start();
    const request = {
      blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
      sha256: "a".repeat(64),
      byteCount: 128,
    };
    const compositionCore = {
      schemaVersion: 1 as const,
      snapshotId: "snapshot:service-heartbeat",
      routingPolicy: "balanced" as const,
      assignments: ["main", "verifier", "researcher"].map((role) => ({
        role,
        agentDefinitionId: `agent:${role}`,
        agentDefinitionRevision: 1,
        packageId: `package:${role}`,
        packageCatalogVersion: 1,
        packageDigestSha256: "c".repeat(64),
        providerConnectionId: "provider:codex",
        providerConnectionRevision: 1,
        modelProfileId: "model:gpt",
        modelProfileRevision: 1,
        reasoningEffort: "medium" as const,
        permissionPolicyId: `policy:${role}`,
        permissionPolicyHash: "d".repeat(64),
      })),
      capturedAt: new Date(nowMs).toISOString(),
    };
    const created = service.assistantSchedules.create({
      idempotencyKey: "schedule:service:create",
      scheduleId: "schedule:service-heartbeat",
      displayName: "Service heartbeat schedule",
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "33333333-3333-4333-8333-333333333333",
      request,
      scopeCommitment: {
        project: { version: 0, eligibilityHash: "e".repeat(64) },
        thread: {
          version: 0,
          eligibilityHash: "f".repeat(64),
          projectId: "11111111-1111-4111-8111-111111111111",
        },
      },
      composition: {
        ...compositionCore,
        policySnapshotHash:
          assistantSchedulePolicySnapshotHash(compositionCore),
      },
      trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
      misfirePolicy: "run-once",
      timestamp: new Date(nowMs).toISOString(),
    });
    service.assistantSchedules.activate({
      idempotencyKey: "schedule:service:activate",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: new Date(nowMs).toISOString(),
    });

    nowMs = Date.parse("2026-08-05T00:00:02.000Z");
    await vi.waitFor(() => {
      expect(service.assistantSchedules.get(created.schedule.scheduleId)).toMatchObject({
        version: 3,
        lastOutcome: "dispatched",
        nextRunAt: "2026-08-06T00:00:00.000Z",
      });
    }, { timeout: 3_000, interval: 50 });
    const scheduled = service.assistantSchedules.get(created.schedule.scheduleId)!;
    expect(database.getJob(scheduled.lastJobId!)).toMatchObject({
      jobType: "assistant.schedule.dispatch",
      state: "failed",
      attemptCount: 1,
    });
  });

  it("does not advertise readiness from a database-held lease without the in-memory fence", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-health-fence-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    const service = new AgentHostService(database, {
      hostId: "host-health-fence",
      schedulerLeaseTtlMs: 5_000,
      runtimeDirectory: path.join(directory, "runtime"),
      now: () => 1_000,
    });
    resource.stop = () => service.stop();
    await service.start();
    await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-health-fence-release",
        method: "lease.release",
        params: { leaseName: "scheduler", epoch: 1 },
      }),
    );
    database.acquireLease(
      "scheduler",
      "host-health-fence",
      5_000,
      1_000,
    );

    expect(service.health()).toMatchObject({
      status: "degraded",
      database: "degraded",
      lease: { held: true, epoch: 2 },
    });
  });

  it("reports degraded as soon as an orderly stop begins", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-health-stop-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    const service = new AgentHostService(database, {
      hostId: "host-health-stop",
      schedulerLeaseTtlMs: 5_000,
      runtimeDirectory: path.join(directory, "runtime"),
      now: () => 1_000,
    });
    resource.stop = () => service.stop();
    await service.start();

    const stopping = service.stop();
    expect(service.health()).toMatchObject({
      status: "degraded",
      database: "degraded",
    });
    await stopping;
    resource.stop = undefined;
  });

  it("converges a sealed pre-spawn terminal gap while renewing the same fence", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-same-fence-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    const service = new AgentHostService(database, {
      hostId: "host-same-fence",
      schedulerLeaseTtlMs: 5_000,
      runtimeDirectory: path.join(directory, "runtime"),
      runtimeSupervisor: new PreSpawnFailureSupervisor(),
      now: () => 1_000,
    });
    resource.stop = () => service.stop();
    await service.start();

    const originalTransition =
      database.transitionRuntimeSession.bind(database);
    let rejectTerminalOnce = true;
    const transition = vi
      .spyOn(database, "transitionRuntimeSession")
      .mockImplementation((input) => {
        if (
          rejectTerminalOnce &&
          input.nextState === "failed" &&
          input.terminalCommitHash
        ) {
          rejectTerminalOnce = false;
          throw new Error("synthetic same-fence terminal gap");
        }
        return originalTransition(input);
      });

    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "runtime-same-fence-start",
          method: "runtime.session.start",
          idempotencyKey: "runtime-same-fence-start-0001",
          params: runtimeStartParams(
            "runtime-same-fence-service-1",
          ),
        }),
      ),
    ).rejects.toThrow("synthetic same-fence terminal gap");
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toHaveLength(1);

    await expect(
      service.handle(
        rpcRequestSchema.parse({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: "runtime-same-fence-renew",
          method: "lease.renew",
          params: {
            leaseName: "scheduler",
            epoch: 1,
            ttlMs: 5_000,
          },
        }),
      ),
    ).resolves.toMatchObject({ acquired: true, epoch: 1 });
    expect(
      database.getRuntimeSession("runtime-same-fence-service-1"),
    ).toMatchObject({
      state: "failed",
      failureCode: "runtime_start_failed",
    });
    expect(
      database.listPendingRuntimeTerminalCommits("scheduler"),
    ).toEqual([]);
    transition.mockRestore();
  });

  it("does not reacquire while a spawned tree is waiting for its handle to be published", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-launch-fence-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    let now = 1_000;
    const supervisor = new DeferredHandleSupervisor();
    const service = new AgentHostService(database, {
      hostId: "host-launch-fence",
      schedulerLeaseTtlMs: 1_000,
      runtimeDirectory: path.join(directory, "runtime"),
      runtimeSupervisor: supervisor,
      now: () => now,
    });
    resource.stop = () => service.stop();
    await service.start();

    const start = service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-launch-fence-start",
        method: "runtime.session.start",
        idempotencyKey: "runtime-launch-fence-start-0001",
        params: runtimeStartParams("runtime-launch-fence-service-1"),
      }),
    );
    await supervisor.treeCreated;
    expect(service.health()).toMatchObject({
      status: "ok",
      database: "ready",
      lease: { held: true, epoch: 1 },
    });
    now = 2_001;
    const lost = service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-launch-fence-renew",
        method: "lease.renew",
        params: {
          leaseName: "scheduler",
          epoch: 1,
          ttlMs: 1_000,
        },
      }),
    );
    supervisor.publishHandle();

    await expect(start).rejects.toMatchObject({
      code: "runtime_process_recovery_required",
      status: 503,
    });
    await expect(lost).resolves.toMatchObject({ acquired: false });
    expect(supervisor.cancelCount).toBeGreaterThanOrEqual(1);
    expect(database.getRuntimeSession("runtime-launch-fence-service-1"))
      .toMatchObject({
        state: "starting",
        schedulerEpoch: 1,
      });

    const acquired = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-launch-fence-acquire",
        method: "lease.acquire",
        params: {
          leaseName: "scheduler",
          ttlMs: 1_000,
        },
      }),
    );
    expect(acquired).toMatchObject({ acquired: true, epoch: 2 });
    expect(database.getRuntimeSession("runtime-launch-fence-service-1"))
      .toMatchObject({
        state: "interrupted",
        failureCode: "runtime_tree_termination_confirmed",
      });
    expect(
      database
        .listOutbox()
        .filter(
          (event) =>
            event.aggregateId === "runtime-launch-fence-service-1" &&
            event.eventType === "runtime.session.running",
        ),
    ).toHaveLength(0);
  });

  it("reacquires only after tree completion and reconciles with an exact receipt", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-lease-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    let now = 1_000;
    const supervisor = new LeaseLossSupervisor();
    const service = new AgentHostService(database, {
      hostId: "host-lease-loss",
      schedulerLeaseTtlMs: 1_000,
      runtimeDirectory: path.join(directory, "runtime"),
      runtimeSupervisor: supervisor,
      now: () => now,
    });
    resource.stop = () => service.stop();
    await service.start();

    await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-lease-loss-start",
        method: "runtime.session.start",
        idempotencyKey: "runtime-lease-loss-start-0001",
        params: runtimeStartParams("runtime-lease-loss-service-1"),
      }),
    );
    now = 2_001;
    await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-lease-loss-renew",
        method: "lease.renew",
        params: {
          leaseName: "scheduler",
          epoch: 1,
          ttlMs: 1_000,
        },
      }),
    );
    expect(supervisor.cancelCount).toBe(1);
    expect(database.getRuntimeSession("runtime-lease-loss-service-1"))
      .toMatchObject({
        state: "running",
        schedulerEpoch: 1,
      });

    const acquired = await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-lease-loss-acquire",
        method: "lease.acquire",
        params: {
          leaseName: "scheduler",
          ttlMs: 1_000,
        },
      }),
    );
    expect(acquired).toMatchObject({ acquired: true, epoch: 2 });
    expect(database.getRuntimeSession("runtime-lease-loss-service-1"))
      .toMatchObject({
        state: "interrupted",
        failureCode: "runtime_tree_termination_confirmed",
      });
    expect(database.getJob("runtime:runtime-lease-loss-service-1"))
      .toMatchObject({ state: "failed" });
    expect(
      database
        .listOutbox()
        .filter(
          (event) =>
            event.aggregateId === "runtime-lease-loss-service-1" &&
            event.eventType === "runtime.session.interrupted",
        ),
    ).toHaveLength(1);
    expect(supervisor.startCount).toBe(1);
  });

  it("keeps renewing the exact lease across a transient shutdown failure", async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "ari-agent-host-service-stop-"),
    );
    const database = new AgentHostDatabase(
      path.join(directory, "host.db"),
    );
    const resource: (typeof resources)[number] = {
      database,
      directory,
    };
    resources.push(resource);
    const supervisor = new LeaseLossSupervisor(1);
    const service = new AgentHostService(database, {
      hostId: "host-stop-retry",
      schedulerLeaseTtlMs: 1_000,
      runtimeDirectory: path.join(directory, "runtime"),
      runtimeSupervisor: supervisor,
      now: () => 1_000,
    });
    resource.stop = () => service.stop();
    await service.start();
    await service.handle(
      rpcRequestSchema.parse({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: "runtime-stop-retry-start",
        method: "runtime.session.start",
        idempotencyKey: "runtime-stop-retry-start-0001",
        params: runtimeStartParams("runtime-stop-retry-service-1"),
      }),
    );

    await service.stop();
    resource.stop = undefined;
    expect(supervisor.cancelCount).toBe(2);
    expect(database.getRuntimeSession("runtime-stop-retry-service-1"))
      .toMatchObject({
        state: "failed",
        failureCode: "runtime_cancelled",
      });
    expect(database.currentLease("scheduler", 1_000).acquired)
      .toBe(false);
  });
});

class PreSpawnFailureSupervisor implements RuntimeProcessSupervisor {
  available(): boolean {
    return true;
  }

  async start(): Promise<RuntimeProcessHandle> {
    throw new RuntimePreSpawnError(
      "runtime_process_start_failed",
      "Synthetic pre-spawn failure.",
      503,
    );
  }
}

class LeaseLossSupervisor implements RuntimeProcessSupervisor {
  startCount = 0;
  cancelCount = 0;
  private remainingCancelFailures: number;
  private complete?: (exit: RuntimeProcessExit) => void;

  constructor(cancelFailures = 0) {
    this.remainingCancelFailures = cancelFailures;
  }

  available(): boolean {
    return true;
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    this.startCount += 1;
    const prompt = "lease loss prompt";
    const workspace = path.join(
      os.tmpdir(),
      "ari-service-lease-workspace",
    );
    sink.registerSensitiveInput({
      promptBytes: Buffer.from(prompt, "utf8"),
      workspace: {
        sessionId: launch.sessionId,
        generation: launch.generation,
        canonicalWorkspace: workspace,
        canonicalWorkspaceHash: sha256(workspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          workspace,
          "utf8",
        ),
      },
    });
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.complete = resolve;
    });
    return {
      processId: 6200 + this.startCount,
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        if (this.remainingCancelFailures > 0) {
          this.remainingCancelFailures -= 1;
          throw new Error("synthetic tree termination failure");
        }
        this.complete?.({
          exitCode: 130,
          failureCode: "runtime_cancelled",
        });
      },
    };
  }
}

class DeferredHandleSupervisor implements RuntimeProcessSupervisor {
  cancelCount = 0;
  readonly treeCreated: Promise<void>;
  private resolveTreeCreated!: () => void;
  private resolvePublished!: () => void;
  private resolveCompletion!: (exit: RuntimeProcessExit) => void;

  constructor() {
    this.treeCreated = new Promise<void>((resolve) => {
      this.resolveTreeCreated = resolve;
    });
  }

  available(): boolean {
    return true;
  }

  publishHandle(): void {
    this.resolvePublished();
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
  ): Promise<RuntimeProcessHandle> {
    const prompt = "lease loss prompt";
    const workspace = path.join(
      os.tmpdir(),
      "ari-service-launch-fence-workspace",
    );
    sink.registerSensitiveInput({
      promptBytes: Buffer.from(prompt, "utf8"),
      workspace: {
        sessionId: launch.sessionId,
        generation: launch.generation,
        canonicalWorkspace: workspace,
        canonicalWorkspaceHash: sha256(workspace),
        canonicalWorkspaceByteCount: Buffer.byteLength(
          workspace,
          "utf8",
        ),
      },
    });
    const published = new Promise<void>((resolve) => {
      this.resolvePublished = resolve;
    });
    const completion = new Promise<RuntimeProcessExit>((resolve) => {
      this.resolveCompletion = resolve;
    });
    this.resolveTreeCreated();
    await published;
    return {
      processId: 6301,
      completion,
      cancel: async () => {
        this.cancelCount += 1;
        this.resolveCompletion({
          exitCode: 130,
          failureCode: "runtime_cancelled",
        });
      },
    };
  }
}

function runtimeStartParams(sessionId: string) {
  const prompt = "lease loss prompt";
  return {
    sessionId,
    runtimeKind: "codex-cli" as const,
    resultConsumer: "none" as const,
    projectId: "project-lease-loss",
    threadId: "thread-lease-loss",
    agentSessionId: "agent-session-lease-loss",
    runtimeProfileId: "runtime-profile-lease-loss",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-lease-loss",
    modelProfileRevision: 1,
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium" as const,
    resolvedReasoning: "medium" as const,
    workspaceBindingId: "workspace-binding-lease-loss",
    permissionPolicyId: "permission-policy-lease-loss",
    permissionPolicyHash: sha256("permission-policy-lease-loss"),
    effectiveSandbox: "read-only" as const,
    promptHash: sha256(prompt),
    promptByteCount: Buffer.byteLength(prompt),
  };
}

interface AppendEventInput {
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  eventPayload: unknown;
  command: number;
}

function appendEvent(
  database: AgentHostDatabase,
  input: AppendEventInput,
) {
  return database.transitionState({
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    nextState: "recorded",
    statePayload: {},
    eventType: input.eventType,
    eventPayload: input.eventPayload,
    idempotencyKey: `terminal-service-${input.command}`,
    commandPayload: { command: input.command },
  });
}

async function serviceFixture(now?: () => number) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "ari-agent-host-service-"),
  );
  const database = new AgentHostDatabase(path.join(directory, "host.db"));
  resources.push({ database, directory });
  return {
    database,
    service: new AgentHostService(database, {
      hostId: "host-service-test",
      processId: 4242,
      ...(now ? { now } : {}),
    }),
  };
}

function terminalClaimTuple() {
  return {
    consumerId: "ari-runtime-chat-v1" as const,
    outboxSequence: 7,
    eventId: "runtime-terminal-event-7",
    aggregateId: "runtime-session-terminal-7",
    aggregateVersion: 3,
    claimOwnerId: "gateway-worker-1",
    claimNonce: "claim-nonce-7",
    deliveryVersion: 3,
  };
}

async function captureError(
  action: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await action();
    throw new Error("Expected the action to fail.");
  } catch (error) {
    return error;
  }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { RuntimeSessionRecordDto } from "@/agent-host/protocol";
import type { RuntimeChatExecutionBinding } from "@/core/types";
import {
  RuntimeCancellationRecoveryWorker,
  type RuntimeCancellationRecoveryClient,
} from "./agent-host/cancel-recovery";
import { AgentHostClientError } from "./agent-host/client";
import {
  AriJsonStore,
  StoreConflictError,
} from "./store";

const now = "2026-07-18T00:00:00.000Z";

describe("AriJsonStore Runtime cancellation reservation", () => {
  it("durably freezes the exact policy join across Store instances until Host finalization", async () => {
    const fixture = await runtimeCancellationFixture();
    try {
      const reservation = await reserve(fixture);
      expect(reservation.intent).toMatchObject({
        state: "reserved",
        expectedHostSessionVersion: fixture.session.version,
      });
      expect(reservation.intent).not.toHaveProperty("prompt");
      expect(reservation.intent).not.toHaveProperty("workspacePath");

      const competingStore = new AriJsonStore({
        dataDir: fixture.directory,
        registryEnvironment: {},
      });
      await competingStore.initialize();
      await expect(
        competingStore.mutateRegistry((registry) => {
          const definition = registry.agentDefinitions.find(
            (item) => item.id === fixture.agentDefinitionId,
          );
          if (definition) definition.enabled = false;
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
      expect(
        (await fixture.store.registrySnapshot()).agentDefinitions.find(
          (item) => item.id === fixture.agentDefinitionId,
        )?.enabled,
      ).toBe(true);
      await expect(
        fixture.store.updateThread(fixture.thread.id, {
          status: "archived",
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
      expect((await fixture.store.getThread(fixture.thread.id))?.status).toBe(
        "active",
      );

      const mutation = intentMutation(reservation.intent);
      await expect(
        fixture.store.markRuntimeCancellationDispatched(mutation),
      ).resolves.toMatchObject({
        intent: { state: "dispatched" },
        replayed: false,
      });

      const restarted = new AriJsonStore({
        dataDir: fixture.directory,
        registryEnvironment: {},
      });
      await restarted.initialize();
      const persisted = await restarted.getMessage(
        reservation.intent.assistantMessageId,
      );
      expect(persisted?.runtimeChat?.cancellation).toMatchObject({
        intentId: reservation.intent.intentId,
        state: "dispatched",
        policyProofHash: reservation.intent.policyProofHash,
      });

      await expect(
        restarted.finalizeRuntimeCancellation({
          ...mutation,
          hostSession: {
            ...fixture.session,
            state: "running",
            version: fixture.session.version + 1,
          },
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
      await expect(
        restarted.finalizeRuntimeCancellation({
          ...mutation,
          hostSession: {
            ...fixture.session,
            state: "cancelling",
            version: fixture.session.version + 1,
            cancelRequestedAt: "2026-07-18T00:00:01.000Z",
          },
        }),
      ).resolves.toMatchObject({
        intent: { state: "applied" },
        replayed: false,
      });
      await expect(
        restarted.finalizeRuntimeCancellation({
          ...mutation,
          hostSession: {
            ...fixture.session,
            state: "cancelling",
            version: fixture.session.version + 1,
            cancelRequestedAt: "2026-07-18T00:00:01.000Z",
          },
        }),
      ).resolves.toMatchObject({
        intent: { state: "applied" },
        replayed: true,
      });

      await expect(
        competingStore.mutateRegistry((registry) => {
          const definition = registry.agentDefinitions.find(
            (item) => item.id === fixture.agentDefinitionId,
          );
          if (definition) definition.enabled = false;
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("rolls back only before dispatch and replays safely", async () => {
    const fixture = await runtimeCancellationFixture();
    try {
      const first = await reserve(fixture);
      const firstMutation = intentMutation(first.intent);
      await expect(
        fixture.store.rollbackRuntimeCancellation({
          ...firstMutation,
          reason: "pre-dispatch",
        }),
      ).resolves.toEqual({
        replayed: false,
        rolledBack: true,
      });
      await expect(
        fixture.store.rollbackRuntimeCancellation({
          ...firstMutation,
          reason: "pre-dispatch",
        }),
      ).resolves.toEqual({
        replayed: true,
        rolledBack: false,
      });

      const second = await reserve(fixture);
      const secondMutation = intentMutation(second.intent);
      await fixture.store.markRuntimeCancellationDispatched(secondMutation);
      await expect(
        fixture.store.rollbackRuntimeCancellation({
          ...secondMutation,
          reason: "pre-dispatch",
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("releases a crash-left dispatched policy freeze from the authoritative terminal event", async () => {
    const fixture = await runtimeCancellationFixture();
    try {
      const reservation = await reserve(fixture);
      await fixture.store.markRuntimeCancellationDispatched(
        intentMutation(reservation.intent),
      );
      await expect(
        fixture.store.reconcileRuntimeChatTerminal({
          schemaVersion: 1,
          binding: fixture.binding,
          outboxEventId: "outbox:cancel-terminal-stale",
          terminalSessionVersion: fixture.session.version - 1,
          terminal: {
            schemaVersion: 1,
            state: "cancelled",
            usage: { source: "unavailable" },
          },
        }),
      ).rejects.toBeInstanceOf(StoreConflictError);
      await expect(
        fixture.store.reconcileRuntimeChatTerminal({
          schemaVersion: 1,
          binding: fixture.binding,
          outboxEventId: "outbox:cancel-terminal",
          terminalSessionVersion: fixture.session.version + 1,
          terminal: {
            schemaVersion: 1,
            state: "cancelled",
            usage: { source: "unavailable" },
          },
        }),
      ).resolves.toMatchObject({
        assistantMessage: {
          runtimeChat: {
            cancellation: {
              intentId: reservation.intent.intentId,
              state: "applied",
            },
            terminal: { state: "cancelled" },
          },
        },
        replayed: false,
      });
      await expect(
        fixture.store.mutateRegistry((registry) => {
          const definition = registry.agentDefinitions.find(
            (item) => item.id === fixture.agentDefinitionId,
          );
          if (definition) definition.enabled = false;
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("recovers crash-left reserved and dispatched intents with one stable Host command", async () => {
    for (const initialState of ["reserved", "dispatched"] as const) {
      const fixture = await runtimeCancellationFixture();
      try {
        const reservation = await reserve(fixture);
        if (initialState === "dispatched") {
          await fixture.store.markRuntimeCancellationDispatched(
            intentMutation(reservation.intent),
          );
        }
        const restarted = new AriJsonStore({
          dataDir: fixture.directory,
          registryEnvironment: {},
        });
        await restarted.initialize();
        await expect(
          restarted.listPendingRuntimeCancellations(),
        ).resolves.toMatchObject([
          {
            intent: {
              intentId: reservation.intent.intentId,
              state: initialState,
            },
            threadId: fixture.thread.id,
            responseId: "response:cancel-reservation",
          },
        ]);

        const cancellationKeys: string[] = [];
        const advancedHostSession: RuntimeSessionRecordDto = {
          ...structuredClone(fixture.session),
          version: fixture.session.version + 1,
          updatedAt: "2026-07-18T00:00:00.500Z",
        };
        const host: RuntimeCancellationRecoveryClient = {
          getRuntimeSession: async () => ({
            session: structuredClone(advancedHostSession),
          }),
          cancelRuntimeSession: async (params, idempotencyKey) => {
            expect(params.expectedVersion).toBe(
              fixture.session.version,
            );
            cancellationKeys.push(idempotencyKey);
            return {
              cancellationRequested: true,
              session: {
                ...structuredClone(advancedHostSession),
                state: "cancelling",
                version: advancedHostSession.version + 1,
                cancelRequestedAt: "2026-07-18T00:00:01.000Z",
                updatedAt: "2026-07-18T00:00:01.000Z",
              },
            };
          },
        };
        const recovery = new RuntimeCancellationRecoveryWorker(
          restarted,
          host,
          { intervalMs: 100 },
        );

        const [first, concurrent] = await Promise.all([
          recovery.recoverDue({ force: true }),
          recovery.recoverDue({ force: true }),
        ]);
        expect(first).toMatchObject({
          scanned: 1,
          attempted: 1,
          recovered: 1,
          failed: 0,
          deferred: 0,
          skipped: false,
        });
        expect(concurrent).toEqual(first);
        expect(cancellationKeys).toHaveLength(1);
        expect(cancellationKeys[0]).toMatch(
          /^runtime-cancel:[a-f0-9]{64}$/,
        );
        await expect(
          restarted.listPendingRuntimeCancellations(),
        ).resolves.toEqual([]);
        expect(
          (await restarted.getMessage(
            reservation.intent.assistantMessageId,
          ))?.runtimeChat?.cancellation,
        ).toMatchObject({
          intentId: reservation.intent.intentId,
          state: "applied",
        });

        await expect(
          recovery.recoverDue({ force: true }),
        ).resolves.toMatchObject({
          scanned: 0,
          attempted: 0,
          recovered: 0,
        });
        expect(cancellationKeys).toHaveLength(1);
      } finally {
        await rm(fixture.directory, {
          recursive: true,
          force: true,
        });
      }
    }
  });

  it("backs off after an unavailable Host without releasing the durable fence", async () => {
    const fixture = await runtimeCancellationFixture();
    let recovery: RuntimeCancellationRecoveryWorker | undefined;
    try {
      const reservation = await reserve(fixture);
      let getCalls = 0;
      const host: RuntimeCancellationRecoveryClient = {
        getRuntimeSession: async () => {
          getCalls += 1;
          throw new AgentHostClientError(
            "unavailable",
            "fixture Host unavailable",
            503,
          );
        },
        cancelRuntimeSession: async () => {
          throw new Error("cancel must not run while Host is unavailable");
        },
      };
      recovery = new RuntimeCancellationRecoveryWorker(
        fixture.store,
        host,
        { intervalMs: 1_000, now: () => 10_000 },
      );

      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({
        scanned: 1,
        attempted: 1,
        recovered: 0,
        failed: 1,
        skipped: false,
      });
      await expect(recovery.recoverDue()).resolves.toMatchObject({
        scanned: 0,
        attempted: 0,
        skipped: true,
      });
      expect(getCalls).toBe(1);
      expect(
        (await fixture.store.getMessage(
          reservation.intent.assistantMessageId,
        ))?.runtimeChat?.cancellation,
      ).toMatchObject({
        intentId: reservation.intent.intentId,
        state: "reserved",
      });
    } finally {
      recovery?.stop();
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });

  it("rotates bounded pages after the last attempted intent", async () => {
    const fixture = await runtimeCancellationFixture();
    try {
      await reserve(fixture);
      await addPendingCancellation(fixture, "page-b");
      await addPendingCancellation(fixture, "page-c");

      const all = await fixture.store.listPendingRuntimeCancellations(10);
      expect(all).toHaveLength(3);
      const first = await fixture.store.listPendingRuntimeCancellations(2);
      expect(first.map((item) => item.intent.intentId)).toEqual(
        all.slice(0, 2).map((item) => item.intent.intentId),
      );
      const second = await fixture.store.listPendingRuntimeCancellations(
        2,
        {
          reservedAt: first[1].intent.reservedAt,
          intentId: first[1].intent.intentId,
        },
      );
      expect(second.map((item) => item.intent.intentId)).toEqual([
        all[2].intent.intentId,
        all[0].intent.intentId,
      ]);
    } finally {
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });

  it("advances past permanent failures and stops retry timers safely", async () => {
    const fixture = await runtimeCancellationFixture();
    let recovery: RuntimeCancellationRecoveryWorker | undefined;
    try {
      await reserve(fixture);
      await addPendingCancellation(fixture, "fair-b");
      await addPendingCancellation(fixture, "fair-c");
      const all = await fixture.store.listPendingRuntimeCancellations(10);
      const attempted: string[] = [];
      const host: RuntimeCancellationRecoveryClient = {
        getRuntimeSession: async ({ sessionId }) => {
          attempted.push(sessionId);
          throw new AgentHostClientError(
            "conflict",
            "fixture permanent conflict",
            409,
          );
        },
        cancelRuntimeSession: async () => {
          throw new Error("cancel must not follow a failed Host read");
        },
      };
      recovery = new RuntimeCancellationRecoveryWorker(
        fixture.store,
        host,
        { intervalMs: 100, maxBackoffMs: 400, limit: 2 },
      );

      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({
        scanned: 2,
        attempted: 2,
        failed: 2,
        hasMore: true,
      });
      expect(recovery.status()).toMatchObject({
        retryScheduled: true,
        scheduledRetryDelayMs: 100,
        consecutiveRetryRounds: 1,
      });
      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({
        scanned: 2,
        attempted: 2,
        failed: 2,
      });
      expect(attempted).toEqual([
        all[0].intent.runtimeSessionId,
        all[1].intent.runtimeSessionId,
        all[2].intent.runtimeSessionId,
        all[0].intent.runtimeSessionId,
      ]);
      expect(recovery.status()).toMatchObject({
        retryScheduled: true,
        scheduledRetryDelayMs: 200,
        consecutiveRetryRounds: 2,
      });

      recovery.stop();
      expect(recovery.status()).toMatchObject({
        stopped: true,
        running: false,
        retryScheduled: false,
      });
      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({ skipped: true, attempted: 0 });
    } finally {
      recovery?.stop();
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });

  it("does not treat a per-session runtime_cancel_failed 503 as global Host unavailability", async () => {
    const fixture = await runtimeCancellationFixture();
    let recovery: RuntimeCancellationRecoveryWorker | undefined;
    try {
      await reserve(fixture);
      const second = await addPendingCancellation(
        fixture,
        "session-failure-b",
      );
      const third = await addPendingCancellation(
        fixture,
        "session-failure-c",
      );
      const sessions = new Map(
        [fixture.session, second.session, third.session].map(
          (session) => [session.sessionId, session] as const,
        ),
      );
      const attempted: string[] = [];
      const host: RuntimeCancellationRecoveryClient = {
        getRuntimeSession: async ({ sessionId }) => {
          const session = sessions.get(sessionId);
          if (!session) throw new Error("Unexpected fixture session.");
          return { session: structuredClone(session) };
        },
        cancelRuntimeSession: async (params) => {
          attempted.push(params.sessionId);
          throw new AgentHostClientError(
            "runtime_cancel_failed",
            "fixture per-session cancellation failure",
            503,
          );
        },
      };
      recovery = new RuntimeCancellationRecoveryWorker(
        fixture.store,
        host,
        { intervalMs: 100, maxBackoffMs: 400, limit: 3 },
      );

      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({
        scanned: 3,
        attempted: 3,
        recovered: 0,
        failed: 3,
        deferred: 0,
      });
      expect(attempted).toHaveLength(3);
      expect(new Set(attempted).size).toBe(3);
      expect(recovery.status()).toMatchObject({
        retryScheduled: true,
        scheduledRetryDelayMs: 100,
      });
    } finally {
      recovery?.stop();
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });

  it("self-schedules an unref retry and clears safe status after recovery", async () => {
    const fixture = await runtimeCancellationFixture();
    let recovery: RuntimeCancellationRecoveryWorker | undefined;
    try {
      await reserve(fixture);
      let getCalls = 0;
      const advancedHostSession: RuntimeSessionRecordDto = {
        ...structuredClone(fixture.session),
        version: fixture.session.version + 1,
        updatedAt: "2026-07-18T00:00:00.500Z",
      };
      const host: RuntimeCancellationRecoveryClient = {
        getRuntimeSession: async () => {
          getCalls += 1;
          if (getCalls === 1) {
            throw new AgentHostClientError(
              "unavailable",
              "fixture Host unavailable",
              503,
            );
          }
          return { session: structuredClone(advancedHostSession) };
        },
        cancelRuntimeSession: async () => {
          return {
            cancellationRequested: true,
            session: {
              ...structuredClone(advancedHostSession),
              state: "cancelling",
              version: advancedHostSession.version + 1,
              cancelRequestedAt: "2026-07-18T00:00:01.000Z",
              updatedAt: "2026-07-18T00:00:01.000Z",
            },
          };
        },
      };
      recovery = new RuntimeCancellationRecoveryWorker(
        fixture.store,
        host,
        { intervalMs: 100, maxBackoffMs: 400 },
      );

      await recovery.recoverDue({ force: true });
      expect(recovery.status()).toMatchObject({
        retryScheduled: true,
        scheduledRetryDelayMs: 100,
        lastResult: { failed: 1, recovered: 0 },
      });
      await waitUntil(async () => getCalls >= 2);
      await waitUntil(async () =>
        (await fixture.store.listPendingRuntimeCancellations()).length === 0
      );
      expect(getCalls).toBe(2);
      expect(recovery.status()).toMatchObject({
        retryScheduled: false,
        consecutiveRetryRounds: 0,
        lastResult: { failed: 0, recovered: 1 },
      });
    } finally {
      recovery?.stop();
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });

  it("joins an exact terminal Host result left after a dispatched intent", async () => {
    const fixture = await runtimeCancellationFixture();
    let recovery: RuntimeCancellationRecoveryWorker | undefined;
    try {
      const reservation = await reserve(fixture);
      await fixture.store.markRuntimeCancellationDispatched(
        intentMutation(reservation.intent),
      );
      const terminalSession: RuntimeSessionRecordDto = {
        ...structuredClone(fixture.session),
        state: "cancelled",
        version: fixture.session.version + 2,
        exitCode: 130,
        cancelledAt: "2026-07-18T00:00:02.000Z",
        updatedAt: "2026-07-18T00:00:02.000Z",
      };
      const cancellationKeys: string[] = [];
      const host: RuntimeCancellationRecoveryClient = {
        getRuntimeSession: async () => ({
          session: structuredClone(terminalSession),
        }),
        cancelRuntimeSession: async (_params, idempotencyKey) => {
          cancellationKeys.push(idempotencyKey);
          return {
            session: structuredClone(terminalSession),
            cancellationRequested: false,
          };
        },
      };
      recovery = new RuntimeCancellationRecoveryWorker(
        fixture.store,
        host,
        { intervalMs: 100 },
      );

      await expect(
        recovery.recoverDue({ force: true }),
      ).resolves.toMatchObject({
        scanned: 1,
        attempted: 1,
        recovered: 1,
        failed: 0,
      });
      expect(cancellationKeys).toHaveLength(1);
      expect(
        (await fixture.store.getMessage(
          reservation.intent.assistantMessageId,
        ))?.runtimeChat?.cancellation,
      ).toMatchObject({
        intentId: reservation.intent.intentId,
        state: "applied",
      });
    } finally {
      recovery?.stop();
      await rm(fixture.directory, {
        recursive: true,
        force: true,
      });
    }
  });
});

async function runtimeCancellationFixture() {
  const directory = await mkdtemp(
    path.join(tmpdir(), "ari-runtime-cancel-reservation-"),
  );
  const store = new AriJsonStore({
    dataDir: directory,
    registryEnvironment: {},
  });
  await store.initialize();
  const project = (await store.listProjects())[0];
  const thread = await store.createThread({
    projectId: project.id,
    mode: "chat",
  });
  const run = await store.createRun({
    projectId: project.id,
    threadId: thread.id,
    objective: "Cancellation reservation fixture",
    status: "running",
  });
  const agentDefinitionId = "agent-definition:cancel-reservation";
  const agentSessionId = "agent-session:cancel-reservation";
  const binding = runtimeBinding();
  await store.mutateRegistry((registry) => {
    registry.runtimeProfiles.push({
      schemaVersion: 2,
      id: binding.runtimeProfileId,
      revision: binding.runtimeProfileRevision,
      displayName: "Codex cancellation runtime",
      enabled: true,
      userDisabled: false,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      kind: "codex-cli",
      availability: "ready",
      supportedRoles: ["main"],
      capabilities: ["chat"],
      workspaceMode: "scoped-folder",
      inputProtocol: "stdin",
      outputProtocol: "jsonl",
      maxSensitivity: "confidential",
    });
    registry.modelProfiles.push({
      schemaVersion: 1,
      id: binding.modelProfileId,
      revision: binding.modelProfileRevision,
      displayName: "Codex cancellation model",
      enabled: true,
      userDisabled: false,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      runtimeProfileId: binding.runtimeProfileId,
      modelId: binding.resolvedModel,
      capabilities: ["chat"],
      reasoningEfforts: ["medium"],
      contextWindowSource: "unknown",
      availability: "verified",
      usageSource: "cli_reported",
    });
    registry.agentDefinitions.push({
      schemaVersion: 2,
      id: agentDefinitionId,
      revision: 1,
      displayName: "Cancellation Agent",
      enabled: true,
      userDisabled: false,
      managedBy: "user",
      createdAt: now,
      updatedAt: now,
      familyId: "agent-family:cancel-reservation",
      isCurrent: true,
      instructionsRef: "instructions:cancel-reservation",
      instructionsHash: "instructions-hash:cancel-reservation",
      roles: ["main"],
      runtimeSelector: {
        allowedRuntimeIds: [binding.runtimeProfileId],
        allowedKinds: ["codex-cli"],
      },
      modelSelector: {
        mode: "manual",
        allowedModelIds: [binding.modelProfileId],
        requiredCapabilities: [],
        fallbackPolicy: "none",
      },
      defaultReasoning: "medium",
      toolAllowlist: [],
      permissionPolicyId: binding.permissionPolicyId,
      workspaceAccess: "read",
      concurrency: 1,
      timeoutMs: 60_000,
      retryLimit: 0,
    });
    registry.agentSessions.push({
      schemaVersion: 1,
      id: agentSessionId,
      revision: 1,
      displayName: "Cancellation Agent session",
      enabled: true,
      userDisabled: false,
      managedBy: "system",
      createdAt: now,
      updatedAt: now,
      projectId: project.id,
      runId: run.id,
      agentDefinitionId,
      agentDefinitionRevision: 1,
      runtimeProfileId: binding.runtimeProfileId,
      runtimeProfileRevision: binding.runtimeProfileRevision,
      modelProfileId: binding.modelProfileId,
      modelProfileRevision: binding.modelProfileRevision,
      state: "running",
      startedAt: now,
    });
  });
  const started = await store.beginRuntimeChat({
    threadId: thread.id,
    responseId: "response:cancel-reservation",
    userContent: "Cancel this Host session.",
    binding,
  });
  const session = runtimeSession({
    projectId: project.id,
    threadId: thread.id,
    agentSessionId,
    binding,
  });
  return {
    directory,
    store,
    thread,
    started,
    session,
    binding,
    agentDefinitionId,
  };
}

async function addPendingCancellation(
  fixture: Awaited<ReturnType<typeof runtimeCancellationFixture>>,
  suffix: string,
) {
  const projectId = fixture.session.projectId;
  const thread = await fixture.store.createThread({
    projectId,
    mode: "chat",
  });
  const run = await fixture.store.createRun({
    projectId,
    threadId: thread.id,
    objective: `Cancellation page fixture ${suffix}`,
    status: "running",
  });
  const agentSessionId = `agent-session:cancel:${suffix}`;
  const binding: RuntimeChatExecutionBinding = {
    ...structuredClone(fixture.binding),
    runtimeSessionId: `runtime-session:cancel:${suffix}`,
  };
  await fixture.store.mutateRegistry((registry) => {
    registry.agentSessions.push({
      schemaVersion: 1,
      id: agentSessionId,
      revision: 1,
      displayName: `Cancellation session ${suffix}`,
      enabled: true,
      userDisabled: false,
      managedBy: "system",
      createdAt: now,
      updatedAt: now,
      projectId,
      runId: run.id,
      agentDefinitionId: fixture.agentDefinitionId,
      agentDefinitionRevision: 1,
      runtimeProfileId: binding.runtimeProfileId,
      runtimeProfileRevision: binding.runtimeProfileRevision,
      modelProfileId: binding.modelProfileId,
      modelProfileRevision: binding.modelProfileRevision,
      state: "running",
      startedAt: now,
    });
  });
  const responseId = `response:cancel:${suffix}`;
  const started = await fixture.store.beginRuntimeChat({
    threadId: thread.id,
    responseId,
    userContent: `Cancel page fixture ${suffix}.`,
    binding,
  });
  const session = runtimeSession({
    projectId,
    threadId: thread.id,
    agentSessionId,
    binding,
  });
  const reservation = await fixture.store.reserveRuntimeCancellation(
    {
      session,
      expectedThreadId: thread.id,
      expectedResponseId: responseId,
    },
    (snapshot) => {
      const current = snapshot.agentDefinitions.find(
        (definition) =>
          definition.id === fixture.agentDefinitionId &&
          definition.isCurrent &&
          definition.enabled,
      );
      if (!current) {
        throw new StoreConflictError("Current policy missing.");
      }
      return {
        currentAgentDefinitionId: current.id,
        currentAgentDefinitionRevision: current.revision,
      };
    },
  );
  return { thread, run, started, session, binding, reservation };
}

async function reserve(
  fixture: Awaited<ReturnType<typeof runtimeCancellationFixture>>,
) {
  return fixture.store.reserveRuntimeCancellation(
    {
      session: fixture.session,
      expectedThreadId: fixture.thread.id,
      expectedResponseId: "response:cancel-reservation",
    },
    (snapshot) => {
      const current = snapshot.agentDefinitions.find(
        (definition) =>
          definition.id === fixture.agentDefinitionId &&
          definition.isCurrent &&
          definition.enabled,
      );
      if (!current) throw new StoreConflictError("Current policy missing.");
      return {
        currentAgentDefinitionId: current.id,
        currentAgentDefinitionRevision: current.revision,
      };
    },
  );
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for cancellation recovery.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function intentMutation(intent: {
  intentId: string;
  runtimeSessionId: string;
  generation: number;
  policyProofHash: string;
}) {
  return {
    intentId: intent.intentId,
    runtimeSessionId: intent.runtimeSessionId,
    generation: intent.generation,
    policyProofHash: intent.policyProofHash,
  };
}

function runtimeBinding(): RuntimeChatExecutionBinding {
  return {
    schemaVersion: 1,
    runtimeSessionId: "runtime-session:cancel-reservation",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile:cancel-reservation",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile:cancel-reservation",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-binding:cancel-reservation",
    permissionPolicyId: "policy:default:ask",
    permissionPolicyHash: "a".repeat(64),
    providerId: "codex",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "medium",
    resolvedReasoning: "medium",
    promptHash: "b".repeat(64),
    promptByteCount: 25,
  };
}

function runtimeSession(input: {
  projectId: string;
  threadId: string;
  agentSessionId: string;
  binding: RuntimeChatExecutionBinding;
}): RuntimeSessionRecordDto {
  return {
    sessionId: input.binding.runtimeSessionId,
    runtimeKind: input.binding.runtimeKind,
    resultConsumer: "ari-runtime-chat-v1",
    projectId: input.projectId,
    threadId: input.threadId,
    agentSessionId: input.agentSessionId,
    runtimeProfileId: input.binding.runtimeProfileId,
    runtimeProfileRevision: input.binding.runtimeProfileRevision,
    modelProfileId: input.binding.modelProfileId,
    modelProfileRevision: input.binding.modelProfileRevision,
    requestedModel: input.binding.requestedModel,
    resolvedModel: input.binding.resolvedModel,
    requestedReasoning: input.binding.requestedReasoning,
    resolvedReasoning: input.binding.resolvedReasoning,
    workspaceBindingId: input.binding.workspaceBindingId,
    permissionPolicyId: input.binding.permissionPolicyId,
    permissionPolicyHash: input.binding.permissionPolicyHash,
    effectiveSandbox: "read-only",
    promptHash: input.binding.promptHash,
    promptByteCount: input.binding.promptByteCount,
    generation: input.binding.generation,
    state: "running",
    version: 4,
    lastOutputSequence: 0,
    outputCheckpoint: { sequence: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

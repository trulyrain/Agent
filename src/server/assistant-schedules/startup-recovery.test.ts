import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assistantScheduleScopeOperationStatusParamsSchema,
} from "@/agent-host/schedules/assistant-schedule-scope-protocol";
import type { AgentHostClient } from "@/server/agent-host/client";
import { ProviderGateway } from "@/server/providers/gateway";
import { AriRuntime } from "@/server/runtime";
import {
  AriJsonStore,
  StoreConflictError,
} from "@/server/store";
import type { AriStoreData, Thread } from "@/core/types";

import {
  AssistantScheduleScopeFenceError,
  type PendingScopeRecoveryResult,
} from "./scope-fence-coordinator";
import {
  expiredThreadPurgeIdentity,
  recoverAssistantScheduleScopesAndPurgeExpiredThreads,
  type AssistantScheduleStartupRecoveryOperations,
} from "./startup-recovery";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const THREAD_A = "20000000-0000-4000-8000-000000000001";
const THREAD_B = "20000000-0000-4000-8000-000000000002";
const NOW = "2026-08-05T12:00:00.000Z";
const tempDirectories: string[] = [];

afterEach(async () => {
  for (const directory of tempDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("assistant Schedule startup recovery", () => {
  it("uses a content-free, restart-stable UUID and request digest", () => {
    const source = temporaryThread(THREAD_A);
    const first = expiredThreadPurgeIdentity(source);
    const replay = expiredThreadPurgeIdentity({
      ...source,
      title: "A different private title",
      pinnedAt: NOW,
      lastMessageAt: NOW,
    });

    expect(replay).toEqual(first);
    expect(first.operationId).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u,
    );
    expect(first.requestIntentHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(assistantScheduleScopeOperationStatusParamsSchema.parse({
      operationId: first.operationId,
    })).toEqual({ operationId: first.operationId });
    expect(expiredThreadPurgeIdentity({
      ...source,
      updatedAt: "2026-08-05T11:01:00.000Z",
    })).not.toEqual(first);
  });

  it("skips pending recovery and every purge when Host is not configured", async () => {
    const harness = startupHarness([temporaryThread(THREAD_A)]);

    const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
      { store: harness.store, now: NOW },
      harness.operations,
    );

    expect(result).toEqual({
      hostState: "not-configured",
      expiredCandidates: 0,
      purgedThreadIds: [],
      skippedThreadIds: [],
    });
    expect(harness.operations.recoverPending).not.toHaveBeenCalled();
    expect(harness.store.purgeExpiredTemporaryThread).not.toHaveBeenCalled();
  });

  it("keeps cleanup fail-closed when Host pending recovery is unavailable", async () => {
    const harness = startupHarness([temporaryThread(THREAD_A)]);
    harness.operations.recoverPending = vi.fn(async () => {
      throw new Error("host unavailable");
    });

    const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
      { store: harness.store, host: fakeHost(), now: NOW },
      harness.operations,
    );

    expect(result.hostState).toBe("unavailable");
    expect(result.expiredCandidates).toBe(0);
    expect(harness.operations.coordinateThread).not.toHaveBeenCalled();
    expect(harness.store.purgeExpiredTemporaryThread).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps Provider startup after ordered normalization and Host recovery (unavailable=%s)",
    async (hostUnavailable) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "ari-startup-"));
      tempDirectories.push(directory);
      const store = new AriJsonStore({
        dataDir: directory,
        defaultProjectName: "Startup Test",
      });
      const order: string[] = [];
      const normalizeRuns = store.normalizeInterruptedRuns.bind(store);
      const normalizeMessages = store.normalizeInterruptedMessages.bind(store);
      const registrySnapshot = store.registrySnapshot.bind(store);
      vi.spyOn(store, "normalizeInterruptedRuns").mockImplementation(async () => {
        order.push("normalize-runs");
        return normalizeRuns();
      });
      vi.spyOn(store, "normalizeInterruptedMessages").mockImplementation(
        async () => {
          order.push("normalize-messages");
          return normalizeMessages();
        },
      );
      vi.spyOn(store, "registrySnapshot").mockImplementation(async () => {
        order.push("provider-sync");
        return registrySnapshot();
      });
      const host = {
        beginAssistantScheduleScopeRecovery: vi.fn(async () => ({
          acquired: true,
          epoch: 1,
          expiresAt: "2026-08-05T12:01:00.000Z",
        })),
        renewAssistantScheduleScopeRecovery: vi.fn(async () => ({
          acquired: true,
          epoch: 1,
          expiresAt: "2026-08-05T12:01:00.000Z",
        })),
        endAssistantScheduleScopeRecovery: vi.fn(async () => ({
          acquired: false,
        })),
        listPendingAssistantScheduleScopes: vi.fn(async () => {
          order.push("host-recovery");
          if (hostUnavailable) throw new Error("Host unavailable");
          return { scopes: [] };
        }),
      } as unknown as AgentHostClient;
      const runtime = new AriRuntime({
        store,
        gateway: new ProviderGateway([]),
        agentHostClient: host,
        // Avoid starting the unrelated scheduled execution poller in this
        // focused startup-order test.
        durableWorkCoordinator: {} as never,
      });

      await expect(runtime.initialize()).resolves.toBeUndefined();
      await expect(runtime.providerStatuses()).resolves.toEqual([]);

      expect(order.slice(0, 4)).toEqual([
        "normalize-runs",
        "normalize-messages",
        "host-recovery",
        "provider-sync",
      ]);
    },
  );

  it.each([
    ["source", "aborted"],
    ["target", "committed"],
  ] as const)(
    "finishes a pending %s recovery before beginning expired cleanup",
    async (_state, disposition) => {
      const order: string[] = [];
      const harness = startupHarness([temporaryThread(THREAD_A)]);
      harness.operations.recoverPending = vi.fn(async () => {
        order.push(`recover:${disposition}`);
        return pendingResult(disposition);
      });
      harness.operations.coordinateThread = vi.fn(async (input) => {
        order.push("coordinate");
        expect(input.action).toBe("expiry-purge");
        await input.mutate({
          operationId: input.operationId,
          expectedUpdatedAt: input.expectedUpdatedAt,
          source: { thread: temporaryThread(THREAD_A) },
          target: { thread: null },
        });
        return {
          result: THREAD_A,
          recoveredStoreResponse: false,
          hostReplayed: false,
        };
      });

      const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
        { store: harness.store, host: fakeHost(), now: NOW },
        harness.operations,
      );

      expect(order).toEqual([`recover:${disposition}`, "coordinate"]);
      expect(result.pending?.resolved[0]?.disposition).toBe(disposition);
      expect(result.purgedThreadIds).toEqual([THREAD_A]);
    },
  );

  it("passes the captured Thread revision to strict CAS and skips a startup race", async () => {
    const thread = temporaryThread(THREAD_A);
    const harness = startupHarness([thread]);
    harness.store.purgeExpiredTemporaryThread.mockImplementationOnce(
      async (_id, input) => {
        expect(input.expectedUpdatedAt).toBe(thread.updatedAt);
        throw new StoreConflictError("Thread changed after startup snapshot.");
      },
    );

    const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
      { store: harness.store, host: fakeHost(), now: NOW },
      harness.operations,
    );

    expect(result.hostState).toBe("ready");
    expect(result.purgedThreadIds).toEqual([]);
    expect(result.skippedThreadIds).toEqual([THREAD_A]);
  });

  it("does not delete an active Runtime Chat, active Work, or a no-longer-expired Thread", async () => {
    const activeChat = temporaryThread(THREAD_A);
    const activeWork = temporaryThread(THREAD_B);
    const future = temporaryThread(
      "20000000-0000-4000-8000-000000000003",
      { expiresAt: "2026-08-06T00:00:00.000Z" },
    );
    const harness = startupHarness([activeChat, activeWork, future]);
    harness.store.purgeExpiredTemporaryThread
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new StoreConflictError(
        "An expired temporary chat still has active Work.",
      ));

    const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
      { store: harness.store, host: fakeHost(), now: NOW },
      harness.operations,
    );

    expect(result.expiredCandidates).toBe(2);
    expect(result.purgedThreadIds).toEqual([]);
    expect(result.skippedThreadIds).toEqual([THREAD_A, THREAD_B]);
    expect(harness.store.purgeExpiredTemporaryThread).toHaveBeenCalledTimes(2);
    expect(harness.operations.coordinateThread).toHaveBeenCalledTimes(2);
    const coordinateThread = vi.mocked(harness.operations.coordinateThread);
    expect(coordinateThread.mock.calls.map(([input]) => input.action))
      .toEqual(["expiry-purge", "expiry-purge"]);
  });

  it.each([
    new Error("Host transport unavailable"),
    new AssistantScheduleScopeFenceError(
      "host_reconciliation_required",
      "Host reconciliation is required.",
      503,
    ),
  ])("stops preparing later purges after a Host boundary failure", async (failure) => {
    const harness = startupHarness([
      temporaryThread(THREAD_A),
      temporaryThread(THREAD_B),
    ]);
    harness.operations.coordinateThread = vi.fn(async () => {
      throw failure;
    });

    const result = await recoverAssistantScheduleScopesAndPurgeExpiredThreads(
      { store: harness.store, host: fakeHost(), now: NOW },
      harness.operations,
    );

    expect(result.hostState).toBe("unavailable");
    expect(result.skippedThreadIds).toEqual([THREAD_A]);
    expect(harness.operations.coordinateThread).toHaveBeenCalledTimes(1);
    expect(harness.store.purgeExpiredTemporaryThread).not.toHaveBeenCalled();
  });
});

function startupHarness(threads: Thread[]) {
  const store = {
    snapshot: vi.fn(async () => ({ threads } as AriStoreData)),
    purgeExpiredTemporaryThread: vi.fn<(
      id: string,
      input: { expectedUpdatedAt: string; now?: string },
    ) => Promise<boolean>>(async () => true),
  };
  const operations: AssistantScheduleStartupRecoveryOperations = {
    recoverPending: vi.fn(async () => pendingResult()),
    coordinateThread: vi.fn(async (input) => {
      const source = threads.find((thread) => thread.id === input.threadId)!;
      await input.mutate({
        operationId: input.operationId,
        expectedUpdatedAt: input.expectedUpdatedAt,
        source: { thread: source },
        target: { thread: null },
      });
      return {
        result: input.threadId,
        recoveredStoreResponse: false,
        hostReplayed: false,
      };
    }),
  };
  return { store, operations };
}

function pendingResult(
  disposition?: "committed" | "aborted",
): PendingScopeRecoveryResult {
  return {
    resolved: disposition
      ? [{ scopeKind: "thread", scopeId: THREAD_A, disposition }]
      : [],
    unresolved: [],
    pages: 1,
  };
}

function fakeHost(): AgentHostClient {
  return {} as AgentHostClient;
}

function temporaryThread(
  id: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    projectId: PROJECT_ID,
    title: "Temporary Chat",
    mode: "chat",
    status: "active",
    temporary: true,
    expiresAt: "2026-08-05T10:00:00.000Z",
    createdAt: "2026-08-05T09:00:00.000Z",
    updatedAt: "2026-08-05T11:00:00.000Z",
    ...overrides,
  };
}

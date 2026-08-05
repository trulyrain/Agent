import { Buffer } from "node:buffer";

import { payloadHash } from "@/agent-host/canonical";
import type { Thread } from "@/core/types";
import type { AgentHostClient } from "@/server/agent-host/client";
import {
  StoreConflictError,
  StoreNotFoundError,
} from "@/server/store";

import {
  AssistantScheduleScopeFenceError,
  coordinateThreadAssistantScheduleScopeMutation,
  recoverPendingAssistantScheduleScopes,
  type AssistantScheduleScopeFenceDependencies,
  type PendingScopeRecoveryResult,
  type ScopeMutationOutcome,
  type ThreadScopeMutationInput,
} from "./scope-fence-coordinator";

type AssistantScheduleStartupStore =
  AssistantScheduleScopeFenceDependencies["store"] & {
  purgeExpiredTemporaryThread(
    id: string,
    input: { expectedUpdatedAt: string; now?: string },
  ): Promise<boolean>;
};

type StartupThreadMutationInput = ThreadScopeMutationInput<string>;

export interface AssistantScheduleStartupRecoveryOperations {
  recoverPending(
    dependencies: AssistantScheduleScopeFenceDependencies,
  ): Promise<PendingScopeRecoveryResult>;
  coordinateThread(
    input: StartupThreadMutationInput,
    dependencies: AssistantScheduleScopeFenceDependencies,
  ): Promise<ScopeMutationOutcome<string>>;
}

export interface AssistantScheduleStartupRecoveryResult {
  hostState: "not-configured" | "ready" | "unavailable";
  pending?: PendingScopeRecoveryResult;
  expiredCandidates: number;
  purgedThreadIds: string[];
  skippedThreadIds: string[];
}

const defaultOperations: AssistantScheduleStartupRecoveryOperations = {
  recoverPending: recoverPendingAssistantScheduleScopes,
  coordinateThread: coordinateThreadAssistantScheduleScopeMutation,
};

/**
 * Reconciles the Host's durable lifecycle fences before deleting expired
 * temporary Threads. Host failures are deliberately contained so Chat and
 * Provider initialization remain available, while no unfenced Store mutation
 * is attempted.
 */
export async function recoverAssistantScheduleScopesAndPurgeExpiredThreads(
  input: {
    store: AssistantScheduleStartupStore;
    host?: AgentHostClient;
    now?: string;
  },
  operations: AssistantScheduleStartupRecoveryOperations = defaultOperations,
): Promise<AssistantScheduleStartupRecoveryResult> {
  const emptyResult = {
    expiredCandidates: 0,
    purgedThreadIds: [],
    skippedThreadIds: [],
  };
  if (!input.host) {
    return { hostState: "not-configured", ...emptyResult };
  }

  const dependencies: AssistantScheduleScopeFenceDependencies = {
    store: input.store,
    host: input.host,
  };
  let pending: PendingScopeRecoveryResult;
  try {
    pending = await operations.recoverPending(dependencies);
  } catch {
    // A Host outage or an unresolved recovery boundary must not make the
    // non-Schedule Ari surfaces unavailable. Skipping all purges keeps the
    // Store fail-closed until a later startup can reconcile the Host first.
    return { hostState: "unavailable", ...emptyResult };
  }

  const now = input.now ?? new Date().toISOString();
  const snapshot = await input.store.snapshot();
  const candidates = snapshot.threads
    .filter((thread) => isExpiredTemporaryThread(thread, now))
    .sort((left, right) => left.id.localeCompare(right.id));
  const result: AssistantScheduleStartupRecoveryResult = {
    hostState: "ready",
    pending,
    expiredCandidates: candidates.length,
    purgedThreadIds: [],
    skippedThreadIds: [],
  };

  for (const thread of candidates) {
    const identity = expiredThreadPurgeIdentity(thread);
    try {
      await operations.coordinateThread({
        operationId: identity.operationId,
        requestIntentHash: identity.requestIntentHash,
        threadId: thread.id,
        expectedUpdatedAt: thread.updatedAt,
        action: "expiry-purge",
        planTarget: () => ({ thread: null }),
        mutate: async ({ expectedUpdatedAt }) => {
          const purged = await input.store.purgeExpiredTemporaryThread(
            thread.id,
            { expectedUpdatedAt, now },
          );
          if (!purged) {
            throw new StoreConflictError(
              "The expired temporary Thread is no longer eligible for startup cleanup.",
            );
          }
        },
        resultFromTarget: () => thread.id,
      }, dependencies);
      result.purgedThreadIds.push(thread.id);
    } catch (error) {
      result.skippedThreadIds.push(thread.id);
      if (!isSafePerThreadSkip(error)) {
        // Do not prepare more lifecycle mutations after Host availability or
        // commit durability becomes uncertain during this startup pass.
        result.hostState = "unavailable";
        break;
      }
    }
  }
  return result;
}

/** Content-free and restart-stable identity for one exact Store revision. */
export function expiredThreadPurgeIdentity(thread: Thread): {
  operationId: string;
  requestIntentHash: string;
} {
  const intent = {
    schemaVersion: 1,
    source: "ari-startup-recovery",
    action: "expiry-purge",
    reason: "expired-temporary-thread",
    threadId: thread.id,
    projectId: thread.projectId,
    expectedUpdatedAt: thread.updatedAt,
    expiresAt: thread.expiresAt ?? null,
  } as const;
  const requestIntentHash = payloadHash(intent);
  return {
    operationId: digestUuid(payloadHash({
      namespace: "ari-expired-temporary-thread-purge",
      requestIntentHash,
    })),
    requestIntentHash,
  };
}

function isExpiredTemporaryThread(thread: Thread, now: string): boolean {
  return Boolean(
    thread.temporary &&
    thread.expiresAt &&
    thread.expiresAt <= now,
  );
}

function digestUuid(digest: string): string {
  const bytes = Buffer.from(digest.slice(0, 32), "hex");
  // RFC 4122 variant with the deterministic UUIDv5 version marker. The hash
  // remains SHA-256; only the wire-compatible UUID marker is applied.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function isSafePerThreadSkip(error: unknown): boolean {
  return error instanceof StoreConflictError ||
    error instanceof StoreNotFoundError ||
    (error instanceof AssistantScheduleScopeFenceError &&
      error.status === 409);
}

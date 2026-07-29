import {
  runtimeTerminalAckParamsSchema,
  runtimeTerminalDeliveryClaimSchema,
  type RuntimeSessionGetParams,
  type RuntimeSessionGetResult,
  type RuntimeSessionRecordDto,
  type RuntimeTerminalAckParams,
  type RuntimeTerminalAckResult,
  type RuntimeTerminalClaimDueParams,
  type RuntimeTerminalClaimDueResult,
  type RuntimeTerminalConsumerStatusParams,
  type RuntimeTerminalConsumerStatusResult,
  type RuntimeTerminalDeferParams,
  type RuntimeTerminalDeferResult,
  type RuntimeTerminalDeliveryClaim,
  type RuntimeTerminalFailureCode,
} from "@/agent-host/protocol";
import type {
  AriStoreData,
  Message,
  RuntimeChatExecutionBinding,
  RuntimeChatReportedUsage,
} from "@/core/types";
import {
  StoreConflictError,
  StoreNotFoundError,
  StoreValidationError,
  type ReconcileRuntimeChatTerminalInput,
  type ReconcileRuntimeChatTerminalResult,
  type RuntimeChatTerminal,
} from "@/server/store";
import { AgentHostClientError } from "./client";
import { runtimeSessionMatchesBinding } from "./runtime-session-provenance";

const TERMINAL_CONSUMER_ID = "ari-runtime-chat-v1" as const;
const DEFAULT_PAGE_LIMIT = 25;
const DEFAULT_CLAIM_LEASE_MS = 30_000;

export interface RuntimeTerminalConsumerStore {
  snapshot(): Promise<AriStoreData>;
  reconcileRuntimeChatTerminal(
    input: ReconcileRuntimeChatTerminalInput,
  ): Promise<ReconcileRuntimeChatTerminalResult>;
}

export interface RuntimeTerminalConsumerClient {
  claimDueRuntimeTerminalDeliveries(
    params: RuntimeTerminalClaimDueParams,
  ): Promise<RuntimeTerminalClaimDueResult>;
  acknowledgeRuntimeTerminalDelivery(
    params: RuntimeTerminalAckParams,
  ): Promise<RuntimeTerminalAckResult>;
  deferRuntimeTerminalDelivery(
    params: RuntimeTerminalDeferParams,
  ): Promise<RuntimeTerminalDeferResult>;
  getRuntimeTerminalConsumerStatus(
    params: RuntimeTerminalConsumerStatusParams,
  ): Promise<RuntimeTerminalConsumerStatusResult>;
  getRuntimeSession(
    params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult>;
}

export interface RuntimeTerminalConsumerReconciliationOptions {
  limit?: number;
  claimLeaseMs?: number;
}

export interface RuntimeTerminalConsumerReconciliationResult {
  claimed: number;
  reconciled: number;
  replayed: number;
  acknowledged: number;
  deferred: number;
  hasMore: boolean;
}

export type RuntimeTerminalConsumerGlobalFailureCode =
  | "claim_page_invalid"
  | "claim_tuple_invalid"
  | "host_unavailable";

/**
 * A deliberately aggregate, identifier-free failure. Host/client exception
 * messages are not retained because they can contain internal identifiers.
 */
export class RuntimeTerminalConsumerGlobalError extends Error {
  constructor(readonly code: RuntimeTerminalConsumerGlobalFailureCode) {
    super("Runtime terminal consumer could not complete this page.");
    this.name = "RuntimeTerminalConsumerGlobalError";
  }
}

/**
 * Store-first consumer for the dedicated Runtime terminal delivery ledger.
 *
 * It has no generic outbox dependency and intentionally has no background
 * activation. Each exact claim is either committed to Ari before the matching
 * ack, or deterministically deferred so later claims in the same page can
 * continue.
 */
export class RuntimeTerminalConsumerReconciler {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: RuntimeTerminalConsumerStore,
    private readonly host: RuntimeTerminalConsumerClient,
    private readonly workerOwnerId: string,
  ) {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(workerOwnerId)
    ) {
      throw new TypeError(
        "Runtime terminal consumer owner configuration is invalid.",
      );
    }
  }

  reconcilePage(
    options: RuntimeTerminalConsumerReconciliationOptions = {},
  ): Promise<RuntimeTerminalConsumerReconciliationResult> {
    const task = this.tail.then(() => this.reconcilePageOnce(options));
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async consumerStatus(): Promise<RuntimeTerminalConsumerStatusResult> {
    return this.callHost(() =>
      this.host.getRuntimeTerminalConsumerStatus({
        consumerId: TERMINAL_CONSUMER_ID,
      }),
    );
  }

  private async reconcilePageOnce(
    options: RuntimeTerminalConsumerReconciliationOptions,
  ): Promise<RuntimeTerminalConsumerReconciliationResult> {
    const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
    const claimLeaseMs =
      options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    assertPageOptions(limit, claimLeaseMs);

    const page = await this.callHost(() =>
      this.host.claimDueRuntimeTerminalDeliveries({
        consumerId: TERMINAL_CONSUMER_ID,
        workerOwnerId: this.workerOwnerId,
        limit,
        claimLeaseMs,
      }),
    );
    if (
      page.consumerId !== TERMINAL_CONSUMER_ID ||
      page.protocolVersion !== 1 ||
      !Number.isSafeInteger(page.consumerVersion) ||
      page.consumerVersion < 1 ||
      !Array.isArray(page.deliveries) ||
      page.deliveries.length > limit
    ) {
      throw new RuntimeTerminalConsumerGlobalError(
        "claim_page_invalid",
      );
    }

    const result: RuntimeTerminalConsumerReconciliationResult = {
      claimed: page.deliveries.length,
      reconciled: 0,
      replayed: 0,
      acknowledged: 0,
      deferred: 0,
      hasMore: page.deliveries.length === limit,
    };

    for (const candidate of page.deliveries) {
      const tuple = parseClaimTuple(candidate);
      const parsed = runtimeTerminalDeliveryClaimSchema.safeParse(
        candidate,
      );
      if (!parsed.success) {
        await this.defer(tuple, "malformed_payload");
        result.deferred += 1;
        continue;
      }
      if (parsed.data.claimOwnerId !== this.workerOwnerId) {
        throw new RuntimeTerminalConsumerGlobalError(
          "claim_page_invalid",
        );
      }

      try {
        const storeResult = await this.reconcileClaim(parsed.data);
        await this.callHost(() =>
          this.host.acknowledgeRuntimeTerminalDelivery(tuple),
        );
        result.acknowledged += 1;
        if (storeResult.replayed) result.replayed += 1;
        else result.reconciled += 1;
      } catch (error) {
        if (error instanceof RuntimeTerminalConsumerGlobalError) {
          throw error;
        }
        const failureCode = classifyEventFailure(error);
        await this.defer(tuple, failureCode);
        result.deferred += 1;
      }
    }

    return result;
  }

  private async reconcileClaim(
    claim: RuntimeTerminalDeliveryClaim,
  ): Promise<ReconcileRuntimeChatTerminalResult> {
    if (
      claim.consumerId !== TERMINAL_CONSUMER_ID ||
      claim.resultConsumer !== TERMINAL_CONSUMER_ID
    ) {
      throw new TerminalEventError("provenance_mismatch");
    }

    const { session } = await this.readSession(claim.aggregateId);
    assertTerminalSession(claim, session);

    let snapshot: AriStoreData;
    try {
      snapshot = await this.store.snapshot();
    } catch {
      throw new TerminalEventError("store_io_transient");
    }
    const context = runtimeChatContext(
      snapshot,
      session.sessionId,
      session.generation,
    );
    if (
      context.binding.schemaVersion !== 2 ||
      session.runId !== undefined ||
      session.taskId !== undefined ||
      session.attemptId !== context.responseId ||
      session.effectiveSandbox !== "read-only" ||
      !runtimeSessionMatchesBinding(
        session,
        context.binding,
        {
          projectId: context.threadProjectId,
          threadId: context.assistant.threadId,
        },
      )
    ) {
      throw new TerminalEventError("provenance_mismatch");
    }

    const terminal = terminalResult(session);
    try {
      return await this.store.reconcileRuntimeChatTerminal({
        schemaVersion: 1,
        binding: context.binding,
        outboxEventId: claim.eventId,
        terminalSessionVersion: claim.aggregateVersion,
        terminal,
      });
    } catch (error) {
      if (error instanceof StoreNotFoundError) {
        throw new TerminalEventError("binding_missing");
      }
      if (error instanceof StoreConflictError) {
        throw new TerminalEventError("version_mismatch");
      }
      if (error instanceof StoreValidationError) {
        throw new TerminalEventError("malformed_payload");
      }
      throw new TerminalEventError("store_io_transient");
    }
  }

  private async defer(
    tuple: RuntimeTerminalAckParams,
    failureCode: RuntimeTerminalFailureCode,
  ): Promise<void> {
    await this.callHost(() =>
      this.host.deferRuntimeTerminalDelivery({
        ...tuple,
        failureCode,
      }),
    );
  }

  private async readSession(
    sessionId: string,
  ): Promise<RuntimeSessionGetResult> {
    try {
      return await this.host.getRuntimeSession({ sessionId });
    } catch (error) {
      if (
        error instanceof AgentHostClientError &&
        error.status === 404
      ) {
        throw new TerminalEventError("provenance_mismatch");
      }
      throw new RuntimeTerminalConsumerGlobalError(
        "host_unavailable",
      );
    }
  }

  private async callHost<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof RuntimeTerminalConsumerGlobalError) {
        throw error;
      }
      throw new RuntimeTerminalConsumerGlobalError(
        "host_unavailable",
      );
    }
  }
}

class TerminalEventError extends Error {
  constructor(readonly failureCode: RuntimeTerminalFailureCode) {
    super("Runtime terminal delivery requires a bounded retry.");
    this.name = "TerminalEventError";
  }
}

function parseClaimTuple(
  candidate: unknown,
): RuntimeTerminalAckParams {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    Array.isArray(candidate)
  ) {
    throw new RuntimeTerminalConsumerGlobalError(
      "claim_tuple_invalid",
    );
  }
  const record = candidate as Record<string, unknown>;
  const parsed = runtimeTerminalAckParamsSchema.safeParse({
    consumerId: record.consumerId,
    outboxSequence: record.outboxSequence,
    eventId: record.eventId,
    aggregateId: record.aggregateId,
    aggregateVersion: record.aggregateVersion,
    claimOwnerId: record.claimOwnerId,
    claimNonce: record.claimNonce,
    deliveryVersion: record.deliveryVersion,
  });
  if (!parsed.success) {
    throw new RuntimeTerminalConsumerGlobalError(
      "claim_tuple_invalid",
    );
  }
  return parsed.data;
}

function classifyEventFailure(
  error: unknown,
): RuntimeTerminalFailureCode {
  if (error instanceof TerminalEventError) {
    return error.failureCode;
  }
  return "store_io_transient";
}

function assertTerminalSession(
  claim: RuntimeTerminalDeliveryClaim,
  session: RuntimeSessionRecordDto,
): void {
  if (
    session.resultConsumer !== TERMINAL_CONSUMER_ID ||
    claim.aggregateId !== session.sessionId ||
    claim.aggregateVersion !== session.version ||
    claim.payload.sessionId !== session.sessionId ||
    claim.payload.generation !== session.generation ||
    claim.payload.state !== session.state
  ) {
    throw new TerminalEventError("provenance_mismatch");
  }
  if (
    claim.payload.exitCode !== session.exitCode ||
    ("failureCode" in claim.payload
      ? claim.payload.failureCode
      : undefined) !== session.failureCode
  ) {
    throw new TerminalEventError("version_mismatch");
  }
  if (
    session.state !== "completed" &&
    session.state !== "failed" &&
    session.state !== "cancelled" &&
    session.state !== "interrupted"
  ) {
    throw new TerminalEventError("malformed_payload");
  }
  if (
    session.state === "completed" &&
    (!session.sanitizedFinalResponse ||
      !session.sanitizedFinalResponse.text.trim())
  ) {
    throw new TerminalEventError("malformed_payload");
  }
}

function runtimeChatContext(
  data: AriStoreData,
  sessionId: string,
  generation: number,
): {
  assistant: Message;
  binding: RuntimeChatExecutionBinding;
  threadProjectId: string;
  responseId: string;
} {
  const matching = data.messages.filter(
    (message) =>
      message.role === "assistant" &&
      message.runtimeChat?.messageKind === "response" &&
      message.runtimeChat.execution.runtimeSessionId === sessionId &&
      message.runtimeChat.execution.generation === generation,
  );
  const assistant = matching[0];
  const runtimeChat = assistant?.runtimeChat;
  if (
    matching.length !== 1 ||
    !assistant ||
    !runtimeChat ||
    runtimeChat.execution.schemaVersion !== 2
  ) {
    throw new TerminalEventError("binding_missing");
  }
  const thread = data.threads.find(
    (item) => item.id === assistant.threadId,
  );
  if (!thread) {
    throw new TerminalEventError("binding_missing");
  }
  return {
    assistant,
    binding: structuredClone(runtimeChat.execution),
    threadProjectId: thread.projectId,
    responseId: runtimeChat.responseId,
  };
}

function terminalResult(
  session: RuntimeSessionRecordDto,
): RuntimeChatTerminal {
  const usage: RuntimeChatReportedUsage = structuredClone(
    session.sanitizedReportedUsage ?? { source: "unavailable" },
  );
  switch (session.state) {
    case "completed":
      if (!session.sanitizedFinalResponse) {
        throw new TerminalEventError("malformed_payload");
      }
      return {
        schemaVersion: 1,
        state: "completed",
        sanitizedFinalText: session.sanitizedFinalResponse.text,
        usage,
      };
    case "failed":
      if (!session.failureCode) {
        throw new TerminalEventError("malformed_payload");
      }
      return {
        schemaVersion: 1,
        state: "failed",
        failureCode: session.failureCode,
        usage,
      };
    case "cancelled":
      return {
        schemaVersion: 1,
        state: "cancelled",
        usage,
      };
    case "interrupted":
      return {
        schemaVersion: 1,
        state: "interrupted",
        usage,
      };
    default:
      throw new TerminalEventError("malformed_payload");
  }
}

function assertPageOptions(
  limit: number,
  claimLeaseMs: number,
): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 2 ||
    limit > 100 ||
    !Number.isSafeInteger(claimLeaseMs) ||
    claimLeaseMs < 1_000 ||
    claimLeaseMs > 5 * 60_000
  ) {
    throw new TypeError(
      "Runtime terminal consumer page options are invalid.",
    );
  }
}

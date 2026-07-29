import type {
  RuntimeSessionGetParams,
  RuntimeSessionGetResult,
} from "@/agent-host/protocol";
import {
  type AriJsonStore,
  type RuntimeCancellationRecoveryCursor,
  StoreConflictError,
} from "@/server/store";
import {
  cancelRuntimeSessionWithPolicy,
  type RuntimeCancellationPolicyClient,
} from "./cancel-policy";
import { AgentHostClientError } from "./client";

const DEFAULT_RECOVERY_INTERVAL_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
// Agent Host refuses more than 1,000 active Runtime sessions. Scanning the
// same upper bound keeps each recovery round bounded. A round-robin cursor
// advances even when an item fails, so a smaller configured page cannot
// permanently starve newer intents.
const DEFAULT_RECOVERY_LIMIT = 1_000;

export interface RuntimeCancellationRecoveryClient
  extends RuntimeCancellationPolicyClient {
  getRuntimeSession(
    params: RuntimeSessionGetParams,
  ): Promise<RuntimeSessionGetResult>;
}

export interface RuntimeCancellationRecoveryResult {
  scanned: number;
  attempted: number;
  recovered: number;
  failed: number;
  deferred: number;
  hasMore: boolean;
  skipped: boolean;
}

export interface RuntimeCancellationRecoveryOptions {
  intervalMs?: number;
  maxBackoffMs?: number;
  limit?: number;
  now?: () => number;
}

export interface RuntimeCancellationRecoveryStatus {
  stopped: boolean;
  running: boolean;
  retryScheduled: boolean;
  scheduledRetryAt?: number;
  scheduledRetryDelayMs?: number;
  consecutiveRetryRounds: number;
  lastStartedAt?: number;
  lastCompletedAt?: number;
  lastResult?: RuntimeCancellationRecoveryResult;
}

/**
 * Bounded, single-flight recovery for the Web half of Runtime cancellation.
 *
 * It does not start a Runtime or a model process. It only resumes cancellation
 * intents already persisted by Ari and reuses the generation-stable Host
 * idempotency key through cancelRuntimeSessionWithPolicy.
 */
export class RuntimeCancellationRecoveryWorker {
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly limit: number;
  private readonly now: () => number;
  private nextRunAt = 0;
  private cursor?: RuntimeCancellationRecoveryCursor;
  private inFlight?: Promise<RuntimeCancellationRecoveryResult>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelayMs = 0;
  private scheduledRetryAt?: number;
  private scheduledRetryDelayMs?: number;
  private consecutiveRetryRounds = 0;
  private lastStartedAt?: number;
  private lastCompletedAt?: number;
  private lastResult?: RuntimeCancellationRecoveryResult;
  private wakeAfterFlight = false;
  private stopped = false;

  constructor(
    private readonly store: AriJsonStore,
    private readonly host: RuntimeCancellationRecoveryClient,
    options: RuntimeCancellationRecoveryOptions = {},
  ) {
    this.intervalMs =
      options.intervalMs ?? DEFAULT_RECOVERY_INTERVAL_MS;
    this.maxBackoffMs =
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.limit = options.limit ?? DEFAULT_RECOVERY_LIMIT;
    this.now = options.now ?? Date.now;
    this.retryDelayMs = this.intervalMs;
    assertRecoveryOptions(
      this.intervalMs,
      this.maxBackoffMs,
      this.limit,
    );
  }

  recoverDue(
    options: { force?: boolean } = {},
  ): Promise<RuntimeCancellationRecoveryResult> {
    if (this.stopped) {
      return Promise.resolve(emptyRecoveryResult(true));
    }
    if (this.inFlight) {
      if (options.force) this.wakeAfterFlight = true;
      return this.inFlight;
    }
    const startedAt = this.now();
    if (!options.force && startedAt < this.nextRunAt) {
      return Promise.resolve(emptyRecoveryResult(true));
    }
    this.clearRetryTimer();
    this.nextRunAt = startedAt + this.intervalMs;
    this.lastStartedAt = startedAt;
    const task = this.recoverOnce();
    this.inFlight = task;
    void task.then(
      (result) => {
        this.finishRun(task, result);
      },
      () => {
        this.finishRun(task);
      },
    );
    return task;
  }

  /**
   * Requests an immediate best-effort pass. If another pass is already
   * running, one follow-up pass is queued so an intent committed during the
   * in-flight snapshot cannot be missed.
   */
  wake(): void {
    if (this.stopped) return;
    this.nextRunAt = 0;
    if (this.inFlight) {
      this.wakeAfterFlight = true;
      return;
    }
    this.clearRetryTimer();
    void this.recoverDue({ force: true }).catch(() => undefined);
  }

  /**
   * Stops future retry timers without attempting to abort a Store mutation or
   * Host request already in flight. Its completion handler observes stopped
   * and cannot re-arm a timer.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.wakeAfterFlight = false;
    this.clearRetryTimer();
  }

  status(): RuntimeCancellationRecoveryStatus {
    return {
      stopped: this.stopped,
      running: Boolean(this.inFlight),
      retryScheduled: Boolean(this.retryTimer),
      ...(this.scheduledRetryAt === undefined
        ? {}
        : { scheduledRetryAt: this.scheduledRetryAt }),
      ...(this.scheduledRetryDelayMs === undefined
        ? {}
        : { scheduledRetryDelayMs: this.scheduledRetryDelayMs }),
      consecutiveRetryRounds: this.consecutiveRetryRounds,
      ...(this.lastStartedAt === undefined
        ? {}
        : { lastStartedAt: this.lastStartedAt }),
      ...(this.lastCompletedAt === undefined
        ? {}
        : { lastCompletedAt: this.lastCompletedAt }),
      ...(this.lastResult === undefined
        ? {}
        : { lastResult: structuredClone(this.lastResult) }),
    };
  }

  private async recoverOnce(): Promise<RuntimeCancellationRecoveryResult> {
    const pending = await this.store.listPendingRuntimeCancellations(
      this.limit,
      this.cursor,
    );
    const result: RuntimeCancellationRecoveryResult = {
      scanned: pending.length,
      attempted: 0,
      recovered: 0,
      failed: 0,
      deferred: 0,
      hasMore: pending.length === this.limit,
      skipped: false,
    };

    for (let index = 0; index < pending.length; index += 1) {
      const item = pending[index];
      // Advance before performing I/O. A permanent conflict or unavailable
      // Host therefore cannot pin every later intent behind this item.
      this.cursor = {
        reservedAt: item.intent.reservedAt,
        intentId: item.intent.intentId,
      };
      result.attempted += 1;
      try {
        const current = await this.host.getRuntimeSession({
          sessionId: item.intent.runtimeSessionId,
        });
        await cancelRuntimeSessionWithPolicy({
          session: current.session,
          store: this.store,
          client: this.host,
          expectedThreadId: item.threadId,
          expectedResponseId: item.responseId,
        });
        result.recovered += 1;
      } catch (error) {
        result.failed += 1;
        if (hostIsUnavailable(error)) {
          result.deferred += pending.length - index - 1;
          break;
        }
        if (
          !(error instanceof AgentHostClientError) &&
          !(error instanceof StoreConflictError)
        ) {
          throw error;
        }
      }
    }

    return result;
  }

  private finishRun(
    task: Promise<RuntimeCancellationRecoveryResult>,
    result?: RuntimeCancellationRecoveryResult,
  ): void {
    if (this.inFlight !== task) return;
    this.inFlight = undefined;
    this.lastCompletedAt = this.now();
    this.lastResult =
      result === undefined ? undefined : structuredClone(result);
    if (this.stopped) return;

    if (this.wakeAfterFlight) {
      this.wakeAfterFlight = false;
      void this.recoverDue({ force: true }).catch(() => undefined);
      return;
    }
    if (
      result === undefined ||
      result.failed > 0 ||
      result.deferred > 0 ||
      result.hasMore
    ) {
      this.scheduleRetry(this.retryDelayMs);
      return;
    }
    this.resetBackoff();
  }

  private scheduleRetry(delayMs: number): void {
    if (this.stopped) return;
    this.clearRetryTimer();
    const scheduledAt = this.now();
    this.scheduledRetryDelayMs = delayMs;
    this.scheduledRetryAt = scheduledAt + delayMs;
    this.consecutiveRetryRounds += 1;
    this.retryDelayMs = Math.min(
      this.maxBackoffMs,
      Math.max(this.intervalMs, delayMs * 2),
    );
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return;
      this.retryTimer = undefined;
      this.scheduledRetryAt = undefined;
      this.scheduledRetryDelayMs = undefined;
      if (this.stopped) return;
      void this.recoverDue({ force: true }).catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.scheduledRetryAt = undefined;
    this.scheduledRetryDelayMs = undefined;
  }

  private resetBackoff(): void {
    this.clearRetryTimer();
    this.retryDelayMs = this.intervalMs;
    this.consecutiveRetryRounds = 0;
  }
}

function emptyRecoveryResult(
  skipped: boolean,
): RuntimeCancellationRecoveryResult {
  return {
    scanned: 0,
    attempted: 0,
    recovered: 0,
    failed: 0,
    deferred: 0,
    hasMore: false,
    skipped,
  };
}

function hostIsUnavailable(error: unknown): boolean {
  return (
    error instanceof AgentHostClientError &&
    (error.code === "unavailable" ||
      error.code === "not_configured" ||
      error.code === "invalid_configuration" ||
      error.code === "protocol_error" ||
      error.status === 401 ||
      error.status === 403)
  );
}

function assertRecoveryOptions(
  intervalMs: number,
  maxBackoffMs: number,
  limit: number,
): void {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 100 ||
    intervalMs > 24 * 60 * 60 * 1_000 ||
    !Number.isSafeInteger(maxBackoffMs) ||
    maxBackoffMs < intervalMs ||
    maxBackoffMs > 24 * 60 * 60 * 1_000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1_000
  ) {
    throw new TypeError("Runtime cancellation recovery options are invalid.");
  }
}

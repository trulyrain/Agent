import type {
  RuntimeTerminalConsumerStatusResult,
} from "@/agent-host/protocol";
import {
  RuntimeTerminalConsumerGlobalError,
  type RuntimeTerminalConsumerGlobalFailureCode,
  type RuntimeTerminalConsumerReconciliationOptions,
  type RuntimeTerminalConsumerReconciliationResult,
} from "./terminal-consumer-reconciler";

const DEFAULT_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000;
const DEFAULT_PAGE_LIMIT = 25;
const DEFAULT_CLAIM_LEASE_MS = 30_000;
const DEFAULT_MAX_EVENTS_PER_CYCLE = 100;
const DEFAULT_MAX_PAGES_PER_CYCLE = 8;
const DEFAULT_WALL_TIME_BUDGET_MS = 2_000;

export interface RuntimeTerminalReconciliationRunner {
  reconcilePage(
    options?: RuntimeTerminalConsumerReconciliationOptions,
  ): Promise<RuntimeTerminalConsumerReconciliationResult>;
  consumerStatus(): Promise<RuntimeTerminalConsumerStatusResult>;
}

export interface RuntimeTerminalReconciliationWorkerOptions {
  enabled?: boolean;
  retryIntervalMs?: number;
  maxBackoffMs?: number;
  pageLimit?: number;
  claimLeaseMs?: number;
  maxEventsPerCycle?: number;
  maxPagesPerCycle?: number;
  wallTimeBudgetMs?: number;
  now?: () => number;
}

export interface RuntimeTerminalReconciliationCycleResult {
  pages: number;
  claimed: number;
  reconciled: number;
  replayed: number;
  acknowledged: number;
  deferred: number;
  hasMore: boolean;
  skipped: boolean;
  deliveryCounts: {
    pending: number;
    claimed: number;
    deferred: number;
    acknowledged: number;
  };
  deliveryFailureCounts: RuntimeTerminalConsumerStatusResult["failureCounts"];
  oldestDueAgeMs?: number;
  nextDeliveryRetryAt?: number;
}

export type RuntimeTerminalWorkerFailureCode =
  | RuntimeTerminalConsumerGlobalFailureCode
  | "reconciliation_failed";

export class RuntimeTerminalReconciliationWorkerError extends Error {
  constructor(readonly code: RuntimeTerminalWorkerFailureCode) {
    super("Runtime terminal reconciliation cycle failed.");
    this.name = "RuntimeTerminalReconciliationWorkerError";
  }
}

export interface RuntimeTerminalReconciliationWorkerStatus {
  enabled: boolean;
  running: boolean;
  stopped: boolean;
  retryScheduled: boolean;
  followUpScheduled: boolean;
  scheduledRetryAt?: number;
  scheduledRetryDelayMs?: number;
  consecutiveFailureRounds: number;
  lastStartedAt?: number;
  lastCompletedAt?: number;
  lastSucceededAt?: number;
  lastFailureCode?: RuntimeTerminalWorkerFailureCode;
  totals: {
    scanned: number;
    reconciled: number;
    replayed: number;
    acknowledged: number;
    deferred: number;
  };
  deliveryCounts?: {
    pending: number;
    claimed: number;
    deferred: number;
    acknowledged: number;
  };
  deliveryFailureCounts?: RuntimeTerminalConsumerStatusResult["failureCounts"];
  oldestDueAgeMs?: number;
  nextDeliveryRetryAt?: number;
}

/**
 * Bounded, single-flight scheduler for the dedicated terminal consumer.
 *
 * This class is intentionally not imported or instantiated by production
 * runtime initialization in AC-03A. Once activated behind the later gate, one
 * process-global instance can be woken after terminal work becomes due.
 */
export class RuntimeTerminalReconciliationWorker {
  private readonly enabled: boolean;
  private readonly retryIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly pageLimit: number;
  private readonly claimLeaseMs: number;
  private readonly maxEventsPerCycle: number;
  private readonly maxPagesPerCycle: number;
  private readonly wallTimeBudgetMs: number;
  private readonly now: () => number;
  private inFlight?: Promise<RuntimeTerminalReconciliationCycleResult>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private followUpTimer?: ReturnType<typeof setTimeout>;
  private retryDelayMs: number;
  private scheduledRetryAt?: number;
  private scheduledRetryDelayMs?: number;
  private consecutiveFailureRounds = 0;
  private lastStartedAt?: number;
  private lastCompletedAt?: number;
  private lastSucceededAt?: number;
  private lastFailureCode?: RuntimeTerminalWorkerFailureCode;
  private wakeAfterFlight = false;
  private stopped = false;
  private totals = {
    scanned: 0,
    reconciled: 0,
    replayed: 0,
    acknowledged: 0,
    deferred: 0,
  };
  private deliveryCounts?: {
    pending: number;
    claimed: number;
    deferred: number;
    acknowledged: number;
  };
  private oldestDueAgeMs?: number;
  private deliveryFailureCounts?: RuntimeTerminalConsumerStatusResult["failureCounts"];
  private nextDeliveryRetryAt?: number;

  constructor(
    private readonly runner: RuntimeTerminalReconciliationRunner,
    options: RuntimeTerminalReconciliationWorkerOptions = {},
  ) {
    // Activation is an explicit production gate. Constructing the worker
    // without that gate must never begin Store mutation or Host settlement.
    this.enabled = options.enabled ?? false;
    this.retryIntervalMs =
      options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.maxBackoffMs =
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.pageLimit = options.pageLimit ?? DEFAULT_PAGE_LIMIT;
    this.claimLeaseMs =
      options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.maxEventsPerCycle =
      options.maxEventsPerCycle ?? DEFAULT_MAX_EVENTS_PER_CYCLE;
    this.maxPagesPerCycle =
      options.maxPagesPerCycle ?? DEFAULT_MAX_PAGES_PER_CYCLE;
    this.wallTimeBudgetMs =
      options.wallTimeBudgetMs ?? DEFAULT_WALL_TIME_BUDGET_MS;
    this.now = options.now ?? Date.now;
    this.retryDelayMs = this.retryIntervalMs;
    assertWorkerOptions({
      retryIntervalMs: this.retryIntervalMs,
      maxBackoffMs: this.maxBackoffMs,
      pageLimit: this.pageLimit,
      claimLeaseMs: this.claimLeaseMs,
      maxEventsPerCycle: this.maxEventsPerCycle,
      maxPagesPerCycle: this.maxPagesPerCycle,
      wallTimeBudgetMs: this.wallTimeBudgetMs,
    });
  }

  run(): Promise<RuntimeTerminalReconciliationCycleResult> {
    if (!this.enabled || this.stopped) {
      return Promise.resolve(emptyCycleResult(true));
    }
    if (this.inFlight) return this.inFlight;

    this.clearRetryTimer();
    this.clearFollowUpTimer();
    this.lastStartedAt = this.now();
    const task = this.runOnce().catch((error: unknown) => {
      if (error instanceof RuntimeTerminalConsumerGlobalError) {
        throw error;
      }
      if (error instanceof RuntimeTerminalReconciliationWorkerError) {
        throw error;
      }
      throw new RuntimeTerminalReconciliationWorkerError(
        "reconciliation_failed",
      );
    });
    this.inFlight = task;
    void task.then(
      (result) => this.finishRun(task, result),
      (error) => this.finishRun(task, undefined, error),
    );
    return task;
  }

  /**
   * Coalesces any number of concurrent wake requests into at most one pass
   * after the current flight. The follow-up is scheduled through a zero-delay
   * unref'ed timer so backlog processing yields to the event loop.
   */
  wake(): void {
    if (!this.enabled || this.stopped) return;
    if (this.inFlight) {
      this.wakeAfterFlight = true;
      return;
    }
    this.clearRetryTimer();
    this.scheduleFollowUp();
  }

  /**
   * Stops timers and prevents new claims. An already-running Store/Host call
   * is allowed to settle; its completion cannot re-arm any timer.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.wakeAfterFlight = false;
    this.clearRetryTimer();
    this.clearFollowUpTimer();
  }

  status(): RuntimeTerminalReconciliationWorkerStatus {
    return {
      enabled: this.enabled,
      running: Boolean(this.inFlight),
      stopped: this.stopped,
      retryScheduled: Boolean(this.retryTimer),
      followUpScheduled: Boolean(this.followUpTimer),
      ...(this.scheduledRetryAt === undefined
        ? {}
        : { scheduledRetryAt: this.scheduledRetryAt }),
      ...(this.scheduledRetryDelayMs === undefined
        ? {}
        : {
            scheduledRetryDelayMs:
              this.scheduledRetryDelayMs,
          }),
      consecutiveFailureRounds: this.consecutiveFailureRounds,
      ...(this.lastStartedAt === undefined
        ? {}
        : { lastStartedAt: this.lastStartedAt }),
      ...(this.lastCompletedAt === undefined
        ? {}
        : { lastCompletedAt: this.lastCompletedAt }),
      ...(this.lastSucceededAt === undefined
        ? {}
        : { lastSucceededAt: this.lastSucceededAt }),
      ...(this.lastFailureCode === undefined
        ? {}
        : { lastFailureCode: this.lastFailureCode }),
      totals: { ...this.totals },
      ...(this.deliveryCounts === undefined
        ? {}
        : { deliveryCounts: { ...this.deliveryCounts } }),
      ...(this.oldestDueAgeMs === undefined
        ? {}
        : { oldestDueAgeMs: this.oldestDueAgeMs }),
      ...(this.deliveryFailureCounts === undefined
        ? {}
        : {
            deliveryFailureCounts: {
              ...this.deliveryFailureCounts,
            },
          }),
      ...(this.nextDeliveryRetryAt === undefined
        ? {}
        : {
            nextDeliveryRetryAt: this.nextDeliveryRetryAt,
          }),
    };
  }

  private async runOnce(): Promise<RuntimeTerminalReconciliationCycleResult> {
    const startedAt = this.now();
    const result = emptyCycleResult(false);

    while (
      result.pages < this.maxPagesPerCycle &&
      this.maxEventsPerCycle - result.claimed >= 2 &&
      this.now() - startedAt < this.wallTimeBudgetMs
    ) {
      const remaining =
        this.maxEventsPerCycle - result.claimed;
      const page = await this.runner.reconcilePage({
        limit: Math.min(this.pageLimit, remaining),
        claimLeaseMs: this.claimLeaseMs,
      });
      result.pages += 1;
      result.claimed += page.claimed;
      result.reconciled += page.reconciled;
      result.replayed += page.replayed;
      result.acknowledged += page.acknowledged;
      result.deferred += page.deferred;
      result.hasMore = page.hasMore;
      if (!page.hasMore) break;
    }

    const aggregate = await this.runner.consumerStatus();
    result.deliveryCounts = { ...aggregate.counts };
    result.deliveryFailureCounts = {
      ...aggregate.failureCounts,
    };
    if (aggregate.oldestDueAgeMs !== undefined) {
      result.oldestDueAgeMs = aggregate.oldestDueAgeMs;
    }
    if (aggregate.nextRetryAt !== undefined) {
      const nextRetryAt = Date.parse(aggregate.nextRetryAt);
      if (Number.isFinite(nextRetryAt)) {
        result.nextDeliveryRetryAt = nextRetryAt;
      }
    }
    return result;
  }

  private finishRun(
    task: Promise<RuntimeTerminalReconciliationCycleResult>,
    result?: RuntimeTerminalReconciliationCycleResult,
    error?: unknown,
  ): void {
    if (this.inFlight !== task) return;
    this.inFlight = undefined;
    this.lastCompletedAt = this.now();

    if (result) {
      this.lastSucceededAt = this.lastCompletedAt;
      this.lastFailureCode = undefined;
      this.consecutiveFailureRounds = 0;
      this.retryDelayMs = this.retryIntervalMs;
      this.totals.scanned += result.claimed;
      this.totals.reconciled += result.reconciled;
      this.totals.replayed += result.replayed;
      this.totals.acknowledged += result.acknowledged;
      this.totals.deferred += result.deferred;
      this.deliveryCounts = { ...result.deliveryCounts };
      this.oldestDueAgeMs = result.oldestDueAgeMs;
      this.deliveryFailureCounts = {
        ...result.deliveryFailureCounts,
      };
      this.nextDeliveryRetryAt = result.nextDeliveryRetryAt;

      if (this.stopped) return;
      if (this.wakeAfterFlight || result.hasMore) {
        this.wakeAfterFlight = false;
        this.scheduleFollowUp();
      } else if (
        result.oldestDueAgeMs !== undefined &&
        (
          result.deliveryCounts.pending > 0 ||
          result.deliveryCounts.claimed > 0 ||
          result.deliveryCounts.deferred > 0
        )
      ) {
        // claimDue can safely quarantine a bounded malformed scan window and
        // return zero deliveries. Any due aggregate (pending, deferred, or an
        // expired claim) proves that stopping here could strand a later valid
        // row, so advance after yielding.
        this.scheduleFollowUp();
      } else if (
        result.deliveryCounts.pending > 0 ||
        result.deliveryCounts.claimed > 0 ||
        result.deliveryCounts.deferred > 0
      ) {
        const now = this.now();
        const delay = Math.max(
          0,
          Math.min(
            this.maxBackoffMs,
            result.nextDeliveryRetryAt === undefined
              ? this.retryIntervalMs
              : result.nextDeliveryRetryAt - now,
          ),
        );
        if (delay === 0) this.scheduleFollowUp();
        else this.scheduleHealthyRetry(delay);
      }
      return;
    }

    this.wakeAfterFlight = false;
    this.lastFailureCode = safeFailureCode(error);
    if (this.stopped) return;
    this.scheduleRetry(this.retryDelayMs);
  }

  private scheduleRetry(delayMs: number): void {
    if (!this.enabled || this.stopped) return;
    this.clearRetryTimer();
    this.clearFollowUpTimer();
    const scheduledAt = this.now();
    this.scheduledRetryDelayMs = delayMs;
    this.scheduledRetryAt = scheduledAt + delayMs;
    this.consecutiveFailureRounds += 1;
    this.retryDelayMs = Math.min(
      this.maxBackoffMs,
      Math.max(this.retryIntervalMs, delayMs * 2),
    );
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return;
      this.retryTimer = undefined;
      this.scheduledRetryAt = undefined;
      this.scheduledRetryDelayMs = undefined;
      if (this.stopped) return;
      void this.run().catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
  }

  private scheduleHealthyRetry(delayMs: number): void {
    if (!this.enabled || this.stopped) return;
    this.clearRetryTimer();
    this.clearFollowUpTimer();
    const scheduledAt = this.now();
    this.scheduledRetryDelayMs = delayMs;
    this.scheduledRetryAt = scheduledAt + delayMs;
    const timer = setTimeout(() => {
      if (this.retryTimer !== timer) return;
      this.retryTimer = undefined;
      this.scheduledRetryAt = undefined;
      this.scheduledRetryDelayMs = undefined;
      if (this.stopped) return;
      void this.run().catch(() => undefined);
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
  }

  private scheduleFollowUp(): void {
    if (
      !this.enabled ||
      this.stopped ||
      this.followUpTimer ||
      this.inFlight
    ) {
      return;
    }
    const timer = setTimeout(() => {
      if (this.followUpTimer !== timer) return;
      this.followUpTimer = undefined;
      if (this.stopped) return;
      void this.run().catch(() => undefined);
    }, 0);
    timer.unref?.();
    this.followUpTimer = timer;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.scheduledRetryAt = undefined;
    this.scheduledRetryDelayMs = undefined;
  }

  private clearFollowUpTimer(): void {
    if (this.followUpTimer) {
      clearTimeout(this.followUpTimer);
      this.followUpTimer = undefined;
    }
  }
}

function emptyCycleResult(
  skipped: boolean,
): RuntimeTerminalReconciliationCycleResult {
  return {
    pages: 0,
    claimed: 0,
    reconciled: 0,
    replayed: 0,
    acknowledged: 0,
    deferred: 0,
    hasMore: false,
    skipped,
    deliveryCounts: {
      pending: 0,
      claimed: 0,
      deferred: 0,
      acknowledged: 0,
    },
    deliveryFailureCounts: {
      binding_missing: 0,
      malformed_payload: 0,
      provenance_mismatch: 0,
      store_io_transient: 0,
      version_mismatch: 0,
    },
  };
}

function safeFailureCode(
  error: unknown,
): RuntimeTerminalWorkerFailureCode {
  if (error instanceof RuntimeTerminalConsumerGlobalError) {
    return error.code;
  }
  if (error instanceof RuntimeTerminalReconciliationWorkerError) {
    return error.code;
  }
  return "reconciliation_failed";
}

function assertWorkerOptions(options: {
  retryIntervalMs: number;
  maxBackoffMs: number;
  pageLimit: number;
  claimLeaseMs: number;
  maxEventsPerCycle: number;
  maxPagesPerCycle: number;
  wallTimeBudgetMs: number;
}): void {
  if (
    !Number.isSafeInteger(options.retryIntervalMs) ||
    options.retryIntervalMs < 100 ||
    options.retryIntervalMs > 24 * 60 * 60_000 ||
    !Number.isSafeInteger(options.maxBackoffMs) ||
    options.maxBackoffMs < options.retryIntervalMs ||
    options.maxBackoffMs > 24 * 60 * 60_000 ||
    !Number.isSafeInteger(options.pageLimit) ||
    options.pageLimit < 2 ||
    options.pageLimit > 100 ||
    !Number.isSafeInteger(options.claimLeaseMs) ||
    options.claimLeaseMs < 1_000 ||
    options.claimLeaseMs > 5 * 60_000 ||
    !Number.isSafeInteger(options.maxEventsPerCycle) ||
    options.maxEventsPerCycle < options.pageLimit ||
    options.maxEventsPerCycle > 10_000 ||
    !Number.isSafeInteger(options.maxPagesPerCycle) ||
    options.maxPagesPerCycle < 1 ||
    options.maxPagesPerCycle > 1_000 ||
    !Number.isSafeInteger(options.wallTimeBudgetMs) ||
    options.wallTimeBudgetMs < 10 ||
    options.wallTimeBudgetMs > 60_000
  ) {
    throw new TypeError(
      "Runtime terminal reconciliation worker options are invalid.",
    );
  }
}

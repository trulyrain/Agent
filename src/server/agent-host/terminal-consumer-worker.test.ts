import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  RuntimeTerminalConsumerStatusResult,
} from "@/agent-host/protocol";
import {
  RuntimeTerminalConsumerGlobalError,
  type RuntimeTerminalConsumerReconciliationOptions,
  type RuntimeTerminalConsumerReconciliationResult,
} from "./terminal-consumer-reconciler";
import {
  RuntimeTerminalReconciliationWorker,
  type RuntimeTerminalReconciliationRunner,
} from "./terminal-consumer-worker";

afterEach(() => {
  vi.useRealTimers();
});

describe("RuntimeTerminalReconciliationWorker", () => {
  it("keeps one flight and coalesces 100 wakes into one yielded follow-up", async () => {
    vi.useFakeTimers();
    const firstGate = deferred();
    const runner = new ScriptedRunner([
      async () => {
        await firstGate.promise;
        return pageResult({ claimed: 1, reconciled: 1 });
      },
      async () => pageResult(),
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    const first = worker.run();
    expect(worker.run()).toBe(first);
    for (let index = 0; index < 100; index += 1) {
      worker.wake();
    }
    expect(runner.maxConcurrent).toBe(1);

    firstGate.resolve();
    await first;
    await vi.advanceTimersByTimeAsync(0);

    expect(runner.pageCalls).toBe(2);
    expect(runner.maxConcurrent).toBe(1);
    expect(worker.status()).toMatchObject({
      running: false,
      followUpScheduled: false,
      totals: {
        scanned: 1,
        reconciled: 1,
        replayed: 0,
        acknowledged: 1,
        deferred: 0,
      },
    });
    worker.stop();
  });

  it("backs global failures off from 5 seconds toward the five-minute bound", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner([
      async () => {
        throw new RuntimeTerminalConsumerGlobalError(
          "host_unavailable",
        );
      },
      async () => {
        throw new RuntimeTerminalConsumerGlobalError(
          "host_unavailable",
        );
      },
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await expect(worker.run()).rejects.toMatchObject({
      code: "host_unavailable",
    });
    expect(worker.status()).toMatchObject({
      retryScheduled: true,
      scheduledRetryDelayMs: 5_000,
      consecutiveFailureRounds: 1,
      lastFailureCode: "host_unavailable",
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(runner.pageCalls).toBe(2);
    expect(worker.status()).toMatchObject({
      retryScheduled: true,
      scheduledRetryDelayMs: 10_000,
      consecutiveFailureRounds: 2,
      lastFailureCode: "host_unavailable",
    });
    worker.stop();
  });

  it("enforces event and page budgets, then yields backlog through a follow-up", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner([
      async () =>
        pageResult({ claimed: 2, reconciled: 2, hasMore: true }),
      async () =>
        pageResult({ claimed: 2, replayed: 2, hasMore: true }),
      async () => pageResult(),
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      {
        enabled: true,
        pageLimit: 2,
        maxEventsPerCycle: 4,
        maxPagesPerCycle: 10,
      },
    );

    await expect(worker.run()).resolves.toMatchObject({
      pages: 2,
      claimed: 4,
      reconciled: 2,
      replayed: 2,
      acknowledged: 4,
      hasMore: true,
    });
    expect(runner.options).toEqual([
      { limit: 2, claimLeaseMs: 30_000 },
      { limit: 2, claimLeaseMs: 30_000 },
    ]);
    expect(worker.status().followUpScheduled).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(runner.pageCalls).toBe(3);
    expect(worker.status()).toMatchObject({
      totals: {
        scanned: 4,
        reconciled: 2,
        replayed: 2,
        acknowledged: 4,
        deferred: 0,
      },
    });
    worker.stop();
  });

  it("does not invent backlog when an empty page reaches the page budget", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner([async () => pageResult()]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      {
        enabled: true,
        maxPagesPerCycle: 1,
      },
    );

    await expect(worker.run()).resolves.toMatchObject({
      pages: 1,
      claimed: 0,
      hasMore: false,
    });
    expect(worker.status()).toMatchObject({
      retryScheduled: false,
      followUpScheduled: false,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(runner.pageCalls).toBe(1);
    worker.stop();
  });

  it("stops claiming when the wall-time budget is consumed", async () => {
    let now = 0;
    const runner = new ScriptedRunner([
      async () => {
        now = 75;
        return pageResult({
          claimed: 1,
          reconciled: 1,
          hasMore: true,
        });
      },
      async () => pageResult(),
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      {
        enabled: true,
        now: () => now,
        wallTimeBudgetMs: 50,
      },
    );

    await expect(worker.run()).resolves.toMatchObject({
      pages: 1,
      claimed: 1,
      hasMore: true,
    });
    expect(runner.pageCalls).toBe(1);
    expect(worker.status().followUpScheduled).toBe(true);
    worker.stop();
  });

  it("reaches a valid row after more than one scan window of malformed rows is quarantined", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner(
      [
        async () => pageResult(),
        async () =>
          pageResult({ claimed: 1, reconciled: 1 }),
      ],
      [
        consumerStatus(
          {
            pending: 1,
            claimed: 0,
            deferred: 101,
            acknowledged: 0,
          },
          250,
        ),
        consumerStatus(),
      ],
    );
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await expect(worker.run()).resolves.toMatchObject({
      claimed: 0,
      hasMore: false,
    });
    expect(worker.status().followUpScheduled).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(runner.pageCalls).toBe(2);
    expect(worker.status()).toMatchObject({
      totals: {
        scanned: 1,
        reconciled: 1,
        acknowledged: 1,
      },
    });
    worker.stop();
  });

  it("keeps scanning when the due row beyond a quarantine window is deferred", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner(
      [
        async () => pageResult(),
        async () =>
          pageResult({ claimed: 1, reconciled: 1 }),
      ],
      [
        consumerStatus(
          {
            pending: 0,
            claimed: 0,
            deferred: 102,
            acknowledged: 0,
          },
          250,
          "2026-07-19T01:05:00.000Z",
        ),
        consumerStatus(),
      ],
    );
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await worker.run();
    expect(worker.status()).toMatchObject({
      followUpScheduled: true,
      retryScheduled: false,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(runner.pageCalls).toBe(2);
    expect(worker.status()).toMatchObject({
      totals: {
        scanned: 1,
        reconciled: 1,
        acknowledged: 1,
      },
    });
    worker.stop();
  });

  it("never issues a one-slot claim when the event budget is not divisible by the page size", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner([
      async () =>
        pageResult({ claimed: 2, reconciled: 2, hasMore: true }),
      async () =>
        pageResult({ claimed: 2, reconciled: 2, hasMore: true }),
      async () => pageResult(),
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      {
        enabled: true,
        pageLimit: 2,
        maxEventsPerCycle: 5,
      },
    );

    await expect(worker.run()).resolves.toMatchObject({
      pages: 2,
      claimed: 4,
      hasMore: true,
    });
    expect(runner.options).toEqual([
      { limit: 2, claimLeaseMs: 30_000 },
      { limit: 2, claimLeaseMs: 30_000 },
    ]);
    expect(worker.status().followUpScheduled).toBe(true);
    worker.stop();
  });

  it("stops all retry/follow-up scheduling and never starts another claim", async () => {
    vi.useFakeTimers();
    const runner = new ScriptedRunner([
      async () => {
        throw new RuntimeTerminalConsumerGlobalError(
          "host_unavailable",
        );
      },
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await expect(worker.run()).rejects.toBeDefined();
    expect(worker.status().retryScheduled).toBe(true);
    worker.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    worker.wake();

    expect(runner.pageCalls).toBe(1);
    expect(worker.status()).toMatchObject({
      stopped: true,
      retryScheduled: false,
      followUpScheduled: false,
    });
    await expect(worker.run()).resolves.toMatchObject({
      skipped: true,
      claimed: 0,
    });
  });

  it("returns only safe aggregate status and never retains raw errors", async () => {
    const canary = "worker-error-sensitive-canary";
    const runner = new ScriptedRunner([
      async () => {
        throw new Error(canary);
      },
    ]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      {
        enabled: true,
        retryIntervalMs: 100,
        maxBackoffMs: 400,
      },
    );

    const error = await captureError(() => worker.run());
    expect(error).toMatchObject({
      code: "reconciliation_failed",
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
    const status = worker.status();
    expect(status.lastFailureCode).toBe("reconciliation_failed");
    expect(JSON.stringify(status)).not.toContain(canary);
    worker.stop();
  });

  it("copies only Host aggregate delivery health into status", async () => {
    const runner = new ScriptedRunner(
      [async () => pageResult({ claimed: 1, deferred: 1 })],
      consumerStatus({
        pending: 3,
        claimed: 1,
        deferred: 2,
        acknowledged: 8,
      }, 275),
    );
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await worker.run();

    expect(worker.status()).toMatchObject({
      deliveryCounts: {
        pending: 3,
        claimed: 1,
        deferred: 2,
        acknowledged: 8,
      },
      oldestDueAgeMs: 275,
      totals: {
        scanned: 1,
        deferred: 1,
      },
    });
    worker.stop();
  });

  it("automatically retries a deferred delivery at Host nextRetryAt without an external wake", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-19T01:00:00.000Z"));
    const dueAt = "2026-07-19T01:00:05.000Z";
    const runner = new ScriptedRunner(
      [
        async () =>
          pageResult({ claimed: 1, deferred: 1 }),
        async () =>
          pageResult({ claimed: 1, reconciled: 1 }),
      ],
      [
        consumerStatus(
          {
            pending: 0,
            claimed: 0,
            deferred: 1,
            acknowledged: 0,
          },
          undefined,
          dueAt,
        ),
        consumerStatus(),
      ],
    );
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await worker.run();
    expect(worker.status()).toMatchObject({
      retryScheduled: true,
      scheduledRetryDelayMs: 5_000,
      consecutiveFailureRounds: 0,
      nextDeliveryRetryAt: Date.parse(dueAt),
    });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(runner.pageCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.pageCalls).toBe(2);
    expect(worker.status()).toMatchObject({
      retryScheduled: false,
      totals: {
        scanned: 2,
        reconciled: 1,
        deferred: 1,
      },
    });
    worker.stop();
  });

  it("stop cancels a healthy deferred-delivery due timer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-19T01:00:00.000Z"));
    const runner = new ScriptedRunner(
      [async () => pageResult({ claimed: 1, deferred: 1 })],
      consumerStatus(
        {
          pending: 0,
          claimed: 0,
          deferred: 1,
          acknowledged: 0,
        },
        undefined,
        "2026-07-19T01:00:05.000Z",
      ),
    );
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: true },
    );

    await worker.run();
    expect(worker.status().retryScheduled).toBe(true);
    worker.stop();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(runner.pageCalls).toBe(1);
    expect(worker.status()).toMatchObject({
      stopped: true,
      retryScheduled: false,
    });
  });

  it("does not run when explicitly disabled", async () => {
    const runner = new ScriptedRunner([async () => pageResult()]);
    const worker = new RuntimeTerminalReconciliationWorker(
      runner,
      { enabled: false },
    );

    worker.wake();
    await expect(worker.run()).resolves.toMatchObject({
      skipped: true,
    });
    expect(runner.pageCalls).toBe(0);
    expect(worker.status()).toMatchObject({
      enabled: false,
      running: false,
      retryScheduled: false,
    });
  });

  it("fails closed when the activation gate is omitted", async () => {
    const runner = new ScriptedRunner([async () => pageResult()]);
    const worker = new RuntimeTerminalReconciliationWorker(runner);

    worker.wake();
    await expect(worker.run()).resolves.toMatchObject({
      skipped: true,
    });
    expect(runner.pageCalls).toBe(0);
    expect(worker.status()).toMatchObject({
      enabled: false,
      running: false,
      retryScheduled: false,
      followUpScheduled: false,
    });
  });

  it("rejects a page size below the Host claim minimum", () => {
    expect(
      () =>
        new RuntimeTerminalReconciliationWorker(
          new ScriptedRunner([]),
          { pageLimit: 1 },
        ),
    ).toThrow(TypeError);
  });
});

class ScriptedRunner implements RuntimeTerminalReconciliationRunner {
  pageCalls = 0;
  concurrent = 0;
  maxConcurrent = 0;
  readonly options: RuntimeTerminalConsumerReconciliationOptions[] =
    [];

  constructor(
    private readonly pages: Array<
      () => Promise<RuntimeTerminalConsumerReconciliationResult>
    >,
    aggregate:
      | RuntimeTerminalConsumerStatusResult
      | RuntimeTerminalConsumerStatusResult[] = consumerStatus(),
  ) {
    this.aggregates = (
      Array.isArray(aggregate) ? aggregate : [aggregate]
    ).map((item) => structuredClone(item));
  }

  private readonly aggregates: RuntimeTerminalConsumerStatusResult[];

  async reconcilePage(
    options: RuntimeTerminalConsumerReconciliationOptions = {},
  ): Promise<RuntimeTerminalConsumerReconciliationResult> {
    this.pageCalls += 1;
    this.options.push({ ...options });
    this.concurrent += 1;
    this.maxConcurrent = Math.max(
      this.maxConcurrent,
      this.concurrent,
    );
    try {
      const action = this.pages.shift();
      return action ? await action() : pageResult();
    } finally {
      this.concurrent -= 1;
    }
  }

  async consumerStatus(): Promise<RuntimeTerminalConsumerStatusResult> {
    const aggregate =
      this.aggregates.length > 1
        ? this.aggregates.shift()!
        : this.aggregates[0] ?? consumerStatus();
    return structuredClone(aggregate);
  }
}

function pageResult(
  overrides: Partial<RuntimeTerminalConsumerReconciliationResult> = {},
): RuntimeTerminalConsumerReconciliationResult {
  const claimed = overrides.claimed ?? 0;
  const reconciled = overrides.reconciled ?? 0;
  const replayed = overrides.replayed ?? 0;
  const deferred = overrides.deferred ?? 0;
  return {
    claimed,
    reconciled,
    replayed,
    acknowledged:
      overrides.acknowledged ?? reconciled + replayed,
    deferred,
    hasMore: overrides.hasMore ?? false,
  };
}

function consumerStatus(
  counts = {
    pending: 0,
    claimed: 0,
    deferred: 0,
    acknowledged: 0,
  },
  oldestDueAgeMs?: number,
  nextRetryAt?: string,
): RuntimeTerminalConsumerStatusResult {
  return {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    consumerState: "active",
    consumerVersion: 1,
    counts,
    failureCounts: {
      binding_missing: 0,
      malformed_payload: 0,
      provenance_mismatch: 0,
      store_io_transient: 0,
      version_mismatch: 0,
    },
    ...(oldestDueAgeMs === undefined ? {} : { oldestDueAgeMs }),
    ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
  };
}

function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function captureError(
  action: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await action();
    throw new Error("Expected action to fail.");
  } catch (error) {
    return error;
  }
}

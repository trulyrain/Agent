import {
  ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
  type AssistantScheduleExecutionClaimResult,
  type AssistantScheduleExecutionJob,
} from "@/agent-host/schedules/assistant-schedule-protocol";

const DEFAULT_LEASE_MS = 5 * 60_000;
const DEFAULT_RETRY_DELAY_MS = 60_000;

export interface ScheduledExecutionHostClient {
  claimScheduledExecutions(input: {
    consumerId: typeof ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
    limit: number;
    leaseMs: number;
  }): Promise<AssistantScheduleExecutionClaimResult>;
  readScheduledExecutionRequest(input: {
    consumerId: typeof ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
    jobId: string;
    attemptCount: number;
    expectedSha256: string;
    expectedByteCount: number;
  }): Promise<Buffer>;
  renewScheduledExecution(input: {
    consumerId: typeof ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
    jobId: string;
    attemptCount: number;
    leaseMs: number;
  }): Promise<{ renewed: true; claimExpiresAt: string }>;
  acknowledgeScheduledExecution(input: {
    consumerId: typeof ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
    jobId: string;
    attemptCount: number;
  }): Promise<{ acknowledged: true }>;
  deferScheduledExecution(input: {
    consumerId: typeof ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
    jobId: string;
    attemptCount: number;
    retryDelayMs: number;
    failureCode: string;
  }): Promise<{ deferred: true; nextAttemptAt: string; failureCode: string }>;
}

export interface ScheduledExecutionHandlerInput {
  execution: AssistantScheduleExecutionJob;
  requestBytes: Buffer;
  signal: AbortSignal;
}

export interface ScheduledExecutionWorkerOptions {
  host: ScheduledExecutionHostClient;
  execute(input: ScheduledExecutionHandlerInput): Promise<void>;
  leaseMs?: number;
  retryDelayMs?: number;
  pollIntervalMs?: number;
  renewalIntervalMs?: number;
}

/**
 * Single-consumer Web gateway bridge for Host-owned scheduled Work.
 *
 * The Host retains queue ownership and exact-attempt fencing. Request bytes
 * cross only the authenticated loopback byte endpoint, remain transient, and
 * are zeroized after the handler settles. This worker never returns them to a
 * browser response or records an exception message in durable state.
 */
export class ScheduledExecutionWorker {
  private readonly host: ScheduledExecutionHostClient;
  private readonly execute: ScheduledExecutionWorkerOptions["execute"];
  private readonly leaseMs: number;
  private readonly retryDelayMs: number;
  private readonly pollIntervalMs: number;
  private readonly renewalIntervalMs: number;
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private activeController?: AbortController;
  private stopped = true;

  constructor(options: ScheduledExecutionWorkerOptions) {
    this.host = options.host;
    this.execute = options.execute;
    this.leaseMs = boundedInteger(
      options.leaseMs ?? DEFAULT_LEASE_MS,
      30_000,
      15 * 60_000,
      "leaseMs",
    );
    this.retryDelayMs = boundedInteger(
      options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      1_000,
      60 * 60_000,
      "retryDelayMs",
    );
    this.pollIntervalMs = boundedInteger(
      options.pollIntervalMs ?? 2_000,
      100,
      60_000,
      "pollIntervalMs",
    );
    this.renewalIntervalMs = boundedInteger(
      options.renewalIntervalMs ?? Math.max(1_000, Math.floor(this.leaseMs / 3)),
      1,
      Math.max(1, this.leaseMs - 1),
      "renewalIntervalMs",
    );
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.activeController?.abort();
    await this.active?.catch(() => undefined);
  }

  runOnce(): Promise<void> {
    if (this.active) return this.active;
    const attempt = this.claimAndExecute().finally(() => {
      if (this.active === attempt) this.active = undefined;
    });
    this.active = attempt;
    return attempt;
  }

  private schedule(delayMs: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runOnce()
        .catch(() => undefined)
        .finally(() => this.schedule(this.pollIntervalMs));
    }, delayMs);
    this.timer.unref();
  }

  private async claimAndExecute(): Promise<void> {
    const claimed = await this.host.claimScheduledExecutions({
      consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
      limit: 1,
      leaseMs: this.leaseMs,
    });
    const claim = claimed.executions[0];
    if (!claim) return;

    const tuple = {
      consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
      jobId: claim.jobId,
      attemptCount: claim.attemptCount,
    } as const;
    let requestBytes: Buffer | undefined;
    let renewal: NodeJS.Timeout | undefined;
    let renewalFailure: unknown;
    const controller = new AbortController();
    this.activeController = controller;
    try {
      requestBytes = await this.host.readScheduledExecutionRequest({
        ...tuple,
        expectedSha256: claim.execution.request.sha256,
        expectedByteCount: claim.execution.request.byteCount,
      });
      renewal = setInterval(() => {
        void this.host.renewScheduledExecution({
          ...tuple,
          leaseMs: this.leaseMs,
        }).catch((error) => {
          renewalFailure = error;
          controller.abort();
        });
      }, this.renewalIntervalMs);
      renewal.unref();
      await this.execute({
        execution: claim.execution,
        requestBytes,
        signal: controller.signal,
      });
      if (renewalFailure) throw renewalFailure;
      await this.host.acknowledgeScheduledExecution(tuple);
    } catch {
      await this.host.deferScheduledExecution({
        ...tuple,
        retryDelayMs: this.retryDelayMs,
        failureCode: "scheduled-executor-temporary-failure",
      }).catch(() => undefined);
    } finally {
      if (renewal) clearInterval(renewal);
      requestBytes?.fill(0);
      if (this.activeController === controller) {
        this.activeController = undefined;
      }
    }
  }
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  label: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

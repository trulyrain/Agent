import path from "node:path";

import {
  AgentHostDatabase,
  type RuntimeFinalResponse,
  type RuntimeReportedUsage,
  type RuntimeSessionRecord,
  type RuntimeSessionStartInput,
  type RuntimeSessionStartResult,
} from "../database";
import { sha256 } from "../canonical";
import { AgentHostConflictError, AgentHostError } from "../errors";
import {
  CodexJsonlParser,
  type CodexJsonlEvent,
  type CodexUsage,
} from "./codex-jsonl";
import {
  FramedAppendLog,
  readFramedLog,
  redactRuntimeText,
  type FramedLogPage,
} from "./framed-log";
import {
  DisabledRuntimeProcessSupervisor,
  safeRuntimeLaunchSpec,
  type RuntimeOutputSink,
  type RuntimeProcessExit,
  type RuntimeProcessHandle,
  type RuntimeProcessSupervisor,
} from "./supervisor";

const RUNTIME_JOB_LEASE_MS = 24 * 60 * 60 * 1_000;
const MAX_STDERR_BYTES = 32 * 1024;
const SUSPEND_SETTLE_TIMEOUT_MS = 1_000;

export type RuntimeStartRequest = Omit<
  RuntimeSessionStartInput,
  | "schedulerLeaseName"
  | "ownerId"
  | "schedulerEpoch"
  | "idempotencyKey"
  | "nowMs"
>;

export interface RuntimeSessionRuntimeOptions {
  database: AgentHostDatabase;
  hostId: string;
  schedulerLeaseName: string;
  runtimeDirectory?: string;
  supervisor?: RuntimeProcessSupervisor;
  now?: () => number;
  leaseEpoch: () => number | undefined;
}

export interface RuntimeCancelResult {
  session: RuntimeSessionRecord;
  cancellationRequested: boolean;
}

interface ActiveRuntime {
  sessionId: string;
  generation: number;
  ownerId: string;
  schedulerEpoch: number;
  cancelRequested: boolean;
  cancelConfirmed: boolean;
  handle: RuntimeProcessHandle;
  stream: RuntimeStream;
}

export class RuntimeSessionRuntime {
  private readonly database: AgentHostDatabase;
  private readonly hostId: string;
  private readonly leaseName: string;
  private readonly runtimeDirectory: string;
  private readonly supervisor: RuntimeProcessSupervisor;
  private readonly now: () => number;
  private readonly leaseEpoch: () => number | undefined;
  private readonly active = new Map<string, ActiveRuntime>();
  private readonly completions = new Set<Promise<void>>();
  private readonly locks = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: RuntimeSessionRuntimeOptions) {
    this.database = options.database;
    this.hostId = options.hostId;
    this.leaseName = options.schedulerLeaseName;
    this.runtimeDirectory = path.resolve(
      options.runtimeDirectory ??
        path.join(path.dirname(options.database.filePath), "runtime"),
    );
    this.supervisor =
      options.supervisor ?? new DisabledRuntimeProcessSupervisor();
    this.now = options.now ?? Date.now;
    this.leaseEpoch = options.leaseEpoch;
  }

  available(): boolean {
    return !this.stopped && this.supervisor.available();
  }

  async start(
    request: RuntimeStartRequest,
    idempotencyKey: string,
  ): Promise<RuntimeSessionStartResult> {
    if (!this.available()) {
      throw new AgentHostError(
        "runtime_unavailable",
        "The Agent Host runtime supervisor is not available.",
        503,
      );
    }
    return this.withSessionLock(request.sessionId, async () => {
      const epoch = this.requiredLeaseEpoch();
      const created = this.database.createRuntimeSession({
        ...request,
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        idempotencyKey,
        nowMs: this.now(),
      });
      if (created.replayed) {
        return {
          ...created,
          session:
            this.database.getRuntimeSession(request.sessionId) ??
            created.session,
        };
      }

      const claimed = this.database.claimJob({
        jobId: created.jobId,
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        epoch,
        jobLeaseMs: RUNTIME_JOB_LEASE_MS,
        nowMs: this.now(),
      });
      if (!claimed) {
        throw new AgentHostConflictError(
          "The runtime start job could not be claimed.",
        );
      }

      const starting = this.database.transitionRuntimeSession({
        sessionId: request.sessionId,
        expectedState: "queued",
        nextState: "starting",
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        generation: created.session.generation,
        idempotencyKey: transitionKey(
          request.sessionId,
          created.session.generation,
          "starting",
        ),
        nowMs: this.now(),
      }).session;

      const log = await FramedAppendLog.open({
        filePath: this.logPath(starting.sessionId),
        sessionId: starting.sessionId,
        generation: starting.generation,
      });
      const stream = new RuntimeStream(log);
      await stream.status("starting");

      let handle: RuntimeProcessHandle;
      try {
        handle = await this.supervisor.start(
          safeRuntimeLaunchSpec(starting),
          stream.sink,
        );
        if (
          !Number.isSafeInteger(handle.processId) ||
          handle.processId < 1
        ) {
          throw new AgentHostError(
            "runtime_process_invalid",
            "The runtime supervisor returned an invalid process identity.",
            500,
          );
        }
      } catch (error) {
        await this.failBootstrap(starting, stream, error);
        throw new AgentHostError(
          "runtime_start_failed",
          "The Agent Host runtime process could not be started.",
          503,
          { cause: error },
        );
      }

      try {
        await stream.status("running");
        const checkpoint = await stream.checkpoint();
        const running = this.database.transitionRuntimeSession({
          sessionId: starting.sessionId,
          expectedState: "starting",
          nextState: "running",
          schedulerLeaseName: this.leaseName,
          ownerId: this.hostId,
          schedulerEpoch: epoch,
          generation: starting.generation,
          idempotencyKey: transitionKey(
            starting.sessionId,
            starting.generation,
            "running",
          ),
          processId: handle.processId,
          lastOutputSequence: checkpoint.sequence,
          outputCheckpoint: checkpoint,
          nowMs: this.now(),
        }).session;
        const active: ActiveRuntime = {
          sessionId: running.sessionId,
          generation: running.generation,
          ownerId: running.ownerId,
          schedulerEpoch: running.schedulerEpoch,
          cancelRequested: false,
          cancelConfirmed: false,
          handle,
          stream,
        };
        this.active.set(running.sessionId, active);
        const completion = handle.completion
          .then(
            (exit) => this.finish(active, exit),
            (error) =>
            this.finish(active, {
              exitCode: -1,
              failureCode: "runtime_process_error",
              sanitizedFailureDetail: safeFailureDetail(error),
            }),
          )
          .catch(() => undefined);
        this.completions.add(completion);
        void completion.then(() => {
          this.completions.delete(completion);
        });
        return { ...created, session: running };
      } catch (error) {
        await handle.cancel().catch(() => undefined);
        await this.failBootstrap(starting, stream, error);
        throw error;
      }
    });
  }

  get(sessionId: string): RuntimeSessionRecord {
    const session = this.database.getRuntimeSession(sessionId);
    if (!session) {
      throw new AgentHostError(
        "runtime_session_not_found",
        "The runtime session does not exist.",
        404,
      );
    }
    return session;
  }

  async output(input: {
    sessionId: string;
    generation: number;
    afterSequence: number;
    limit: number;
  }): Promise<FramedLogPage> {
    const session = this.get(input.sessionId);
    if (input.generation !== session.generation) {
      return generationMismatchPage(session, input.generation);
    }
    return readFramedLog(this.logPath(input.sessionId), {
      ...input,
      expectedCheckpoint: session.outputCheckpoint,
    });
  }

  async cancel(
    sessionId: string,
    generation: number,
  ): Promise<RuntimeCancelResult> {
    return this.withSessionLock(sessionId, async () => {
      const session = this.get(sessionId);
      if (session.generation !== generation) {
        throw new AgentHostConflictError(
          "The runtime session generation changed before cancellation.",
        );
      }
      if (isTerminal(session)) {
        return { session, cancellationRequested: false };
      }
      if (session.state === "cancelling") {
        return { session, cancellationRequested: true };
      }
      const active = this.active.get(sessionId);
      if (
        !active ||
        active.generation !== generation ||
        active.ownerId !== this.hostId
      ) {
        throw new AgentHostConflictError(
          "The runtime process is not owned by this Agent Host.",
        );
      }
      const epoch = this.requiredLeaseEpoch();
      if (epoch !== active.schedulerEpoch) {
        throw new AgentHostConflictError(
          "The runtime scheduler fence is stale.",
        );
      }
      await active.stream.status("cancelling");
      const checkpoint = await active.stream.checkpoint();
      const cancelling = this.database.transitionRuntimeSession({
        sessionId,
        expectedState: session.state,
        nextState: "cancelling",
        schedulerLeaseName: this.leaseName,
        ownerId: this.hostId,
        schedulerEpoch: epoch,
        generation,
        idempotencyKey: transitionKey(sessionId, generation, "cancelling"),
        lastOutputSequence: checkpoint.sequence,
        outputCheckpoint: checkpoint,
        nowMs: this.now(),
      }).session;
      active.cancelRequested = true;
      try {
        await active.handle.cancel();
        active.cancelConfirmed = true;
      } catch (error) {
        await this.failCancellation(active, cancelling, error);
        throw new AgentHostError(
          "runtime_cancel_failed",
          "The runtime supervisor could not confirm cancellation.",
          503,
          { cause: error },
        );
      }
      return { session: cancelling, cancellationRequested: true };
    });
  }

  reconcile(epoch: number): RuntimeSessionRecord[] {
    return this.database.interruptStaleRuntimeSessions({
      schedulerLeaseName: this.leaseName,
      ownerId: this.hostId,
      schedulerEpoch: epoch,
      nowMs: this.now(),
    });
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.suspend().catch(() => undefined);
    this.active.clear();
  }

  async suspend(): Promise<void> {
    const active = [...this.active.values()];
    const cancellation = await Promise.allSettled(
      active.map((runtime) => runtime.handle.cancel()),
    );
    if (cancellation.some((result) => result.status === "rejected")) {
      throw new AgentHostError(
        "runtime_suspend_failed",
        "One or more runtime processes did not confirm termination.",
        503,
      );
    }
    await settleWithin(
      [...this.completions],
      SUSPEND_SETTLE_TIMEOUT_MS,
    );
  }

  private async finish(
    active: ActiveRuntime,
    exit: RuntimeProcessExit,
  ): Promise<void> {
    if (this.stopped) return;
    let streamFailure: unknown;
    try {
      await active.stream.finish();
    } catch (error) {
      streamFailure = error;
    }
    await this.withSessionLock(active.sessionId, async () => {
      const current = this.database.getRuntimeSession(active.sessionId);
      if (
        !current ||
        isTerminal(current) ||
        current.generation !== active.generation ||
        current.ownerId !== active.ownerId ||
        current.schedulerEpoch !== active.schedulerEpoch
      ) {
        this.active.delete(active.sessionId);
        return;
      }
      const epoch = this.leaseEpoch();
      if (epoch !== active.schedulerEpoch) {
        this.active.delete(active.sessionId);
        return;
      }

      let nextState: "completed" | "failed" | "cancelled";
      let failureCode: string | undefined;
      let failureDetail: string | undefined;
      if (active.stream.authoritativeFailure) {
        nextState = "failed";
        failureCode = safeFailureCode(
          active.stream.authoritativeFailure.code,
        );
        failureDetail = safeFailureDetail(
          active.stream.authoritativeFailure.detail,
        );
      } else if (streamFailure) {
        nextState = "failed";
        failureCode = "runtime_output_failed";
        failureDetail = safeFailureDetail(streamFailure);
      } else if (current.state === "cancelling") {
        if (
          active.cancelRequested &&
          active.cancelConfirmed &&
          isCancellationExit(exit)
        ) {
          nextState = "cancelled";
        } else {
          nextState = "failed";
          failureCode = "cancel_not_confirmed";
          failureDetail =
            "The runtime exited without an authoritative cancellation result.";
        }
      } else if (exit.exitCode !== 0) {
        nextState = "failed";
        failureCode = safeFailureCode(exit.failureCode);
        failureDetail = safeFailureDetail(
          exit.sanitizedFailureDetail ?? "The runtime process failed.",
        );
      } else if (!active.stream.finalResponse) {
        nextState = "failed";
        failureCode = "empty_response";
        failureDetail =
          "The runtime process completed without a final agent message.";
      } else {
        nextState = "completed";
      }

      await active.stream
        .terminal(nextState, exit.exitCode)
        .catch(() => undefined);
      const checkpoint = await active.stream.checkpoint().catch(() => ({
        sequence: current.lastOutputSequence,
        ...(current.outputCheckpoint.hash
          ? { hash: current.outputCheckpoint.hash }
          : {}),
      }));
      const finalResponse =
        nextState === "completed"
          ? active.stream.finalResponse
          : undefined;
      this.database.transitionRuntimeSession({
        sessionId: active.sessionId,
        expectedState: current.state,
        nextState,
        schedulerLeaseName: this.leaseName,
        ownerId: active.ownerId,
        schedulerEpoch: active.schedulerEpoch,
        generation: active.generation,
        idempotencyKey: transitionKey(
          active.sessionId,
          active.generation,
          nextState,
        ),
        exitCode: exit.exitCode,
        ...(failureCode ? { failureCode } : {}),
        ...(failureDetail
          ? { sanitizedFailureDetail: failureDetail }
          : {}),
        lastOutputSequence: checkpoint.sequence,
        outputCheckpoint: checkpoint,
        ...(finalResponse
          ? { sanitizedFinalResponse: finalResponse }
          : {}),
        sanitizedReportedUsage:
          active.stream.reportedUsage ?? { source: "unavailable" },
        terminalJobState: nextState,
        nowMs: this.now(),
      });
      this.active.delete(active.sessionId);
    });
  }

  private async failCancellation(
    active: ActiveRuntime,
    session: RuntimeSessionRecord,
    error: unknown,
  ): Promise<RuntimeSessionRecord> {
    const authoritativeFailure = active.stream.authoritativeFailure;
    await active.stream.terminal("failed", -1).catch(() => undefined);
    const checkpoint = await active.stream.checkpoint().catch(() => ({
      sequence: session.lastOutputSequence,
      ...(session.outputCheckpoint.hash
        ? { hash: session.outputCheckpoint.hash }
        : {}),
    }));
    return this.database.transitionRuntimeSession({
      sessionId: session.sessionId,
      expectedState: "cancelling",
      nextState: "failed",
      schedulerLeaseName: this.leaseName,
      ownerId: active.ownerId,
      schedulerEpoch: active.schedulerEpoch,
      generation: active.generation,
      idempotencyKey: transitionKey(
        active.sessionId,
        active.generation,
        "failed",
      ),
      exitCode: -1,
      failureCode: authoritativeFailure
        ? safeFailureCode(authoritativeFailure.code)
        : "cancel_failed",
      sanitizedFailureDetail: authoritativeFailure
        ? safeFailureDetail(authoritativeFailure.detail)
        : safeFailureDetail(error),
      lastOutputSequence: checkpoint.sequence,
      outputCheckpoint: checkpoint,
      sanitizedReportedUsage:
        active.stream.reportedUsage ?? { source: "unavailable" },
      terminalJobState: "failed",
      nowMs: this.now(),
    }).session;
  }

  private async failBootstrap(
    session: RuntimeSessionRecord,
    stream: RuntimeStream,
    error: unknown,
  ): Promise<void> {
    const current = this.database.getRuntimeSession(session.sessionId);
    if (!current || current.state !== "starting") return;
    await stream.terminal("failed", -1).catch(() => undefined);
    const checkpoint = await stream.checkpoint().catch(() => ({
      sequence: current.lastOutputSequence,
    }));
    this.database.transitionRuntimeSession({
      sessionId: session.sessionId,
      expectedState: "starting",
      nextState: "failed",
      schedulerLeaseName: this.leaseName,
      ownerId: session.ownerId,
      schedulerEpoch: session.schedulerEpoch,
      generation: session.generation,
      idempotencyKey: transitionKey(
        session.sessionId,
        session.generation,
        "failed",
      ),
      exitCode: -1,
      failureCode: "runtime_start_failed",
      sanitizedFailureDetail: safeFailureDetail(error),
      lastOutputSequence: checkpoint.sequence,
      outputCheckpoint: checkpoint,
      sanitizedReportedUsage: { source: "unavailable" },
      terminalJobState: "failed",
      nowMs: this.now(),
    });
  }

  private requiredLeaseEpoch(): number {
    const epoch = this.leaseEpoch();
    if (epoch === undefined) {
      throw new AgentHostError(
        "scheduler_unavailable",
        "The Agent Host does not own the scheduler lease.",
        503,
      );
    }
    return epoch;
  }

  private logPath(sessionId: string): string {
    return path.join(this.runtimeDirectory, `${sha256(sessionId)}.frames`);
  }

  private async withSessionLock<T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(sessionId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.locks.get(sessionId) === tail) {
        this.locks.delete(sessionId);
      }
    }
  }
}

class RuntimeStream {
  readonly sink: RuntimeOutputSink;
  finalResponse?: RuntimeFinalResponse;
  reportedUsage?: RuntimeReportedUsage;
  authoritativeFailure?: { code: string; detail: string };

  private readonly parser = new CodexJsonlParser();
  private queue: Promise<void> = Promise.resolve();
  private failure?: unknown;
  private parserFinished = false;

  constructor(private readonly log: FramedAppendLog) {
    this.sink = {
      stdout: (chunk) => this.enqueue(() => this.consumeStdout(chunk)),
      stderr: (chunk) => this.enqueue(() => this.consumeStderr(chunk)),
    };
  }

  status(state: string): Promise<void> {
    return this.enqueue(async () => {
      await this.log.append("status", JSON.stringify({ state }));
    });
  }

  terminal(state: string, exitCode: number): Promise<void> {
    return this.enqueue(async () => {
      await this.log.append(
        "terminal",
        JSON.stringify({ state, exitCode }),
      );
    });
  }

  async finish(): Promise<void> {
    if (!this.parserFinished) {
      await this.enqueue(async () => {
        this.parserFinished = true;
        await this.persistBatch(this.parser.finish());
      });
    }
    await this.queue;
    if (this.failure) throw this.failure;
  }

  async checkpoint(): Promise<{ sequence: number; hash?: string }> {
    await this.queue;
    if (this.failure) throw this.failure;
    return this.log.checkpoint();
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.failure) throw this.failure;
      await action();
    });
    this.queue = operation.catch((error) => {
      this.failure = error;
    });
    return operation;
  }

  private async consumeStdout(chunk: Uint8Array | string): Promise<void> {
    const batch = this.parser.push(chunk);
    await this.persistBatch(batch);
  }

  private async consumeStderr(chunk: Uint8Array | string): Promise<void> {
    const text =
      typeof chunk === "string"
        ? chunk
        : Buffer.from(chunk).toString("utf8");
    const safe = boundedUtf8(redactRuntimeText(text), MAX_STDERR_BYTES);
    if (safe) await this.log.append("stderr", safe);
  }

  private async persistBatch(batch: {
    events: CodexJsonlEvent[];
    errors: Array<{ code: string; lineNumber: number; detail: string }>;
  }): Promise<void> {
    for (const event of batch.events) {
      await this.persistEvent(event);
    }
    for (const error of batch.errors) {
      await this.log.append(
        "stderr",
        JSON.stringify({
          code: error.code,
          lineNumber: error.lineNumber,
          detail: error.detail,
        }),
      );
    }
  }

  private async persistEvent(event: CodexJsonlEvent): Promise<void> {
    if (event.kind === "message") {
      this.finalResponse = { text: event.text, finishReason: "stop" };
      await this.log.append(
        "message",
        JSON.stringify({
          text: event.text,
          ...(event.itemId ? { itemId: event.itemId } : {}),
        }),
      );
      return;
    }
    if (event.kind === "usage") {
      this.reportedUsage = reportedUsage(event.usage);
      await this.log.append("usage", JSON.stringify(this.reportedUsage));
      return;
    }
    if (event.state === "failed") {
      this.authoritativeFailure = {
        code: safeFailureCode(event.error?.code),
        detail: safeFailureDetail(
          event.error?.detail ?? "Codex reported a failed turn.",
        ),
      };
    }
    await this.log.append(
      "status",
      JSON.stringify({
        source: "codex-jsonl",
        state: event.state,
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.error ? { error: event.error } : {}),
      }),
    );
  }
}

function reportedUsage(usage: CodexUsage): RuntimeReportedUsage {
  return {
    source: "cli_reported",
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
  };
}

function transitionKey(
  sessionId: string,
  generation: number,
  state: string,
): string {
  return `runtime:${sessionId}:${generation}:${state}`;
}

async function settleWithin(
  completions: readonly Promise<void>[],
  timeoutMs: number,
): Promise<void> {
  if (!completions.length) return;
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(completions).then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(
            new AgentHostError(
              "runtime_suspend_timeout",
              "Runtime process termination did not settle before the safety timeout.",
              503,
            ),
          );
        }, timeoutMs);
        timeout.unref();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function safeFailureCode(value: string | undefined): string {
  return value && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value)
    ? value
    : "runtime_process_failed";
}

function safeFailureDetail(value: unknown): string {
  const text =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.name
        : "The runtime process failed.";
  return boundedUtf8(redactRuntimeText(text), 500);
}

function isCancellationExit(exit: RuntimeProcessExit): boolean {
  return (
    exit.exitCode === 130 ||
    exit.failureCode === "cancelled" ||
    exit.failureCode === "runtime_cancelled"
  );
}

function boundedUtf8(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return value;
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/u, "");
}

function isTerminal(session: RuntimeSessionRecord): boolean {
  return (
    session.state === "completed" ||
    session.state === "failed" ||
    session.state === "cancelled" ||
    session.state === "interrupted"
  );
}

function generationMismatchPage(
  session: RuntimeSessionRecord,
  requestedGeneration: number,
): FramedLogPage {
  return {
    sessionId: session.sessionId,
    generation: session.generation,
    frames: [],
    cursor: {
      sessionId: session.sessionId,
      generation: session.generation,
      sequence: session.lastOutputSequence,
    },
    nextSequence: session.lastOutputSequence + 1,
    hasMore: false,
    tornTail: false,
    gap: {
      reason: "generation-mismatch",
      expectedGeneration: requestedGeneration,
      actualGeneration: session.generation,
      byteOffset: 0,
    },
  };
}

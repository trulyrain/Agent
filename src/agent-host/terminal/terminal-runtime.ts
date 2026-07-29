import path from "node:path";

import { sha256 } from "../canonical";
import {
  AgentHostConflictError,
  AgentHostError,
  AgentHostIntegrityError,
  AgentHostUnavailableError,
} from "../errors";
import type {
  TerminalJournalFence,
  TerminalSessionJournalV6,
} from "./terminal-journal-v6";
import { TerminalFramedOutput } from "./terminal-output";
import {
  TERMINAL_SESSION_PROTOCOL_VERSION,
  type TerminalSessionAttachResult,
  type TerminalSessionCreateParams,
  type TerminalSessionRecord,
  type TerminalSessionResizeParams,
  type TerminalSessionSignalParams,
  type TerminalSessionTerminateParams,
  type TerminalSessionTransientInputParams,
  terminalSessionAttachParamsSchema,
  terminalSessionCreateParamsSchema,
  terminalSessionDetachParamsSchema,
  terminalSessionResizeParamsSchema,
  terminalSessionSignalParamsSchema,
  terminalSessionTerminateParamsSchema,
  terminalSessionTransientInputParamsSchema,
} from "./terminal-protocol";
import type {
  SafeTerminalLaunchSpec,
  TerminalProcessExit,
  TerminalProcessHandle,
  TerminalProcessSupervisor,
} from "./terminal-supervisor";

export interface TerminalRuntimeFence {
  hostId: string;
  hostCreationTime: string;
  schedulerLeaseName: string;
  schedulerEpoch: number;
}

export interface TerminalSessionRuntimeOptions {
  journal: TerminalSessionJournalV6;
  supervisor: TerminalProcessSupervisor;
  outputDirectory: string;
  fence: () => TerminalRuntimeFence | undefined;
  now?: () => number;
  sensitiveValues?: () => readonly string[];
}

interface ActiveTerminal {
  terminalSessionId: string;
  generation: number;
  output: TerminalFramedOutput;
  handle: TerminalProcessHandle;
  totalOutputBytes: number;
  totalOutputFrames: number;
  outputTail: Promise<void>;
  finalization?: Promise<TerminalSessionRecord>;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * Host-owned terminal coordinator. Public callers supply only versioned
 * terminal contracts; process identity, output files, fences and supervisor
 * handles never cross this boundary.
 */
export class TerminalSessionRuntime {
  private readonly journal: TerminalSessionJournalV6;
  private readonly supervisor: TerminalProcessSupervisor;
  private readonly outputDirectory: string;
  private readonly fenceProvider: () => TerminalRuntimeFence | undefined;
  private readonly now: () => number;
  private readonly sensitiveValues: () => readonly string[];
  private readonly active = new Map<string, ActiveTerminal>();
  private readonly createOperations = new Map<
    string,
    Promise<{ created: boolean; session: TerminalSessionRecord }>
  >();
  private readonly commandOperations = new Map<string, Promise<unknown>>();
  private lastTimestampMs = 0;
  private stopping = false;

  constructor(options: TerminalSessionRuntimeOptions) {
    this.journal = options.journal;
    this.supervisor = options.supervisor;
    this.outputDirectory = path.resolve(options.outputDirectory);
    this.fenceProvider = options.fence;
    this.now = options.now ?? Date.now;
    this.sensitiveValues = options.sensitiveValues ?? (() => []);
  }

  available(): boolean {
    return !this.stopping && this.supervisor.available();
  }

  async recover(): Promise<TerminalSessionRecord[]> {
    if (this.active.size > 0 || this.createOperations.size > 0) {
      throw new AgentHostConflictError(
        "Terminal recovery cannot run while processes are active.",
      );
    }
    return this.journal.recoverActiveSessions(
      this.requiredFence(),
      this.nextTimestamp(),
    );
  }

  async create(
    paramsValue: TerminalSessionCreateParams,
  ): Promise<{ created: boolean; session: TerminalSessionRecord }> {
    const params = terminalSessionCreateParamsSchema.parse(paramsValue);
    if (!this.available()) {
      throw new AgentHostUnavailableError(
        "The terminal process supervisor is unavailable.",
      );
    }
    const inFlight = this.createOperations.get(params.terminalSessionId);
    if (inFlight) return inFlight;
    const operation = this.createTerminal(params);
    this.createOperations.set(params.terminalSessionId, operation);
    try {
      return await operation;
    } finally {
      if (this.createOperations.get(params.terminalSessionId) === operation) {
        this.createOperations.delete(params.terminalSessionId);
      }
    }
  }

  get(terminalSessionId: string): TerminalSessionRecord {
    const session = this.journal.get(terminalSessionId);
    if (!session) {
      throw new AgentHostError(
        "terminal_session_not_found",
        "The terminal session was not found.",
        404,
      );
    }
    return session;
  }

  list(projectId: string, limit = 100): TerminalSessionRecord[] {
    return this.journal.listByProject(projectId, limit);
  }

  async attach(paramsValue: unknown): Promise<TerminalSessionAttachResult> {
    const params = terminalSessionAttachParamsSchema.parse(paramsValue);
    const before = this.requiredSnapshot(params.terminalSessionId);
    const output =
      this.active.get(params.terminalSessionId)?.output ??
      (await this.openOutput(before.session, []));
    const shouldDispose = !this.active.has(params.terminalSessionId);
    try {
      const replay = await output.read({
        afterCursor: params.afterCursor,
        maxFrames: params.maxFrames,
        maxBytes: params.maxBytes,
      });
      const current = this.requiredSnapshot(params.terminalSessionId);
      const attached = this.journal.markAttached({
        ...this.requiredFence(),
        terminalSessionId: params.terminalSessionId,
        generation: current.session.generation,
        expectedVersion: current.sessionVersion,
        timestamp: this.nextTimestamp(),
      });
      if (replay.mode === "snapshot-required") {
        return {
          protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
          mode: "snapshot-required",
          session: attached,
          reason: replay.reason,
          earliestAvailableCursor: {
            generation: attached.generation,
            sequence: 0,
          },
          currentCursor: replay.currentCursor,
        };
      }
      return {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        mode: "delta",
        session: attached,
        frames: replay.frames,
        nextCursor: replay.nextCursor,
      };
    } finally {
      if (shouldDispose) output.dispose();
    }
  }

  detach(paramsValue: unknown): { detached: boolean } {
    const params = terminalSessionDetachParamsSchema.parse(paramsValue);
    const session = this.get(params.terminalSessionId);
    if (session.generation !== params.generation) {
      throw new AgentHostConflictError(
        "The terminal generation changed before detach.",
      );
    }
    return { detached: true };
  }

  async input(
    paramsValue: TerminalSessionTransientInputParams,
  ): Promise<{
    accepted: boolean;
    inputSequence: number;
    acceptedBytes: number;
  }> {
    const params =
      terminalSessionTransientInputParamsSchema.parse(paramsValue);
    const active = this.requiredActive(
      params.terminalSessionId,
      params.generation,
    );
    const reservation = this.journal.reserveInput(
      params,
      this.requiredFence(),
      this.nextTimestamp(),
    );
    if (reservation.replayed && reservation.command.state === "applied") {
      return {
        accepted: true,
        inputSequence: params.inputSequence,
        acceptedBytes:
          reservation.command.transientInputByteCount ?? 0,
      };
    }
    const operation = this.replayedOrStart(
      reservation.command.commandId,
      reservation.replayed,
      reservation.command.state,
      async () => {
        active.output.addSensitiveValue(params.data);
        try {
          const receipt = await active.handle.input(params.data);
          const command = this.journal.settleCommand({
            ...this.requiredFence(),
            commandId: reservation.command.commandId,
            expectedVersion: reservation.command.commandVersion,
            state: "applied",
            resultCode: "accepted",
            inputReceipt: receipt,
            timestamp: this.nextTimestamp(),
          });
          return {
            accepted: command.state === "applied",
            inputSequence: params.inputSequence,
            acceptedBytes: receipt.acceptedBytes,
          };
        } catch (error) {
          this.rejectReservedCommand(reservation.command.commandId);
          if (error instanceof AgentHostError) throw error;
          throw new AgentHostUnavailableError(
            "The terminal rejected transient input.",
            { cause: error },
          );
        }
      },
    );
    return operation as Promise<{
      accepted: boolean;
      inputSequence: number;
      acceptedBytes: number;
    }>;
  }

  async resize(
    paramsValue: TerminalSessionResizeParams,
  ): Promise<{ applied: boolean; dimensions: TerminalSessionResizeParams["dimensions"] }> {
    const params = terminalSessionResizeParamsSchema.parse(paramsValue);
    const active = this.requiredActive(
      params.terminalSessionId,
      params.generation,
    );
    const reservation = this.journal.reserveResize(
      params,
      this.requiredFence(),
      this.nextTimestamp(),
    );
    if (reservation.replayed && reservation.command.state === "applied") {
      return { applied: true, dimensions: params.dimensions };
    }
    const operation = this.replayedOrStart(
      reservation.command.commandId,
      reservation.replayed,
      reservation.command.state,
      async () => {
        try {
          await active.handle.resize(params.dimensions);
          this.journal.settleCommand({
            ...this.requiredFence(),
            commandId: reservation.command.commandId,
            expectedVersion: reservation.command.commandVersion,
            state: "applied",
            resultCode: "applied",
            dimensions: params.dimensions,
            timestamp: this.nextTimestamp(),
          });
          return { applied: true, dimensions: params.dimensions };
        } catch (error) {
          this.rejectReservedCommand(reservation.command.commandId);
          throw new AgentHostUnavailableError(
            "The terminal resize operation failed.",
            { cause: error },
          );
        }
      },
    );
    return operation as Promise<{
      applied: boolean;
      dimensions: TerminalSessionResizeParams["dimensions"];
    }>;
  }

  async signal(
    paramsValue: TerminalSessionSignalParams,
  ): Promise<{ accepted: boolean }> {
    const params = terminalSessionSignalParamsSchema.parse(paramsValue);
    const active = this.requiredActive(
      params.terminalSessionId,
      params.generation,
    );
    const reservation = this.journal.reserveSignal(
      params,
      this.requiredFence(),
      this.nextTimestamp(),
    );
    if (reservation.replayed && reservation.command.state === "applied") {
      return { accepted: true };
    }
    const operation = this.replayedOrStart(
      reservation.command.commandId,
      reservation.replayed,
      reservation.command.state,
      async () => {
        try {
          await active.handle.signal(params.signal);
          this.journal.settleCommand({
            ...this.requiredFence(),
            commandId: reservation.command.commandId,
            expectedVersion: reservation.command.commandVersion,
            state: "applied",
            resultCode: "accepted",
            timestamp: this.nextTimestamp(),
          });
          return { accepted: true };
        } catch (error) {
          this.rejectReservedCommand(reservation.command.commandId);
          throw new AgentHostUnavailableError(
            "The terminal signal operation failed.",
            { cause: error },
          );
        }
      },
    );
    return operation as Promise<{ accepted: boolean }>;
  }

  async terminate(
    paramsValue: TerminalSessionTerminateParams,
  ): Promise<{ accepted: boolean; session: TerminalSessionRecord }> {
    const params = terminalSessionTerminateParamsSchema.parse(paramsValue);
    const active = this.requiredActive(
      params.terminalSessionId,
      params.generation,
    );
    const reservation = this.journal.reserveTerminate(
      params,
      this.requiredFence(),
      this.nextTimestamp(),
    );
    if (reservation.replayed && reservation.command.state === "applied") {
      return {
        accepted: true,
        session: this.get(params.terminalSessionId),
      };
    }
    const operation = this.replayedOrStart(
      reservation.command.commandId,
      reservation.replayed,
      reservation.command.state,
      async () => {
        const snapshot = this.requiredSnapshot(params.terminalSessionId);
        if (snapshot.session.state === "running") {
          this.journal.markTerminating({
            ...this.requiredFence(),
            terminalSessionId: params.terminalSessionId,
            generation: params.generation,
            expectedVersion: snapshot.sessionVersion,
            timestamp: this.nextTimestamp(),
          });
        }
        try {
          await active.handle.terminate();
          const exit = await active.handle.completion;
          if (!exit.treeEmpty) {
            throw new AgentHostIntegrityError(
              "The terminal process tree did not provide an empty proof.",
            );
          }
          const session = await this.finalize(active, exit);
          this.journal.settleCommand({
            ...this.requiredFence(),
            commandId: reservation.command.commandId,
            expectedVersion: reservation.command.commandVersion,
            state: "applied",
            resultCode: "tree_empty",
            timestamp: this.nextTimestamp(),
          });
          return { accepted: true, session };
        } catch (error) {
          this.rejectReservedCommand(reservation.command.commandId);
          if (error instanceof AgentHostError) throw error;
          throw new AgentHostUnavailableError(
            "The terminal termination operation failed.",
            { cause: error },
          );
        }
      },
    );
    return operation as Promise<{
      accepted: boolean;
      session: TerminalSessionRecord;
    }>;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const active = [...this.active.values()];
    await Promise.allSettled(
      active.map(async (terminal) => {
        await terminal.handle.terminate();
        const exit = await terminal.handle.completion;
        await this.finalize(terminal, exit);
      }),
    );
  }

  private async createTerminal(
    params: TerminalSessionCreateParams,
  ): Promise<{ created: boolean; session: TerminalSessionRecord }> {
    const created = this.journal.create({
      ...params,
      ...this.requiredFence(),
      timestamp: this.nextTimestamp(),
    });
    if (!created.created) {
      const active = this.active.get(params.terminalSessionId);
      if (created.session.state === "running" && !active) {
        throw new AgentHostUnavailableError(
          "The durable terminal process requires startup recovery.",
        );
      }
      return created;
    }

    const output = await this.openOutput(
      created.session,
      this.sensitiveValues(),
    );
    const ready = deferred();
    let active: ActiveTerminal | undefined;
    const sink = {
      write: async (chunk: Uint8Array | string) => {
        await ready.promise;
        if (!active) {
          throw new AgentHostIntegrityError(
            "The terminal output sink lost its process binding.",
          );
        }
        await this.appendOutput(active, chunk, false);
      },
      close: async () => {
        await ready.promise;
        if (!active) {
          throw new AgentHostIntegrityError(
            "The terminal output sink lost its process binding.",
          );
        }
        await this.appendOutput(active, undefined, true);
      },
    };

    try {
      const launch: SafeTerminalLaunchSpec = {
        terminalSessionId: created.session.terminalSessionId,
        generation: created.session.generation,
        projectId: created.session.projectId,
        workspaceBindingId: created.session.workspaceBindingId,
        workspaceBindingRevision:
          created.session.workspaceBindingRevision,
        shellProfileId: created.session.shellProfileId,
        relativeCwd: created.session.relativeCwd,
        dimensions: created.session.dimensions,
      };
      const handle = await this.supervisor.start(launch, sink);
      active = {
        terminalSessionId: created.session.terminalSessionId,
        generation: created.session.generation,
        output,
        handle,
        totalOutputBytes: 0,
        totalOutputFrames: 0,
        outputTail: Promise.resolve(),
      };
      this.active.set(created.session.terminalSessionId, active);
      const snapshot = this.requiredSnapshot(
        created.session.terminalSessionId,
      );
      const running = this.journal.markRunning({
        ...this.requiredFence(),
        terminalSessionId: created.session.terminalSessionId,
        generation: created.session.generation,
        expectedVersion: snapshot.sessionVersion,
        controllerId: handle.controllerId,
        rootPid: handle.processId,
        rootCreationTime: handle.processCreationTime,
        timestamp: this.nextTimestamp(),
      });
      ready.resolve();
      void handle.completion
        .then((exit) => this.finalize(active!, exit))
        .catch(() => undefined);
      return { created: true, session: running };
    } catch (error) {
      ready.reject(error);
      output.dispose();
      const snapshot = this.journal.getSnapshot(
        created.session.terminalSessionId,
      );
      if (
        snapshot &&
        ["starting", "running", "terminating"].includes(
          snapshot.session.state,
        )
      ) {
        try {
          this.journal.complete({
            ...this.requiredFence(),
            terminalSessionId: created.session.terminalSessionId,
            generation: created.session.generation,
            expectedVersion: snapshot.sessionVersion,
            terminal: {
              kind: "failed",
              failureCode: "terminal_start_failed",
              occurredAt: this.nextTimestamp(),
            },
            timestamp: this.nextTimestamp(),
          });
        } catch {
          // Preserve the original supervisor failure. Startup recovery will
          // normalize any remaining active durable session.
        }
      }
      this.active.delete(created.session.terminalSessionId);
      throw new AgentHostUnavailableError(
        "The terminal process could not be started.",
        { cause: error },
      );
    }
  }

  private appendOutput(
    active: ActiveTerminal,
    chunk: Uint8Array | string | undefined,
    close: boolean,
  ): Promise<void> {
    const operation = active.outputTail.then(async () => {
      const frames = close
        ? await active.output.close()
        : await active.output.write(chunk!);
      if (frames.length === 0) return;
      active.totalOutputFrames += frames.length;
      active.totalOutputBytes += frames.reduce(
        (total, frame) => total + frame.byteCount,
        0,
      );
      const checkpoint = await active.output.checkpoint();
      if (!checkpoint.hash) {
        throw new AgentHostIntegrityError(
          "The terminal output checkpoint lost its chain hash.",
        );
      }
      const snapshot = this.requiredSnapshot(active.terminalSessionId);
      this.journal.commitOutputCheckpoint({
        ...this.requiredFence(),
        terminalSessionId: active.terminalSessionId,
        generation: active.generation,
        expectedVersion: snapshot.sessionVersion,
        expectedNextOutputSequence:
          snapshot.session.nextOutputSequence,
        sequence: checkpoint.sequence,
        byteCount: active.totalOutputBytes,
        frameCount: active.totalOutputFrames,
        logReferenceHash: terminalLogReferenceHash(
          active.terminalSessionId,
          active.generation,
        ),
        chainHash: checkpoint.hash,
        timestamp: this.nextTimestamp(),
      });
    });
    active.outputTail = operation;
    return operation;
  }

  private finalize(
    active: ActiveTerminal,
    exit: TerminalProcessExit,
  ): Promise<TerminalSessionRecord> {
    if (active.finalization) return active.finalization;
    active.finalization = (async () => {
      await active.outputTail;
      const snapshot = this.requiredSnapshot(active.terminalSessionId);
      if (
        ["exited", "failed", "interrupted", "history-only"].includes(
          snapshot.session.state,
        )
      ) {
        return snapshot.session;
      }
      const occurredAt = this.nextTimestamp();
      const terminal =
        exit.kind === "exited"
          ? {
              kind: "exited" as const,
              exitCode: exit.exitCode ?? 0,
              occurredAt,
            }
          : exit.kind === "failed"
            ? {
                kind: "failed" as const,
                ...(exit.exitCode !== undefined
                  ? { exitCode: exit.exitCode }
                  : {}),
                failureCode:
                  exit.failureCode ?? "terminal_process_failed",
                occurredAt,
              }
            : {
                kind: "interrupted" as const,
                failureCode:
                  exit.failureCode ?? "terminal_process_interrupted",
                occurredAt,
              };
      return this.journal.complete({
        ...this.requiredFence(),
        terminalSessionId: active.terminalSessionId,
        generation: active.generation,
        expectedVersion: snapshot.sessionVersion,
        terminal,
        timestamp: this.nextTimestamp(),
      });
    })().finally(() => {
      this.active.delete(active.terminalSessionId);
    });
    return active.finalization;
  }

  private rejectReservedCommand(commandId: string): void {
    try {
      const operation = this.commandOperations.get(commandId);
      void operation;
      this.journal.settleCommand({
        ...this.requiredFence(),
        commandId,
        expectedVersion: 1,
        state: "rejected",
        resultCode: "supervisor_failed",
        timestamp: this.nextTimestamp(),
      });
    } catch {
      // A durable reserved command is intentionally left for explicit
      // recovery if the rejection receipt cannot be committed.
    }
  }

  private replayedOrStart<T>(
    commandId: string,
    replayed: boolean,
    state: "reserved" | "applied" | "rejected",
    operation: () => Promise<T>,
  ): Promise<T> {
    const inFlight = this.commandOperations.get(commandId);
    if (inFlight) return inFlight as Promise<T>;
    if (replayed) {
      throw new AgentHostUnavailableError(
        state === "reserved"
          ? "The reserved terminal command requires recovery before replay."
          : "The rejected terminal command cannot be replayed.",
      );
    }
    const promise = operation().finally(() => {
      if (this.commandOperations.get(commandId) === promise) {
        this.commandOperations.delete(commandId);
      }
    });
    this.commandOperations.set(commandId, promise);
    return promise;
  }

  private requiredActive(
    terminalSessionId: string,
    generation: number,
  ): ActiveTerminal {
    const active = this.active.get(terminalSessionId);
    if (!active || active.generation !== generation) {
      throw new AgentHostConflictError(
        "The terminal process is not active in this Host generation.",
      );
    }
    return active;
  }

  private requiredSnapshot(terminalSessionId: string) {
    const snapshot = this.journal.getSnapshot(terminalSessionId);
    if (!snapshot) {
      throw new AgentHostError(
        "terminal_session_not_found",
        "The terminal session was not found.",
        404,
      );
    }
    return snapshot;
  }

  private requiredFence(): TerminalJournalFence {
    const fence = this.fenceProvider();
    if (!fence) {
      throw new AgentHostUnavailableError(
        "The terminal scheduler lease is unavailable.",
      );
    }
    return { ...fence, nowMs: this.now() };
  }

  private async openOutput(
    session: TerminalSessionRecord,
    sensitiveValues: readonly string[],
  ): Promise<TerminalFramedOutput> {
    return TerminalFramedOutput.open({
      filePath: path.join(
        this.outputDirectory,
        `${session.terminalSessionId}.${session.generation}.terminal.jsonl`,
      ),
      terminalSessionId: session.terminalSessionId,
      generation: session.generation,
      sensitiveValues,
      now: () => new Date(this.now()),
    });
  }

  private nextTimestamp(): string {
    const candidate = Math.max(this.now(), this.lastTimestampMs + 1);
    this.lastTimestampMs = candidate;
    return new Date(candidate).toISOString();
  }
}

function terminalLogReferenceHash(
  terminalSessionId: string,
  generation: number,
): string {
  return sha256(
    `ari-terminal-log-v1:${terminalSessionId}:${generation}`,
  );
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

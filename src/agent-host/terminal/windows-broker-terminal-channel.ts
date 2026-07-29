import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import type { Duplex } from "node:stream";

import type { TerminalDimensions } from "./terminal-protocol";
import {
  decodeOwnedWindowsBrokerTerminalFrame,
  encodeOwnedWindowsBrokerTerminalFrame,
  encodeWindowsBrokerTerminalControl,
  WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES,
  WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES,
  type WindowsBrokerTerminalLaunchTransfer,
} from "./windows-broker-terminal-transfer";
import { WINDOWS_RUNTIME_BROKER_PIPE } from "../runtime/windows-runtime-broker-probe";

const TERMINAL_REQUEST = Buffer.from("ARI2TERM0", "ascii");
const DEFAULT_START_TIMEOUT_MS = 30_000;

export interface WindowsBrokerTerminalIdentity {
  processId: number;
  processCreationFileTime: string;
  controllerId: string;
}

export interface WindowsBrokerTerminalPreparedIdentity
  extends WindowsBrokerTerminalIdentity {
  armNonce: Buffer;
}

export interface WindowsBrokerTerminalResult
  extends WindowsBrokerTerminalIdentity {
  exitCode: number;
  terminatedByBroker: boolean;
  treeEmpty: true;
}

export interface WindowsBrokerTerminalChannelHandle
  extends WindowsBrokerTerminalIdentity {
  completion: Promise<WindowsBrokerTerminalResult>;
  input(data: string): Promise<{
    acceptedBytes: number;
    inputSha256: string;
  }>;
  resize(dimensions: TerminalDimensions): Promise<void>;
  signal(signal: "interrupt" | "break" | "eof"): Promise<void>;
  terminate(): Promise<void>;
}

export class WindowsBrokerTerminalChannelError extends Error {
  constructor(
    readonly code:
      | "terminal_channel_invalid"
      | "terminal_channel_unavailable"
      | "terminal_channel_timeout"
      | "terminal_channel_truncated"
      | "terminal_channel_rejected"
      | "terminal_channel_sequence_invalid"
      | "terminal_channel_closed",
    readonly failureStage?: number,
    readonly win32Error?: number,
  ) {
    super("The Windows Runtime Broker terminal channel failed safely.");
    this.name = "WindowsBrokerTerminalChannelError";
  }
}

export async function startWindowsBrokerTerminal(input: {
  transfer: WindowsBrokerTerminalLaunchTransfer;
  startTimeoutMs?: number;
  open?: (pipePath: string) => Duplex;
  onOutput: (chunk: Buffer) => Promise<void> | void;
  onStarted: (
    identity: WindowsBrokerTerminalPreparedIdentity,
  ) => Promise<string> | string;
  onResumed: (
    identity: WindowsBrokerTerminalIdentity,
  ) => Promise<void> | void;
}): Promise<WindowsBrokerTerminalChannelHandle> {
  const startTimeoutMs =
    input.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  if (
    !input.transfer ||
    typeof input.transfer.writeAndDispose !== "function" ||
    !Number.isInteger(startTimeoutMs) ||
    startTimeoutMs < 1 ||
    startTimeoutMs > 60_000 ||
    typeof input.onOutput !== "function" ||
    typeof input.onStarted !== "function" ||
    typeof input.onResumed !== "function" ||
    (input.open !== undefined && typeof input.open !== "function")
  ) {
    throw new WindowsBrokerTerminalChannelError(
      "terminal_channel_invalid",
    );
  }

  const control = encodeWindowsBrokerTerminalControl(
    input.transfer.binding,
  );
  const stream = (input.open ?? ((pipe) => createConnection(pipe)))(
    WINDOWS_RUNTIME_BROKER_PIPE,
  );
  // A legacy or unavailable Broker may reject the command while the fixed
  // launch preface is still being written. Keep that Socket error inside the
  // promise boundary instead of allowing Node's EventEmitter to terminate
  // the Host process before establishTerminal installs its long-lived
  // listeners.
  const suppressEarlySocketError = () => undefined;
  stream.on("error", suppressEarlySocketError);
  try {
    await write(stream, TERMINAL_REQUEST);
    await write(stream, control);
    await input.transfer.writeAndDispose((frame) =>
      write(stream, frame),
    );
    const established = establishTerminal({
      stream,
      bindingHash: input.transfer.binding.launchBindingHash,
      startTimeoutMs,
      onOutput: input.onOutput,
      onStarted: input.onStarted,
      onResumed: input.onResumed,
    });
    stream.off("error", suppressEarlySocketError);
    return await established;
  } catch (error) {
    stream.destroy();
    if (
      error instanceof WindowsBrokerTerminalChannelError
    ) {
      throw error;
    }
    throw new WindowsBrokerTerminalChannelError(
      "terminal_channel_unavailable",
    );
  } finally {
    stream.off("error", suppressEarlySocketError);
    control.fill(0);
    input.transfer.dispose();
  }
}

function establishTerminal(input: {
  stream: Duplex;
  bindingHash: string;
  startTimeoutMs: number;
  onOutput: (chunk: Buffer) => Promise<void> | void;
  onStarted: (
    identity: WindowsBrokerTerminalPreparedIdentity,
  ) => Promise<string> | string;
  onResumed: (
    identity: WindowsBrokerTerminalIdentity,
  ) => Promise<void> | void;
}): Promise<WindowsBrokerTerminalChannelHandle> {
  return new Promise((resolveStart, rejectStart) => {
    let pending = Buffer.alloc(0);
    let queue = Promise.resolve();
    let startSettled = false;
    let terminalSettled = false;
    let identity: WindowsBrokerTerminalIdentity | undefined;
    let outputSequence = 0;
    let inputSequence = 0;
    let resizeSequence = 0;
    let signalSequence = 0;
    let outputClosed = false;
    let resolveCompletion!: (
      result: WindowsBrokerTerminalResult,
    ) => void;
    let rejectCompletion!: (error: Error) => void;
    const completion = new Promise<WindowsBrokerTerminalResult>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );
    // Avoid an unhandled rejection if launch fails before the caller receives
    // the handle. The original promise remains rejected for later consumers.
    void completion.catch(() => undefined);
    const timer = setTimeout(
      () =>
        fail(
          new WindowsBrokerTerminalChannelError(
            "terminal_channel_timeout",
          ),
        ),
      input.startTimeoutMs,
    );
    timer.unref?.();

    const onData = (chunk: Buffer) => {
      const next = Buffer.allocUnsafe(
        pending.byteLength + chunk.byteLength,
      );
      pending.copy(next);
      chunk.copy(next, pending.byteLength);
      pending.fill(0);
      pending = next;
      drain();
    };
    const onError = () => {
      void queue.then(() =>
        fail(
          new WindowsBrokerTerminalChannelError(
            "terminal_channel_unavailable",
          ),
        ),
      );
    };
    const onEnd = () => {
      void queue.then(() => {
        if (!terminalSettled) {
          fail(
            new WindowsBrokerTerminalChannelError(
              "terminal_channel_truncated",
            ),
          );
        }
      });
    };

    function drain(): void {
      while (
        pending.byteLength >=
        WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES
      ) {
        const payloadBytes = pending.readUInt32BE(12);
        if (payloadBytes > WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES) {
          fail(
            new WindowsBrokerTerminalChannelError(
              "terminal_channel_invalid",
            ),
          );
          return;
        }
        const frameBytes =
          WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES + payloadBytes;
        if (pending.byteLength < frameBytes) return;
        const frame = Buffer.allocUnsafe(frameBytes);
        pending.copy(frame, 0, 0, frameBytes);
        const remainder = Buffer.allocUnsafe(
          pending.byteLength - frameBytes,
        );
        pending.copy(remainder, 0, frameBytes);
        pending.fill(0);
        pending = remainder;
        queue = queue
          .then(() => acceptFrame(frame))
          .catch((error: unknown) =>
            fail(
              error instanceof Error
                ? error
                : new WindowsBrokerTerminalChannelError(
                    "terminal_channel_invalid",
                  ),
            ),
          );
      }
    }

    async function acceptFrame(frame: Buffer): Promise<void> {
      const owned = decodeOwnedWindowsBrokerTerminalFrame(frame, {
        direction: "broker-to-host",
        launchBindingHash: input.bindingHash,
      });
      if (owned.kind === "process-start") {
        if (identity || owned.sequence !== 0) {
          owned.dispose();
          throw sequenceError();
        }
        const prepared = await owned.consumeAndDispose((payload) => {
          const processId = payload.readUInt32LE(0);
          const reserved = payload.readUInt32LE(4);
          const processCreationFileTime = payload
            .readBigUInt64LE(8)
            .toString();
          const controllerId = payload
            .subarray(16, 48)
            .toString("hex");
          const armNonce = Buffer.from(payload.subarray(48, 80));
          if (
            processId === 0 ||
            reserved !== 0 ||
            processCreationFileTime === "0" ||
            /^0{64}$/u.test(controllerId) ||
            armNonce.every((byte) => byte === 0)
          ) {
            armNonce.fill(0);
            throw new WindowsBrokerTerminalChannelError(
              "terminal_channel_invalid",
            );
          }
          return {
            processId,
            processCreationFileTime,
            controllerId,
            armNonce,
          };
        });
        identity = {
          processId: prepared.processId,
          processCreationFileTime:
            prepared.processCreationFileTime,
          controllerId: prepared.controllerId,
        };
        try {
          const proof = await input.onStarted(prepared);
          if (!/^[a-f0-9]{64}$/u.test(proof)) {
            throw new WindowsBrokerTerminalChannelError(
              "terminal_channel_invalid",
            );
          }
          const resumePayload = Buffer.alloc(64);
          try {
            prepared.armNonce.copy(resumePayload, 0);
            Buffer.from(proof, "hex").copy(resumePayload, 32);
            await sendFrame("resume", 0, resumePayload);
          } finally {
            resumePayload.fill(0);
          }
        } finally {
          prepared.armNonce.fill(0);
        }
        return;
      }
      if (owned.kind === "resumed") {
        if (!identity || startSettled || owned.sequence !== 0) {
          owned.dispose();
          throw sequenceError();
        }
        await owned.consumeAndDispose(async (payload) => {
          if (payload.toString("hex") !== identity!.controllerId) {
            throw sequenceError();
          }
          await input.onResumed(identity!);
        });
        clearTimeout(timer);
        startSettled = true;
        resolveStart(channelHandle(identity));
        return;
      }
      if (owned.kind === "output") {
        if (
          !startSettled ||
          outputClosed ||
          owned.sequence !== outputSequence
        ) {
          owned.dispose();
          throw sequenceError();
        }
        outputSequence += 1;
        await owned.consumeAndDispose(input.onOutput);
        return;
      }
      if (owned.kind === "output-close") {
        if (
          !identity ||
          outputClosed ||
          owned.sequence !== outputSequence
        ) {
          owned.dispose();
          throw sequenceError();
        }
        outputClosed = true;
        owned.dispose();
        return;
      }
      if (owned.kind === "error") {
        const failure = await owned.consumeAndDispose((payload) => ({
          stage: payload.readUInt32LE(0),
          win32: payload.readUInt32LE(4),
        }));
        throw new WindowsBrokerTerminalChannelError(
          "terminal_channel_rejected",
          failure.stage,
          failure.win32,
        );
      }
      if (owned.kind === "process-exit") {
        if (
          !identity ||
          !outputClosed ||
          terminalSettled ||
          owned.sequence !== 0
        ) {
          owned.dispose();
          throw sequenceError();
        }
        const result = await owned.consumeAndDispose((payload) => {
          const exitCode = payload.readUInt32LE(0);
          const flags = payload.readUInt32LE(4);
          const activeProcessCount = payload.readUInt32LE(8);
          const reserved = payload.readUInt32LE(12);
          const controllerId = payload
            .subarray(16, 48)
            .toString("hex");
          if (
            reserved !== 0 ||
            activeProcessCount !== 0 ||
            controllerId !== identity!.controllerId ||
            (flags & ~1) !== 0
          ) {
            throw new WindowsBrokerTerminalChannelError(
              "terminal_channel_invalid",
            );
          }
          return {
            ...identity!,
            exitCode,
            terminatedByBroker: (flags & 1) === 1,
            treeEmpty: true as const,
          };
        });
        const acknowledgement = Buffer.from(
          identity.controllerId,
          "hex",
        );
        try {
          await sendFrame("exit-ack", 0, acknowledgement);
        } finally {
          acknowledgement.fill(0);
        }
        terminalSettled = true;
        cleanup();
        guardSettledStream();
        input.stream.end();
        resolveCompletion(result);
        return;
      }
      owned.dispose();
      throw new WindowsBrokerTerminalChannelError(
        "terminal_channel_invalid",
      );
    }

    function channelHandle(
      value: WindowsBrokerTerminalIdentity,
    ): WindowsBrokerTerminalChannelHandle {
      return {
        ...value,
        completion,
        async input(data) {
          if (terminalSettled || typeof data !== "string") {
            throw closedError();
          }
          const bytes = Buffer.from(data, "utf8");
          try {
            if (
              bytes.byteLength < 1 ||
              bytes.byteLength >
                WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES
            ) {
              throw new WindowsBrokerTerminalChannelError(
                "terminal_channel_invalid",
              );
            }
            const sequence = inputSequence++;
            await sendFrame("input", sequence, bytes);
            return {
              acceptedBytes: bytes.byteLength,
              inputSha256: createHash("sha256")
                .update(bytes)
                .digest("hex"),
            };
          } finally {
            bytes.fill(0);
          }
        },
        async resize(dimensions) {
          if (
            terminalSettled ||
            !Number.isInteger(dimensions.columns) ||
            dimensions.columns < 2 ||
            dimensions.columns > 500 ||
            !Number.isInteger(dimensions.rows) ||
            dimensions.rows < 1 ||
            dimensions.rows > 300
          ) {
            throw closedError();
          }
          const payload = Buffer.alloc(8);
          try {
            payload.writeUInt32LE(dimensions.columns, 0);
            payload.writeUInt32LE(dimensions.rows, 4);
            await sendFrame("resize", resizeSequence++, payload);
          } finally {
            payload.fill(0);
          }
        },
        async signal(signal) {
          if (
            terminalSettled ||
            !["interrupt", "break", "eof"].includes(signal)
          ) {
            throw closedError();
          }
          const payload = Buffer.alloc(4);
          try {
            payload.writeUInt32LE(
              signal === "interrupt"
                ? 1
                : signal === "break"
                  ? 2
                  : 3,
              0,
            );
            await sendFrame("signal", signalSequence++, payload);
          } finally {
            payload.fill(0);
          }
        },
        async terminate() {
          if (terminalSettled) return;
          await sendFrame("terminate", 0);
        },
      };
    }

    async function sendFrame(
      kind:
        | "input"
        | "resize"
        | "signal"
        | "terminate"
        | "resume"
        | "exit-ack",
      sequence: number,
      payload?: Buffer,
    ): Promise<void> {
      if (terminalSettled) throw closedError();
      const frame = encodeOwnedWindowsBrokerTerminalFrame({
        kind,
        sequence,
        launchBindingHash: input.bindingHash,
        payload,
      });
      await frame.writeAndDispose((bytes) =>
        write(input.stream, bytes),
      );
    }

    function fail(error: Error): void {
      if (terminalSettled) return;
      terminalSettled = true;
      clearTimeout(timer);
      cleanup();
      guardSettledStream();
      input.stream.destroy();
      pending.fill(0);
      pending = Buffer.alloc(0);
      if (!startSettled) {
        startSettled = true;
        rejectStart(error);
      }
      rejectCompletion(error);
    }

    function cleanup(): void {
      input.stream.off("data", onData);
      input.stream.off("error", onError);
      input.stream.off("end", onEnd);
      input.stream.off("close", onEnd);
      pending.fill(0);
      pending = Buffer.alloc(0);
    }

    function guardSettledStream(): void {
      // Named pipes can report a late EPIPE after the authenticated
      // process-exit/ACK exchange has already settled. Once the protocol is
      // terminal, the transport error cannot change the durable result and
      // must not become an unhandled EventEmitter exception.
      const absorbLateTransportError = () => undefined;
      input.stream.on("error", absorbLateTransportError);
      input.stream.once("close", () => {
        input.stream.off("error", absorbLateTransportError);
      });
    }

    input.stream.on("data", onData);
    input.stream.once("error", onError);
    input.stream.once("end", onEnd);
    input.stream.once("close", onEnd);
  });
}

function write(stream: Duplex, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(bytes, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function sequenceError(): WindowsBrokerTerminalChannelError {
  return new WindowsBrokerTerminalChannelError(
    "terminal_channel_sequence_invalid",
  );
}

function closedError(): WindowsBrokerTerminalChannelError {
  return new WindowsBrokerTerminalChannelError(
    "terminal_channel_closed",
  );
}

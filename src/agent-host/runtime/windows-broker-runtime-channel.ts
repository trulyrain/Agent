import { createConnection } from "node:net";
import type { Duplex } from "node:stream";

import {
  decodeOwnedWindowsBrokerDataFrame,
  encodeOwnedWindowsBrokerDataFrame,
  WINDOWS_BROKER_DATA_HEADER_BYTES,
  WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES,
  WindowsBrokerDataProtocolError,
  WindowsBrokerDataSequenceGate,
  type WindowsBrokerLaunchBinding,
} from "./windows-broker-launch-v2";
import { WindowsBrokerRuntimeTransfer } from "./windows-broker-runtime-transfer";
import { WINDOWS_RUNTIME_BROKER_PIPE } from "./windows-runtime-broker-probe";

const RUN_REQUEST = Buffer.from("ARI2RUN00", "ascii");
const CONTROL_BYTES = 832;
const MAGIC = "ARIRUN2\0";
const IDENTIFIER_BYTES = 201;

const REASONING: Readonly<Record<WindowsBrokerLaunchBinding["reasoning"], number>> =
  Object.freeze({
    auto: 0,
    minimal: 1,
    low: 2,
    medium: 3,
    high: 4,
    xhigh: 5,
    max: 6,
    ultra: 7,
  });

export interface WindowsBrokerRuntimeResult {
  processId: number;
  processCreationFileTime: string;
  controllerId: string;
  exitCode: number;
  terminatedByBroker: boolean;
}

export interface WindowsBrokerRuntimeIdentity {
  processId: number;
  processCreationFileTime: string;
  controllerId: string;
}

export interface WindowsBrokerRuntimePreparedIdentity
  extends WindowsBrokerRuntimeIdentity {
  armNonce: Buffer;
}

export class WindowsBrokerRuntimeChannelError extends Error {
  constructor(
    readonly code:
      | "runtime_channel_invalid"
      | "runtime_channel_unavailable"
      | "runtime_channel_timeout"
      | "runtime_channel_truncated"
      | "runtime_channel_cancelled"
      | "runtime_channel_rejected",
    readonly failureStage?: number,
    readonly win32Error?: number,
  ) {
    super("The Windows Runtime Broker runtime channel failed safely.");
    this.name = "WindowsBrokerRuntimeChannelError";
  }
}

export async function runWindowsBrokerRuntime(input: {
  transfer: WindowsBrokerRuntimeTransfer;
  signal: AbortSignal;
  timeoutMs?: number;
  open?: (pipePath: string) => Duplex;
  onStdout: (chunk: Buffer) => Promise<void> | void;
  onStderr: (chunk: Buffer) => Promise<void> | void;
  onStarted: (
    identity: WindowsBrokerRuntimePreparedIdentity,
  ) => Promise<string> | string;
  onResumed: (
    identity: WindowsBrokerRuntimeIdentity,
  ) => Promise<void> | void;
}): Promise<WindowsBrokerRuntimeResult> {
  const timeoutMs = input.timeoutMs ?? 10 * 60_000;
  if (
    !(input.transfer instanceof WindowsBrokerRuntimeTransfer) ||
    !(input.signal instanceof AbortSignal) ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60 * 60_000 ||
    typeof input.onStdout !== "function" ||
    typeof input.onStderr !== "function" ||
    typeof input.onStarted !== "function" ||
    typeof input.onResumed !== "function" ||
    (input.open !== undefined && typeof input.open !== "function")
  ) {
    throw new WindowsBrokerRuntimeChannelError("runtime_channel_invalid");
  }

  const control = encodeRuntimeControl(input.transfer.binding);
  const stream = (input.open ?? ((pipe) => createConnection(pipe)))(
    WINDOWS_RUNTIME_BROKER_PIPE,
  );
  try {
    await write(stream, RUN_REQUEST);
    await write(stream, control);
    await input.transfer.writeAndDispose((frame) => write(stream, frame));
    return await receiveRuntimeResult({
      stream,
      signal: input.signal,
      timeoutMs,
      binding: input.transfer.binding,
      onStdout: input.onStdout,
      onStderr: input.onStderr,
      onStarted: input.onStarted,
      onResumed: input.onResumed,
    });
  } catch (error) {
    if (
      error instanceof WindowsBrokerRuntimeChannelError ||
      error instanceof WindowsBrokerDataProtocolError
    ) {
      throw error;
    }
    throw new WindowsBrokerRuntimeChannelError("runtime_channel_unavailable");
  } finally {
    control.fill(0);
    stream.destroy();
    input.transfer.dispose();
  }
}

export function encodeRuntimeControl(
  binding: WindowsBrokerLaunchBinding,
): Buffer {
  const frame = Buffer.alloc(CONTROL_BYTES);
  try {
    frame.write(MAGIC, 0, 8, "ascii");
    frame.writeUInt32LE(2, 8);
    frame.writeUInt32LE(binding.generation, 12);
    frame.writeUInt32LE(binding.toolGrant.includes("web-search") ? 1 : 0, 16);
    frame.writeUInt32LE(REASONING[binding.reasoning], 20);
    frame.writeBigUInt64LE(BigInt(binding.promptByteCount), 24);
    frame.writeUInt32LE(binding.workspacePathByteCount, 32);
    writeHash(frame, 40, binding.bundleManifestHash);
    writeHash(frame, 72, binding.workspacePathHash);
    writeHash(frame, 104, binding.promptHash);
    writeHash(frame, 136, binding.launchNonceHash);
    writeHash(frame, 168, binding.launchBindingHash);
    writeIdentifier(frame, 200, binding.sessionId);
    writeIdentifier(frame, 401, binding.bundleId);
    writeIdentifier(frame, 602, binding.model);
    return frame;
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

function receiveRuntimeResult(input: {
  stream: Duplex;
  signal: AbortSignal;
  timeoutMs: number;
  binding: WindowsBrokerLaunchBinding;
  onStdout: (chunk: Buffer) => Promise<void> | void;
  onStderr: (chunk: Buffer) => Promise<void> | void;
  onStarted: (
    identity: WindowsBrokerRuntimePreparedIdentity,
  ) => Promise<string> | string;
  onResumed: (
    identity: WindowsBrokerRuntimeIdentity,
  ) => Promise<void> | void;
}): Promise<WindowsBrokerRuntimeResult> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let queue = Promise.resolve();
    let settled = false;
    let exitObserved = false;
    let identity: WindowsBrokerRuntimeIdentity | undefined;
    let hardCancelTimer: NodeJS.Timeout | undefined;
    let cancelRequested = false;
    const gate = new WindowsBrokerDataSequenceGate("broker-to-host");
    const timer = setTimeout(
      () => requestCancel("runtime_channel_timeout"),
      input.timeoutMs,
    );
    timer.unref?.();

    const onAbort = () => requestCancel("runtime_channel_cancelled");
    const onError = () => {
      void queue.then(() => {
        if (!settled) {
          finish(
            new WindowsBrokerRuntimeChannelError(
              "runtime_channel_unavailable",
            ),
          );
        }
      });
    };
    const onEnd = () => {
      void queue.then(() => {
        if (!settled && !exitObserved) {
          finish(
            new WindowsBrokerRuntimeChannelError(
              "runtime_channel_truncated",
            ),
          );
        }
      });
    };
    // A Windows named-pipe reset may deliver a final Error event after a
    // protocol frame has already settled the request. Keep one inert listener
    // for the destroyed stream lifetime so that this transport epilogue cannot
    // escape as an uncaught exception and stop the entire Agent Host.
    const onSettledError = () => undefined;
    const onData = (chunk: Buffer) => {
      const next = Buffer.allocUnsafe(pending.byteLength + chunk.byteLength);
      pending.copy(next);
      chunk.copy(next, pending.byteLength);
      pending.fill(0);
      pending = next;
      drain();
    };

    function drain(): void {
      while (pending.byteLength >= WINDOWS_BROKER_DATA_HEADER_BYTES) {
        const payloadBytes = pending.readUInt32BE(12);
        if (payloadBytes > WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES) {
          finish(new WindowsBrokerDataProtocolError("data_frame_too_large"));
          return;
        }
        const frameBytes = WINDOWS_BROKER_DATA_HEADER_BYTES + payloadBytes;
        if (pending.byteLength < frameBytes) return;
        const frame = Buffer.allocUnsafe(frameBytes);
        pending.copy(frame, 0, 0, frameBytes);
        const remainder = Buffer.allocUnsafe(pending.byteLength - frameBytes);
        pending.copy(remainder, 0, frameBytes);
        pending.fill(0);
        pending = remainder;
        queue = queue.then(async () => {
          const owned = decodeOwnedWindowsBrokerDataFrame(frame, {
            direction: "broker-to-host",
            launchBindingHash: input.binding.launchBindingHash,
          });
          gate.accept(owned);
          if (owned.kind === "stdout" || owned.kind === "stderr") {
            await owned.consumeAndDispose((payload) =>
              owned.kind === "stdout"
                ? input.onStdout(payload)
                : input.onStderr(payload),
            );
            return;
          }
          if (owned.kind === "process-start") {
            const prepared = await owned.consumeAndDispose((payload) => {
              const processId = payload.readUInt32LE(0);
              const reserved = payload.readUInt32LE(4);
              const processCreationFileTime = payload
                .readBigUInt64LE(8)
                .toString();
              const controllerId = payload.subarray(16, 48).toString("hex");
              const armNonce = Buffer.from(payload.subarray(48, 80));
              if (
                processId === 0 ||
                reserved !== 0 ||
                processCreationFileTime === "0" ||
                /^0{64}$/u.test(controllerId) ||
                armNonce.every((byte) => byte === 0)
              ) {
                armNonce.fill(0);
                throw new WindowsBrokerRuntimeChannelError(
                  "runtime_channel_invalid",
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
              const durableArmProofHash =
                await input.onStarted(prepared);
              if (!/^[a-f0-9]{64}$/u.test(durableArmProofHash)) {
                throw new WindowsBrokerRuntimeChannelError(
                  "runtime_channel_invalid",
                );
              }
              const resumePayload = Buffer.allocUnsafe(64);
              try {
                prepared.armNonce.copy(resumePayload, 0);
                Buffer.from(durableArmProofHash, "hex").copy(
                  resumePayload,
                  32,
                );
                const resume = encodeOwnedWindowsBrokerDataFrame({
                  kind: "runtime-resume",
                  sequence: 0,
                  launchBindingHash: input.binding.launchBindingHash,
                  payload: resumePayload,
                });
                await resume.writeAndDispose((bytes) =>
                  write(input.stream, bytes),
                );
              } finally {
                resumePayload.fill(0);
              }
            } finally {
              prepared.armNonce.fill(0);
            }
            return;
          }
          if (owned.kind === "runtime-error") {
            const failure = await owned.consumeAndDispose(
              (payload) => ({
                stage: payload.readUInt32LE(0),
                win32: payload.readUInt32LE(4),
              }),
            );
            throw new WindowsBrokerRuntimeChannelError(
              "runtime_channel_rejected",
              failure.stage,
              failure.win32,
            );
          }
          if (owned.kind === "runtime-resumed") {
            if (!identity) {
              owned.dispose();
              throw new WindowsBrokerRuntimeChannelError(
                "runtime_channel_invalid",
              );
            }
            await owned.consumeAndDispose(async (payload) => {
              if (payload.toString("hex") !== identity!.controllerId) {
                throw new WindowsBrokerRuntimeChannelError(
                  "runtime_channel_invalid",
                );
              }
              await input.onResumed(identity!);
            });
            return;
          }
          if (owned.kind === "process-exit") {
            if (!identity) {
              owned.dispose();
              throw new WindowsBrokerRuntimeChannelError(
                "runtime_channel_invalid",
              );
            }
            const result = await owned.consumeAndDispose((payload) => ({
              ...identity!,
              exitCode: payload.readUInt32LE(0),
              terminatedByBroker: payload.readUInt32LE(4) === 1,
            }));
            const controllerIdBytes = Buffer.from(
              identity.controllerId,
              "hex",
            );
            try {
              const acknowledgement =
                encodeOwnedWindowsBrokerDataFrame({
                  kind: "runtime-exit-ack",
                  sequence: 0,
                  launchBindingHash:
                    input.binding.launchBindingHash,
                  payload: controllerIdBytes,
                });
              await acknowledgement.writeAndDispose((bytes) =>
                write(input.stream, bytes),
              );
            } finally {
              controllerIdBytes.fill(0);
            }
            exitObserved = true;
            finish(undefined, result);
            return;
          }
          owned.dispose();
        }).catch((error) =>
          finish(
            error instanceof Error
              ? error
              : new WindowsBrokerRuntimeChannelError(
                  "runtime_channel_unavailable",
                ),
          ),
        );
      }
    }

    function requestCancel(
      failureCode:
        | "runtime_channel_timeout"
        | "runtime_channel_cancelled",
    ): void {
      if (settled || cancelRequested) return;
      cancelRequested = true;
      clearTimeout(timer);
      const frame = encodeOwnedWindowsBrokerDataFrame({
        kind: "runtime-cancel",
        sequence: 0,
        launchBindingHash: input.binding.launchBindingHash,
      });
      void frame
        .writeAndDispose((bytes) => write(input.stream, bytes))
        .catch(() =>
          finish(
            new WindowsBrokerRuntimeChannelError(
              "runtime_channel_unavailable",
            ),
          ),
        );
      hardCancelTimer = setTimeout(
        () =>
          finish(new WindowsBrokerRuntimeChannelError(failureCode)),
        5_000,
      );
      hardCancelTimer.unref?.();
    }

    function cleanup(): void {
      clearTimeout(timer);
      if (hardCancelTimer) clearTimeout(hardCancelTimer);
      input.signal.removeEventListener("abort", onAbort);
      input.stream.off("data", onData);
      input.stream.off("error", onError);
      input.stream.on("error", onSettledError);
      input.stream.off("end", onEnd);
      input.stream.off("close", onEnd);
      pending.fill(0);
      pending = Buffer.alloc(0);
    }
    function finish(
      error?: Error,
      value?: WindowsBrokerRuntimeResult,
    ): void {
      if (settled) return;
      settled = true;
      cleanup();
      input.stream.destroy();
      if (error) reject(error);
      else resolve(value!);
    }

    input.signal.addEventListener("abort", onAbort, { once: true });
    input.stream.on("data", onData);
    input.stream.once("error", onError);
    input.stream.once("end", onEnd);
    input.stream.once("close", onEnd);
    if (input.signal.aborted) onAbort();
  });
}

function write(stream: Duplex, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(bytes, (error) => (error ? reject(error) : resolve()));
  });
}

function writeHash(frame: Buffer, offset: number, value: string): void {
  const hash = Buffer.from(value, "hex");
  if (hash.byteLength !== 32) throw new Error("runtime_control_hash_invalid");
  hash.copy(frame, offset);
  hash.fill(0);
}

function writeIdentifier(frame: Buffer, offset: number, value: string): void {
  const bytes = Buffer.from(value, "ascii");
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength >= IDENTIFIER_BYTES ||
    bytes.toString("ascii") !== value
  ) {
    bytes.fill(0);
    throw new Error("runtime_control_identifier_invalid");
  }
  bytes.copy(frame, offset);
  bytes.fill(0);
}

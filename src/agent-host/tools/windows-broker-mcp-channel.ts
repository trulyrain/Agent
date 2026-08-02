import { createConnection } from "node:net";
import type { Duplex } from "node:stream";

import type { ManagedMcpStdioSession } from "./managed-mcp-stdio-adapter";
import type { WindowsBrokerMcpTransport } from "./windows-broker-mcp-supervisor";
import {
  decodeOwnedWindowsBrokerMcpFrame,
  encodeOwnedWindowsBrokerMcpFrame,
  WINDOWS_BROKER_MCP_DATA_HEADER_BYTES,
  WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES,
  WindowsBrokerMcpProtocolError,
  WindowsBrokerMcpSequenceGate,
  type OwnedWindowsBrokerMcpFrame,
  type WindowsBrokerMcpLaunchBinding,
} from "./windows-broker-mcp-protocol";
import { WINDOWS_RUNTIME_BROKER_PIPE } from "../runtime/windows-runtime-broker-probe";

const REQUEST = Buffer.from("ARI2MCP10", "ascii");
export const WINDOWS_BROKER_MCP_CONTROL_BYTES = 1_536;
const CONTROL_MAGIC = "ARIMCP1\0";
const IDENTIFIER_BYTES = 201;
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const START_TIMEOUT_MS = 15_000;

export class WindowsBrokerMcpChannelError extends Error {
  constructor(readonly code:
    | "mcp_channel_invalid"
    | "mcp_channel_unavailable"
    | "mcp_channel_timeout"
    | "mcp_channel_cancelled"
    | "mcp_channel_rejected"
    | "mcp_channel_truncated",
    readonly failureStage?: number,
    readonly win32Code?: number) {
    super("The Windows Runtime Broker MCP channel failed safely.");
    this.name = "WindowsBrokerMcpChannelError";
  }
}

export class WindowsBrokerMcpPipeTransport implements WindowsBrokerMcpTransport {
  constructor(private readonly options: {
    open?: (pipePath: string) => Duplex;
    startTimeoutMs?: number;
    onStarted?: (identity: { processId: number; processCreationFileTime: string; controllerId: string }) => void;
  } = {}) {}

  async open(input: Parameters<WindowsBrokerMcpTransport["open"]>[0]): Promise<ManagedMcpStdioSession> {
    if (!(input.signal instanceof AbortSignal)) throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
    const timeoutMs = this.options.startTimeoutMs ?? START_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
    }
    const control = encodeWindowsBrokerMcpControl(input.binding);
    const stream = (this.options.open ?? ((pipe) => createConnection(pipe)))(WINDOWS_RUNTIME_BROKER_PIPE);
    const channel = new FramedMcpChannel(stream, input.binding);
    try {
      await write(stream, REQUEST);
      await write(stream, control);
      await channel.send("launch-nonce", 0, input.launchNonce);
      if (input.workspacePath) await channel.send("workspace-path", 0, input.workspacePath);
      let credentialSequence = 0;
      for (const [slotId, value] of [...input.credentials.entries()].sort(([left], [right]) => left.localeCompare(right))) {
        const block = encodeCredentialBlock(slotId, value);
        try { await channel.send("credential-block", credentialSequence++, block); } finally { block.fill(0); }
      }
      const identity = await channel.waitForStart(input.signal, timeoutMs);
      this.options.onStarted?.(identity);
      return channel.session(input.signal);
    } catch (error) {
      channel.destroy();
      if (error instanceof WindowsBrokerMcpChannelError || error instanceof WindowsBrokerMcpProtocolError) throw error;
      throw new WindowsBrokerMcpChannelError("mcp_channel_unavailable");
    } finally {
      control.fill(0);
    }
  }
}

export function encodeWindowsBrokerMcpControl(binding: WindowsBrokerMcpLaunchBinding): Buffer {
  const frame = Buffer.alloc(WINDOWS_BROKER_MCP_CONTROL_BYTES);
  try {
    frame.write(CONTROL_MAGIC, 0, 8, "ascii");
    frame.writeUInt32LE(1, 8);
    frame.writeUInt32LE(binding.purpose === "invoke" ? 1 : 0, 12);
    frame.writeUInt32LE(binding.attemptGeneration, 16);
    frame.writeUInt32LE(binding.workspaceAccess === "read" ? 1 : 0, 20);
    frame.writeUInt32LE(binding.workspacePathByteCount, 24);
    frame.writeUInt32LE(binding.credentialCount, 28);
    writeSafeInteger(frame, 32, binding.commandCatalogRevision);
    writeSafeInteger(frame, 40, binding.capabilityRegistryRevision);
    writeSafeInteger(frame, 48, binding.configurationRevision);
    writeSafeInteger(frame, 56, binding.runtimeRevision);
    writeSafeInteger(frame, 64, binding.inputByteCount);
    writeHash(frame, 72, binding.bundleManifestHash);
    writeHash(frame, 104, binding.policyHash);
    writeNullableHash(frame, 136, binding.workspacePathHash);
    writeHash(frame, 168, binding.inputHash);
    writeHash(frame, 200, binding.credentialSlotSetHash);
    writeHash(frame, 232, binding.launchNonceHash);
    writeHash(frame, 264, binding.launchBindingHash);
    writeIdentifier(frame, 296, binding.invocationId);
    writeIdentifier(frame, 497, binding.commandRef);
    writeIdentifier(frame, 698, binding.commandCatalogId);
    writeIdentifier(frame, 899, binding.bundleId);
    writeIdentifier(frame, 1_100, binding.toolId);
    return frame;
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

export function encodeCredentialBlock(slotId: string, value: Uint8Array): Buffer {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{1,199}$/u.test(slotId) || value.byteLength < 1 || value.byteLength > MAX_CREDENTIAL_BYTES) {
    throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
  }
  const slot = Buffer.from(slotId, "utf8");
  const block = Buffer.allocUnsafe(8 + slot.byteLength + value.byteLength);
  try {
    block.writeUInt16BE(slot.byteLength, 0);
    block.writeUInt16BE(0, 2);
    block.writeUInt32BE(value.byteLength, 4);
    slot.copy(block, 8);
    Buffer.from(value).copy(block, 8 + slot.byteLength);
    return block;
  } catch (error) {
    block.fill(0);
    throw error;
  } finally {
    slot.fill(0);
  }
}

class FramedMcpChannel {
  readonly #stream: Duplex;
  readonly #binding: WindowsBrokerMcpLaunchBinding;
  readonly #inboundGate = new WindowsBrokerMcpSequenceGate("broker-to-host");
  readonly #outboundGate = new WindowsBrokerMcpSequenceGate("host-to-broker");
  #pending = Buffer.alloc(0);
  #frames: OwnedWindowsBrokerMcpFrame[] = [];
  #waiters: Array<{ resolve(frame: OwnedWindowsBrokerMcpFrame): void; reject(error: unknown): void }> = [];
  #failure: unknown;
  #stdinSequence = 0;
  #controllerId: Buffer | undefined;
  #exited = false;
  #closed = false;

  constructor(stream: Duplex, binding: WindowsBrokerMcpLaunchBinding) {
    this.#stream = stream;
    this.#binding = binding;
    stream.on("data", (chunk: Buffer) => this.onData(chunk));
    stream.on("error", () => this.fail(new WindowsBrokerMcpChannelError("mcp_channel_unavailable")));
    stream.on("end", () => this.fail(new WindowsBrokerMcpChannelError("mcp_channel_truncated")));
    stream.on("close", () => {
      if (!this.#closed && !this.#exited) this.fail(new WindowsBrokerMcpChannelError("mcp_channel_truncated"));
    });
  }

  async send(kind: Parameters<typeof encodeOwnedWindowsBrokerMcpFrame>[0]["kind"], sequence: number, payload?: Uint8Array): Promise<void> {
    const owned = encodeOwnedWindowsBrokerMcpFrame({ kind, sequence, launchBindingHash: this.#binding.launchBindingHash, ...(payload ? { payload } : {}) });
    this.#outboundGate.accept(owned);
    await owned.writeAndDispose((frame) => write(this.#stream, frame));
  }

  async waitForStart(signal: AbortSignal, timeoutMs: number): Promise<{ processId: number; processCreationFileTime: string; controllerId: string }> {
    const timer = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([signal, timer]);
    while (true) {
      const frame = await this.next(combined);
      if (frame.kind === "runtime-error") {
        throw await runtimeFailure(frame);
      }
      if (frame.kind !== "process-start") {
        frame.dispose();
        throw new WindowsBrokerMcpChannelError("mcp_channel_rejected");
      }
      return frame.consumeAndDispose((payload) => {
        const controller = Buffer.from(payload.subarray(16, 48));
        this.#controllerId = controller;
        return {
          processId: payload.readUInt32LE(0),
          processCreationFileTime: payload.readBigUInt64LE(8).toString(),
          controllerId: controller.toString("hex"),
        };
      });
    }
  }

  session(signal: AbortSignal): ManagedMcpStdioSession {
    let closePromise: Promise<void> | undefined;
    const onAbort = () => { void this.cancel(); };
    signal.addEventListener("abort", onAbort, { once: true });
    return {
      write: async (bytes) => {
        if (this.#closed || this.#exited || signal.aborted) throw new WindowsBrokerMcpChannelError("mcp_channel_cancelled");
        await this.send("stdin", this.#stdinSequence++, bytes);
      },
      read: async () => this.readOutput(signal),
      close: async () => {
        closePromise ??= (async () => {
          signal.removeEventListener("abort", onAbort);
          await this.cancel();
          this.destroy();
        })();
        return closePromise;
      },
    };
  }

  async readOutput(signal: AbortSignal): Promise<Uint8Array | undefined> {
    while (!this.#exited) {
      const frame = await this.next(signal);
      if (frame.kind === "stdout") return frame.consumeAndDispose((payload) => Buffer.from(payload));
      if (frame.kind === "stdout-close") { frame.dispose(); return undefined; }
      if (frame.kind === "stderr" || frame.kind === "stderr-close") { frame.dispose(); continue; }
      if (frame.kind === "runtime-error") throw await runtimeFailure(frame);
      if (frame.kind === "process-exit") {
        frame.dispose();
        await this.ackExit();
        return undefined;
      }
      frame.dispose();
      throw new WindowsBrokerMcpChannelError("mcp_channel_rejected");
    }
    return undefined;
  }

  async cancel(): Promise<void> {
    if (this.#closed || this.#exited) return;
    while (!this.#exited) {
      let pending: OwnedWindowsBrokerMcpFrame;
      try { pending = await this.next(AbortSignal.timeout(15)); } catch { break; }
      if (pending.kind === "process-exit") {
        pending.dispose();
        await this.ackExit();
        return;
      }
      pending.dispose();
    }
    try { await this.send("runtime-cancel", 0); } catch { this.destroy(); return; }
    while (!this.#exited) {
      let frame: OwnedWindowsBrokerMcpFrame;
      try { frame = await this.next(AbortSignal.timeout(15_000)); } catch { this.destroy(); return; }
      if (frame.kind === "process-exit") {
        frame.dispose();
        await this.ackExit();
        return;
      }
      frame.dispose();
    }
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#controllerId?.fill(0);
    this.#controllerId = undefined;
    this.#pending.fill(0);
    this.#pending = Buffer.alloc(0);
    for (const frame of this.#frames) frame.dispose();
    this.#frames = [];
    this.#stream.destroy();
  }

  private async ackExit(): Promise<void> {
    if (this.#exited) return;
    this.#exited = true;
    const controllerId = this.#controllerId;
    if (controllerId) await this.send("runtime-exit-ack", 0, controllerId);
  }

  private next(signal: AbortSignal): Promise<OwnedWindowsBrokerMcpFrame> {
    if (this.#frames.length > 0) return Promise.resolve(this.#frames.shift()!);
    if (this.#failure) return Promise.reject(this.#failure);
    if (signal.aborted) return Promise.reject(new WindowsBrokerMcpChannelError("mcp_channel_cancelled"));
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      const abort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new WindowsBrokerMcpChannelError("mcp_channel_cancelled"));
      };
      signal.addEventListener("abort", abort, { once: true });
      this.#waiters.push({
        resolve: (frame) => { signal.removeEventListener("abort", abort); resolve(frame); },
        reject: (error) => { signal.removeEventListener("abort", abort); reject(error); },
      });
    });
  }

  private onData(chunk: Buffer): void {
    if (this.#failure || this.#closed) return;
    const next = Buffer.allocUnsafe(this.#pending.byteLength + chunk.byteLength);
    this.#pending.copy(next);
    chunk.copy(next, this.#pending.byteLength);
    this.#pending.fill(0);
    this.#pending = next;
    try {
      while (this.#pending.byteLength >= WINDOWS_BROKER_MCP_DATA_HEADER_BYTES) {
        const payloadBytes = this.#pending.readUInt32BE(12);
        if (payloadBytes > WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES) throw new WindowsBrokerMcpProtocolError("mcp_frame_too_large");
        const frameBytes = WINDOWS_BROKER_MCP_DATA_HEADER_BYTES + payloadBytes;
        if (this.#pending.byteLength < frameBytes) return;
        const raw = Buffer.allocUnsafe(frameBytes);
        this.#pending.copy(raw, 0, 0, frameBytes);
        const remainder = Buffer.allocUnsafe(this.#pending.byteLength - frameBytes);
        this.#pending.copy(remainder, 0, frameBytes);
        this.#pending.fill(0);
        this.#pending = remainder;
        const frame = decodeOwnedWindowsBrokerMcpFrame(raw, { direction: "broker-to-host", launchBindingHash: this.#binding.launchBindingHash });
        this.#inboundGate.accept(frame);
        const waiter = this.#waiters.shift();
        if (waiter) waiter.resolve(frame); else this.#frames.push(frame);
      }
    } catch (error) { this.fail(error); }
  }

  private fail(error: unknown): void {
    if (this.#failure || this.#closed) return;
    this.#failure = error;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}

async function runtimeFailure(frame: OwnedWindowsBrokerMcpFrame): Promise<WindowsBrokerMcpChannelError> {
  return frame.consumeAndDispose((payload) => new WindowsBrokerMcpChannelError(
    "mcp_channel_rejected",
    payload.readUInt32LE(0),
    payload.readUInt32LE(4),
  ));
}

function write(stream: Duplex, bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(bytes, (error) => error ? reject(error) : resolve());
  });
}

function writeSafeInteger(frame: Buffer, offset: number, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
  frame.writeBigUInt64LE(BigInt(value), offset);
}

function writeHash(frame: Buffer, offset: number, value: string): void {
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
  Buffer.from(value, "hex").copy(frame, offset);
}

function writeNullableHash(frame: Buffer, offset: number, value: string | null): void {
  if (value) writeHash(frame, offset, value);
}

function writeIdentifier(frame: Buffer, offset: number, value: string): void {
  const bytes = Buffer.from(value, "ascii");
  try {
    if (bytes.byteLength < 1 || bytes.byteLength >= IDENTIFIER_BYTES || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) {
      throw new WindowsBrokerMcpChannelError("mcp_channel_invalid");
    }
    bytes.copy(frame, offset);
  } finally { bytes.fill(0); }
}

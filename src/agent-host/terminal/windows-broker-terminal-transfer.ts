import { createHash } from "node:crypto";
import { inspect } from "node:util";

import type { SafeTerminalLaunchSpec } from "./terminal-supervisor";
import type {
  TerminalCanonicalWorkspaceProof,
} from "./terminal-workspace-claim";
import {
  sealWindowsBrokerTerminalLaunchBinding,
  WINDOWS_BROKER_TERMINAL_MAX_WORKSPACE_BYTES,
  type WindowsBrokerTerminalLaunchBinding,
} from "./windows-broker-terminal-protocol";

export const WINDOWS_BROKER_TERMINAL_CONTROL_BYTES = 1_024;
export const WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES = 48;
export const WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES = 1024 * 1024;

const CONTROL_MAGIC = "ARITRM1\0";
const FRAME_MAGIC = "ARTM";
const IDENTIFIER_BYTES = 201;

export type WindowsBrokerTerminalFrameDirection =
  | "host-to-broker"
  | "broker-to-host";

export type WindowsBrokerTerminalFrameKind =
  | "workspace-path"
  | "relative-cwd"
  | "input"
  | "resize"
  | "signal"
  | "terminate"
  | "resume"
  | "exit-ack"
  | "output"
  | "output-close"
  | "process-start"
  | "resumed"
  | "error"
  | "process-exit";

const KIND_TO_BYTE: Readonly<
  Record<WindowsBrokerTerminalFrameKind, number>
> = Object.freeze({
  "workspace-path": 1,
  "relative-cwd": 2,
  input: 3,
  resize: 4,
  signal: 5,
  terminate: 6,
  resume: 7,
  "exit-ack": 8,
  output: 9,
  "process-start": 10,
  resumed: 11,
  error: 12,
  "process-exit": 13,
  "output-close": 14,
});

const BYTE_TO_KIND = new Map<number, WindowsBrokerTerminalFrameKind>(
  Object.entries(KIND_TO_BYTE).map(([kind, value]) => [
    value,
    kind as WindowsBrokerTerminalFrameKind,
  ]),
);

export class WindowsBrokerTerminalTransferError extends Error {
  constructor(
    readonly code:
      | "terminal_transfer_invalid"
      | "terminal_transfer_consumed"
      | "terminal_frame_invalid"
      | "terminal_frame_too_large"
      | "terminal_frame_binding_mismatch"
      | "terminal_frame_direction_invalid",
  ) {
    super("The Windows Runtime Broker terminal transfer failed safely.");
    this.name = "WindowsBrokerTerminalTransferError";
  }
}

/**
 * Owns a terminal frame that may contain private path or terminal bytes.
 * The complete frame is zeroized after its single write/consume operation.
 */
export class OwnedWindowsBrokerTerminalFrame {
  readonly kind: WindowsBrokerTerminalFrameKind;
  readonly sequence: number;
  readonly payloadByteCount: number;
  readonly launchBindingHash: string;
  #frame: Buffer | undefined;

  constructor(
    frame: Buffer,
    metadata: {
      kind: WindowsBrokerTerminalFrameKind;
      sequence: number;
      payloadByteCount: number;
      launchBindingHash: string;
    },
  ) {
    this.#frame = frame;
    this.kind = metadata.kind;
    this.sequence = metadata.sequence;
    this.payloadByteCount = metadata.payloadByteCount;
    this.launchBindingHash = metadata.launchBindingHash;
  }

  async writeAndDispose(
    write: (frame: Buffer) => Promise<void> | void,
  ): Promise<void> {
    const frame = this.take();
    try {
      await write(frame);
    } finally {
      frame.fill(0);
    }
  }

  async consumeAndDispose<T>(
    consume: (payload: Buffer) => Promise<T> | T,
  ): Promise<T> {
    const frame = this.take();
    try {
      return await consume(
        frame.subarray(WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES),
      );
    } finally {
      frame.fill(0);
    }
  }

  dispose(): void {
    const frame = this.#frame;
    this.#frame = undefined;
    frame?.fill(0);
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [inspect.custom](): string {
    return "OwnedWindowsBrokerTerminalFrame {}";
  }

  private take(): Buffer {
    const frame = this.#frame;
    if (!frame) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_transfer_consumed",
      );
    }
    this.#frame = undefined;
    return frame;
  }
}

/**
 * One-shot owner for the absolute workspace path used by the Broker. Durable
 * and inspectable state receives only the sealed launch binding.
 */
export class WindowsBrokerTerminalLaunchTransfer {
  readonly binding: WindowsBrokerTerminalLaunchBinding;
  #frames: OwnedWindowsBrokerTerminalFrame[] | undefined;

  private constructor(
    binding: WindowsBrokerTerminalLaunchBinding,
    frames: OwnedWindowsBrokerTerminalFrame[],
  ) {
    this.binding = binding;
    this.#frames = frames;
  }

  static create(input: {
    launch: SafeTerminalLaunchSpec;
    workspace: TerminalCanonicalWorkspaceProof;
    launchNonceHash: string;
  }): WindowsBrokerTerminalLaunchTransfer {
    assertTransferInput(input);
    const workspaceBytes = Buffer.from(
      input.workspace.canonicalWorkspace,
      "utf8",
    );
    const relativeCwdBytes = Buffer.from(
      input.launch.relativeCwd,
      "utf8",
    );
    const frames: OwnedWindowsBrokerTerminalFrame[] = [];
    try {
      const binding = sealWindowsBrokerTerminalLaunchBinding({
        schemaVersion: 1,
        protocolVersion: 1,
        terminalSessionId: input.launch.terminalSessionId,
        generation: input.launch.generation,
        projectId: input.launch.projectId,
        workspaceBindingId: input.launch.workspaceBindingId,
        workspaceBindingRevision:
          input.launch.workspaceBindingRevision,
        canonicalWorkspaceHash:
          input.workspace.canonicalWorkspaceHash,
        canonicalWorkspaceByteCount:
          input.workspace.canonicalWorkspaceByteCount,
        shellProfileId: input.launch.shellProfileId,
        relativeCwd: input.launch.relativeCwd,
        dimensions: input.launch.dimensions,
        launchNonceHash: input.launchNonceHash,
      });
      frames.push(
        encodeOwnedWindowsBrokerTerminalFrame({
          kind: "workspace-path",
          sequence: 0,
          launchBindingHash: binding.launchBindingHash,
          payload: workspaceBytes,
        }),
        encodeOwnedWindowsBrokerTerminalFrame({
          kind: "relative-cwd",
          sequence: 0,
          launchBindingHash: binding.launchBindingHash,
          payload: relativeCwdBytes,
        }),
      );
      return new WindowsBrokerTerminalLaunchTransfer(binding, frames);
    } catch (error) {
      for (const frame of frames) frame.dispose();
      throw error;
    } finally {
      workspaceBytes.fill(0);
      relativeCwdBytes.fill(0);
    }
  }

  async writeAndDispose(
    write: (frame: Buffer) => Promise<void> | void,
  ): Promise<void> {
    const frames = this.takeFrames();
    try {
      for (const frame of frames) {
        await frame.writeAndDispose(write);
      }
    } finally {
      for (const frame of frames) frame.dispose();
    }
  }

  dispose(): void {
    const frames = this.#frames;
    this.#frames = undefined;
    for (const frame of frames ?? []) frame.dispose();
  }

  toJSON(): { binding: WindowsBrokerTerminalLaunchBinding } {
    return { binding: this.binding };
  }

  [inspect.custom](): string {
    return `WindowsBrokerTerminalLaunchTransfer ${inspect(this.toJSON())}`;
  }

  private takeFrames(): OwnedWindowsBrokerTerminalFrame[] {
    const frames = this.#frames;
    if (!frames) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_transfer_consumed",
      );
    }
    this.#frames = undefined;
    return frames;
  }
}

export function encodeWindowsBrokerTerminalControl(
  binding: WindowsBrokerTerminalLaunchBinding,
): Buffer {
  const frame = Buffer.alloc(WINDOWS_BROKER_TERMINAL_CONTROL_BYTES);
  try {
    frame.write(CONTROL_MAGIC, 0, 8, "ascii");
    frame.writeUInt32LE(1, 8);
    frame.writeUInt32LE(binding.generation, 12);
    frame.writeUInt32LE(binding.workspaceBindingRevision, 16);
    frame.writeUInt32LE(binding.dimensions.columns, 20);
    frame.writeUInt32LE(binding.dimensions.rows, 24);
    frame.writeUInt32LE(binding.canonicalWorkspaceByteCount, 28);
    frame.writeUInt32LE(Buffer.byteLength(binding.relativeCwd), 32);
    frame.writeUInt32LE(0, 36);
    writeHash(frame, 40, binding.canonicalWorkspaceHash);
    writeHash(
      frame,
      72,
      createHash("sha256").update(binding.relativeCwd).digest("hex"),
    );
    writeHash(frame, 104, binding.launchNonceHash);
    writeHash(frame, 136, binding.launchBindingHash);
    writeIdentifier(frame, 168, binding.terminalSessionId);
    writeIdentifier(frame, 369, binding.projectId);
    writeIdentifier(frame, 570, binding.workspaceBindingId);
    writeIdentifier(frame, 771, binding.shellProfileId);
    return frame;
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

export function encodeOwnedWindowsBrokerTerminalFrame(input: {
  kind: WindowsBrokerTerminalFrameKind;
  sequence: number;
  launchBindingHash: string;
  payload?: Uint8Array;
}): OwnedWindowsBrokerTerminalFrame {
  assertFrameMetadata(input);
  const payload = input.payload ?? new Uint8Array();
  const frame = Buffer.allocUnsafe(
    WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES + payload.byteLength,
  );
  try {
    frame.write(FRAME_MAGIC, 0, 4, "ascii");
    frame.writeUInt8(1, 4);
    frame.writeUInt8(KIND_TO_BYTE[input.kind], 5);
    frame.writeUInt16BE(0, 6);
    frame.writeUInt32BE(input.sequence, 8);
    frame.writeUInt32BE(payload.byteLength, 12);
    Buffer.from(input.launchBindingHash, "hex").copy(frame, 16);
    Buffer.from(payload).copy(
      frame,
      WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES,
    );
    return new OwnedWindowsBrokerTerminalFrame(frame, {
      kind: input.kind,
      sequence: input.sequence,
      payloadByteCount: payload.byteLength,
      launchBindingHash: input.launchBindingHash,
    });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

/** Takes ownership of `frame` and zeroes it on every validation failure. */
export function decodeOwnedWindowsBrokerTerminalFrame(
  frame: Buffer,
  expected: {
    direction: WindowsBrokerTerminalFrameDirection;
    launchBindingHash: string;
  },
): OwnedWindowsBrokerTerminalFrame {
  try {
    if (
      frame.byteLength < WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES ||
      frame.byteLength >
        WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES +
          WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES
    ) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_frame_too_large",
      );
    }
    if (
      frame.toString("ascii", 0, 4) !== FRAME_MAGIC ||
      frame.readUInt8(4) !== 1 ||
      frame.readUInt16BE(6) !== 0
    ) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_frame_invalid",
      );
    }
    const kind = BYTE_TO_KIND.get(frame.readUInt8(5));
    if (!kind) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_frame_invalid",
      );
    }
    assertFrameDirection(kind, expected.direction);
    const sequence = frame.readUInt32BE(8);
    const payloadByteCount = frame.readUInt32BE(12);
    if (
      payloadByteCount !==
      frame.byteLength - WINDOWS_BROKER_TERMINAL_FRAME_HEADER_BYTES
    ) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_frame_invalid",
      );
    }
    assertFramePayload(kind, payloadByteCount);
    if (
      !/^[a-f0-9]{64}$/u.test(expected.launchBindingHash) ||
      frame.subarray(16, 48).toString("hex") !==
        expected.launchBindingHash
    ) {
      throw new WindowsBrokerTerminalTransferError(
        "terminal_frame_binding_mismatch",
      );
    }
    return new OwnedWindowsBrokerTerminalFrame(frame, {
      kind,
      sequence,
      payloadByteCount,
      launchBindingHash: expected.launchBindingHash,
    });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

function assertTransferInput(input: {
  launch: SafeTerminalLaunchSpec;
  workspace: TerminalCanonicalWorkspaceProof;
  launchNonceHash: string;
}): void {
  const workspaceBytes = Buffer.byteLength(
    input.workspace.canonicalWorkspace,
    "utf8",
  );
  if (
    input.launch.terminalSessionId !==
      input.workspace.terminalSessionId ||
    input.launch.generation !== input.workspace.generation ||
    input.launch.workspaceBindingId !==
      input.workspace.workspaceBindingId ||
    input.launch.workspaceBindingRevision !==
      input.workspace.workspaceBindingRevision ||
    workspaceBytes !== input.workspace.canonicalWorkspaceByteCount ||
    workspaceBytes < 1 ||
    workspaceBytes > WINDOWS_BROKER_TERMINAL_MAX_WORKSPACE_BYTES ||
    createHash("sha256")
      .update(input.workspace.canonicalWorkspace, "utf8")
      .digest("hex") !== input.workspace.canonicalWorkspaceHash ||
    !/^[a-f0-9]{64}$/u.test(input.launchNonceHash)
  ) {
    throw new WindowsBrokerTerminalTransferError(
      "terminal_transfer_invalid",
    );
  }
}

function assertFrameMetadata(input: {
  kind: WindowsBrokerTerminalFrameKind;
  sequence: number;
  launchBindingHash: string;
  payload?: Uint8Array;
}): void {
  const payloadBytes = input.payload?.byteLength ?? 0;
  if (
    KIND_TO_BYTE[input.kind] === undefined ||
    !Number.isSafeInteger(input.sequence) ||
    input.sequence < 0 ||
    input.sequence > 0xffff_ffff ||
    !/^[a-f0-9]{64}$/u.test(input.launchBindingHash) ||
    payloadBytes > WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES
  ) {
    throw new WindowsBrokerTerminalTransferError(
      "terminal_frame_invalid",
    );
  }
  assertFramePayload(input.kind, payloadBytes);
}

function assertFramePayload(
  kind: WindowsBrokerTerminalFrameKind,
  byteCount: number,
): void {
  const valid =
    (kind === "workspace-path" &&
      byteCount > 0 &&
      byteCount <= WINDOWS_BROKER_TERMINAL_MAX_WORKSPACE_BYTES) ||
    (kind === "relative-cwd" && byteCount > 0 && byteCount <= 4_096) ||
    (kind === "input" &&
      byteCount > 0 &&
      byteCount <= WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES) ||
    (kind === "resize" && byteCount === 8) ||
    (kind === "signal" && byteCount === 4) ||
    (kind === "terminate" && byteCount === 0) ||
    (kind === "resume" && byteCount === 64) ||
    (kind === "exit-ack" && byteCount === 32) ||
    (kind === "output" &&
      byteCount > 0 &&
      byteCount <= WINDOWS_BROKER_TERMINAL_MAX_FRAME_BYTES) ||
    (kind === "output-close" && byteCount === 0) ||
    (kind === "process-start" && byteCount === 80) ||
    (kind === "resumed" && byteCount === 32) ||
    (kind === "error" && byteCount === 8) ||
    (kind === "process-exit" && byteCount === 48);
  if (!valid) {
    throw new WindowsBrokerTerminalTransferError(
      "terminal_frame_invalid",
    );
  }
}

function assertFrameDirection(
  kind: WindowsBrokerTerminalFrameKind,
  direction: WindowsBrokerTerminalFrameDirection,
): void {
  const hostToBroker =
    kind === "workspace-path" ||
    kind === "relative-cwd" ||
    kind === "input" ||
    kind === "resize" ||
    kind === "signal" ||
    kind === "terminate" ||
    kind === "resume" ||
    kind === "exit-ack";
  if (
    (direction === "host-to-broker") !== hostToBroker
  ) {
    throw new WindowsBrokerTerminalTransferError(
      "terminal_frame_direction_invalid",
    );
  }
}

function writeHash(frame: Buffer, offset: number, value: string): void {
  const hash = Buffer.from(value, "hex");
  if (hash.byteLength !== 32) {
    hash.fill(0);
    throw new WindowsBrokerTerminalTransferError(
      "terminal_transfer_invalid",
    );
  }
  hash.copy(frame, offset);
  hash.fill(0);
}

function writeIdentifier(
  frame: Buffer,
  offset: number,
  value: string,
): void {
  const bytes = Buffer.from(value, "ascii");
  if (
    bytes.byteLength < 1 ||
    bytes.byteLength >= IDENTIFIER_BYTES ||
    bytes.toString("ascii") !== value
  ) {
    bytes.fill(0);
    throw new WindowsBrokerTerminalTransferError(
      "terminal_transfer_invalid",
    );
  }
  bytes.copy(frame, offset);
  bytes.fill(0);
}

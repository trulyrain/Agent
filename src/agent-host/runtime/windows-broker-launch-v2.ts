import { inspect } from "node:util";

import { z } from "zod";

import { payloadHash } from "../canonical";

export const WINDOWS_BROKER_LAUNCH_PROTOCOL_VERSION = 2 as const;
export const WINDOWS_BROKER_DATA_MAGIC = "ARI2" as const;
export const WINDOWS_BROKER_DATA_HEADER_BYTES = 48;
export const WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES = 1024 * 1024;
export const WINDOWS_BROKER_MAX_WORKSPACE_PATH_BYTES = 32 * 1024;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

const sha256HexSchema = z.string().length(64).regex(SHA256_HEX);
const identifierSchema = z.string().min(1).max(200).regex(IDENTIFIER);

const windowsBrokerLaunchBindingPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    protocolVersion: z.literal(WINDOWS_BROKER_LAUNCH_PROTOCOL_VERSION),
    sessionId: identifierSchema,
    generation: z.number().int().positive().max(0x7fff_ffff),
    bundleId: identifierSchema,
    bundleManifestHash: sha256HexSchema,
    model: z.string().min(1).max(200).regex(MODEL),
    reasoning: z.enum([
      "auto",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]),
    toolGrant: z.array(z.literal("web-search")).max(1),
    effectiveSandbox: z.literal("read-only"),
    workspacePathHash: sha256HexSchema,
    workspacePathByteCount: z
      .number()
      .int()
      .positive()
      .max(WINDOWS_BROKER_MAX_WORKSPACE_PATH_BYTES),
    promptHash: sha256HexSchema,
    promptByteCount: z
      .number()
      .int()
      .positive()
      .max(16 * WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES),
    launchNonceHash: sha256HexSchema,
  })
  .strict();

export const windowsBrokerLaunchBindingSchema =
  windowsBrokerLaunchBindingPayloadSchema
    .and(
      z
        .object({
          launchBindingHash: sha256HexSchema,
        })
        .strict(),
    )
    .superRefine((value, context) => {
      if (payloadHash(launchBindingPayload(value)) !== value.launchBindingHash) {
        context.addIssue({
          code: "custom",
          message: "The launch binding hash does not match.",
        });
      }
    });

export type WindowsBrokerLaunchBindingPayload = z.infer<
  typeof windowsBrokerLaunchBindingPayloadSchema
>;
export type WindowsBrokerLaunchBinding = z.infer<
  typeof windowsBrokerLaunchBindingSchema
>;

/**
 * Safe, durable launch provenance. It intentionally cannot contain an
 * executable, argv, environment, credential, prompt, or raw workspace path.
 * The Broker resolves bundleId only from its administrator-published bundle
 * registry. The workspace path crosses only the authenticated binary channel.
 */
export function sealWindowsBrokerLaunchBinding(
  input: WindowsBrokerLaunchBindingPayload,
): WindowsBrokerLaunchBinding {
  const payload = windowsBrokerLaunchBindingPayloadSchema.parse(input);
  return Object.freeze(
    windowsBrokerLaunchBindingSchema.parse({
      ...payload,
      launchBindingHash: payloadHash(payload),
    }),
  );
}

export const windowsBrokerDataFrameKindSchema = z.enum([
  "workspace-path",
  "stdin",
  "stdin-close",
  "stdout",
  "stdout-close",
  "stderr",
  "stderr-close",
  "process-exit",
  "process-start",
  "runtime-cancel",
  "runtime-resume",
  "runtime-resumed",
  "runtime-error",
  "runtime-exit-ack",
]);

export type WindowsBrokerDataFrameKind = z.infer<
  typeof windowsBrokerDataFrameKindSchema
>;
export type WindowsBrokerDataDirection = "host-to-broker" | "broker-to-host";

const KIND_TO_BYTE: Readonly<Record<WindowsBrokerDataFrameKind, number>> =
  Object.freeze({
    "workspace-path": 1,
    stdin: 2,
    "stdin-close": 3,
    stdout: 4,
    "stdout-close": 5,
    stderr: 6,
    "stderr-close": 7,
    "process-exit": 8,
    "process-start": 9,
    "runtime-cancel": 10,
    "runtime-resume": 11,
    "runtime-resumed": 12,
    "runtime-error": 13,
    "runtime-exit-ack": 14,
  });
const BYTE_TO_KIND = new Map<number, WindowsBrokerDataFrameKind>(
  Object.entries(KIND_TO_BYTE).map(([kind, value]) => [
    value,
    kind as WindowsBrokerDataFrameKind,
  ]),
);

export class WindowsBrokerDataProtocolError extends Error {
  constructor(
    readonly code:
      | "data_frame_invalid"
      | "data_frame_too_large"
      | "data_frame_binding_mismatch"
      | "data_frame_direction_invalid"
      | "data_frame_sequence_invalid"
      | "data_stream_closed",
  ) {
    super("The Windows Runtime Broker data channel rejected a frame.");
    this.name = "WindowsBrokerDataProtocolError";
  }
}

/**
 * Owns a sensitive frame Buffer. Call writeAndDispose/consumeAndDispose once;
 * both zero the complete header and payload even when the callback rejects.
 * JSON and util.inspect never expose frame bytes.
 */
export class OwnedWindowsBrokerDataFrame {
  readonly kind: WindowsBrokerDataFrameKind;
  readonly sequence: number;
  readonly payloadByteCount: number;
  readonly launchBindingHash: string;
  #frame: Buffer | undefined;

  constructor(
    frame: Buffer,
    metadata: {
      kind: WindowsBrokerDataFrameKind;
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
    const payload = frame.subarray(WINDOWS_BROKER_DATA_HEADER_BYTES);
    try {
      return await consume(payload);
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
    return "OwnedWindowsBrokerDataFrame {}";
  }

  private take(): Buffer {
    const frame = this.#frame;
    if (!frame) {
      throw new WindowsBrokerDataProtocolError("data_stream_closed");
    }
    this.#frame = undefined;
    return frame;
  }
}

export function encodeOwnedWindowsBrokerDataFrame(input: {
  kind: WindowsBrokerDataFrameKind;
  sequence: number;
  launchBindingHash: string;
  payload?: Uint8Array;
}): OwnedWindowsBrokerDataFrame {
  const kind = windowsBrokerDataFrameKindSchema.parse(input.kind);
  assertSequence(input.sequence);
  const bindingHash = sha256HexSchema.parse(input.launchBindingHash);
  const payload = input.payload ?? new Uint8Array();
  assertPayload(kind, payload.byteLength);

  const frame = Buffer.allocUnsafe(
    WINDOWS_BROKER_DATA_HEADER_BYTES + payload.byteLength,
  );
  try {
    frame.write(WINDOWS_BROKER_DATA_MAGIC, 0, 4, "ascii");
    frame.writeUInt8(WINDOWS_BROKER_LAUNCH_PROTOCOL_VERSION, 4);
    frame.writeUInt8(KIND_TO_BYTE[kind], 5);
    frame.writeUInt16BE(0, 6);
    frame.writeUInt32BE(input.sequence, 8);
    frame.writeUInt32BE(payload.byteLength, 12);
    Buffer.from(bindingHash, "hex").copy(frame, 16);
    Buffer.from(payload).copy(frame, WINDOWS_BROKER_DATA_HEADER_BYTES);
    return new OwnedWindowsBrokerDataFrame(frame, {
      kind,
      sequence: input.sequence,
      payloadByteCount: payload.byteLength,
      launchBindingHash: bindingHash,
    });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

/** Takes ownership of frame and zeroes it on every validation failure. */
export function decodeOwnedWindowsBrokerDataFrame(
  frame: Buffer,
  expected: {
    direction: WindowsBrokerDataDirection;
    launchBindingHash: string;
  },
): OwnedWindowsBrokerDataFrame {
  try {
    if (
      frame.byteLength < WINDOWS_BROKER_DATA_HEADER_BYTES ||
      frame.byteLength >
        WINDOWS_BROKER_DATA_HEADER_BYTES +
          WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES
    ) {
      throw new WindowsBrokerDataProtocolError("data_frame_too_large");
    }
    if (
      frame.toString("ascii", 0, 4) !== WINDOWS_BROKER_DATA_MAGIC ||
      frame.readUInt8(4) !== WINDOWS_BROKER_LAUNCH_PROTOCOL_VERSION ||
      frame.readUInt16BE(6) !== 0
    ) {
      throw new WindowsBrokerDataProtocolError("data_frame_invalid");
    }
    const kind = BYTE_TO_KIND.get(frame.readUInt8(5));
    if (!kind) {
      throw new WindowsBrokerDataProtocolError("data_frame_invalid");
    }
    assertDirection(kind, expected.direction);
    const sequence = frame.readUInt32BE(8);
    const payloadByteCount = frame.readUInt32BE(12);
    if (
      payloadByteCount !== frame.byteLength - WINDOWS_BROKER_DATA_HEADER_BYTES
    ) {
      throw new WindowsBrokerDataProtocolError("data_frame_invalid");
    }
    assertPayload(kind, payloadByteCount);
    const expectedHash = sha256HexSchema.parse(expected.launchBindingHash);
    const actualHash = frame.subarray(16, 48).toString("hex");
    if (actualHash !== expectedHash) {
      throw new WindowsBrokerDataProtocolError(
        "data_frame_binding_mismatch",
      );
    }
    return new OwnedWindowsBrokerDataFrame(frame, {
      kind,
      sequence,
      payloadByteCount,
      launchBindingHash: actualHash,
    });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

/** Strict per-stream ordering; retries must replay at the control layer. */
export class WindowsBrokerDataSequenceGate {
  readonly #direction: WindowsBrokerDataDirection;
  readonly #next = new Map<"stdin" | "stdout" | "stderr", number>();
  #workspaceAccepted = false;
  #stdinClosed = false;
  #stdoutClosed = false;
  #stderrClosed = false;
  #processExitAccepted = false;
  #processStartAccepted = false;
  #runtimeCancelAccepted = false;
  #runtimeResumeAccepted = false;
  #runtimeResumedAccepted = false;
  #runtimeErrorAccepted = false;
  #runtimeExitAckAccepted = false;

  constructor(direction: WindowsBrokerDataDirection) {
    this.#direction = direction;
  }

  accept(frame: OwnedWindowsBrokerDataFrame): void {
    assertDirection(frame.kind, this.#direction);
    if (frame.kind === "workspace-path") {
      if (this.#workspaceAccepted || frame.sequence !== 0) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#workspaceAccepted = true;
      return;
    }
    if (frame.kind === "process-exit") {
      if (
        this.#processExitAccepted ||
        frame.sequence !== 0 ||
        !this.#processStartAccepted ||
        !this.#stdoutClosed ||
        !this.#stderrClosed
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#processExitAccepted = true;
      return;
    }
    if (frame.kind === "process-start") {
      if (this.#processStartAccepted || frame.sequence !== 0) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#processStartAccepted = true;
      return;
    }
    if (frame.kind === "runtime-cancel") {
      if (
        this.#direction !== "host-to-broker" ||
        this.#runtimeCancelAccepted ||
        frame.sequence !== 0
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#runtimeCancelAccepted = true;
      return;
    }
    if (frame.kind === "runtime-resume") {
      if (
        this.#direction !== "host-to-broker" ||
        this.#runtimeResumeAccepted ||
        frame.sequence !== 0
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#runtimeResumeAccepted = true;
      return;
    }
    if (frame.kind === "runtime-resumed") {
      if (
        this.#direction !== "broker-to-host" ||
        !this.#processStartAccepted ||
        this.#runtimeResumedAccepted ||
        frame.sequence !== 0
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#runtimeResumedAccepted = true;
      return;
    }
    if (frame.kind === "runtime-error") {
      if (
        this.#direction !== "broker-to-host" ||
        this.#runtimeErrorAccepted ||
        frame.sequence !== 0
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#runtimeErrorAccepted = true;
      return;
    }
    if (frame.kind === "runtime-exit-ack") {
      if (
        this.#direction !== "host-to-broker" ||
        this.#runtimeExitAckAccepted ||
        frame.sequence !== 0
      ) {
        throw new WindowsBrokerDataProtocolError(
          "data_frame_sequence_invalid",
        );
      }
      this.#runtimeExitAckAccepted = true;
      return;
    }
    if (
      this.#direction === "broker-to-host" &&
      (!this.#processStartAccepted ||
        ((frame.kind === "stdout" || frame.kind === "stderr") &&
          !this.#runtimeResumedAccepted))
    ) {
      throw new WindowsBrokerDataProtocolError(
        "data_frame_sequence_invalid",
      );
    }

    const stream = streamForKind(frame.kind);
    const closed = this.isClosed(stream);
    if (closed) {
      throw new WindowsBrokerDataProtocolError("data_stream_closed");
    }
    const expected = this.#next.get(stream) ?? 0;
    if (frame.sequence !== expected) {
      throw new WindowsBrokerDataProtocolError(
        "data_frame_sequence_invalid",
      );
    }
    this.#next.set(stream, expected + 1);
    if (frame.kind.endsWith("-close")) this.close(stream);
  }

  private isClosed(stream: "stdin" | "stdout" | "stderr"): boolean {
    if (stream === "stdin") return this.#stdinClosed;
    if (stream === "stdout") return this.#stdoutClosed;
    return this.#stderrClosed;
  }

  private close(stream: "stdin" | "stdout" | "stderr"): void {
    if (stream === "stdin") this.#stdinClosed = true;
    else if (stream === "stdout") this.#stdoutClosed = true;
    else this.#stderrClosed = true;
  }
}

function launchBindingPayload(
  value: WindowsBrokerLaunchBinding,
): WindowsBrokerLaunchBindingPayload {
  return {
    schemaVersion: value.schemaVersion,
    protocolVersion: value.protocolVersion,
    sessionId: value.sessionId,
    generation: value.generation,
    bundleId: value.bundleId,
    bundleManifestHash: value.bundleManifestHash,
    model: value.model,
    reasoning: value.reasoning,
    toolGrant: value.toolGrant,
    effectiveSandbox: value.effectiveSandbox,
    workspacePathHash: value.workspacePathHash,
    workspacePathByteCount: value.workspacePathByteCount,
    promptHash: value.promptHash,
    promptByteCount: value.promptByteCount,
    launchNonceHash: value.launchNonceHash,
  };
}

function assertSequence(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new WindowsBrokerDataProtocolError("data_frame_sequence_invalid");
  }
}

function assertPayload(
  kind: WindowsBrokerDataFrameKind,
  byteCount: number,
): void {
  const isClose = kind.endsWith("-close");
  const max =
    kind === "workspace-path"
      ? WINDOWS_BROKER_MAX_WORKSPACE_PATH_BYTES
      : WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES;
  if (
    !Number.isInteger(byteCount) ||
    byteCount < 0 ||
    byteCount > max ||
    (isClose && byteCount !== 0) ||
    (kind === "process-exit" && byteCount !== 8) ||
    (kind === "process-start" && byteCount !== 80) ||
    (kind === "runtime-cancel" && byteCount !== 0) ||
    (kind === "runtime-resume" && byteCount !== 64) ||
    (kind === "runtime-resumed" && byteCount !== 32) ||
    (kind === "runtime-error" && byteCount !== 8) ||
    (kind === "runtime-exit-ack" && byteCount !== 32) ||
    (kind === "workspace-path" && byteCount === 0)
  ) {
    throw new WindowsBrokerDataProtocolError(
      byteCount > max ? "data_frame_too_large" : "data_frame_invalid",
    );
  }
}

function assertDirection(
  kind: WindowsBrokerDataFrameKind,
  direction: WindowsBrokerDataDirection,
): void {
  const valid =
    direction === "host-to-broker"
      ? kind === "workspace-path" ||
        kind === "stdin" ||
        kind === "stdin-close" ||
        kind === "runtime-cancel" ||
        kind === "runtime-resume" ||
        kind === "runtime-exit-ack"
      : kind === "stdout" ||
        kind === "stdout-close" ||
        kind === "stderr" ||
        kind === "stderr-close" ||
        kind === "process-exit" ||
        kind === "process-start" ||
        kind === "runtime-resumed" ||
        kind === "runtime-error";
  if (!valid) {
    throw new WindowsBrokerDataProtocolError(
      "data_frame_direction_invalid",
    );
  }
}

function streamForKind(
  kind: Exclude<
    WindowsBrokerDataFrameKind,
    | "workspace-path"
    | "process-exit"
    | "process-start"
    | "runtime-cancel"
    | "runtime-resume"
    | "runtime-resumed"
    | "runtime-error"
    | "runtime-exit-ack"
  >,
): "stdin" | "stdout" | "stderr" {
  if (kind.startsWith("stdin")) return "stdin";
  if (kind.startsWith("stdout")) return "stdout";
  return "stderr";
}

import { inspect } from "node:util";

import { z } from "zod";

import { payloadHash } from "../canonical";

export const WINDOWS_BROKER_MCP_PROTOCOL_VERSION = 1 as const;
export const WINDOWS_BROKER_MCP_DATA_MAGIC = "AMCP" as const;
export const WINDOWS_BROKER_MCP_DATA_HEADER_BYTES = 48;
export const WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const WINDOWS_BROKER_MCP_MAX_WORKSPACE_PATH_BYTES = 32 * 1024;

const hashSchema = z.string().length(64).regex(/^[a-f0-9]{64}$/u);
const idSchema = z.string().min(2).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const commandRefSchema = z.string().regex(/^server-command:mcp:[a-z0-9][a-z0-9:-]{0,159}$/u);

const windowsBrokerMcpLaunchPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  protocolVersion: z.literal(WINDOWS_BROKER_MCP_PROTOCOL_VERSION),
  purpose: z.enum(["probe", "invoke"]),
  invocationId: idSchema,
  attemptGeneration: z.number().int().positive().max(0x7fff_ffff),
  commandRef: commandRefSchema,
  commandCatalogId: idSchema,
  commandCatalogRevision: z.number().int().positive().safe(),
  bundleId: idSchema,
  bundleManifestHash: hashSchema,
  toolId: idSchema,
  capabilityRegistryRevision: z.number().int().positive().safe(),
  configurationRevision: z.number().int().positive().safe(),
  runtimeRevision: z.number().int().positive().safe(),
  policyHash: hashSchema,
  workspaceAccess: z.enum(["none", "read"]),
  workspacePathHash: hashSchema.nullable(),
  workspacePathByteCount: z.number().int().nonnegative().max(WINDOWS_BROKER_MCP_MAX_WORKSPACE_PATH_BYTES),
  inputHash: hashSchema,
  inputByteCount: z.number().int().positive().max(16 * WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES),
  credentialSlotSetHash: hashSchema,
  credentialCount: z.number().int().nonnegative().max(20),
  launchNonceHash: hashSchema,
}).strict().superRefine((value, context) => {
  const hasWorkspace = value.workspacePathHash !== null || value.workspacePathByteCount !== 0;
  if ((value.workspaceAccess === "read") !== hasWorkspace ||
      (value.workspaceAccess === "read" && (!value.workspacePathHash || value.workspacePathByteCount === 0))) {
    context.addIssue({ code: "custom", path: ["workspacePathHash"], message: "The workspace binding is inconsistent." });
  }
});

export const windowsBrokerMcpLaunchBindingSchema = windowsBrokerMcpLaunchPayloadSchema.and(
  z.object({ launchBindingHash: hashSchema }).strict(),
).superRefine((value, context) => {
  if (payloadHash(mcpLaunchPayload(value)) !== value.launchBindingHash) {
    context.addIssue({ code: "custom", path: ["launchBindingHash"], message: "The MCP launch binding hash does not match." });
  }
});

export type WindowsBrokerMcpLaunchPayload = z.infer<typeof windowsBrokerMcpLaunchPayloadSchema>;
export type WindowsBrokerMcpLaunchBinding = z.infer<typeof windowsBrokerMcpLaunchBindingSchema>;

/**
 * Safe launch provenance only. Executable paths, argv, environment values,
 * credential bytes, raw tool input and raw workspace paths are deliberately
 * absent. The installed Broker resolves commandRef from exact catalog bytes.
 */
export function sealWindowsBrokerMcpLaunchBinding(input: WindowsBrokerMcpLaunchPayload): WindowsBrokerMcpLaunchBinding {
  const payload = windowsBrokerMcpLaunchPayloadSchema.parse(input);
  return Object.freeze(windowsBrokerMcpLaunchBindingSchema.parse({
    ...payload,
    launchBindingHash: payloadHash(payload),
  }));
}

export const windowsBrokerMcpFrameKindSchema = z.enum([
  "launch-nonce",
  "workspace-path",
  "credential-block",
  "stdin",
  "stdin-close",
  "stdout",
  "stdout-close",
  "stderr",
  "stderr-close",
  "process-start",
  "process-exit",
  "runtime-cancel",
  "runtime-error",
  "runtime-exit-ack",
]);

export type WindowsBrokerMcpFrameKind = z.infer<typeof windowsBrokerMcpFrameKindSchema>;
export type WindowsBrokerMcpFrameDirection = "host-to-broker" | "broker-to-host";

const KIND_TO_BYTE: Readonly<Record<WindowsBrokerMcpFrameKind, number>> = Object.freeze({
  "launch-nonce": 14,
  "workspace-path": 1,
  "credential-block": 2,
  stdin: 3,
  "stdin-close": 4,
  stdout: 5,
  "stdout-close": 6,
  stderr: 7,
  "stderr-close": 8,
  "process-start": 9,
  "process-exit": 10,
  "runtime-cancel": 11,
  "runtime-error": 12,
  "runtime-exit-ack": 13,
});
const BYTE_TO_KIND = new Map<number, WindowsBrokerMcpFrameKind>(
  Object.entries(KIND_TO_BYTE).map(([kind, value]) => [value, kind as WindowsBrokerMcpFrameKind]),
);

export class WindowsBrokerMcpProtocolError extends Error {
  constructor(readonly code:
    | "mcp_frame_invalid"
    | "mcp_frame_too_large"
    | "mcp_frame_binding_mismatch"
    | "mcp_frame_direction_invalid"
    | "mcp_frame_sequence_invalid"
    | "mcp_stream_closed") {
    super("The Windows Runtime Broker MCP channel rejected a frame.");
    this.name = "WindowsBrokerMcpProtocolError";
  }
}

export class OwnedWindowsBrokerMcpFrame {
  readonly kind: WindowsBrokerMcpFrameKind;
  readonly sequence: number;
  readonly payloadByteCount: number;
  readonly launchBindingHash: string;
  #frame: Buffer | undefined;

  constructor(frame: Buffer, metadata: {
    kind: WindowsBrokerMcpFrameKind;
    sequence: number;
    payloadByteCount: number;
    launchBindingHash: string;
  }) {
    this.#frame = frame;
    this.kind = metadata.kind;
    this.sequence = metadata.sequence;
    this.payloadByteCount = metadata.payloadByteCount;
    this.launchBindingHash = metadata.launchBindingHash;
  }

  async writeAndDispose(write: (frame: Buffer) => Promise<void> | void): Promise<void> {
    const frame = this.take();
    try { await write(frame); } finally { frame.fill(0); }
  }

  async consumeAndDispose<T>(consume: (payload: Buffer) => Promise<T> | T): Promise<T> {
    const frame = this.take();
    try { return await consume(frame.subarray(WINDOWS_BROKER_MCP_DATA_HEADER_BYTES)); } finally { frame.fill(0); }
  }

  dispose(): void {
    const frame = this.#frame;
    this.#frame = undefined;
    frame?.fill(0);
  }

  toJSON(): Record<string, never> { return {}; }
  [inspect.custom](): string { return "OwnedWindowsBrokerMcpFrame {}"; }

  private take(): Buffer {
    const frame = this.#frame;
    if (!frame) throw new WindowsBrokerMcpProtocolError("mcp_stream_closed");
    this.#frame = undefined;
    return frame;
  }
}

export function encodeOwnedWindowsBrokerMcpFrame(input: {
  kind: WindowsBrokerMcpFrameKind;
  sequence: number;
  launchBindingHash: string;
  payload?: Uint8Array;
}): OwnedWindowsBrokerMcpFrame {
  const kind = windowsBrokerMcpFrameKindSchema.parse(input.kind);
  assertSequence(input.sequence);
  const bindingHash = hashSchema.parse(input.launchBindingHash);
  const payload = input.payload ?? new Uint8Array();
  assertPayload(kind, payload.byteLength);
  const frame = Buffer.allocUnsafe(WINDOWS_BROKER_MCP_DATA_HEADER_BYTES + payload.byteLength);
  try {
    frame.write(WINDOWS_BROKER_MCP_DATA_MAGIC, 0, 4, "ascii");
    frame.writeUInt8(WINDOWS_BROKER_MCP_PROTOCOL_VERSION, 4);
    frame.writeUInt8(KIND_TO_BYTE[kind], 5);
    frame.writeUInt16BE(0, 6);
    frame.writeUInt32BE(input.sequence, 8);
    frame.writeUInt32BE(payload.byteLength, 12);
    Buffer.from(bindingHash, "hex").copy(frame, 16);
    Buffer.from(payload).copy(frame, WINDOWS_BROKER_MCP_DATA_HEADER_BYTES);
    return new OwnedWindowsBrokerMcpFrame(frame, { kind, sequence: input.sequence, payloadByteCount: payload.byteLength, launchBindingHash: bindingHash });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

/** Takes ownership of frame and zeroes it on every validation failure. */
export function decodeOwnedWindowsBrokerMcpFrame(frame: Buffer, expected: {
  direction: WindowsBrokerMcpFrameDirection;
  launchBindingHash: string;
}): OwnedWindowsBrokerMcpFrame {
  try {
    if (frame.byteLength < WINDOWS_BROKER_MCP_DATA_HEADER_BYTES ||
        frame.byteLength > WINDOWS_BROKER_MCP_DATA_HEADER_BYTES + WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES) {
      throw new WindowsBrokerMcpProtocolError("mcp_frame_too_large");
    }
    if (frame.toString("ascii", 0, 4) !== WINDOWS_BROKER_MCP_DATA_MAGIC ||
        frame.readUInt8(4) !== WINDOWS_BROKER_MCP_PROTOCOL_VERSION || frame.readUInt16BE(6) !== 0) {
      throw new WindowsBrokerMcpProtocolError("mcp_frame_invalid");
    }
    const kind = BYTE_TO_KIND.get(frame.readUInt8(5));
    if (!kind) throw new WindowsBrokerMcpProtocolError("mcp_frame_invalid");
    assertDirection(kind, expected.direction);
    const sequence = frame.readUInt32BE(8);
    const payloadByteCount = frame.readUInt32BE(12);
    if (payloadByteCount !== frame.byteLength - WINDOWS_BROKER_MCP_DATA_HEADER_BYTES) {
      throw new WindowsBrokerMcpProtocolError("mcp_frame_invalid");
    }
    assertPayload(kind, payloadByteCount);
    const expectedHash = hashSchema.parse(expected.launchBindingHash);
    const actualHash = frame.subarray(16, 48).toString("hex");
    if (actualHash !== expectedHash) throw new WindowsBrokerMcpProtocolError("mcp_frame_binding_mismatch");
    return new OwnedWindowsBrokerMcpFrame(frame, { kind, sequence, payloadByteCount, launchBindingHash: actualHash });
  } catch (error) {
    frame.fill(0);
    throw error;
  }
}

export class WindowsBrokerMcpSequenceGate {
  readonly #direction: WindowsBrokerMcpFrameDirection;
  readonly #next = new Map<"credential-block" | "stdin" | "stdout" | "stderr", number>();
  #workspaceAccepted = false;
  #launchNonceAccepted = false;
  #processStarted = false;
  #cancelAccepted = false;
  #exitAccepted = false;
  #exitAckAccepted = false;
  readonly #closed = new Set<"credential-block" | "stdin" | "stdout" | "stderr">();

  constructor(direction: WindowsBrokerMcpFrameDirection) { this.#direction = direction; }

  accept(frame: OwnedWindowsBrokerMcpFrame): void {
    assertDirection(frame.kind, this.#direction);
    if (frame.kind === "launch-nonce") {
      if (this.#launchNonceAccepted || frame.sequence !== 0) this.fail();
      this.#launchNonceAccepted = true;
      return;
    }
    if (frame.kind === "workspace-path") {
      if (this.#workspaceAccepted || frame.sequence !== 0) this.fail();
      this.#workspaceAccepted = true;
      return;
    }
    if (frame.kind === "process-start") {
      if (this.#processStarted || frame.sequence !== 0) this.fail();
      this.#processStarted = true;
      return;
    }
    if (frame.kind === "runtime-cancel") {
      if (this.#cancelAccepted || frame.sequence !== 0) this.fail();
      this.#cancelAccepted = true;
      return;
    }
    if (frame.kind === "runtime-error") {
      if (frame.sequence !== 0) this.fail();
      return;
    }
    if (frame.kind === "process-exit") {
      if (!this.#processStarted || this.#exitAccepted || frame.sequence !== 0 || !this.#closed.has("stdout") || !this.#closed.has("stderr")) this.fail();
      this.#exitAccepted = true;
      return;
    }
    if (frame.kind === "runtime-exit-ack") {
      if (this.#exitAckAccepted || frame.sequence !== 0) this.fail();
      this.#exitAckAccepted = true;
      return;
    }
    if (this.#direction === "broker-to-host" && !this.#processStarted) this.fail();
    const stream = streamFor(frame.kind);
    if (this.#closed.has(stream)) throw new WindowsBrokerMcpProtocolError("mcp_stream_closed");
    const expected = this.#next.get(stream) ?? 0;
    if (frame.sequence !== expected) this.fail();
    this.#next.set(stream, expected + 1);
    if (frame.kind.endsWith("-close")) this.#closed.add(stream);
  }

  private fail(): never { throw new WindowsBrokerMcpProtocolError("mcp_frame_sequence_invalid"); }
}

function mcpLaunchPayload(value: WindowsBrokerMcpLaunchBinding): WindowsBrokerMcpLaunchPayload {
  return {
    schemaVersion: value.schemaVersion,
    protocolVersion: value.protocolVersion,
    purpose: value.purpose,
    invocationId: value.invocationId,
    attemptGeneration: value.attemptGeneration,
    commandRef: value.commandRef,
    commandCatalogId: value.commandCatalogId,
    commandCatalogRevision: value.commandCatalogRevision,
    bundleId: value.bundleId,
    bundleManifestHash: value.bundleManifestHash,
    toolId: value.toolId,
    capabilityRegistryRevision: value.capabilityRegistryRevision,
    configurationRevision: value.configurationRevision,
    runtimeRevision: value.runtimeRevision,
    policyHash: value.policyHash,
    workspaceAccess: value.workspaceAccess,
    workspacePathHash: value.workspacePathHash,
    workspacePathByteCount: value.workspacePathByteCount,
    inputHash: value.inputHash,
    inputByteCount: value.inputByteCount,
    credentialSlotSetHash: value.credentialSlotSetHash,
    credentialCount: value.credentialCount,
    launchNonceHash: value.launchNonceHash,
  };
}

function assertSequence(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw new WindowsBrokerMcpProtocolError("mcp_frame_sequence_invalid");
}

function assertPayload(kind: WindowsBrokerMcpFrameKind, bytes: number): void {
  const max = kind === "workspace-path" ? WINDOWS_BROKER_MCP_MAX_WORKSPACE_PATH_BYTES : WINDOWS_BROKER_MCP_MAX_DATA_PAYLOAD_BYTES;
  const empty = kind.endsWith("-close") || kind === "runtime-cancel";
  const invalid = !Number.isInteger(bytes) || bytes < 0 || bytes > max ||
    (empty && bytes !== 0) ||
    (kind === "launch-nonce" && bytes !== 32) ||
    (kind === "workspace-path" && bytes === 0) ||
    (kind === "credential-block" && bytes === 0) ||
    (kind === "process-start" && bytes !== 80) ||
    (kind === "process-exit" && bytes !== 8) ||
    (kind === "runtime-error" && bytes !== 8) ||
    (kind === "runtime-exit-ack" && bytes !== 32);
  if (invalid) throw new WindowsBrokerMcpProtocolError(bytes > max ? "mcp_frame_too_large" : "mcp_frame_invalid");
}

function assertDirection(kind: WindowsBrokerMcpFrameKind, direction: WindowsBrokerMcpFrameDirection): void {
  const valid = direction === "host-to-broker"
    ? ["launch-nonce", "workspace-path", "credential-block", "stdin", "stdin-close", "runtime-cancel", "runtime-exit-ack"].includes(kind)
    : ["stdout", "stdout-close", "stderr", "stderr-close", "process-start", "process-exit", "runtime-error"].includes(kind);
  if (!valid) throw new WindowsBrokerMcpProtocolError("mcp_frame_direction_invalid");
}

function streamFor(kind: Exclude<WindowsBrokerMcpFrameKind,
  "launch-nonce" | "workspace-path" | "process-start" | "process-exit" | "runtime-cancel" | "runtime-error" | "runtime-exit-ack">):
  "credential-block" | "stdin" | "stdout" | "stderr" {
  if (kind === "credential-block") return kind;
  if (kind.startsWith("stdin")) return "stdin";
  if (kind.startsWith("stdout")) return "stdout";
  return "stderr";
}

import { createHash } from "node:crypto";
import { inspect, TextDecoder } from "node:util";

import { z } from "zod";

import { AgentHostError } from "../errors";
import {
  terminalDimensionsSchema,
  terminalRelativeCwdSchema,
} from "./terminal-protocol";
import type { SafeTerminalLaunchSpec } from "./terminal-supervisor";

export const TERMINAL_STAGE_ENDPOINT = "/internal/terminal/stage";
export const TERMINAL_STAGE_CONTENT_TYPE =
  "application/vnd.ari.terminal-stage.v1+octet-stream";
export const TERMINAL_STAGE_MAGIC = "ATST";
export const TERMINAL_STAGE_HEADER_BYTES = 8;
export const TERMINAL_STAGE_MAX_METADATA_BYTES = 8 * 1024;
export const TERMINAL_STAGE_MAX_PATH_BYTES = 32 * 1024;
export const TERMINAL_STAGE_MAX_ENVELOPE_BYTES =
  TERMINAL_STAGE_HEADER_BYTES +
  TERMINAL_STAGE_MAX_METADATA_BYTES +
  TERMINAL_STAGE_MAX_PATH_BYTES;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAGIC = Buffer.from(TERMINAL_STAGE_MAGIC, "ascii");
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const identifierSchema = z.string().min(1).max(200).regex(IDENTIFIER);
const positiveIntegerSchema = z.number().int().positive().safe();

export const terminalStageLaunchSchema = z
  .object({
    terminalSessionId: identifierSchema,
    generation: positiveIntegerSchema,
    projectId: identifierSchema,
    workspaceBindingId: identifierSchema,
    workspaceBindingRevision: positiveIntegerSchema,
    shellProfileId: identifierSchema,
    relativeCwd: terminalRelativeCwdSchema,
    dimensions: terminalDimensionsSchema,
  })
  .strict();

export const terminalStageMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    launch: terminalStageLaunchSchema,
    workspacePathHash: z.string().length(64).regex(SHA256),
    workspacePathByteCount: z
      .number()
      .int()
      .positive()
      .max(TERMINAL_STAGE_MAX_PATH_BYTES),
  })
  .strict();

export const terminalStageReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    terminalSessionId: identifierSchema,
    generation: positiveIntegerSchema,
    workspaceBindingId: identifierSchema,
    workspaceBindingRevision: positiveIntegerSchema,
    canonicalWorkspaceHash: z.string().length(64).regex(SHA256),
    canonicalWorkspaceByteCount: z
      .number()
      .int()
      .positive()
      .max(TERMINAL_STAGE_MAX_PATH_BYTES),
    expiresAtMs: positiveIntegerSchema,
  })
  .strict();

export const terminalStageResultSchema = z
  .object({
    receipt: terminalStageReceiptSchema,
    replayed: z.boolean(),
  })
  .strict();

export const terminalStageDiscardParamsSchema = z
  .object({
    schemaVersion: z.literal(1),
    launch: terminalStageLaunchSchema,
  })
  .strict();

export const terminalStageDiscardResultSchema = z
  .object({
    discarded: z.boolean(),
  })
  .strict();

export type TerminalStageMetadata = z.infer<
  typeof terminalStageMetadataSchema
>;
export type TerminalStageResult = z.infer<
  typeof terminalStageResultSchema
>;
export type TerminalStageDiscardParams = z.infer<
  typeof terminalStageDiscardParamsSchema
>;
export type TerminalStageDiscardResult = z.infer<
  typeof terminalStageDiscardResultSchema
>;

export interface DecodedTerminalStageEnvelope {
  readonly metadata: TerminalStageMetadata;
  readonly workspacePath: string;
  readonly zeroized: boolean;
  zeroize(): void;
  toJSON(): {
    kind: "terminal-stage-envelope";
    workspacePathByteCount: number;
    zeroized: boolean;
  };
}

class OwnedTerminalStageEnvelope
  implements DecodedTerminalStageEnvelope
{
  readonly metadata: TerminalStageMetadata;
  readonly workspacePath: string;
  #wire: Buffer;
  #zeroized = false;

  constructor(
    metadata: TerminalStageMetadata,
    workspacePath: string,
    wire: Buffer,
  ) {
    this.metadata = Object.freeze({
      ...metadata,
      launch: Object.freeze({ ...metadata.launch }),
    });
    this.workspacePath = workspacePath;
    this.#wire = wire;
    Object.defineProperties(this, {
      metadata: { enumerable: false },
      workspacePath: { enumerable: false },
    });
  }

  get zeroized(): boolean {
    return this.#zeroized;
  }

  zeroize(): void {
    if (this.#zeroized) return;
    this.#wire.fill(0);
    this.#zeroized = true;
  }

  toJSON() {
    return {
      kind: "terminal-stage-envelope" as const,
      workspacePathByteCount:
        this.metadata.workspacePathByteCount,
      zeroized: this.#zeroized,
    };
  }

  [inspect.custom](): ReturnType<
    DecodedTerminalStageEnvelope["toJSON"]
  > {
    return this.toJSON();
  }
}

export function encodeTerminalStageEnvelope(
  launchInput: SafeTerminalLaunchSpec,
  workspacePath: string,
): Buffer {
  const launch = terminalStageLaunchSchema.parse(launchInput);
  if (
    typeof workspacePath !== "string" ||
    workspacePath.length < 1
  ) {
    throw invalidEnvelope();
  }
  const pathBytes = Buffer.from(workspacePath, "utf8");
  let metadataBytes: Buffer | undefined;
  let envelope: Buffer | undefined;
  try {
    if (
      pathBytes.byteLength < 1 ||
      pathBytes.byteLength > TERMINAL_STAGE_MAX_PATH_BYTES ||
      pathBytes.toString("utf8") !== workspacePath
    ) {
      throw tooLargeOrInvalid(pathBytes.byteLength);
    }
    const metadata = terminalStageMetadataSchema.parse({
      schemaVersion: 1,
      launch,
      workspacePathHash: createHash("sha256")
        .update(pathBytes)
        .digest("hex"),
      workspacePathByteCount: pathBytes.byteLength,
    });
    metadataBytes = Buffer.from(JSON.stringify(metadata), "utf8");
    if (
      metadataBytes.byteLength < 1 ||
      metadataBytes.byteLength >
        TERMINAL_STAGE_MAX_METADATA_BYTES
    ) {
      throw tooLargeEnvelope();
    }
    envelope = Buffer.allocUnsafe(
      TERMINAL_STAGE_HEADER_BYTES +
        metadataBytes.byteLength +
        pathBytes.byteLength,
    );
    MAGIC.copy(envelope, 0);
    envelope.writeUInt32BE(metadataBytes.byteLength, 4);
    metadataBytes.copy(envelope, TERMINAL_STAGE_HEADER_BYTES);
    pathBytes.copy(
      envelope,
      TERMINAL_STAGE_HEADER_BYTES + metadataBytes.byteLength,
    );
    return envelope;
  } catch (error) {
    envelope?.fill(0);
    if (error instanceof TerminalStageEnvelopeError) throw error;
    throw invalidEnvelope();
  } finally {
    pathBytes.fill(0);
    metadataBytes?.fill(0);
  }
}

export function decodeTerminalStageEnvelope(
  input: Uint8Array,
): DecodedTerminalStageEnvelope {
  if (
    !(input instanceof Uint8Array) ||
    input.byteLength < TERMINAL_STAGE_HEADER_BYTES + 2 ||
    input.byteLength > TERMINAL_STAGE_MAX_ENVELOPE_BYTES
  ) {
    throw input instanceof Uint8Array &&
      input.byteLength > TERMINAL_STAGE_MAX_ENVELOPE_BYTES
      ? tooLargeEnvelope()
      : invalidEnvelope();
  }
  let wire: Buffer | undefined = Buffer.from(input);
  try {
    if (!wire.subarray(0, 4).equals(MAGIC)) {
      throw invalidEnvelope();
    }
    const metadataBytes = wire.readUInt32BE(4);
    if (
      metadataBytes < 1 ||
      metadataBytes > TERMINAL_STAGE_MAX_METADATA_BYTES
    ) {
      throw metadataBytes > TERMINAL_STAGE_MAX_METADATA_BYTES
        ? tooLargeEnvelope()
        : invalidEnvelope();
    }
    const pathOffset = TERMINAL_STAGE_HEADER_BYTES + metadataBytes;
    if (pathOffset >= wire.byteLength) throw invalidEnvelope();
    const metadata = terminalStageMetadataSchema.parse(
      JSON.parse(
        UTF8.decode(
          wire.subarray(TERMINAL_STAGE_HEADER_BYTES, pathOffset),
        ),
      ),
    );
    const pathBytes = wire.subarray(pathOffset);
    if (
      pathBytes.byteLength !== metadata.workspacePathByteCount ||
      createHash("sha256").update(pathBytes).digest("hex") !==
        metadata.workspacePathHash
    ) {
      throw new TerminalStageEnvelopeError(
        "terminal_stage_envelope_mismatch",
        "The terminal stage envelope binding does not match.",
        409,
      );
    }
    const workspacePath = UTF8.decode(pathBytes);
    const decoded = new OwnedTerminalStageEnvelope(
      metadata,
      workspacePath,
      wire,
    );
    wire = undefined;
    return decoded;
  } catch (error) {
    if (error instanceof TerminalStageEnvelopeError) throw error;
    throw invalidEnvelope();
  } finally {
    wire?.fill(0);
  }
}

export class TerminalStageEnvelopeError extends AgentHostError {
  constructor(code: string, message: string, status: number) {
    super(code, message, status);
    this.name = "TerminalStageEnvelopeError";
  }
}

function tooLargeOrInvalid(byteCount: number): TerminalStageEnvelopeError {
  return byteCount > TERMINAL_STAGE_MAX_PATH_BYTES
    ? tooLargeEnvelope()
    : invalidEnvelope();
}

function invalidEnvelope(): TerminalStageEnvelopeError {
  return new TerminalStageEnvelopeError(
    "terminal_stage_envelope_invalid",
    "The terminal stage envelope is invalid.",
    400,
  );
}

function tooLargeEnvelope(): TerminalStageEnvelopeError {
  return new TerminalStageEnvelopeError(
    "terminal_stage_envelope_too_large",
    "The terminal stage envelope exceeds the allowed size.",
    413,
  );
}

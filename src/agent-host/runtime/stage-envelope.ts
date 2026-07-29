import { createHash } from "node:crypto";
import { inspect, TextDecoder } from "node:util";

import { AgentHostError } from "../errors";
import { DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES } from "./input-broker";
import {
  runtimeStageMetadataSchema,
  type RuntimeStageMetadata,
} from "./stage-coordinator";

export const RUNTIME_STAGE_ENVELOPE_MAGIC = "ARST";
export const RUNTIME_STAGE_ENVELOPE_HEADER_BYTES = 8;
export const RUNTIME_STAGE_ENDPOINT = "/internal/runtime/stage";
export const RUNTIME_STAGE_CONTENT_TYPE =
  "application/vnd.ari.runtime-stage.v1+octet-stream";
export const MAX_RUNTIME_STAGE_METADATA_BYTES = 16 * 1024;
export const MAX_RUNTIME_STAGE_ENVELOPE_BYTES =
  RUNTIME_STAGE_ENVELOPE_HEADER_BYTES +
  MAX_RUNTIME_STAGE_METADATA_BYTES +
  DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES;

const MAGIC_BYTES = Buffer.from(RUNTIME_STAGE_ENVELOPE_MAGIC, "ascii");
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export class RuntimeStageEnvelopeError extends AgentHostError {
  constructor(code: string, message: string, status: number) {
    super(code, message, status);
    this.name = "RuntimeStageEnvelopeError";
  }
}

/**
 * A decoded envelope owns a private copy of the complete wire Buffer.
 *
 * `promptBytes` is a view into that owned copy, never into the caller-owned
 * decode input. The endpoint may borrow the view until `zeroize()` and must
 * invoke `zeroize()` in a finally block. Zeroization is idempotent and clears
 * both the prompt and the private metadata/path wire representation.
 */
export interface DecodedRuntimeStageEnvelope {
  readonly metadata: RuntimeStageMetadata;
  readonly promptBytes: Buffer;
  readonly promptByteCount: number;
  readonly zeroized: boolean;
  zeroize(): void;
  toJSON(): {
    kind: "runtime-stage-envelope";
    promptByteCount: number;
    zeroized: boolean;
  };
}

class OwnedDecodedRuntimeStageEnvelope
  implements DecodedRuntimeStageEnvelope
{
  readonly metadata: RuntimeStageMetadata;
  readonly promptBytes: Buffer;
  readonly promptByteCount: number;
  #wire: Buffer;
  #zeroized = false;

  constructor(
    metadata: RuntimeStageMetadata,
    wire: Buffer,
    promptOffset: number,
  ) {
    this.metadata = freezeMetadata(metadata);
    this.#wire = wire;
    this.promptBytes = wire.subarray(promptOffset);
    this.promptByteCount = this.promptBytes.byteLength;
    Object.defineProperties(this, {
      metadata: { enumerable: false },
      promptBytes: { enumerable: false },
      promptByteCount: { enumerable: false },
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

  toJSON(): {
    kind: "runtime-stage-envelope";
    promptByteCount: number;
    zeroized: boolean;
  } {
    return {
      kind: "runtime-stage-envelope",
      promptByteCount: this.promptByteCount,
      zeroized: this.#zeroized,
    };
  }

  [inspect.custom](): ReturnType<DecodedRuntimeStageEnvelope["toJSON"]> {
    return this.toJSON();
  }
}

/**
 * Encodes a new caller-owned wire Buffer.
 *
 * Neither metadata nor promptBytes is mutated. The returned Buffer contains
 * the canonical transport copy, including sensitive workspace and prompt
 * bytes, so its caller must zeroize it after the request body has been sent.
 */
export function encodeRuntimeStageEnvelope(
  metadataInput: unknown,
  promptBytes: Uint8Array,
): Buffer {
  const metadata = parseMetadata(metadataInput);
  assertBinaryInput(promptBytes);
  if (promptBytes.byteLength > DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES) {
    throw envelopeTooLarge();
  }

  const promptCopy = Buffer.from(promptBytes);
  let envelope: Buffer | undefined;
  let metadataBytes: Buffer | undefined;
  try {
    assertPromptBinding(metadata, promptCopy);
    metadataBytes = encodeMetadata(metadata);
    const totalBytes =
      RUNTIME_STAGE_ENVELOPE_HEADER_BYTES +
      metadataBytes.byteLength +
      promptCopy.byteLength;
    assertEnvelopeSize(totalBytes, metadataBytes.byteLength);

    envelope = Buffer.allocUnsafe(totalBytes);
    MAGIC_BYTES.copy(envelope, 0);
    envelope.writeUInt32BE(
      metadataBytes.byteLength,
      MAGIC_BYTES.byteLength,
    );
    metadataBytes.copy(envelope, RUNTIME_STAGE_ENVELOPE_HEADER_BYTES);
    promptCopy.copy(
      envelope,
      RUNTIME_STAGE_ENVELOPE_HEADER_BYTES + metadataBytes.byteLength,
    );
    return envelope;
  } catch (error) {
    envelope?.fill(0);
    throw normalizeEnvelopeError(error);
  } finally {
    promptCopy.fill(0);
    metadataBytes?.fill(0);
  }
}

/**
 * Decodes without mutating or retaining a view into the caller-owned input.
 *
 * Prompt bytes are never converted to a string or base64. On success the
 * returned object exclusively owns a bounded Buffer copy; on every failure
 * that private copy is zeroized before the error crosses the boundary.
 */
export function decodeRuntimeStageEnvelope(
  input: Uint8Array,
): DecodedRuntimeStageEnvelope {
  assertBinaryInput(input);
  if (
    input.byteLength < RUNTIME_STAGE_ENVELOPE_HEADER_BYTES ||
    input.byteLength > MAX_RUNTIME_STAGE_ENVELOPE_BYTES
  ) {
    throw input.byteLength > MAX_RUNTIME_STAGE_ENVELOPE_BYTES
      ? envelopeTooLarge()
      : envelopeInvalid();
  }

  let ownedWire: Buffer | undefined = Buffer.from(input);
  try {
    if (
      !ownedWire
        .subarray(0, MAGIC_BYTES.byteLength)
        .equals(MAGIC_BYTES)
    ) {
      throw envelopeInvalid();
    }

    const metadataByteCount = ownedWire.readUInt32BE(
      MAGIC_BYTES.byteLength,
    );
    if (
      metadataByteCount < 1 ||
      metadataByteCount > MAX_RUNTIME_STAGE_METADATA_BYTES
    ) {
      throw metadataByteCount > MAX_RUNTIME_STAGE_METADATA_BYTES
        ? envelopeTooLarge()
        : envelopeInvalid();
    }

    const promptOffset =
      RUNTIME_STAGE_ENVELOPE_HEADER_BYTES + metadataByteCount;
    if (promptOffset > ownedWire.byteLength) {
      throw envelopeInvalid();
    }
    const promptByteCount = ownedWire.byteLength - promptOffset;
    assertEnvelopeSize(ownedWire.byteLength, metadataByteCount);
    if (promptByteCount > DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES) {
      throw envelopeTooLarge();
    }

    const metadata = decodeMetadata(
      ownedWire.subarray(
        RUNTIME_STAGE_ENVELOPE_HEADER_BYTES,
        promptOffset,
      ),
    );
    const promptView = ownedWire.subarray(promptOffset);
    assertPromptBinding(metadata, promptView);

    const result = new OwnedDecodedRuntimeStageEnvelope(
      metadata,
      ownedWire,
      promptOffset,
    );
    ownedWire = undefined;
    return result;
  } catch (error) {
    throw normalizeEnvelopeError(error);
  } finally {
    ownedWire?.fill(0);
  }
}

function parseMetadata(value: unknown): RuntimeStageMetadata {
  const parsed = runtimeStageMetadataSchema.safeParse(value);
  if (!parsed.success) throw envelopeInvalid();
  return parsed.data;
}

function encodeMetadata(metadata: RuntimeStageMetadata): Buffer {
  let serialized: string;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw envelopeInvalid();
  }
  const metadataBytes = Buffer.from(serialized, "utf8");
  if (
    metadataBytes.byteLength < 1 ||
    metadataBytes.byteLength > MAX_RUNTIME_STAGE_METADATA_BYTES
  ) {
    const tooLarge =
      metadataBytes.byteLength > MAX_RUNTIME_STAGE_METADATA_BYTES;
    metadataBytes.fill(0);
    throw tooLarge ? envelopeTooLarge() : envelopeInvalid();
  }
  return metadataBytes;
}

function decodeMetadata(metadataBytes: Uint8Array): RuntimeStageMetadata {
  let candidate: unknown;
  try {
    candidate = JSON.parse(UTF8_DECODER.decode(metadataBytes));
  } catch {
    throw envelopeInvalid();
  }
  return parseMetadata(candidate);
}

function assertPromptBinding(
  metadata: RuntimeStageMetadata,
  promptBytes: Uint8Array,
): void {
  if (
    promptBytes.byteLength !== metadata.start.promptByteCount ||
    createHash("sha256").update(promptBytes).digest("hex") !==
      metadata.start.promptHash
  ) {
    throw new RuntimeStageEnvelopeError(
      "runtime_stage_envelope_mismatch",
      "The Runtime stage envelope binding does not match.",
      409,
    );
  }
}

function assertEnvelopeSize(
  totalBytes: number,
  metadataBytes: number,
): void {
  if (
    !Number.isSafeInteger(totalBytes) ||
    !Number.isSafeInteger(metadataBytes) ||
    metadataBytes < 1 ||
    metadataBytes > MAX_RUNTIME_STAGE_METADATA_BYTES ||
    totalBytes >
      DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES +
        RUNTIME_STAGE_ENVELOPE_HEADER_BYTES +
        metadataBytes ||
    totalBytes > MAX_RUNTIME_STAGE_ENVELOPE_BYTES
  ) {
    throw envelopeTooLarge();
  }
}

function assertBinaryInput(value: unknown): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array)) throw envelopeInvalid();
}

function freezeMetadata(
  metadata: RuntimeStageMetadata,
): RuntimeStageMetadata {
  if (metadata.start.toolGrant) Object.freeze(metadata.start.toolGrant);
  Object.freeze(metadata.start);
  return Object.freeze(metadata);
}

function normalizeEnvelopeError(error: unknown): RuntimeStageEnvelopeError {
  if (error instanceof RuntimeStageEnvelopeError) return error;
  return envelopeInvalid();
}

function envelopeInvalid(): RuntimeStageEnvelopeError {
  return new RuntimeStageEnvelopeError(
    "runtime_stage_envelope_invalid",
    "The Runtime stage envelope is invalid.",
    400,
  );
}

function envelopeTooLarge(): RuntimeStageEnvelopeError {
  return new RuntimeStageEnvelopeError(
    "runtime_stage_envelope_too_large",
    "The Runtime stage envelope exceeds the allowed size.",
    413,
  );
}

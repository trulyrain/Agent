import { createHash } from "node:crypto";
import { appendFile, mkdir, open, truncate } from "node:fs/promises";
import path from "node:path";

import { sha256 } from "../canonical";
import { AgentHostError, AgentHostIntegrityError } from "../errors";

export const FRAME_KINDS = [
  "status",
  "stdout",
  "stderr",
  "message",
  "usage",
  "web-search",
  "terminal",
] as const;

export type FramedLogKind = (typeof FRAME_KINDS)[number];

export const DEFAULT_MAX_FRAME_PAYLOAD_BYTES = 64 * 1024;
export const HARD_MAX_FRAME_PAYLOAD_BYTES = 1024 * 1024;
export const DEFAULT_MAX_SESSION_BYTES = 64 * 1024 * 1024;
export const HARD_MAX_SESSION_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_SESSION_FRAMES = 20_000;
export const HARD_MAX_SESSION_FRAMES = 100_000;
const MAX_WIRE_FRAME_BYTES =
  Math.ceil((HARD_MAX_FRAME_PAYLOAD_BYTES * 4) / 3) + 8 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_PAGE_SIZE = 500;
const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_SENSITIVE_VALUE_COUNT = 64;
const MAX_SENSITIVE_VALUE_BYTES = 1024 * 1024;
const MAX_SENSITIVE_VALUE_TOTAL_BYTES = 2 * 1024 * 1024;
const CHAIN_HASH_DOMAIN = Buffer.from("ari.framed-log.chain.v2\0", "utf8");

export interface FramedLogCursor {
  sessionId: string;
  generation: number;
  sequence: number;
}

export interface FramedLogFrame extends FramedLogCursor {
  kind: FramedLogKind;
  byteLength: number;
  /**
   * Wire v2 frames expose the chain digest through this compatibility field.
   * A legacy v1 frame read without a durable proof exposes its payload digest.
   */
  sha256: string;
  payload: string;
}

export interface FramedLogCheckpoint {
  sequence: number;
  /** Wire v2 chain digest at `sequence`; never a payload-only digest. */
  hash?: string;
}

export type FramedLogCapacityKind = "bytes" | "frames";

export class FramedLogCapacityError extends AgentHostError {
  constructor(
    readonly capacityKind: FramedLogCapacityKind,
    readonly limit: number,
  ) {
    super(
      "runtime_output_limit_exceeded",
      `The framed log session ${capacityKind} limit (${limit}) was exceeded.`,
      413,
    );
    this.name = "FramedLogCapacityError";
  }
}

export type FramedLogGapReason =
  | "checkpoint-hash-mismatch"
  | "checkpoint-missing"
  | "chain-link-mismatch"
  | "cursor-ahead"
  | "generation-gap"
  | "generation-mismatch"
  | "generation-regression"
  | "hash-mismatch"
  | "legacy-frame-unverifiable"
  | "length-mismatch"
  | "malformed-frame"
  | "payload-too-large"
  | "sequence-gap"
  | "session-mismatch"
  | "wire-version-mismatch";

export interface FramedLogGap {
  reason: FramedLogGapReason;
  expectedGeneration?: number;
  actualGeneration?: number;
  expectedSequence?: number;
  actualSequence?: number;
  expectedHash?: string;
  actualHash?: string;
  byteOffset: number;
}

export interface FramedLogPage {
  sessionId: string;
  generation: number;
  frames: FramedLogFrame[];
  cursor: FramedLogCursor;
  /** The next sequence number that can follow the returned cursor. */
  nextSequence: number;
  hasMore: boolean;
  tornTail: boolean;
  gap?: FramedLogGap;
}

export interface FramedLogReadQuery {
  sessionId: string;
  generation: number;
  afterSequence?: number;
  limit?: number;
  /**
   * Durable checkpoint stored in the Host database. Supplying it detects a
   * valid-looking log that lost or replaced complete frames after the
   * checkpoint was committed. Its hash is the wire v2 chain digest, and a
   * legacy v1 frame makes the requested proof fail closed.
   */
  expectedCheckpoint?: FramedLogCheckpoint;
}

export interface FramedAppendLogOptions {
  filePath: string;
  sessionId: string;
  generation: number;
  maxPayloadBytes?: number;
  maxSessionBytes?: number;
  maxSessionFrames?: number;
  /**
   * Ephemeral values such as the submitted prompt and runtime credentials.
   * They are used only for redaction and are never written to the frame.
   */
  sensitiveValues?: readonly string[];
  redact?: (value: string) => string;
}

interface WireFrameV1 {
  version: 1;
  sessionId: string;
  generation: number;
  sequence: number;
  kind: FramedLogKind;
  byteLength: number;
  sha256: string;
  payloadBase64: string;
}

interface WireFrameV2 {
  version: 2;
  sessionId: string;
  generation: number;
  sequence: number;
  kind: FramedLogKind;
  byteLength: number;
  previousSha256: string | null;
  sha256: string;
  payloadBase64: string;
}

type WireFrame = WireFrameV1 | WireFrameV2;

interface DecodedWireFrame {
  frame: FramedLogFrame;
  version: WireFrame["version"];
  previousSha256?: string;
}

interface ScanCapture {
  sessionId: string;
  generation?: number;
  afterSequence: number;
  limit: number;
  expectedCheckpoint?: FramedLogCheckpoint;
}

interface ScanResult {
  sessionId?: string;
  latestGeneration?: number;
  lastSequence: number;
  lastHash?: string;
  frameCount: number;
  validBytes: number;
  checkpointHash?: string;
  wireVersion?: WireFrame["version"];
  hasLegacyFrames: boolean;
  frames: FramedLogFrame[];
  hasMore: boolean;
  tornTail: boolean;
  gap?: FramedLogGap;
}

export class FramedAppendLog {
  readonly filePath: string;
  readonly sessionId: string;
  readonly generation: number;

  private sequence: number;
  private lastHash?: string;
  private frameCount: number;
  private totalBytes: number;
  private readonly maxPayloadBytes: number;
  private readonly maxSessionBytes: number;
  private readonly maxSessionFrames: number;
  private readonly sensitiveValues: string[];
  private customRedact?: (value: string) => string;
  private appendQueue: Promise<void> = Promise.resolve();
  private outputStarted = false;
  private disposed = false;

  private constructor(
    options: FramedAppendLogOptions,
    sequence: number,
    lastHash: string | undefined,
    frameCount: number,
    totalBytes: number,
  ) {
    this.filePath = path.resolve(options.filePath);
    this.sessionId = options.sessionId;
    this.generation = options.generation;
    this.sequence = sequence;
    this.lastHash = lastHash;
    this.frameCount = frameCount;
    this.totalBytes = totalBytes;
    this.maxPayloadBytes = validatedMaxPayloadBytes(options.maxPayloadBytes);
    this.maxSessionBytes = validatedMaxSessionBytes(options.maxSessionBytes);
    this.maxSessionFrames = validatedMaxSessionFrames(
      options.maxSessionFrames,
    );
    this.sensitiveValues = normalizeSensitiveValues(
      options.sensitiveValues ?? [],
    );
    this.customRedact = options.redact;
  }

  static async open(options: FramedAppendLogOptions): Promise<FramedAppendLog> {
    assertSessionId(options.sessionId);
    assertPositiveInteger(options.generation, "generation");
    validatedMaxPayloadBytes(options.maxPayloadBytes);
    const sensitiveValues = normalizeSensitiveValues(
      options.sensitiveValues ?? [],
    );
    const maxSessionBytes = validatedMaxSessionBytes(options.maxSessionBytes);
    const maxSessionFrames = validatedMaxSessionFrames(
      options.maxSessionFrames,
    );
    const filePath = path.resolve(options.filePath);
    await mkdir(path.dirname(filePath), { recursive: true });

    const scan = await scanFramedLog(filePath, {
      sessionId: options.sessionId,
      afterSequence: 0,
      limit: 0,
    });
    if (scan.gap) {
      throw new AgentHostIntegrityError(
        `The framed log cannot be opened for append after '${scan.gap.reason}'.`,
      );
    }
    /*
     * A v1 frame authenticates only its own payload, so no v2 chain can make
     * that existing prefix trustworthy. Legacy files remain available for
     * non-durable display, but append refuses them without truncating or
     * rewriting the file. Migration must create a separate v2 log.
     */
    if (scan.hasLegacyFrames) {
      throw new AgentHostIntegrityError(
        "Legacy framed log v1 files are read-only and cannot be opened for append.",
      );
    }
    if (scan.tornTail) {
      await truncate(filePath, scan.validBytes);
      await syncFile(filePath);
    }
    if (scan.validBytes > maxSessionBytes) {
      throw new FramedLogCapacityError("bytes", maxSessionBytes);
    }
    if (scan.frameCount > maxSessionFrames) {
      throw new FramedLogCapacityError("frames", maxSessionFrames);
    }

    const latestGeneration = scan.latestGeneration;
    if (
      latestGeneration !== undefined &&
      options.generation < latestGeneration
    ) {
      throw new AgentHostIntegrityError(
        "The framed log generation cannot move backwards.",
      );
    }
    if (
      latestGeneration !== undefined &&
      options.generation > latestGeneration + 1
    ) {
      throw new AgentHostIntegrityError(
        "The framed log generation must advance one generation at a time.",
      );
    }
    const sequence =
      latestGeneration === options.generation ? scan.lastSequence : 0;
    return new FramedAppendLog(
      { ...options, filePath, sensitiveValues },
      sequence,
      scan.lastHash,
      scan.frameCount,
      scan.validBytes,
    );
  }

  cursor(): FramedLogCursor {
    return {
      sessionId: this.sessionId,
      generation: this.generation,
      sequence: this.sequence,
    };
  }

  /**
   * Adds ephemeral values before this log instance accepts its first output.
   * Registration is intentionally synchronous so a caller cannot race it with
   * an append that has already entered the queue.
   */
  registerSensitiveValues(values: readonly string[]): void {
    this.assertActive();
    if (this.outputStarted) {
      throw new AgentHostError(
        "runtime_output_redaction_locked",
        "Runtime output redaction values cannot be changed after output starts.",
        409,
      );
    }
    const merged = normalizeSensitiveValues(values, this.sensitiveValues);
    this.sensitiveValues.fill("");
    this.sensitiveValues.length = 0;
    this.sensitiveValues.push(...merged);
  }

  async append(kind: FramedLogKind, payload: string): Promise<FramedLogFrame> {
    this.assertActive();
    if (!FRAME_KINDS.includes(kind)) {
      throw new TypeError("Unsupported framed log kind.");
    }
    if (typeof payload !== "string") {
      throw new TypeError("A framed log payload must be a string.");
    }
    this.outputStarted = true;

    let result: FramedLogFrame | undefined;
    const operation = this.appendQueue.then(async () => {
      this.assertActive();
      const customRedacted = this.customRedact
        ? this.customRedact(payload)
        : payload;
      const safePayload = redactRuntimeText(
        customRedacted,
        this.sensitiveValues,
      );
      const payloadBytes = Buffer.from(safePayload, "utf8");
      if (payloadBytes.byteLength > this.maxPayloadBytes) {
        throw new RangeError(
          `The framed log payload exceeds ${this.maxPayloadBytes} bytes.`,
        );
      }

      const sequence = this.sequence + 1;
      const digest = chainedFrameSha256({
        previousSha256: this.lastHash,
        sessionId: this.sessionId,
        generation: this.generation,
        sequence,
        kind,
        byteLength: payloadBytes.byteLength,
        payloadBytes,
      });
      const frame: FramedLogFrame = {
        sessionId: this.sessionId,
        generation: this.generation,
        sequence,
        kind,
        byteLength: payloadBytes.byteLength,
        sha256: digest,
        payload: safePayload,
      };
      const wire: WireFrameV2 = {
        version: 2,
        sessionId: frame.sessionId,
        generation: frame.generation,
        sequence: frame.sequence,
        kind: frame.kind,
        byteLength: frame.byteLength,
        previousSha256: this.lastHash ?? null,
        sha256: frame.sha256,
        payloadBase64: payloadBytes.toString("base64"),
      };
      const wireText = `${JSON.stringify(wire)}\n`;
      const wireBytes = Buffer.byteLength(wireText, "utf8");
      if (this.frameCount >= this.maxSessionFrames) {
        throw new FramedLogCapacityError(
          "frames",
          this.maxSessionFrames,
        );
      }
      if (this.totalBytes + wireBytes > this.maxSessionBytes) {
        throw new FramedLogCapacityError("bytes", this.maxSessionBytes);
      }
      await appendFile(this.filePath, wireText, {
        encoding: "utf8",
        flag: "a",
      });
      this.sequence = sequence;
      this.lastHash = digest;
      this.frameCount += 1;
      this.totalBytes += wireBytes;
      result = frame;
    });
    this.appendQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
    return result!;
  }

  /**
   * Waits for all queued appends, flushes the file through fsync, and returns
   * the exact checkpoint that is now safe to commit to the Host database.
   */
  async checkpoint(): Promise<FramedLogCheckpoint> {
    this.assertActive();
    let checkpoint: FramedLogCheckpoint | undefined;
    const operation = this.appendQueue.then(async () => {
      this.assertActive();
      if (this.sequence > 0) {
        await syncFile(this.filePath);
      }
      checkpoint = {
        sequence: this.sequence,
        ...(this.lastHash ? { hash: this.lastHash } : {}),
      };
    });
    this.appendQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    await operation;
    return checkpoint!;
  }

  async read(
    query: Omit<FramedLogReadQuery, "sessionId" | "generation"> = {},
  ): Promise<FramedLogPage> {
    await this.appendQueue;
    return readFramedLog(this.filePath, {
      ...query,
      sessionId: this.sessionId,
      generation: this.generation,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sensitiveValues.fill("");
    this.sensitiveValues.length = 0;
    this.customRedact = undefined;
  }

  private assertActive(): void {
    if (!this.disposed) return;
    throw new AgentHostError(
      "runtime_output_disposed",
      "The framed runtime output log is no longer available.",
      410,
    );
  }
}

export async function readFramedLog(
  filePath: string,
  query: FramedLogReadQuery,
): Promise<FramedLogPage> {
  assertSessionId(query.sessionId);
  assertPositiveInteger(query.generation, "generation");
  const afterSequence = query.afterSequence ?? 0;
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
    throw new RangeError("afterSequence must be a non-negative safe integer.");
  }
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new RangeError(`limit must be between 1 and ${MAX_PAGE_SIZE}.`);
  }
  const expectedCheckpoint = validateExpectedCheckpoint(
    query.expectedCheckpoint,
  );

  const scan = await scanFramedLog(path.resolve(filePath), {
    sessionId: query.sessionId,
    generation: query.generation,
    afterSequence,
    limit,
    ...(expectedCheckpoint ? { expectedCheckpoint } : {}),
  });
  const currentGeneration = scan.latestGeneration ?? query.generation;
  if (
    scan.latestGeneration !== undefined &&
    scan.latestGeneration !== query.generation
  ) {
    const cursor = {
      sessionId: query.sessionId,
      generation: currentGeneration,
      sequence: scan.lastSequence,
    };
    return {
      sessionId: query.sessionId,
      generation: currentGeneration,
      frames: [],
      cursor,
      nextSequence: cursor.sequence + 1,
      hasMore: false,
      tornTail: scan.tornTail,
      gap: {
        reason: "generation-mismatch",
        expectedGeneration: query.generation,
        actualGeneration: currentGeneration,
        byteOffset: scan.validBytes,
      },
    };
  }

  const checkpointGap =
    !scan.gap && expectedCheckpoint
      ? checkpointGapFor(scan, expectedCheckpoint)
      : undefined;
  const integrityGap = scan.gap ?? checkpointGap;
  const cursorAhead =
    !integrityGap && afterSequence > scan.lastSequence
      ? {
          reason: "cursor-ahead" as const,
          expectedSequence: scan.lastSequence,
          actualSequence: afterSequence,
          byteOffset: scan.validBytes,
        }
      : undefined;
  const frames = cursorAhead || checkpointGap ? [] : scan.frames;
  const cursorSequence =
    frames.at(-1)?.sequence ?? Math.min(afterSequence, scan.lastSequence);
  return {
    sessionId: query.sessionId,
    generation: currentGeneration,
    frames,
    cursor: {
      sessionId: query.sessionId,
      generation: currentGeneration,
      sequence: cursorSequence,
    },
    nextSequence: cursorSequence + 1,
    hasMore: Boolean(!cursorAhead && !checkpointGap && scan.hasMore),
    tornTail: scan.tornTail,
    ...(integrityGap || cursorAhead
      ? { gap: integrityGap ?? cursorAhead }
      : {}),
  };
}

async function scanFramedLog(
  filePath: string,
  capture: ScanCapture,
): Promise<ScanResult> {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return {
        lastSequence: 0,
        frameCount: 0,
        validBytes: 0,
        hasLegacyFrames: false,
        frames: [],
        hasMore: false,
        tornTail: false,
      };
    }
    throw error;
  }

  const result: ScanResult = {
    lastSequence: 0,
    frameCount: 0,
    validBytes: 0,
    hasLegacyFrames: false,
    frames: [],
    hasMore: false,
    tornTail: false,
  };
  let carry = Buffer.alloc(0);
  let fileOffset = 0;
  let lineOffset = 0;
  let stop = false;

  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (!stop) {
      const read = await handle.read(chunk, 0, chunk.byteLength, fileOffset);
      if (!read.bytesRead) break;
      fileOffset += read.bytesRead;
      carry = Buffer.concat([carry, chunk.subarray(0, read.bytesRead)]);

      let newline = carry.indexOf(0x0a);
      while (newline >= 0) {
        let line = carry.subarray(0, newline);
        const consumedBytes = newline + 1;
        carry = carry.subarray(consumedBytes);
        if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
        if (line.byteLength > MAX_WIRE_FRAME_BYTES) {
          result.gap = {
            reason: "payload-too-large",
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }

        const decoded = decodeWireFrame(line, lineOffset);
        if ("gap" in decoded) {
          result.gap = decoded.gap;
          stop = true;
          break;
        }
        const frame = decoded.frame;
        if (capture.expectedCheckpoint && decoded.version === 1) {
          result.gap = {
            reason: "legacy-frame-unverifiable",
            actualGeneration: frame.generation,
            actualSequence: frame.sequence,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        if (
          result.wireVersion !== undefined &&
          result.wireVersion !== decoded.version
        ) {
          result.gap = {
            reason: "wire-version-mismatch",
            actualGeneration: frame.generation,
            actualSequence: frame.sequence,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        result.wireVersion = decoded.version;
        result.hasLegacyFrames ||= decoded.version === 1;
        if (result.sessionId && result.sessionId !== frame.sessionId) {
          result.gap = {
            reason: "session-mismatch",
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        if (frame.sessionId !== capture.sessionId) {
          result.gap = {
            reason: "session-mismatch",
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        result.sessionId = frame.sessionId;

        const latestGeneration = result.latestGeneration;
        if (
          latestGeneration !== undefined &&
          frame.generation < latestGeneration
        ) {
          result.gap = {
            reason: "generation-regression",
            expectedGeneration: latestGeneration,
            actualGeneration: frame.generation,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        if (
          latestGeneration !== undefined &&
          frame.generation > latestGeneration + 1
        ) {
          result.gap = {
            reason: "generation-gap",
            expectedGeneration: latestGeneration + 1,
            actualGeneration: frame.generation,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        if (latestGeneration !== frame.generation) {
          result.latestGeneration = frame.generation;
          result.lastSequence = 0;
          if (capture.generation === undefined) {
            result.frames = [];
            result.hasMore = false;
          }
        }

        const expectedSequence = result.lastSequence + 1;
        if (frame.sequence !== expectedSequence) {
          result.gap = {
            reason: "sequence-gap",
            expectedSequence,
            actualSequence: frame.sequence,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        if (
          decoded.version === 2 &&
          decoded.previousSha256 !== result.lastHash
        ) {
          result.gap = {
            reason: "chain-link-mismatch",
            actualGeneration: frame.generation,
            actualSequence: frame.sequence,
            expectedHash: result.lastHash,
            actualHash: decoded.previousSha256,
            byteOffset: lineOffset,
          };
          stop = true;
          break;
        }
        result.lastSequence = frame.sequence;
        result.lastHash = frame.sha256;
        result.frameCount += 1;
        result.validBytes = lineOffset + consumedBytes;

        const capturesGeneration =
          capture.generation === undefined
            ? frame.generation === result.latestGeneration
            : frame.generation === capture.generation;
        if (
          capturesGeneration &&
          capture.expectedCheckpoint?.sequence === frame.sequence
        ) {
          result.checkpointHash = frame.sha256;
        }
        if (capturesGeneration && frame.sequence > capture.afterSequence) {
          if (result.frames.length < capture.limit) {
            result.frames.push(frame);
          } else {
            result.hasMore = true;
          }
        }
        lineOffset += consumedBytes;
        newline = carry.indexOf(0x0a);
      }
      if (carry.byteLength > MAX_WIRE_FRAME_BYTES) {
        result.gap = {
          reason: "payload-too-large",
          byteOffset: lineOffset,
        };
        stop = true;
      }
    }
    if (!stop && carry.byteLength) {
      result.tornTail = true;
    }
    return result;
  } finally {
    await handle.close();
  }
}

function decodeWireFrame(
  line: Buffer,
  byteOffset: number,
): DecodedWireFrame | { gap: FramedLogGap } {
  let candidate: unknown;
  try {
    candidate = JSON.parse(line.toString("utf8"));
  } catch {
    return { gap: { reason: "malformed-frame", byteOffset } };
  }
  if (!isWireFrameV1(candidate) && !isWireFrameV2(candidate)) {
    return { gap: { reason: "malformed-frame", byteOffset } };
  }

  const payloadBytes = Buffer.from(candidate.payloadBase64, "base64");
  if (
    payloadBytes.toString("base64") !== candidate.payloadBase64 ||
    !Buffer.from(payloadBytes.toString("utf8"), "utf8").equals(payloadBytes)
  ) {
    return { gap: { reason: "malformed-frame", byteOffset } };
  }
  if (payloadBytes.byteLength > HARD_MAX_FRAME_PAYLOAD_BYTES) {
    return {
      gap: {
        reason: "payload-too-large",
        actualSequence: candidate.sequence,
        byteOffset,
      },
    };
  }
  if (payloadBytes.byteLength !== candidate.byteLength) {
    return {
      gap: {
        reason: "length-mismatch",
        actualSequence: candidate.sequence,
        byteOffset,
      },
    };
  }
  const payload = payloadBytes.toString("utf8");
  const digest =
    candidate.version === 1
      ? sha256(payload)
      : chainedFrameSha256({
          previousSha256: candidate.previousSha256 ?? undefined,
          sessionId: candidate.sessionId,
          generation: candidate.generation,
          sequence: candidate.sequence,
          kind: candidate.kind,
          byteLength: candidate.byteLength,
          payloadBytes,
        });
  if (digest !== candidate.sha256) {
    return {
      gap: {
        reason: "hash-mismatch",
        actualSequence: candidate.sequence,
        byteOffset,
      },
    };
  }
  return {
    version: candidate.version,
    ...(candidate.version === 2 && candidate.previousSha256
      ? { previousSha256: candidate.previousSha256 }
      : {}),
    frame: {
      sessionId: candidate.sessionId,
      generation: candidate.generation,
      sequence: candidate.sequence,
      kind: candidate.kind,
      byteLength: candidate.byteLength,
      sha256: candidate.sha256,
      payload,
    },
  };
}

function hasWireFrameFields(
  value: unknown,
): value is Omit<WireFrameV1, "version"> & {
  version: unknown;
  previousSha256?: unknown;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const frame = value as Partial<WireFrame>;
  return (
    typeof frame.sessionId === "string" &&
    SAFE_SESSION_ID.test(frame.sessionId) &&
    Number.isSafeInteger(frame.generation) &&
    Number(frame.generation) > 0 &&
    Number.isSafeInteger(frame.sequence) &&
    Number(frame.sequence) > 0 &&
    typeof frame.kind === "string" &&
    FRAME_KINDS.includes(frame.kind as FramedLogKind) &&
    Number.isSafeInteger(frame.byteLength) &&
    Number(frame.byteLength) >= 0 &&
    typeof frame.sha256 === "string" &&
    SHA256_HEX.test(frame.sha256) &&
    typeof frame.payloadBase64 === "string"
  );
}

function isWireFrameV1(value: unknown): value is WireFrameV1 {
  return hasWireFrameFields(value) && value.version === 1;
}

function isWireFrameV2(value: unknown): value is WireFrameV2 {
  return (
    hasWireFrameFields(value) &&
    value.version === 2 &&
    (value.previousSha256 === null ||
      (typeof value.previousSha256 === "string" &&
        SHA256_HEX.test(value.previousSha256)))
  );
}

function chainedFrameSha256(input: {
  previousSha256?: string;
  sessionId: string;
  generation: number;
  sequence: number;
  kind: FramedLogKind;
  byteLength: number;
  payloadBytes: Buffer;
}): string {
  const hash = createHash("sha256");
  hash.update(CHAIN_HASH_DOMAIN);
  if (input.previousSha256) {
    hash.update(Buffer.from([1]));
    hash.update(Buffer.from(input.previousSha256, "hex"));
  } else {
    hash.update(Buffer.from([0]));
  }
  updateLengthPrefixedHash(hash, Buffer.from(input.sessionId, "utf8"));
  updateSafeIntegerHash(hash, input.generation);
  updateSafeIntegerHash(hash, input.sequence);
  updateLengthPrefixedHash(hash, Buffer.from(input.kind, "utf8"));
  updateSafeIntegerHash(hash, input.byteLength);
  updateLengthPrefixedHash(hash, input.payloadBytes);
  return hash.digest("hex");
}

function updateSafeIntegerHash(
  hash: ReturnType<typeof createHash>,
  value: number,
): void {
  const encoded = Buffer.allocUnsafe(8);
  encoded.writeBigUInt64BE(BigInt(value));
  hash.update(encoded);
}

function updateLengthPrefixedHash(
  hash: ReturnType<typeof createHash>,
  value: Buffer,
): void {
  updateSafeIntegerHash(hash, value.byteLength);
  hash.update(value);
}

function assertSessionId(value: string): void {
  if (!SAFE_SESSION_ID.test(value)) {
    throw new TypeError("sessionId contains unsupported characters.");
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive safe integer.`);
  }
}

function validatedMaxPayloadBytes(value?: number): number {
  const selected = value ?? DEFAULT_MAX_FRAME_PAYLOAD_BYTES;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > HARD_MAX_FRAME_PAYLOAD_BYTES
  ) {
    throw new RangeError(
      `maxPayloadBytes must be between 1 and ${HARD_MAX_FRAME_PAYLOAD_BYTES}.`,
    );
  }
  return selected;
}

function validatedMaxSessionBytes(value?: number): number {
  const selected = value ?? DEFAULT_MAX_SESSION_BYTES;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > HARD_MAX_SESSION_BYTES
  ) {
    throw new RangeError(
      `maxSessionBytes must be between 1 and ${HARD_MAX_SESSION_BYTES}.`,
    );
  }
  return selected;
}

function validatedMaxSessionFrames(value?: number): number {
  const selected = value ?? DEFAULT_MAX_SESSION_FRAMES;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > HARD_MAX_SESSION_FRAMES
  ) {
    throw new RangeError(
      `maxSessionFrames must be between 1 and ${HARD_MAX_SESSION_FRAMES}.`,
    );
  }
  return selected;
}

function validateExpectedCheckpoint(
  checkpoint: FramedLogCheckpoint | undefined,
): FramedLogCheckpoint | undefined {
  if (!checkpoint) return undefined;
  if (
    !Number.isSafeInteger(checkpoint.sequence) ||
    checkpoint.sequence < 0
  ) {
    throw new RangeError(
      "expectedCheckpoint.sequence must be a non-negative safe integer.",
    );
  }
  if (checkpoint.sequence === 0) {
    if (checkpoint.hash !== undefined) {
      throw new TypeError(
        "An empty expectedCheckpoint must not include a hash.",
      );
    }
    return { sequence: 0 };
  }
  if (
    typeof checkpoint.hash !== "string" ||
    !SHA256_HEX.test(checkpoint.hash)
  ) {
    throw new TypeError(
      "A non-empty expectedCheckpoint requires a SHA-256 hash.",
    );
  }
  return { sequence: checkpoint.sequence, hash: checkpoint.hash };
}

function checkpointGapFor(
  scan: ScanResult,
  expected: FramedLogCheckpoint,
): FramedLogGap | undefined {
  if (expected.sequence === 0) return undefined;
  if (
    expected.sequence > scan.lastSequence ||
    scan.checkpointHash === undefined
  ) {
    return {
      reason: "checkpoint-missing",
      expectedSequence: expected.sequence,
      actualSequence: scan.lastSequence,
      expectedHash: expected.hash,
      byteOffset: scan.validBytes,
    };
  }
  if (scan.checkpointHash !== expected.hash) {
    return {
      reason: "checkpoint-hash-mismatch",
      expectedSequence: expected.sequence,
      actualSequence: expected.sequence,
      expectedHash: expected.hash,
      actualHash: scan.checkpointHash,
      byteOffset: scan.validBytes,
    };
  }
  return undefined;
}

async function syncFile(filePath: string): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isNodeError(error: unknown, code: string): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === code,
  );
}

/**
 * Agent Host-local redaction boundary. Keeping this implementation inside the
 * Host root prevents the standalone Host build from importing Next.js server
 * modules or their environment.
 */
export function redactRuntimeText(
  value: string,
  sensitiveValues: readonly (string | undefined)[] = [],
): string {
  let redacted = value;
  for (const secret of sensitiveValues) {
    if (secret) {
      redacted = redacted.replaceAll(secret, "[redacted]");
    }
  }
  return redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    .replace(
      /(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|secret)\s*[:=]\s*["']?[^\s,"';}]+/gi,
      "$1=[redacted]",
    )
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted-key]")
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/([?&](?:api[_-]?key|key|token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1[redacted]@");
}

function normalizeSensitiveValues(
  values: readonly string[],
  existing: readonly string[] = [],
): string[] {
  if (
    !Array.isArray(values) ||
    values.length > MAX_SENSITIVE_VALUE_COUNT ||
    existing.length > MAX_SENSITIVE_VALUE_COUNT
  ) {
    throw invalidSensitiveValues();
  }

  const unique = new Set<string>();
  let totalBytes = 0;
  for (const collection of [existing, values]) {
    for (const value of collection) {
      if (typeof value !== "string" || value.length < 1) {
        throw invalidSensitiveValues();
      }
      if (unique.has(value)) continue;
      const byteLength = Buffer.byteLength(value, "utf8");
      if (
        byteLength < 1 ||
        byteLength > MAX_SENSITIVE_VALUE_BYTES ||
        unique.size >= MAX_SENSITIVE_VALUE_COUNT ||
        totalBytes + byteLength > MAX_SENSITIVE_VALUE_TOTAL_BYTES
      ) {
        throw invalidSensitiveValues();
      }
      unique.add(value);
      totalBytes += byteLength;
    }
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function invalidSensitiveValues(): AgentHostError {
  return new AgentHostError(
    "runtime_output_redaction_invalid",
    "Runtime output redaction values are invalid or exceed the safety limit.",
    400,
  );
}

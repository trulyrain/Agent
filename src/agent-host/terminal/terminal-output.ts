import { appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "../canonical";
import { AgentHostIntegrityError } from "../errors";
import {
  FramedAppendLog,
  type FramedLogFrame,
  type FramedLogGapReason,
} from "../runtime/framed-log";
import {
  MAX_TERMINAL_ATTACH_BYTES,
  MAX_TERMINAL_ATTACH_FRAMES,
  MAX_TERMINAL_OUTPUT_FRAME_BYTES,
  TERMINAL_SESSION_PROTOCOL_VERSION,
  terminalOutputFrameSchema,
  type TerminalOutputCursor,
  type TerminalOutputFrame,
} from "./terminal-protocol";

const terminalWirePayloadSchema = z
  .object({
    version: z.literal(1),
    occurredAt: z.string().datetime({ offset: true }),
    dataBase64: z.string().min(4),
    byteCount: z.number().int().min(1).max(MAX_TERMINAL_OUTPUT_FRAME_BYTES),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .superRefine((payload, context) => {
    if (decodedBase64ByteLength(payload.dataBase64) !== payload.byteCount) {
      context.addIssue({
        code: "custom",
        path: ["byteCount"],
        message: "The terminal payload byte count is invalid.",
      });
    }
  });

export type TerminalOutputReplay =
  | {
      mode: "delta";
      terminalSessionId: string;
      generation: number;
      frames: TerminalOutputFrame[];
      nextCursor: TerminalOutputCursor;
      hasMore: boolean;
    }
  | {
      mode: "snapshot-required";
      terminalSessionId: string;
      generation: number;
      reason: "stale-cursor" | "generation-changed" | "log-replaced";
      currentCursor: TerminalOutputCursor;
    };

export interface TerminalFramedOutputOptions {
  filePath: string;
  terminalSessionId: string;
  generation: number;
  sensitiveValues?: readonly string[];
  now?: () => Date;
}

export class TerminalFramedOutput {
  private readonly sanitizer: TerminalStreamingSanitizer;
  private readonly now: () => Date;
  private closed = false;
  private lastCheckpoint: { sequence: number; hash?: string };

  private constructor(
    private readonly log: FramedAppendLog,
    sensitiveValues: readonly string[],
    now: () => Date,
  ) {
    this.sanitizer = new TerminalStreamingSanitizer(sensitiveValues);
    this.now = now;
    this.lastCheckpoint = { sequence: log.cursor().sequence };
  }

  static async open(
    options: TerminalFramedOutputOptions,
  ): Promise<TerminalFramedOutput> {
    const sensitiveValues = normalizeSensitiveValues(
      options.sensitiveValues ?? [],
    );
    const encodedSensitiveValues = sensitiveValues.flatMap((value) => [
      value,
      Buffer.from(value, "utf8").toString("base64"),
    ]);
    const log = await FramedAppendLog.open({
      filePath: options.filePath,
      sessionId: options.terminalSessionId,
      generation: options.generation,
      maxPayloadBytes: 128 * 1024,
      sensitiveValues: encodedSensitiveValues,
    });
    return new TerminalFramedOutput(
      log,
      sensitiveValues,
      options.now ?? (() => new Date()),
    );
  }

  cursor(): TerminalOutputCursor {
    const cursor = this.log.cursor();
    return {
      generation: cursor.generation,
      sequence: cursor.sequence,
    };
  }

  addSensitiveValue(value: string): void {
    this.assertOpen();
    this.sanitizer.addSensitiveValue(value);
  }

  async checkpoint(): Promise<{
    sequence: number;
    hash?: string;
  }> {
    if (!this.closed) {
      this.lastCheckpoint = await this.log.checkpoint();
    }
    return { ...this.lastCheckpoint };
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.log.dispose();
  }

  async write(chunk: Uint8Array | string): Promise<TerminalOutputFrame[]> {
    this.assertOpen();
    try {
      const safeText = this.sanitizer.push(chunk);
      return await this.appendSafeText(safeText);
    } catch (error) {
      this.closed = true;
      this.log.dispose();
      throw error;
    }
  }

  async close(): Promise<TerminalOutputFrame[]> {
    this.assertOpen();
    this.closed = true;
    try {
      const safeText = this.sanitizer.finish();
      return await this.appendSafeText(safeText);
    } finally {
      this.log.dispose();
    }
  }

  async read(input: {
    afterCursor?: TerminalOutputCursor;
    maxFrames?: number;
    maxBytes?: number;
  }): Promise<TerminalOutputReplay> {
    const maxFrames = boundedInteger(
      input.maxFrames ?? 100,
      1,
      MAX_TERMINAL_ATTACH_FRAMES,
      "maxFrames",
    );
    const maxBytes = boundedInteger(
      input.maxBytes ?? 256 * 1024,
      1024,
      MAX_TERMINAL_ATTACH_BYTES,
      "maxBytes",
    );
    const afterCursor = input.afterCursor;
    const page = await this.log.read({
      afterSequence:
        afterCursor?.generation === this.log.generation
          ? afterCursor.sequence
          : 0,
      limit: maxFrames,
    });
    if (
      afterCursor &&
      afterCursor.generation !== this.log.generation
    ) {
      return {
        mode: "snapshot-required",
        terminalSessionId: this.log.sessionId,
        generation: this.log.generation,
        reason: "generation-changed",
        currentCursor: {
          generation: this.log.generation,
          sequence: page.cursor.sequence,
        },
      };
    }
    if (page.gap) {
      return {
        mode: "snapshot-required",
        terminalSessionId: this.log.sessionId,
        generation: this.log.generation,
        reason: mapGapReason(page.gap.reason),
        currentCursor: {
          generation: this.log.generation,
          sequence: page.cursor.sequence,
        },
      };
    }

    const frames: TerminalOutputFrame[] = [];
    let byteCount = 0;
    for (const frame of page.frames) {
      const mapped = mapFrame(frame);
      if (
        frames.length > 0 &&
        byteCount + mapped.byteCount > maxBytes
      ) {
        break;
      }
      frames.push(mapped);
      byteCount += mapped.byteCount;
    }
    const sequence =
      frames.at(-1)?.sequence ?? afterCursor?.sequence ?? 0;
    return {
      mode: "delta",
      terminalSessionId: this.log.sessionId,
      generation: this.log.generation,
      frames,
      nextCursor: { generation: this.log.generation, sequence },
      hasMore: page.hasMore || frames.length < page.frames.length,
    };
  }

  private async appendSafeText(
    safeText: string,
  ): Promise<TerminalOutputFrame[]> {
    if (safeText.length === 0) return [];
    const results: TerminalOutputFrame[] = [];
    for (const part of splitByUtf8Bytes(
      safeText,
      MAX_TERMINAL_OUTPUT_FRAME_BYTES,
    )) {
      const bytes = Buffer.from(part, "utf8");
      const occurredAt = this.now().toISOString();
      const payload = {
        version: 1 as const,
        occurredAt,
        dataBase64: bytes.toString("base64"),
        byteCount: bytes.byteLength,
        contentSha256: createHash("sha256").update(bytes).digest("hex"),
      };
      const frame = await this.log.append(
        "stdout",
        canonicalJson(payload),
      );
      this.lastCheckpoint = {
        sequence: frame.sequence,
        hash: frame.sha256,
      };
      results.push(mapFrame(frame));
    }
    return results;
  }

  private assertOpen() {
    if (this.closed) {
      throw new AgentHostIntegrityError(
        "The terminal output producer is already closed.",
      );
    }
  }
}

class TerminalStreamingSanitizer {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly sensitiveValues: string[] = [];
  private maximumSensitiveLength = 0;
  private tail = "";
  private finished = false;

  constructor(sensitiveValues: readonly string[]) {
    for (const value of sensitiveValues) this.addSensitiveValue(value);
  }

  addSensitiveValue(value: string): void {
    if (this.finished) {
      throw new AgentHostIntegrityError(
        "The terminal output sanitizer is already closed.",
      );
    }
    for (const candidate of normalizeSensitiveValues([
      value,
      Buffer.from(value, "utf8").toString("base64"),
    ])) {
      if (!this.sensitiveValues.includes(candidate)) {
        this.sensitiveValues.push(candidate);
        this.maximumSensitiveLength = Math.max(
          this.maximumSensitiveLength,
          candidate.length,
        );
      }
    }
  }

  push(chunk: Uint8Array | string): string {
    if (this.finished) {
      throw new AgentHostIntegrityError(
        "The terminal output sanitizer is already closed.",
      );
    }
    let text: string;
    try {
      text =
        typeof chunk === "string"
          ? validatedUnicodeString(chunk)
          : this.decoder.decode(chunk, { stream: true });
    } catch {
      throw new AgentHostIntegrityError(
        "The terminal emitted invalid UTF-8 output.",
      );
    }
    return this.consume(text, false);
  }

  finish(): string {
    if (this.finished) {
      throw new AgentHostIntegrityError(
        "The terminal output sanitizer is already closed.",
      );
    }
    this.finished = true;
    let finalText: string;
    try {
      finalText = this.decoder.decode();
    } catch {
      throw new AgentHostIntegrityError(
        "The terminal ended with invalid UTF-8 output.",
      );
    }
    return this.consume(finalText, true);
  }

  private consume(text: string, final: boolean): string {
    const combined = this.tail + text;
    let safeLength = final
      ? combined.length
      : Math.max(0, combined.length - this.maximumSensitiveLength + 1);
    if (!final && safeLength > 0) {
      for (const sensitive of this.sensitiveValues) {
        let offset = 0;
        for (;;) {
          const index = combined.indexOf(sensitive, offset);
          if (index < 0) break;
          if (
            index < safeLength &&
            index + sensitive.length > safeLength
          ) {
            safeLength = index;
          }
          offset = index + 1;
        }
      }
    }
    const prefix = combined.slice(0, safeLength);
    this.tail = combined.slice(safeLength);
    return redact(prefix, this.sensitiveValues);
  }
}

function mapFrame(frame: FramedLogFrame): TerminalOutputFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.payload);
  } catch {
    throw new AgentHostIntegrityError(
      "The terminal output envelope is malformed.",
    );
  }
  const payload = terminalWirePayloadSchema.safeParse(parsed);
  if (!payload.success) {
    throw new AgentHostIntegrityError(
      "The terminal output envelope failed validation.",
    );
  }
  return terminalOutputFrameSchema.parse({
    protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
    terminalSessionId: frame.sessionId,
    generation: frame.generation,
    sequence: frame.sequence,
    channel: "terminal",
    dataBase64: payload.data.dataBase64,
    byteCount: payload.data.byteCount,
    contentSha256: payload.data.contentSha256,
    sanitized: true,
    occurredAt: payload.data.occurredAt,
  });
}

function mapGapReason(
  reason: FramedLogGapReason,
): "stale-cursor" | "generation-changed" | "log-replaced" {
  if (
    reason === "generation-gap" ||
    reason === "generation-mismatch" ||
    reason === "generation-regression"
  ) {
    return "generation-changed";
  }
  if (reason === "cursor-ahead" || reason === "sequence-gap") {
    return "stale-cursor";
  }
  return "log-replaced";
}

function normalizeSensitiveValues(values: readonly string[]) {
  return [
    ...new Set(
      values.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      ),
    ),
  ].sort((left, right) => right.length - left.length);
}

function redact(value: string, sensitiveValues: readonly string[]) {
  let result = value;
  for (const sensitive of sensitiveValues) {
    result = result.split(sensitive).join("[redacted]");
  }
  return result;
}

function validatedUnicodeString(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError("Unpaired high surrogate.");
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new TypeError("Unpaired low surrogate.");
    }
  }
  return value;
}

function splitByUtf8Bytes(value: string, limit: number) {
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (currentBytes + characterBytes > limit && current.length > 0) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += character;
    currentBytes += characterBytes;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function boundedInteger(
  value: number,
  minimum: number,
  maximum: number,
  name: string,
) {
  if (
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(`${name} is outside the supported range.`);
  }
  return value;
}

function decodedBase64ByteLength(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export async function appendTornTailForTest(
  filePath: string,
  value = "{\"version\":2",
) {
  await appendFile(filePath, value, "utf8");
}

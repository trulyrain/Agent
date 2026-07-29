import { createHash } from "node:crypto";

import { AgentHostError } from "../errors";

export const DEFAULT_RUNTIME_INPUT_TTL_MS = 30_000;
export const MAX_RUNTIME_INPUT_TTL_MS = 5 * 60_000;
export const DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES = 1024 * 1024;
export const DEFAULT_RUNTIME_INPUT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RUNTIME_INPUT_MAX_ENTRIES = 64;

const HARD_MAX_PROMPT_BYTES = 50 * 1024 * 1024;
const HARD_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const HARD_MAX_ENTRIES = 1_024;
const RUNTIME_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256_LOWERCASE_HEX = /^[a-f0-9]{64}$/;

export interface RuntimeInputBinding {
  sessionId: string;
  promptHash: string;
  promptByteCount: number;
}

export interface RuntimeInputStageRequest extends RuntimeInputBinding {
  ticket: string;
  promptBytes: Uint8Array;
}

export interface RuntimeInputTicket {
  ticket: string;
  expiresAtMs: number;
}

export interface RuntimeInputBrokerOptions {
  ttlMs?: number;
  maxPromptBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  clock?: () => number;
  /**
   * Test-only cleanup observer. It is called after the Buffer has been filled
   * with zeroes and therefore never receives prompt content.
   */
  onZeroizedForTest?: (event: {
    ticket: string;
    byteCount: number;
    buffer: Buffer;
  }) => void;
}

export class RuntimeInputBrokerError extends AgentHostError {
  constructor(code: string, message: string, status: number) {
    super(code, message, status);
    this.name = "RuntimeInputBrokerError";
  }
}

interface RuntimeInputEntry extends RuntimeInputBinding {
  ticket: string;
  prompt: Buffer;
  expiresAtMs: number;
}

type RetiredReason = "consumed" | "discarded" | "expired";

interface RetiredTicket {
  reason: RetiredReason;
  expiresAtMs: number;
}

/**
 * Short-lived, in-memory handoff for a runtime prompt.
 *
 * The caller retains ownership of the staged Uint8Array. The broker copies it
 * into a bounded Buffer and never mutates or zeroizes the caller's byte view.
 * The internal copy is never serialized or logged. Consumers must finish
 * writing it to stdin inside the consume callback: the copy is zeroized as soon
 * as that callback settles.
 */
export class RuntimeInputBroker {
  readonly ttlMs: number;
  readonly maxPromptBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEntries: number;

  private readonly entries = new Map<string, RuntimeInputEntry>();
  private readonly retiredTickets = new Map<string, RetiredTicket>();
  private readonly clock: () => number;
  private readonly onZeroizedForTest?: RuntimeInputBrokerOptions["onZeroizedForTest"];
  private storedBytes = 0;

  constructor(options: RuntimeInputBrokerOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_RUNTIME_INPUT_TTL_MS;
    this.maxPromptBytes =
      options.maxPromptBytes ?? DEFAULT_RUNTIME_INPUT_MAX_PROMPT_BYTES;
    this.maxTotalBytes =
      options.maxTotalBytes ?? DEFAULT_RUNTIME_INPUT_MAX_TOTAL_BYTES;
    this.maxEntries =
      options.maxEntries ?? DEFAULT_RUNTIME_INPUT_MAX_ENTRIES;
    this.clock = options.clock ?? Date.now;
    this.onZeroizedForTest = options.onZeroizedForTest;

    assertPositiveInteger(
      this.ttlMs,
      MAX_RUNTIME_INPUT_TTL_MS,
      "prompt_broker_configuration_invalid",
    );
    assertPositiveInteger(
      this.maxPromptBytes,
      HARD_MAX_PROMPT_BYTES,
      "prompt_broker_configuration_invalid",
    );
    assertPositiveInteger(
      this.maxTotalBytes,
      HARD_MAX_TOTAL_BYTES,
      "prompt_broker_configuration_invalid",
    );
    assertPositiveInteger(
      this.maxEntries,
      HARD_MAX_ENTRIES,
      "prompt_broker_configuration_invalid",
    );
    if (this.maxPromptBytes > this.maxTotalBytes) {
      throw new RuntimeInputBrokerError(
        "prompt_broker_configuration_invalid",
        "The runtime input broker limits are invalid.",
        500,
      );
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get totalBytes(): number {
    return this.storedBytes;
  }

  stage(request: RuntimeInputStageRequest): RuntimeInputTicket {
    const now = this.now();
    this.purgeExpired(now);
    assertIdentifier(request.ticket, "prompt_ticket_invalid");
    assertBinding(request);
    assertPromptBytes(request.promptBytes);

    if (
      this.entries.has(request.ticket) ||
      this.retiredTickets.has(request.ticket)
    ) {
      throw new RuntimeInputBrokerError(
        "prompt_ticket_duplicate",
        "The runtime input ticket has already been used.",
        409,
      );
    }

    if (this.entries.size >= this.maxEntries) {
      throw new RuntimeInputBrokerError(
        "prompt_broker_capacity_exceeded",
        "The runtime input broker has reached its capacity.",
        503,
      );
    }

    let prompt: Buffer;
    try {
      prompt = Buffer.from(request.promptBytes);
    } catch {
      throw new RuntimeInputBrokerError(
        "prompt_input_invalid",
        "The runtime prompt input is invalid.",
        400,
      );
    }

    let retained = false;
    try {
      const byteCount = prompt.byteLength;
      if (byteCount > this.maxPromptBytes) {
        throw new RuntimeInputBrokerError(
          "prompt_too_large",
          "The runtime prompt exceeds the allowed size.",
          413,
        );
      }
      if (byteCount !== request.promptByteCount) {
        throw new RuntimeInputBrokerError(
          "prompt_binding_mismatch",
          "The runtime prompt does not match its declared binding.",
          409,
        );
      }
      if (hashPromptBytes(prompt) !== request.promptHash) {
        throw new RuntimeInputBrokerError(
          "prompt_binding_mismatch",
          "The runtime prompt does not match its declared binding.",
          409,
        );
      }
      if (this.storedBytes + byteCount > this.maxTotalBytes) {
        throw new RuntimeInputBrokerError(
          "prompt_broker_capacity_exceeded",
          "The runtime input broker has reached its capacity.",
          503,
        );
      }

      const expiresAtMs = Math.min(
        Number.MAX_SAFE_INTEGER,
        now + this.ttlMs,
      );
      const entry: RuntimeInputEntry = {
        ticket: request.ticket,
        sessionId: request.sessionId,
        promptHash: request.promptHash,
        promptByteCount: byteCount,
        prompt,
        expiresAtMs,
      };

      this.entries.set(request.ticket, entry);
      this.storedBytes += byteCount;
      retained = true;

      return {
        ticket: request.ticket,
        expiresAtMs,
      };
    } finally {
      if (!retained) this.zeroize(request.ticket, prompt);
    }
  }

  async consume<T>(
    ticket: string,
    binding: RuntimeInputBinding,
    consumer: (prompt: Buffer) => T | Promise<T>,
  ): Promise<T> {
    const now = this.now();
    this.purgeExpired(now);
    assertIdentifier(ticket, "prompt_ticket_invalid");
    assertBinding(binding);

    const entry = this.entries.get(ticket);
    if (!entry) {
      throw this.unavailableTicketError(ticket);
    }

    if (!sameBinding(entry, binding)) {
      this.release(entry, "discarded", now);
      throw new RuntimeInputBrokerError(
        "prompt_binding_mismatch",
        "The runtime prompt does not match the requested session binding.",
        409,
      );
    }

    this.entries.delete(ticket);
    this.storedBytes -= entry.promptByteCount;
    this.retire(ticket, "consumed", now);
    try {
      return await consumer(entry.prompt);
    } finally {
      this.zeroize(ticket, entry.prompt);
    }
  }

  discard(ticket: string): boolean {
    const now = this.now();
    this.purgeExpired(now);
    assertIdentifier(ticket, "prompt_ticket_invalid");
    const entry = this.entries.get(ticket);
    if (!entry) return false;
    this.release(entry, "discarded", now);
    return true;
  }

  sweepExpired(): number {
    return this.purgeExpired(this.now());
  }

  clear(): { clearedEntries: number; clearedBytes: number } {
    const clearedEntries = this.entries.size;
    const clearedBytes = this.storedBytes;
    for (const entry of this.entries.values()) {
      this.zeroize(entry.ticket, entry.prompt);
    }
    this.entries.clear();
    this.retiredTickets.clear();
    this.storedBytes = 0;
    return { clearedEntries, clearedBytes };
  }

  private now(): number {
    const value = this.clock();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RuntimeInputBrokerError(
        "prompt_broker_clock_invalid",
        "The runtime input broker clock is invalid.",
        500,
      );
    }
    return value;
  }

  private purgeExpired(now: number): number {
    for (const [ticket, retired] of this.retiredTickets) {
      if (now >= retired.expiresAtMs) {
        this.retiredTickets.delete(ticket);
      }
    }

    let expired = 0;
    for (const entry of this.entries.values()) {
      if (now >= entry.expiresAtMs) {
        this.release(entry, "expired", now);
        expired += 1;
      }
    }
    return expired;
  }

  private release(
    entry: RuntimeInputEntry,
    reason: RetiredReason,
    now: number,
  ): void {
    if (!this.entries.delete(entry.ticket)) return;
    this.storedBytes -= entry.promptByteCount;
    this.zeroize(entry.ticket, entry.prompt);
    this.retire(entry.ticket, reason, now);
  }

  private retire(ticket: string, reason: RetiredReason, now: number): void {
    this.retiredTickets.set(ticket, {
      reason,
      expiresAtMs: Math.min(
        Number.MAX_SAFE_INTEGER,
        now + this.ttlMs,
      ),
    });

    const maximumTombstones = this.maxEntries * 4;
    while (this.retiredTickets.size > maximumTombstones) {
      const oldest = this.retiredTickets.keys().next().value as
        | string
        | undefined;
      if (!oldest) break;
      this.retiredTickets.delete(oldest);
    }
  }

  private unavailableTicketError(ticket: string): RuntimeInputBrokerError {
    const retired = this.retiredTickets.get(ticket);
    if (retired?.reason === "expired") {
      return new RuntimeInputBrokerError(
        "prompt_expired",
        "The runtime prompt has expired.",
        410,
      );
    }
    if (retired) {
      return new RuntimeInputBrokerError(
        "prompt_unavailable",
        "The runtime prompt is no longer available.",
        410,
      );
    }
    return new RuntimeInputBrokerError(
      "prompt_not_found",
      "The runtime prompt was not found.",
      404,
    );
  }

  private zeroize(ticket: string, prompt: Buffer): void {
    prompt.fill(0);
    if (!this.onZeroizedForTest) return;
    try {
      this.onZeroizedForTest({
        ticket,
        byteCount: prompt.byteLength,
        buffer: prompt,
      });
    } catch {
      // A test observer must never change cleanup behavior.
    }
  }
}

function assertIdentifier(value: string, code: string): void {
  if (typeof value !== "string" || !RUNTIME_IDENTIFIER.test(value)) {
    throw new RuntimeInputBrokerError(
      code,
      "The runtime input identifier is invalid.",
      400,
    );
  }
}

function assertBinding(binding: RuntimeInputBinding): void {
  assertIdentifier(binding.sessionId, "prompt_binding_invalid");
  if (!SHA256_LOWERCASE_HEX.test(binding.promptHash)) {
    throw new RuntimeInputBrokerError(
      "prompt_binding_invalid",
      "The runtime prompt binding is invalid.",
      400,
    );
  }
  if (
    !Number.isSafeInteger(binding.promptByteCount) ||
    binding.promptByteCount < 0 ||
    binding.promptByteCount > HARD_MAX_PROMPT_BYTES
  ) {
    throw new RuntimeInputBrokerError(
      "prompt_binding_invalid",
      "The runtime prompt binding is invalid.",
      400,
    );
  }
}

function assertPromptBytes(value: unknown): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new RuntimeInputBrokerError(
      "prompt_input_invalid",
      "The runtime prompt input is invalid.",
      400,
    );
  }
}

function hashPromptBytes(prompt: Uint8Array): string {
  return createHash("sha256").update(prompt).digest("hex");
}

function sameBinding(
  entry: RuntimeInputEntry,
  binding: RuntimeInputBinding,
): boolean {
  return (
    entry.sessionId === binding.sessionId &&
    entry.promptHash === binding.promptHash &&
    entry.promptByteCount === binding.promptByteCount
  );
}

function assertPositiveInteger(
  value: number,
  maximum: number,
  code: string,
): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new RuntimeInputBrokerError(
      code,
      "The runtime input broker configuration is invalid.",
      500,
    );
  }
}

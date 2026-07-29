import { TextDecoder } from "node:util";

import { redactRuntimeText } from "./framed-log";

export const DEFAULT_MAX_CODEX_JSONL_LINE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_CODEX_MESSAGE_BYTES = 256 * 1024;
const HARD_MAX_CODEX_JSONL_BYTES = 4 * 1024 * 1024;
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,200}$/;
const SAFE_ERROR_CODE = /^[A-Za-z0-9._-]{1,80}$/;

export interface CodexUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
}

export type CodexJsonlEvent =
  | {
      kind: "message";
      text: string;
      itemId?: string;
    }
  | {
      kind: "usage";
      usage: CodexUsage;
    }
  | {
      kind: "web-search";
      state: "started" | "completed";
      itemId?: string;
      sources: Array<{ url: string; domain: string }>;
    }
  | {
      kind: "terminal";
      state: "started" | "completed" | "failed";
      threadId?: string;
      error?: {
        code: string;
        detail: string;
      };
    };

export type CodexJsonlErrorCode =
  | "invalid_event"
  | "line_too_large"
  | "malformed_jsonl"
  | "message_too_large";

export interface CodexJsonlError {
  code: CodexJsonlErrorCode;
  lineNumber: number;
  detail: string;
}

export interface CodexJsonlParseBatch {
  events: CodexJsonlEvent[];
  errors: CodexJsonlError[];
}

export interface CodexJsonlParserOptions {
  /**
   * Prompt and secret values remain ephemeral and are removed from every
   * structured string before it leaves the parser.
   */
  sensitiveValues?: readonly string[];
  maxLineBytes?: number;
  maxMessageBytes?: number;
}

/**
 * Incrementally projects Codex JSONL into a small allowlisted event contract.
 * It never returns the raw JSON record, prompt fields, tool arguments, command
 * output, or malformed input.
 */
export class CodexJsonlParser {
  private decoder: TextDecoder | undefined = new TextDecoder("utf-8", {
    fatal: true,
  });
  private readonly sensitiveValues: string[];
  private readonly maxLineBytes: number;
  private readonly maxMessageBytes: number;
  private buffer = "";
  private lineNumber = 0;
  private threadId?: string;
  private pendingWebSearchCitationItemId?: string;
  private discardingOversizedLine = false;
  private finished = false;

  constructor(options: CodexJsonlParserOptions = {}) {
    this.sensitiveValues = [
      ...new Set(options.sensitiveValues ?? []),
    ].sort((left, right) => right.length - left.length);
    this.maxLineBytes = boundedBytes(
      options.maxLineBytes,
      DEFAULT_MAX_CODEX_JSONL_LINE_BYTES,
      "maxLineBytes",
    );
    this.maxMessageBytes = boundedBytes(
      options.maxMessageBytes,
      DEFAULT_MAX_CODEX_MESSAGE_BYTES,
      "maxMessageBytes",
    );
  }

  push(chunk: Uint8Array | string): CodexJsonlParseBatch {
    if (this.finished) {
      throw new Error("The Codex JSONL parser is already finished.");
    }
    try {
      const text =
        typeof chunk === "string"
          ? chunk
          : this.decoder!.decode(chunk, { stream: true });
      if (
        typeof chunk === "string" &&
        Buffer.from(text, "utf8").toString("utf8") !== text
      ) {
        throw new TypeError("Codex emitted invalid UTF-8 output.");
      }
      return this.consume(text, false);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  finish(): CodexJsonlParseBatch {
    if (this.finished) {
      throw new Error("The Codex JSONL parser is already finished.");
    }
    this.finished = true;
    try {
      return this.consume(this.decoder!.decode(), true);
    } finally {
      this.clearSensitiveState();
    }
  }

  dispose(): void {
    if (this.finished && !this.decoder) return;
    this.finished = true;
    this.clearSensitiveState();
  }

  private clearSensitiveState(): void {
    this.buffer = "";
    this.threadId = undefined;
    this.pendingWebSearchCitationItemId = undefined;
    this.discardingOversizedLine = false;
    this.sensitiveValues.fill("");
    this.sensitiveValues.length = 0;
    this.decoder = undefined;
  }

  private consume(text: string, final: boolean): CodexJsonlParseBatch {
    const batch: CodexJsonlParseBatch = { events: [], errors: [] };
    if (this.discardingOversizedLine) {
      const discardedNewline = text.indexOf("\n");
      if (discardedNewline < 0) {
        this.buffer = "";
        if (final) this.discardingOversizedLine = false;
        return batch;
      }
      this.lineNumber += 1;
      this.discardingOversizedLine = false;
      this.buffer = text.slice(discardedNewline + 1);
    } else {
      this.buffer += text;
    }

    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.lineNumber += 1;
      if (this.discardingOversizedLine) {
        this.discardingOversizedLine = false;
      } else {
        if (line.endsWith("\r")) line = line.slice(0, -1);
        this.parseLine(line, this.lineNumber, batch);
      }
      newline = this.buffer.indexOf("\n");
    }

    if (
      !this.discardingOversizedLine &&
      Buffer.byteLength(this.buffer, "utf8") > this.maxLineBytes
    ) {
      batch.errors.push({
        code: "line_too_large",
        lineNumber: this.lineNumber + 1,
        detail: "Codex emitted a JSONL record larger than the configured limit.",
      });
      this.buffer = "";
      this.discardingOversizedLine = true;
    }

    if (final) {
      if (this.discardingOversizedLine) {
        this.discardingOversizedLine = false;
        this.buffer = "";
      } else if (this.buffer.length) {
        this.lineNumber += 1;
        const line = this.buffer.endsWith("\r")
          ? this.buffer.slice(0, -1)
          : this.buffer;
        this.buffer = "";
        this.parseLine(line, this.lineNumber, batch);
      }
    }
    return batch;
  }

  private parseLine(
    line: string,
    lineNumber: number,
    batch: CodexJsonlParseBatch,
  ): void {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
      batch.errors.push({
        code: "line_too_large",
        lineNumber,
        detail: "Codex emitted a JSONL record larger than the configured limit.",
      });
      return;
    }

    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      batch.errors.push({
        code: "malformed_jsonl",
        lineNumber,
        detail: "Codex emitted a malformed JSONL record.",
      });
      return;
    }
    if (!isRecord(event) || typeof event.type !== "string") {
      batch.errors.push({
        code: "invalid_event",
        lineNumber,
        detail: "Codex emitted a JSONL value without a supported event type.",
      });
      return;
    }

    if (event.type === "thread.started") {
      const threadId = this.safeIdentifier(event.thread_id);
      if (threadId) this.threadId = threadId;
      batch.events.push({
        kind: "terminal",
        state: "started",
        ...(this.threadId ? { threadId: this.threadId } : {}),
      });
      return;
    }

    if (event.type === "item.started" || event.type === "item.completed") {
      const item = isRecord(event.item) ? event.item : undefined;
      if (item?.type === "web_search") {
        const itemId = this.safeIdentifier(item.id);
        const sources = this.safeWebSources(item);
        if (event.type === "item.completed") {
          this.pendingWebSearchCitationItemId = sources.length
            ? undefined
            : itemId;
        }
        batch.events.push({
          kind: "web-search",
          state: event.type === "item.started" ? "started" : "completed",
          ...(itemId ? { itemId } : {}),
          sources,
        });
        return;
      }
      if (event.type !== "item.completed") return;
      if (item?.type !== "agent_message" || typeof item.text !== "string") {
        return;
      }
      const text = this.safeText(item.text);
      if (Buffer.byteLength(text, "utf8") > this.maxMessageBytes) {
        batch.errors.push({
          code: "message_too_large",
          lineNumber,
          detail: "Codex emitted an agent message larger than the configured limit.",
        });
        return;
      }
      const itemId = this.safeIdentifier(item.id);
      const citedSources = this.pendingWebSearchCitationItemId
        ? this.safeWebSourcesFromText(text)
        : [];
      if (citedSources.length) {
        batch.events.push({
          kind: "web-search",
          state: "completed",
          itemId: this.pendingWebSearchCitationItemId,
          sources: citedSources,
        });
        this.pendingWebSearchCitationItemId = undefined;
      }
      batch.events.push({
        kind: "message",
        text,
        ...(itemId ? { itemId } : {}),
      });
      return;
    }

    if (event.type === "turn.completed") {
      this.pendingWebSearchCitationItemId = undefined;
      if (isRecord(event.usage)) {
        const usage = parseUsage(event.usage);
        if (usage) {
          batch.events.push({ kind: "usage", usage });
        } else {
          batch.errors.push({
            code: "invalid_event",
            lineNumber,
            detail: "Codex emitted invalid usage counters.",
          });
        }
      }
      batch.events.push({
        kind: "terminal",
        state: "completed",
        ...(this.threadId ? { threadId: this.threadId } : {}),
      });
      return;
    }

    if (event.type === "turn.failed" || event.type === "error") {
      const error = isRecord(event.error)
        ? event.error
        : typeof event.error === "string"
          ? { message: event.error }
          : event;
      const detail =
        typeof error.message === "string"
          ? this.safeText(error.message).slice(0, 500)
          : "Codex reported a failed turn.";
      const safeCode =
        typeof error.code === "string" ? this.safeText(error.code) : undefined;
      const code =
        safeCode && SAFE_ERROR_CODE.test(safeCode)
          ? safeCode
          : "codex_turn_failed";
      batch.events.push({
        kind: "terminal",
        state: "failed",
        ...(this.threadId ? { threadId: this.threadId } : {}),
        error: { code, detail },
      });
    }
  }

  private safeText(value: string): string {
    return redactRuntimeText(value, this.sensitiveValues);
  }

  private safeIdentifier(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const safe = this.safeText(value);
    return SAFE_IDENTIFIER.test(safe) ? safe : undefined;
  }

  private safeWebSources(item: Record<string, unknown>): Array<{ url: string; domain: string }> {
    const candidates: unknown[] = [item.url];
    for (const key of ["sources", "results"] as const) {
      if (Array.isArray(item[key])) candidates.push(...item[key]);
    }
    if (isRecord(item.action)) {
      candidates.push(item.action.url);
      if (Array.isArray(item.action.sources)) candidates.push(...item.action.sources);
    }
    const sources = new Map<string, { url: string; domain: string }>();
    for (const candidate of candidates) {
      const raw = typeof candidate === "string"
        ? candidate
        : isRecord(candidate) && typeof candidate.url === "string"
          ? candidate.url
          : undefined;
      if (!raw) continue;
      const safe = this.safeWebSource(raw);
      if (safe) sources.set(safe.url, safe);
      if (sources.size >= 20) break;
    }
    return [...sources.values()];
  }

  private safeWebSourcesFromText(text: string): Array<{ url: string; domain: string }> {
    const sources = new Map<string, { url: string; domain: string }>();
    for (const match of text.matchAll(/https:\/\/[^\s<>"'`\])}]+/giu)) {
      const candidate = match[0].replace(/[.,;:!?]+$/u, "");
      const safe = this.safeWebSource(candidate);
      if (safe) sources.set(safe.url, safe);
      if (sources.size >= 20) break;
    }
    return [...sources.values()];
  }

  private safeWebSource(value: string): { url: string; domain: string } | undefined {
    const redacted = this.safeText(value);
    let decoded: string;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return undefined;
    }
    if (
      redacted.includes("[redacted]") ||
      this.safeText(decoded).includes("[redacted]") ||
      redacted.length > 2_048
    ) return undefined;
    try {
      const parsed = new URL(redacted);
      const domain = parsed.hostname.toLocaleLowerCase();
      if (
        parsed.protocol !== "https:" ||
        parsed.username ||
        parsed.password ||
        !domain ||
        domain === "localhost" ||
        domain.endsWith(".local") ||
        domain.endsWith(".internal") ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain) ||
        domain.includes(":")
      ) {
        return undefined;
      }
      parsed.search = "";
      parsed.hash = "";
      const url = parsed.toString();
      return url.length <= 2_048 ? { url, domain } : undefined;
    } catch {
      return undefined;
    }
  }
}

function parseUsage(value: Record<string, unknown>): CodexUsage | undefined {
  const inputTokens = tokenCount(value.input_tokens);
  const outputTokens = tokenCount(value.output_tokens);
  const explicitTotal = tokenCount(value.total_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const totalTokens = explicitTotal ?? inputTokens + outputTokens;
  if (totalTokens < inputTokens + outputTokens) return undefined;
  const cachedInputTokens =
    tokenCount(value.cached_input_tokens) ??
    (isRecord(value.input_tokens_details)
      ? tokenCount(value.input_tokens_details.cached_tokens)
      : undefined);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
  };
}

function tokenCount(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : undefined;
}

function boundedBytes(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  const selected = value ?? fallback;
  if (
    !Number.isSafeInteger(selected) ||
    selected < 1 ||
    selected > HARD_MAX_CODEX_JSONL_BYTES
  ) {
    throw new RangeError(
      `${label} must be between 1 and ${HARD_MAX_CODEX_JSONL_BYTES}.`,
    );
  }
  return selected;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

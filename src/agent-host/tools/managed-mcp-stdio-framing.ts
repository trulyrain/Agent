export const MAX_MCP_STDIO_BODY_BYTES = 2 * 1024 * 1024;

export class ManagedMcpStdioProtocolError extends Error {
  constructor(readonly code: "line_oversized" | "json_invalid" | "stream_truncated") {
    super("The managed MCP stdio stream failed bounded newline framing validation.");
    this.name = "ManagedMcpStdioProtocolError";
  }
}

/** MCP 2025-06-18 stdio messages are compact UTF-8 JSON followed by LF. */
export function encodeManagedMcpStdioMessage(value: unknown): Buffer {
  const text = JSON.stringify(value);
  if (text.includes("\n") || text.includes("\r")) throw new ManagedMcpStdioProtocolError("json_invalid");
  const body = Buffer.from(`${text}\n`, "utf8");
  if (body.byteLength - 1 > MAX_MCP_STDIO_BODY_BYTES) {
    body.fill(0);
    throw new ManagedMcpStdioProtocolError("line_oversized");
  }
  return body;
}

export class ManagedMcpStdioDecoder {
  #pending = Buffer.alloc(0);

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return [];
    const next = Buffer.allocUnsafe(this.#pending.byteLength + chunk.byteLength);
    this.#pending.copy(next);
    Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(next, this.#pending.byteLength);
    this.#pending.fill(0);
    this.#pending = next;
    const messages: unknown[] = [];
    while (true) {
      const boundary = this.#pending.indexOf(0x0a);
      if (boundary < 0) {
        if (this.#pending.byteLength > MAX_MCP_STDIO_BODY_BYTES) this.fail("line_oversized");
        break;
      }
      if (boundary === 0 || boundary > MAX_MCP_STDIO_BODY_BYTES) this.fail(boundary === 0 ? "json_invalid" : "line_oversized");
      const line = this.#pending.subarray(0, boundary);
      if (line.at(-1) === 0x0d) this.fail("json_invalid");
      try {
        messages.push(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)) as unknown);
      } catch {
        this.fail("json_invalid");
      }
      this.consume(boundary + 1);
    }
    return messages;
  }

  finish(): void {
    if (this.#pending.byteLength) this.fail("stream_truncated");
  }

  dispose(): void {
    this.#pending.fill(0);
    this.#pending = Buffer.alloc(0);
  }

  private consume(bytes: number): void {
    const next = Buffer.from(this.#pending.subarray(bytes));
    this.#pending.fill(0);
    this.#pending = next;
  }

  private fail(code: ManagedMcpStdioProtocolError["code"]): never {
    this.dispose();
    throw new ManagedMcpStdioProtocolError(code);
  }
}

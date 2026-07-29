import { describe, expect, it } from "vitest";

import {
  CodexJsonlParser,
  type CodexJsonlParseBatch,
} from "./codex-jsonl";

describe("CodexJsonlParser", () => {
  it("parses split UTF-8 chunks into redacted message, usage, and terminal events", () => {
    const prompt = "원문 프롬프트 보존 금지";
    const secret = "sk-" + "runtimeSecretCanary1234";
    const source = [
      JSON.stringify({
        type: "thread.started",
        thread_id: "thread-restart-safe",
        prompt,
      }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "item-final",
          type: "agent_message",
          text: `완료: ${prompt} / ${secret}`,
          prompt,
          command: `ignored ${secret}`,
        },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 120,
          cached_input_tokens: 20,
          output_tokens: 30,
          total_tokens: 150,
        },
      }),
    ].join("\n") + "\n";
    const parser = new CodexJsonlParser({
      sensitiveValues: [prompt, secret],
    });
    const collected = emptyBatch();
    const encoded = Buffer.from(source, "utf8");
    for (let offset = 0; offset < encoded.byteLength; offset += 7) {
      merge(collected, parser.push(encoded.subarray(offset, offset + 7)));
    }
    merge(collected, parser.finish());

    expect(collected.errors).toEqual([]);
    expect(collected.events).toEqual([
      {
        kind: "terminal",
        state: "started",
        threadId: "thread-restart-safe",
      },
      {
        kind: "message",
        itemId: "item-final",
        text: "완료: [redacted] / [redacted]",
      },
      {
        kind: "usage",
        usage: {
          inputTokens: 120,
          cachedInputTokens: 20,
          outputTokens: 30,
          totalTokens: 150,
        },
      },
      {
        kind: "terminal",
        state: "completed",
        threadId: "thread-restart-safe",
      },
    ]);
    const persistedProjection = JSON.stringify(collected);
    expect(persistedProjection).not.toContain(prompt);
    expect(persistedProjection).not.toContain(secret);
    expect(persistedProjection).not.toContain("command");
  });

  it("preserves split UTF-8 parsing while clearing prompt and workspace state on finish and dispose", () => {
    const prompt = "여러 줄 원문\n프롬프트 보존 금지";
    const workspace = "C:\\Ari\\작업공간\\프로젝트";
    const source = `${JSON.stringify({
      type: "item.completed",
      item: {
        id: "item-sensitive-finish",
        type: "agent_message",
        text: `완료: ${prompt} / ${workspace}`,
      },
    })}\n`;
    const parser = new CodexJsonlParser({
      sensitiveValues: [prompt, workspace],
    });
    const collected = emptyBatch();
    const encoded = Buffer.from(source, "utf8");
    for (let offset = 0; offset < encoded.byteLength; offset += 1) {
      merge(collected, parser.push(encoded.subarray(offset, offset + 1)));
    }
    merge(collected, parser.finish());

    expect(collected).toEqual({
      events: [
        {
          kind: "message",
          itemId: "item-sensitive-finish",
          text: "완료: [redacted] / [redacted]",
        },
      ],
      errors: [],
    });
    expect(JSON.stringify(collected)).not.toContain(prompt);
    expect(JSON.stringify(collected)).not.toContain(workspace);
    expect(JSON.stringify(parser)).not.toContain(prompt);
    expect(JSON.stringify(parser)).not.toContain(workspace);

    parser.dispose();
    parser.dispose();
    expect(() => parser.push("ignored")).toThrow("already finished");
    expect(() => parser.finish()).toThrow("already finished");

    const abandoned = new CodexJsonlParser({
      sensitiveValues: [prompt, workspace],
    });
    abandoned.push(
      Buffer.from(`{"type":"item.completed","prompt":"${prompt}`, "utf8"),
    );
    abandoned.dispose();
    abandoned.dispose();
    expect(JSON.stringify(abandoned)).not.toContain(prompt);
    expect(JSON.stringify(abandoned)).not.toContain(workspace);
    expect(() => abandoned.push("ignored")).toThrow("already finished");
  });

  it("projects Web Search lifecycle and public HTTPS sources without retaining the query", () => {
    const prompt = "private release research query";
    const parser = new CodexJsonlParser({ sensitiveValues: [prompt] });
    const source = [
      {
        type: "item.started",
        item: { id: "search-1", type: "web_search", query: prompt },
      },
      {
        type: "item.completed",
        item: {
          id: "search-1",
          type: "web_search",
          query: prompt,
          sources: [
            { url: "https://cesium.com/blog/releases/?utm_source=ari#details", title: prompt },
            { url: "https://cesium.com/blog/releases/?duplicate=yes" },
            { url: "http://example.com/insecure" },
            { url: "https://localhost/private" },
            { url: `https://example.com/${encodeURIComponent(prompt)}` },
          ],
        },
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n";

    const batch = parser.push(source);
    merge(batch, parser.finish());

    expect(batch.errors).toEqual([]);
    expect(batch.events).toEqual([
      { kind: "web-search", state: "started", itemId: "search-1", sources: [] },
      {
        kind: "web-search",
        state: "completed",
        itemId: "search-1",
        sources: [{ url: "https://cesium.com/blog/releases/", domain: "cesium.com" }],
      },
    ]);
    expect(JSON.stringify(batch)).not.toContain(prompt);
    expect(JSON.stringify(batch)).not.toContain("query");
    expect(JSON.stringify(batch)).not.toContain("localhost");
  });

  it("combines a completed search event with safe HTTPS citations from the following final message", () => {
    const parser = new CodexJsonlParser();
    const source = [
      {
        type: "item.started",
        item: { id: "search-canary", type: "web_search", query: "private query" },
      },
      {
        type: "item.completed",
        item: {
          id: "search-canary",
          type: "web_search",
          query: "site:iana.org reserved domains",
          action: { type: "search", query: "site:iana.org reserved domains" },
        },
      },
      {
        type: "item.completed",
        item: {
          id: "final-canary",
          type: "agent_message",
          text: "https://www.iana.org/domains/reserved?tracking=1#section ARI_WEB_SEARCH_CANARY_OK https://localhost/private",
        },
      },
      {
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n";

    const batch = parser.push(source);
    merge(batch, parser.finish());

    expect(batch.errors).toEqual([]);
    expect(batch.events).toContainEqual({
      kind: "web-search",
      state: "completed",
      itemId: "search-canary",
      sources: [{
        url: "https://www.iana.org/domains/reserved",
        domain: "www.iana.org",
      }],
    });
    expect(JSON.stringify(batch)).not.toContain("private query");
    expect(JSON.stringify(batch)).not.toContain("site:iana.org");
    const evidence = batch.events.find((event) =>
      event.kind === "web-search" && event.sources.length > 0,
    );
    expect(JSON.stringify(evidence)).not.toContain("localhost/private");
  });

  it("fails closed and clears sensitive state for invalid UTF-8", () => {
    const canary = "invalid utf8 sensitive canary";
    const parser = new CodexJsonlParser({
      sensitiveValues: [canary],
    });

    expect(() =>
      parser.push(Uint8Array.from([0xc3, 0x28])),
    ).toThrow();
    expect(JSON.stringify(parser)).not.toContain(canary);
    expect(() => parser.push("ignored")).toThrow("already finished");
    expect(() => parser.finish()).toThrow("already finished");
  });

  it("reports a static safe error for malformed lines and continues parsing", () => {
    const prompt = "malformed prompt canary";
    const secret = "sk-" + "malformedSecretCanary5678";
    const parser = new CodexJsonlParser({
      sensitiveValues: [prompt, secret],
    });
    const malformed = `{"type":"item.completed","prompt":"${prompt}","secret":"${secret}"`;
    const source = [
      JSON.stringify({
        type: "thread.started",
        thread_id: "thread-malformed",
      }),
      malformed,
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          text: "valid message after malformed line",
        },
      }),
      JSON.stringify({
        type: "turn.failed",
        error: {
          code: "upstream_failure",
          message: `Bearer abcdefghijklmnop ${prompt} ${secret}`,
        },
      }),
    ].join("\n");

    const midpoint = Math.floor(source.length / 2);
    const first = parser.push(source.slice(0, midpoint));
    const second = parser.push(source.slice(midpoint));
    const final = parser.finish();
    const collected = emptyBatch();
    merge(collected, first);
    merge(collected, second);
    merge(collected, final);

    expect(collected.errors).toEqual([{
      code: "malformed_jsonl",
      lineNumber: 2,
      detail: "Codex emitted a malformed JSONL record.",
    }]);
    expect(collected.events).toContainEqual({
      kind: "message",
      text: "valid message after malformed line",
    });
    expect(collected.events).toContainEqual({
      kind: "terminal",
      state: "failed",
      threadId: "thread-malformed",
      error: {
        code: "upstream_failure",
        detail: "Bearer [redacted] [redacted] [redacted]",
      },
    });
    const safeProjection = JSON.stringify(collected);
    expect(safeProjection).not.toContain(prompt);
    expect(safeProjection).not.toContain(secret);
    expect(safeProjection).not.toContain("abcdefghijklmnop");
  });

  it("recovers after an oversized split line and parses a final line without newline", () => {
    const parser = new CodexJsonlParser({ maxLineBytes: 80 });
    const oversized = parser.push("x".repeat(81));
    expect(oversized.errors).toEqual([{
      code: "line_too_large",
      lineNumber: 1,
      detail: "Codex emitted a JSONL record larger than the configured limit.",
    }]);

    const discardedCanary = "discarded-remainder-canary".repeat(100);
    expect(parser.push(discardedCanary)).toEqual({
      events: [],
      errors: [],
    });
    expect(JSON.stringify(parser)).not.toContain(discardedCanary);

    const recovered = parser.push(`\n${JSON.stringify({
      type: "thread.started",
      thread_id: "thread-after-limit",
    })}`);
    expect(recovered.events).toEqual([]);
    const final = parser.finish();
    expect(final.errors).toEqual([]);
    expect(final.events).toEqual([{
      kind: "terminal",
      state: "started",
      threadId: "thread-after-limit",
    }]);
  });

  it("rejects invalid usage without retaining the raw record", () => {
    const parser = new CodexJsonlParser();
    const batch = parser.push(`${JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: -1,
        output_tokens: 2,
        total_tokens: 1,
        private_prompt: "must-not-be-projected",
      },
    })}\n`);
    expect(batch.errors).toEqual([{
      code: "invalid_event",
      lineNumber: 1,
      detail: "Codex emitted invalid usage counters.",
    }]);
    expect(batch.events).toEqual([{
      kind: "terminal",
      state: "completed",
    }]);
    expect(JSON.stringify(batch)).not.toContain("must-not-be-projected");
    parser.finish();
  });
});

function emptyBatch(): CodexJsonlParseBatch {
  return { events: [], errors: [] };
}

function merge(
  target: CodexJsonlParseBatch,
  addition: CodexJsonlParseBatch,
): void {
  target.events.push(...addition.events);
  target.errors.push(...addition.errors);
}

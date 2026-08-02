import { describe, expect, it, vi } from "vitest";

import { ManagedToolRoundTrip } from "./managed-tool-roundtrip";

const provenance = { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) };
const response = (text: string) => ({ id: "response:1", provider: "test", model: "test", text, finishReason: "stop", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, estimatedCostUsd: 0.01 }, usageSource: "provider_reported" as const, costSource: "provider_reported" as const });

describe("AC-09 model managed Tool round-trip", () => {
  it("executes independent allowed calls in parallel and returns their results to the model", async () => {
    let active = 0;
    let maximum = 0;
    const dispatchWithResult = vi.fn(async (input) => {
      active += 1; maximum = Math.max(maximum, active);
      await Promise.resolve();
      active -= 1;
      return { invocation: { invocationId: input.invocationId }, result: { mediaType: "application/json", text: `{"tool":"${input.toolId}"}`, sha256: "c".repeat(64), byteCount: 20 } };
    });
    const model = vi.fn()
      .mockResolvedValueOnce(response(JSON.stringify({ type: "tool_calls", calls: [
        { callId: "call:1", toolId: "mcp:docs", operation: "search", arguments: { q: "A" } },
        { callId: "call:2", toolId: "mcp:release", operation: "search", arguments: { q: "B" } },
      ] })))
      .mockResolvedValueOnce(response(JSON.stringify({ type: "final", text: "조사 완료" })));
    const roundTrip = new ManagedToolRoundTrip({ dispatchWithResult } as never);
    const result = await roundTrip.run({ messages: [{ role: "user", content: "조사" }], invokeModel: model, allowed: new Map([["mcp:docs", new Set(["search"])], ["mcp:release", new Set(["search"])] ]), provenance });
    expect(result.response.text).toBe("조사 완료");
    expect(result.toolInvocationIds).toHaveLength(2);
    expect(result.modelRequestCount).toBe(2);
    expect(result.modelUsage).toHaveLength(2);
    expect(result.response.usage).toEqual({ inputTokens: 6, outputTokens: 4, totalTokens: 10, estimatedCostUsd: 0.02 });
    expect(dispatchWithResult).toHaveBeenCalledTimes(2);
    expect(maximum).toBe(2);
    expect((model.mock.calls[1]?.[0] as Array<{ role: string }>).filter((message) => message.role === "tool")).toHaveLength(2);
  });

  it("rejects a Tool operation outside the exact Agent allowlist before dispatch", async () => {
    const dispatchWithResult = vi.fn();
    const roundTrip = new ManagedToolRoundTrip({ dispatchWithResult } as never);
    await expect(roundTrip.run({ messages: [], invokeModel: async () => response(JSON.stringify({ type: "tool_calls", calls: [{ callId: "call:1", toolId: "mcp:docs", operation: "publish", arguments: {} }] })), allowed: new Map([["mcp:docs", new Set(["search"])]]), provenance })).rejects.toThrow(/allowlist/iu);
    expect(dispatchWithResult).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ listManagedToolInvocations: vi.fn() }));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({ requireAgentHostClient: () => host }));
vi.mock("@/server/runtime", () => ({ ariRuntime: { initialize: runtime.initialize } }));

import { GET } from "./route";

describe("AC-09F managed Tool activity route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.listManagedToolInvocations.mockResolvedValue({ invocations: [invocation()] });
  });

  it("returns run-scoped safe metadata without input, result, or approval hashes", async () => {
    const response = await GET(request("run:1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.listManagedToolInvocations).toHaveBeenCalledWith("run:1");
    const text = await response.text();
    expect(text).toContain('"toolId":"mcp:docs"');
    expect(text).toContain('"runtimeRevision":7');
    expect(text).not.toContain("inputHashSha256");
    expect(text).not.toContain("resultHashSha256");
    expect(text).not.toContain("approvalPayloadHashSha256");
    expect(text).not.toContain("approval:private");
  });

  it("rejects a missing run binding before querying Agent Host", async () => {
    const response = await GET(request());
    expect(response.status).toBe(400);
    expect(host.listManagedToolInvocations).not.toHaveBeenCalled();
  });
});

function request(runId?: string) {
  return new Request(`http://127.0.0.1:3100/api/managed-tools/invocations${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`, {
    headers: { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin" },
  });
}

function invocation() {
  return {
    schemaVersion: 1 as const,
    invocationId: "invocation:1",
    version: 3,
    toolId: "mcp:docs",
    configurationRevision: 2,
    runtimeRevision: 7,
    capabilityRegistryRevision: 3,
    provenance: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
    operation: "search",
    inputHashSha256: "c".repeat(64),
    inputByteCount: 18,
    risk: "R1" as const,
    approvalRequired: true,
    approvalPayloadHashSha256: "d".repeat(64),
    approvalId: "approval:private",
    state: "completed" as const,
    resultHashSha256: "e".repeat(64),
    resultByteCount: 42,
    resultMediaType: "application/json" as const,
    usageSource: "unavailable" as const,
    createdAt: "2026-08-02T05:00:00.000Z",
    updatedAt: "2026-08-02T05:01:00.000Z",
  };
}

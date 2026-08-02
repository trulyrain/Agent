import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  getManagedToolInvocation: vi.fn(),
  getManagedToolInvocationResult: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({ requireAgentHostClient: () => host }));
vi.mock("@/server/runtime", () => ({ ariRuntime: { initialize: runtime.initialize } }));

import { GET } from "./route";

describe("AC-09F managed Tool result route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.getManagedToolInvocation.mockResolvedValue({ invocation: {
      invocationId: "invocation:1",
      state: "completed",
      resultHashSha256: "a".repeat(64),
    } });
    host.getManagedToolInvocationResult.mockResolvedValue({
      invocationId: "invocation:1",
      mediaType: "application/json",
      sha256: "a".repeat(64),
      byteCount: 11,
      contentBase64: Buffer.from('{"ok":true}', "utf8").toString("base64"),
    });
  });

  it("uses the Host-owned result hash and never exposes a blob reference", async () => {
    const response = await GET(request(), context("invocation:1"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.getManagedToolInvocationResult).toHaveBeenCalledWith(
      "invocation:1",
      "a".repeat(64),
    );
    const text = await response.text();
    expect(text).toContain('"content":"{\\"ok\\":true}"');
    expect(text).not.toContain("blobRef");
    expect(text).not.toContain("contentBase64");
  });

  it("returns 404 without reading an artifact for a non-completed invocation", async () => {
    host.getManagedToolInvocation.mockResolvedValue({ invocation: { invocationId: "invocation:1", state: "running" } });
    const response = await GET(request(), context("invocation:1"));
    expect(response.status).toBe(404);
    expect(host.getManagedToolInvocationResult).not.toHaveBeenCalled();
  });
});

function request() {
  return new Request("http://127.0.0.1:3100/api/managed-tools/invocations/invocation%3A1/result", {
    headers: { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin" },
  });
}

function context(invocationId: string) {
  return { params: Promise.resolve({ invocationId }) };
}

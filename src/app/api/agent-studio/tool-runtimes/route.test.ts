import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  getManagedToolRuntimes: vi.fn(),
  getManagedToolCredentials: vi.fn(),
  configureManagedToolRuntime: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({ requireAgentHostClient: () => host }));
vi.mock("@/server/runtime", () => ({ ariRuntime: { initialize: runtime.initialize } }));

import { GET, POST } from "./route";

describe("AC-09A managed tool runtime route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.getManagedToolRuntimes.mockResolvedValue({ registry: registry() });
    host.getManagedToolCredentials.mockResolvedValue({ registry: undefined });
    host.configureManagedToolRuntime.mockResolvedValue({ registry: registry(), replayed: false });
  });

  it("returns a no-store redacted runtime projection", async () => {
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain("probe_required");
    expect(text).toContain("credentialSlotCount");
    expect(text).not.toContain("server-command:mcp:docs");
    expect(text).not.toContain("credential-slot:docs-read");
  });

  it("validates and forwards only a loopback same-origin configuration", async () => {
    const body = {
      idempotencyKey: "tool-runtime:docs:route-0001",
      expectedRevision: 0,
      profile: {
        toolId: "mcp:docs",
        capabilityRegistryRevision: 3,
        adapterKind: "mcp-stdio",
        commandRef: "server-command:mcp:docs",
        credentialSlotIds: ["credential-slot:docs-read"],
        workspaceAccess: "read",
        approvalPolicy: "always",
        enabled: true,
      },
      updatedAt: "2026-08-02T00:00:00.000Z",
    };
    const response = await POST(request("POST", body));
    expect(response.status).toBe(200);
    expect(host.configureManagedToolRuntime).toHaveBeenCalledWith(body);
    expect(await response.json()).toMatchObject({ replayed: false });
  });

  it("rejects cross-site requests before contacting Agent Host", async () => {
    const response = await POST(new Request("http://127.0.0.1:3100/api/agent-studio/tool-runtimes", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3100",
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
        "content-type": "application/json",
      },
      body: "{}",
    }));
    expect(response.status).toBe(409);
    expect(host.configureManagedToolRuntime).not.toHaveBeenCalled();
  });
});

function request(method: "GET" | "POST", body?: unknown) {
  return new Request("http://127.0.0.1:3100/api/agent-studio/tool-runtimes", {
    method,
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function registry() {
  return {
    schemaVersion: 1 as const,
    revision: 1,
    updatedAt: "2026-08-02T00:00:00.000Z",
    runtimes: [{
      toolId: "mcp:docs",
      capabilityRegistryRevision: 3,
      runtimeRevision: 1,
      adapterKind: "mcp-stdio" as const,
      commandRef: "server-command:mcp:docs",
      credentialSlotIds: ["credential-slot:docs-read"],
      workspaceAccess: "read" as const,
      approvalPolicy: "always" as const,
      enabled: true,
      state: "unprobed" as const,
      stateCode: "probe_required" as const,
      dispatchReady: false,
      createdAt: "2026-08-02T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
    }],
  };
}

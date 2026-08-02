import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ recordManagedToolCredential: vi.fn() }));
const secrets = vi.hoisted(() => ({ available: vi.fn(() => true), set: vi.fn(), delete: vi.fn() }));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({
  AgentHostClientError: class AgentHostClientError extends Error {},
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/runtime", () => ({ ariRuntime: { initialize: runtime.initialize } }));
vi.mock("@/server/secrets/store", () => ({ secretStore: secrets }));

import { PUT } from "./[toolId]/[slotId]/route";

describe("AC-09B set-only Tool credential route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    host.recordManagedToolCredential.mockResolvedValue({ registry: { revision: 2 }, replayed: false });
  });

  it("stores cleartext only in the OS store and returns metadata", async () => {
    const response = await PUT(request("test-secret-canary"), context());
    expect(response.status).toBe(200);
    expect(secrets.set).toHaveBeenCalledWith(expect.stringMatching(/^ari:tool:/u), "test-secret-canary");
    expect(JSON.stringify(host.recordManagedToolCredential.mock.calls)).not.toContain("test-secret-canary");
    expect(await response.text()).not.toContain("test-secret-canary");
  });

  it("deletes the newly written secret when Host metadata fails", async () => {
    host.recordManagedToolCredential.mockRejectedValueOnce(new Error("host unavailable"));
    const response = await PUT(request("test-secret-canary"), context());
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(secrets.delete).toHaveBeenCalledWith(expect.stringMatching(/^ari:tool:/u));
  });
});

function request(credential: string) {
  return new Request("http://127.0.0.1:3100/api/agent-studio/tool-runtimes/credentials/mcp%3Adocs/credential-slot%3Abearer", {
    method: "PUT",
    headers: { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ credential, expectedRegistryRevision: 0, configurationRevision: 1, requestedAt: "2026-08-02T05:00:00.000Z", operationId: "b3951384-e0df-4efb-81da-128b7dd60d1f" }),
  });
}

function context() {
  return { params: Promise.resolve({ toolId: "mcp:docs", slotId: "credential-slot:bearer" }) };
}

import { describe, expect, it, vi } from "vitest";

import { ManagedMcpHttpAdapter } from "./managed-mcp-http-adapter";
import type { ManagedToolInvocation } from "./managed-tool-invocation-protocol";
import type { ManagedToolRuntime } from "./managed-tool-runtime-protocol";

describe("AC-09C managed MCP HTTPS transport", () => {
  it("pins the exact origin, disables redirects, and supplies credentials only as request headers", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => response("https://mcp.example/", { jsonrpc: "2.0", id: 1, result: { ok: true } }));
    const adapter = new ManagedMcpHttpAdapter(fetchImpl as typeof fetch);
    const result = await adapter.invoke({ runtime: runtime(), invocation: invocation(), operation: "search", arguments: { query: "Ari" }, credentials: new Map([["credential-slot:bearer", Buffer.from("test-secret")]]), signal: new AbortController().signal });
    expect(result.mediaType).toBe("application/json");
    expect(fetchImpl).toHaveBeenCalledWith("https://mcp.example", expect.objectContaining({ redirect: "error", cache: "no-store" }));
    const init = fetchImpl.mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ authorization: "Bearer test-secret" });
    expect(String(init.body)).not.toContain("test-secret");
  });

  it("fails closed when the response URL drifts to another origin", async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => response("https://redirect.example/", { jsonrpc: "2.0", id: 1, result: {} }));
    const adapter = new ManagedMcpHttpAdapter(fetchImpl as typeof fetch);
    await expect(adapter.invoke({ runtime: runtime(), invocation: invocation(), operation: "search", arguments: {}, credentials: new Map(), signal: new AbortController().signal })).rejects.toThrow(/origin drifted/iu);
  });
});

function runtime(): ManagedToolRuntime {
  return {
    toolId: "mcp:docs",
    capabilityRegistryRevision: 1,
    configurationRevision: 1,
    runtimeRevision: 1,
    adapterKind: "mcp-http",
    endpointOrigin: "https://mcp.example",
    credentialSlotIds: ["credential-slot:bearer"],
    workspaceAccess: "none",
    approvalPolicy: "risk-gated",
    enabled: true,
    state: "ready",
    stateCode: "ready",
    dispatchReady: true,
    createdAt: "2026-08-02T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
  };
}

function invocation(): ManagedToolInvocation {
  return {
    schemaVersion: 1, invocationId: "invocation:http", version: 2, toolId: "mcp:docs",
    configurationRevision: 1, runtimeRevision: 1, capabilityRegistryRevision: 1,
    provenance: { projectId: "project:1", threadId: "thread:1", runId: "run:1", taskId: "task:1", attemptId: "attempt:1", attemptGeneration: 1, packageDigestSha256: "a".repeat(64), policyHashSha256: "b".repeat(64) },
    operation: "search", inputHashSha256: "c".repeat(64), inputByteCount: 2,
    risk: "R1", approvalRequired: false, state: "running",
    createdAt: "2026-08-02T00:00:00.000Z", updatedAt: "2026-08-02T00:00:00.000Z",
  };
}

function response(url: string, body: unknown) {
  const value = new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  Object.defineProperty(value, "url", { value: url });
  return value;
}

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  AGENT_HOST_SCHEMA_VERSION,
  AGENT_HOST_VERSION,
  type AgentHostSafeHealth,
} from "@/agent-host/protocol";

import {
  AgentHostClient,
  AgentHostClientError,
  safeAgentHostStatus,
} from "./client";

const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";
const BASE_URL = "http://127.0.0.1:4319";
const TIMESTAMP = "2026-07-19T01:02:03.000Z";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AgentHostClient health negotiation", () => {
  it("validates the exact current contract for both /health and host.status", async () => {
    const health = safeHealth();
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "GET") {
          return jsonResponse(health);
        }
        const request = JSON.parse(String(init?.body)) as {
          requestId: string;
        };
        return rpcResponse(request.requestId, health);
      },
    ) as unknown as typeof fetch;
    const client = createClient(fetchImpl);

    await expect(client.health()).resolves.toEqual(health);
    await expect(
      client.rpc<AgentHostSafeHealth>("host.status"),
    ).resolves.toEqual(health);
  });

  it.each([
    ["protocol", { protocolVersion: AGENT_HOST_PROTOCOL_VERSION - 1 }],
    ["schema", { schemaVersion: AGENT_HOST_SCHEMA_VERSION - 1 }],
    ["host", { hostVersion: "incompatible-host-version" }],
  ])(
    "rejects a mismatched %s version for /health and host.status",
    async (_label, override) => {
      const candidate = { ...safeHealth(), ...override };
      const client = createClient(
        rpcAndHealthFetch(() => candidate),
      );

      await expect(client.health()).rejects.toMatchObject({
        code: "protocol_error",
        status: 502,
      });
      await expect(
        client.rpc("host.status"),
      ).rejects.toMatchObject({
        code: "protocol_error",
        status: 502,
      });
    },
  );

  it("rejects malformed and non-JSON health without reflecting the payload", async () => {
    const canary = "health-response-sensitive-canary";
    const malformed = {
      ...safeHealth(),
      unexpectedDiagnostic: canary,
    };
    const malformedClient = createClient(
      rpcAndHealthFetch(() => malformed),
    );

    for (const action of [
      () => malformedClient.health(),
      () => malformedClient.rpc("host.status"),
    ]) {
      const error = await captureError(action);
      expect(error).toBeInstanceOf(AgentHostClientError);
      expect(error).toMatchObject({
        code: "protocol_error",
        status: 502,
      });
      expect(String(error)).not.toContain(canary);
      expect(JSON.stringify(error)).not.toContain(canary);
    }

    const nonJsonClient = createClient(
      vi.fn(async () =>
        new Response(canary, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        }),
      ) as unknown as typeof fetch,
    );
    const nonJsonError = await captureError(() =>
      nonJsonClient.health(),
    );
    expect(nonJsonError).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(nonJsonError)).not.toContain(canary);
    expect(JSON.stringify(nonJsonError)).not.toContain(canary);
  });

  it("projects mismatch as unavailable with a static non-sensitive reason", async () => {
    const canary = "health-status-sensitive-canary";
    vi.stubGlobal(
      "fetch",
      rpcAndHealthFetch(() => ({
        ...safeHealth(),
        schemaVersion: AGENT_HOST_SCHEMA_VERSION - 1,
        unexpectedDiagnostic: canary,
      })),
    );

    const status = await safeAgentHostStatus({
      ARI_AGENT_HOST_URL: BASE_URL,
      ARI_AGENT_HOST_TOKEN: TOKEN,
    });

    expect(status).toEqual({
      configured: true,
      status: "unavailable",
      reason:
        "Agent Host protocol or schema is incompatible with this Ari server.",
    });
    expect(JSON.stringify(status)).not.toContain(canary);
  });

  it("does not reflect a Host-provided RPC failure message in safe status", async () => {
    const canary = "health-rpc-error-sensitive-canary";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const request = JSON.parse(String(init?.body)) as {
            requestId: string;
          };
          return new Response(
            JSON.stringify({
              protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: false,
              error: {
                code: "host_failure",
                message: canary,
              },
            }),
            {
              status: 503,
              headers: { "Content-Type": "application/json" },
            },
          );
        },
      ),
    );

    const status = await safeAgentHostStatus({
      ARI_AGENT_HOST_URL: BASE_URL,
      ARI_AGENT_HOST_TOKEN: TOKEN,
    });

    expect(status).toEqual({
      configured: true,
      status: "unavailable",
      reason: "Agent Host status could not be checked.",
    });
    expect(JSON.stringify(status)).not.toContain(canary);
  });

  it("rejects a non-success HTTP status carrying a successful health envelope", async () => {
    const canary = "health-http-envelope-mismatch-canary";
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as {
          requestId: string;
        };
        return new Response(
          JSON.stringify({
            protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
            requestId: request.requestId,
            ok: true,
            result: {
              ...safeHealth(),
              hostId: canary,
            },
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    ) as unknown as typeof fetch;
    const client = createClient(fetchImpl);

    const error = await captureError(() =>
      client.rpc<AgentHostSafeHealth>("host.status"),
    );
    expect(error).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
  });

  it.each([
    ["error HTTP with success envelope", 503, true],
    ["success HTTP with error envelope", 200, false],
  ] as const)(
    "rejects %s for a general RPC without reflecting its payload",
    async (_label, status, ok) => {
      const canary = "general-rpc-http-envelope-mismatch-canary";
      const client = createClient(
        vi.fn(
          async (_input: string | URL | Request, init?: RequestInit) => {
            const request = JSON.parse(String(init?.body)) as {
              requestId: string;
            };
            return new Response(
              JSON.stringify({
                protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
                requestId: request.requestId,
                ok,
                ...(ok
                  ? {
                      result: {
                        acknowledged: true,
                        unexpected: canary,
                      },
                    }
                  : {
                      error: {
                        code: "host_failure",
                        message: canary,
                      },
                    }),
              }),
              {
                status,
                headers: { "Content-Type": "application/json" },
              },
            );
          },
        ) as unknown as typeof fetch,
      );

      const error = await captureError(() =>
        client.ackOutbox({ sequence: 1 }),
      );
      expect(error).toMatchObject({
        code: "protocol_error",
        status: 502,
      });
      expect(String(error)).not.toContain(canary);
      expect(JSON.stringify(error)).not.toContain(canary);
    },
  );
});

function createClient(fetchImpl: typeof fetch): AgentHostClient {
  return new AgentHostClient({
    baseUrl: BASE_URL,
    token: TOKEN,
    fetchImpl,
  });
}

function safeHealth(): AgentHostSafeHealth {
  return {
    status: "ok",
    hostVersion: AGENT_HOST_VERSION,
    protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
    schemaVersion: AGENT_HOST_SCHEMA_VERSION,
    hostId: "host-runtime-1",
    pid: 4319,
    startedAt: TIMESTAMP,
    database: "ready",
    lease: {
      held: true,
      epoch: 7,
      expiresAt: TIMESTAMP,
    },
  };
}

function rpcAndHealthFetch(
  result: () => unknown,
): typeof fetch {
  return vi.fn(
    async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "GET") {
        return jsonResponse(result());
      }
      const request = JSON.parse(String(init?.body)) as {
        requestId: string;
      };
      return rpcResponse(request.requestId, result());
    },
  ) as unknown as typeof fetch;
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function rpcResponse(
  requestId: string,
  result: unknown,
): Response {
  return new Response(
    JSON.stringify({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId,
      ok: true,
      result,
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

async function captureError(
  action: () => Promise<unknown>,
): Promise<unknown> {
  try {
    await action();
    throw new Error("Expected the action to fail.");
  } catch (error) {
    return error;
  }
}

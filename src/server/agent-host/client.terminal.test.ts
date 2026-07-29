import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_HOST_PROTOCOL_VERSION } from "@/agent-host/protocol";
import { TERMINAL_SESSION_PROTOCOL_VERSION } from "@/agent-host/terminal/terminal-protocol";

import {
  AgentHostClient,
  AgentHostClientError,
  safeAgentHostTerminalStatus,
} from "./client";

const BASE_URL = "http://127.0.0.1:4319";
const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AgentHostClient Host-owned terminal contract", () => {
  it("projects missing and unreachable Agent Host states as explicit disabled reasons", async () => {
    await expect(safeAgentHostTerminalStatus({})).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode: "agent_host_not_configured",
    });

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("private-network-diagnostic-must-not-reach-browser");
    }));
    await expect(
      safeAgentHostTerminalStatus({
        ARI_AGENT_HOST_URL: BASE_URL,
        ARI_AGENT_HOST_TOKEN: TOKEN,
      }),
    ).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "disabled",
      reasonCode: "agent_host_unavailable",
    });
  });

  it("accepts a validated ready status from Agent Host", async () => {
    vi.stubGlobal(
      "fetch",
      rpcFetch(() => ({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        status: "ready",
      })),
    );

    await expect(
      safeAgentHostTerminalStatus({
        ARI_AGENT_HOST_URL: BASE_URL,
        ARI_AGENT_HOST_TOKEN: TOKEN,
      }),
    ).resolves.toEqual({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      status: "ready",
    });
  });

  it("uses the same idempotency key in the transient input params and RPC envelope", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = new AgentHostClient({
      baseUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: rpcFetch((request) => {
        requests.push(request);
        return {
          accepted: true,
          inputSequence: 7,
          acceptedBytes: 25,
        };
      }),
    });
    const data = "transient-input-canary\r\n";
    const idempotencyKey = "terminal-client-input-0007";

    const result = await client.sendTerminalInput({
      protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
      terminalSessionId: "terminal-client-one",
      generation: 2,
      inputSequence: 7,
      idempotencyKey,
      data,
    });

    expect(result).toEqual({
      accepted: true,
      inputSequence: 7,
      acceptedBytes: 25,
    });
    expect(JSON.stringify(result)).not.toContain(data);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      method: "terminal.session.input",
      idempotencyKey,
      params: {
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        terminalSessionId: "terminal-client-one",
        generation: 2,
        inputSequence: 7,
        idempotencyKey,
        data,
      },
    });
  });

  it("rejects malformed terminal results without reflecting Host diagnostics", async () => {
    const canary = "private-terminal-host-diagnostic";
    const client = new AgentHostClient({
      baseUrl: BASE_URL,
      token: TOKEN,
      fetchImpl: rpcFetch(() => ({
        protocolVersion: TERMINAL_SESSION_PROTOCOL_VERSION,
        status: "ready",
        unexpectedDiagnostic: canary,
      })),
    });

    const error = await captureError(() => client.terminalStatus());
    expect(error).toBeInstanceOf(AgentHostClientError);
    expect(error).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
  });
});

function rpcFetch(
  result: (request: Record<string, unknown>) => unknown,
): typeof fetch {
  return vi.fn(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
          requestId: request.requestId,
          ok: true,
          result: result(request),
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    },
  ) as unknown as typeof fetch;
}

async function captureError(action: () => Promise<unknown>) {
  try {
    await action();
    throw new Error("Expected the action to fail.");
  } catch (error) {
    return error;
  }
}

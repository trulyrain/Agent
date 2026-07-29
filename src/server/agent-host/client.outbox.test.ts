import { describe, expect, it, vi } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  type RpcMethod,
} from "@/agent-host/protocol";

import { AgentHostClient, AgentHostClientError } from "./client";

const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";
const TIMESTAMP = "2026-07-17T01:02:03.000Z";

describe("AgentHostClient outbox helpers", () => {
  it("sends typed list and ack RPCs and validates their results", async () => {
    const requests: CapturedRpcRequest[] = [];
    const fetchImpl = fakeRpcFetch(requests, (request) =>
      request.method === "outbox.ack"
        ? { acknowledged: true }
        : [outboxEvent()],
    );
    const client = createClient(fetchImpl);

    await expect(client.listOutbox()).resolves.toEqual([outboxEvent()]);
    await expect(
      client.listTerminalRuntimeOutbox({
        afterSequence: 7,
        limit: 25,
      }),
    ).resolves.toEqual([outboxEvent()]);
    await expect(client.ackOutbox({ sequence: 1 })).resolves.toEqual({
      acknowledged: true,
    });

    expect(requests).toHaveLength(3);
    expect(requests[0]).toMatchObject({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      method: "outbox.list",
      params: { afterSequence: 0, limit: 100 },
    });
    expect(requests[1]).toMatchObject({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      method: "runtime.outbox.listTerminal",
      params: { afterSequence: 7, limit: 25 },
    });
    expect(requests[2]).toMatchObject({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      method: "outbox.ack",
      params: { sequence: 1 },
    });
  });

  it("rejects malformed Host event payloads without exposing a secret canary", async () => {
    const canary = "runtime-sensitive-canary";
    const fetchImpl = fakeRpcFetch([], () => [
      {
        ...outboxEvent(),
        payload: { credential: canary },
      },
    ]);
    const client = createClient(fetchImpl);

    const error = await captureError(() =>
      client.listTerminalRuntimeOutbox(),
    );
    expect(error).toBeInstanceOf(AgentHostClientError);
    expect(error).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
  });

  it("rejects non-strict acknowledgement results without exposing fields", async () => {
    const canary = "runtime-sensitive-canary";
    const fetchImpl = fakeRpcFetch([], () => ({
      acknowledged: true,
      credential: canary,
    }));
    const client = createClient(fetchImpl);

    const error = await captureError(() => client.ackOutbox({ sequence: 1 }));
    expect(error).toBeInstanceOf(AgentHostClientError);
    expect(error).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
  });

  it("preserves RPC request ID validation for typed outbox calls", async () => {
    const fetchImpl = fakeRpcFetch(
      [],
      () => [outboxEvent()],
      () => "different-request-id",
    );
    const client = createClient(fetchImpl);

    await expect(client.listOutbox()).rejects.toMatchObject({
      code: "protocol_error",
    });
  });

  it("rejects invalid client parameters before invoking fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createClient(fetchImpl);

    await expect(
      client.listOutbox({ limit: 501 }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(
      client.listTerminalRuntimeOutbox({ afterSequence: -1 }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(
      client.ackOutbox({ sequence: 0 }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

interface CapturedRpcRequest {
  protocolVersion: number;
  requestId: string;
  method: RpcMethod;
  params: unknown;
}

function createClient(fetchImpl: typeof fetch): AgentHostClient {
  return new AgentHostClient({
    baseUrl: "http://127.0.0.1:4319",
    token: TOKEN,
    fetchImpl,
  });
}

function fakeRpcFetch(
  requests: CapturedRpcRequest[],
  result: (request: CapturedRpcRequest) => unknown,
  responseRequestId: (request: CapturedRpcRequest) => string = (request) =>
    request.requestId,
): typeof fetch {
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as CapturedRpcRequest;
    requests.push(request);
    return new Response(
      JSON.stringify({
        protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
        requestId: responseRequestId(request),
        ok: true,
        result: result(request),
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }) as unknown as typeof fetch;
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

function outboxEvent() {
  return {
    sequence: 1,
    eventId: "event-1",
    aggregateType: "runtime-session",
    aggregateId: "runtime-session-1",
    aggregateVersion: 4,
    eventType: "runtime.session.completed",
    payload: {
      sessionId: "runtime-session-1",
      state: "completed",
      generation: 1,
      exitCode: 0,
    },
    createdAt: TIMESTAMP,
  };
}

import { describe, expect, it, vi } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  type RpcMethod,
  type RuntimeTerminalAckParams,
} from "@/agent-host/protocol";

import { AgentHostClient, AgentHostClientError } from "./client";

const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";
const TIMESTAMP = "2026-07-19T01:02:03.000Z";

describe("AgentHostClient Runtime terminal consumer helpers", () => {
  it("sends all four dedicated RPCs and applies bounded claim defaults", async () => {
    const requests: CapturedRpcRequest[] = [];
    const fetchImpl = fakeRpcFetch(requests, (request) => {
      switch (request.method) {
        case "runtime.terminal.claimDue":
          return claimResult();
        case "runtime.terminal.ack":
          return {
            acknowledged: true,
            replayed: false,
            deliveryVersion: 4,
          };
        case "runtime.terminal.defer":
          return {
            deferred: true,
            replayed: false,
            deliveryVersion: 4,
            attemptCount: 1,
            nextAttemptAt: "2026-07-19T01:02:08.000Z",
            failureCode: "store_io_transient",
          };
        case "runtime.terminal.consumerStatus":
          return consumerStatus();
        default:
          throw new Error(`Unexpected RPC method: ${request.method}`);
      }
    });
    const client = createClient(fetchImpl);
    const tuple = claimTuple();

    await expect(
      client.claimDueRuntimeTerminalDeliveries({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "gateway-worker-1",
      }),
    ).resolves.toEqual(claimResult());
    await expect(
      client.acknowledgeRuntimeTerminalDelivery(tuple),
    ).resolves.toEqual({
      acknowledged: true,
      replayed: false,
      deliveryVersion: 4,
    });
    await expect(
      client.deferRuntimeTerminalDelivery({
        ...tuple,
        failureCode: "store_io_transient",
      }),
    ).resolves.toMatchObject({
      deferred: true,
      failureCode: "store_io_transient",
    });
    await expect(
      client.getRuntimeTerminalConsumerStatus({
        consumerId: "ari-runtime-chat-v1",
      }),
    ).resolves.toEqual(consumerStatus());

    expect(requests.map(({ method, params }) => ({ method, params })))
      .toEqual([
        {
          method: "runtime.terminal.claimDue",
          params: {
            consumerId: "ari-runtime-chat-v1",
            workerOwnerId: "gateway-worker-1",
            limit: 25,
            claimLeaseMs: 30_000,
          },
        },
        { method: "runtime.terminal.ack", params: tuple },
        {
          method: "runtime.terminal.defer",
          params: {
            ...tuple,
            failureCode: "store_io_transient",
          },
        },
        {
          method: "runtime.terminal.consumerStatus",
          params: { consumerId: "ari-runtime-chat-v1" },
        },
      ]);
  });

  it("rejects invalid consumer input before invoking fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createClient(fetchImpl);

    await expect(
      client.claimDueRuntimeTerminalDeliveries({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "gateway-worker-1",
        limit: 101,
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(
      client.acknowledgeRuntimeTerminalDelivery({
        ...claimTuple(),
        claimNonce: "not a valid nonce",
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects a non-strict Host result without exposing its canary", async () => {
    const canary = "terminal-consumer-result-canary";
    const client = createClient(
      fakeRpcFetch([], () => ({
        ...claimResult(),
        credential: canary,
      })),
    );

    const error = await captureError(() =>
      client.claimDueRuntimeTerminalDeliveries({
        consumerId: "ari-runtime-chat-v1",
        workerOwnerId: "gateway-worker-1",
      }),
    );
    expect(error).toBeInstanceOf(AgentHostClientError);
    expect(error).toMatchObject({
      code: "protocol_error",
      status: 502,
    });
    expect(String(error)).not.toContain(canary);
    expect(JSON.stringify(error)).not.toContain(canary);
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
): typeof fetch {
  return vi.fn(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(
        String(init?.body),
      ) as CapturedRpcRequest;
      requests.push(request);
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

function claimTuple(): RuntimeTerminalAckParams {
  return {
    consumerId: "ari-runtime-chat-v1",
    outboxSequence: 7,
    eventId: "runtime-terminal-event-7",
    aggregateId: "runtime-session-terminal-7",
    aggregateVersion: 3,
    claimOwnerId: "gateway-worker-1",
    claimNonce: "claim-nonce-7",
    deliveryVersion: 3,
  };
}

function claimResult() {
  return {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    consumerVersion: 2,
    deliveries: [
      {
        ...claimTuple(),
        protocolVersion: 1,
        eventType: "runtime.session.completed",
        payload: {
          sessionId: "runtime-session-terminal-7",
          state: "completed",
          generation: 1,
          exitCode: 0,
        },
        resultConsumer: "ari-runtime-chat-v1",
        claimExpiresAt: TIMESTAMP,
        attemptCount: 1,
      },
    ],
  };
}

function consumerStatus() {
  return {
    protocolVersion: 1,
    consumerId: "ari-runtime-chat-v1",
    consumerState: "active",
    consumerVersion: 2,
    counts: {
      pending: 1,
      claimed: 0,
      deferred: 0,
      acknowledged: 3,
    },
    failureCounts: {
      binding_missing: 0,
      malformed_payload: 0,
      provenance_mismatch: 0,
      store_io_transient: 0,
      version_mismatch: 0,
    },
    oldestDueAgeMs: 250,
  };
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

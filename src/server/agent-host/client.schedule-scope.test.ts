import { describe, expect, it, vi } from "vitest";

import {
  AGENT_HOST_PROTOCOL_VERSION,
  type RpcMethod,
} from "@/agent-host/protocol";

import { AgentHostClient } from "./client";

const TOKEN = "unit-test-agent-host-token-that-is-not-a-secret";
const NOW = "2026-08-05T03:04:05.000Z";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SCOPE = {
  schemaVersion: 1 as const,
  scopeKind: "project" as const,
  scopeId: PROJECT_ID,
  version: 2,
  state: "active" as const,
  eligibilityHash: HASH_A,
  eligible: true,
  storeUpdatedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
};

describe("AgentHostClient assistant Schedule scope helpers", () => {
  it("sends typed scope and recovery RPCs with mutation idempotency", async () => {
    const requests: CapturedRpcRequest[] = [];
    const fetchImpl = fakeRpcFetch(requests, (request) => {
      if (request.method === "assistant.schedule.scope.status") {
        return "operationId" in (request.params as object)
          ? {}
          : { scope: SCOPE };
      }
      if (request.method === "assistant.schedule.scope.pending") {
        return { scopes: [] };
      }
      if (request.method.startsWith("assistant.schedule.scope.recovery.")) {
        return request.method === "assistant.schedule.scope.recovery.end"
          ? { acquired: false }
          : { acquired: true, epoch: 3, expiresAt: NOW };
      }
      return { scope: SCOPE, replayed: false };
    });
    const client = createClient(fetchImpl);
    const prepare = {
      idempotencyKey: "schedule:scope:prepare:client-0001",
      operationId: OPERATION_ID,
      operationIntentHash: HASH_A,
      expectedStoreUpdatedAt: NOW,
      sourceEligibilityHash: HASH_A,
      sourceEligible: true,
      sourceState: "active" as const,
      targetEligibilityHash: HASH_B,
      targetEligible: false,
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
      action: "archive" as const,
    };
    const commit = {
      idempotencyKey: "schedule:scope:commit:client-0001",
      operationId: OPERATION_ID,
      operationIntentHash: HASH_A,
      expectedVersion: 1,
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
      committedStoreUpdatedAt: NOW,
      committedEligibilityHash: HASH_B,
      committedEligible: false,
    };
    const abort = {
      idempotencyKey: "schedule:scope:abort:client-0001",
      operationId: OPERATION_ID,
      operationIntentHash: HASH_A,
      expectedVersion: 1,
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
    };

    await client.prepareAssistantScheduleScope(prepare);
    await client.commitAssistantScheduleScope(commit);
    await client.abortAssistantScheduleScope(abort);
    await client.getAssistantScheduleScopeStatus({
      scopeKind: "project",
      projectId: PROJECT_ID,
    });
    await client.getAssistantScheduleScopeStatus({
      operationId: OPERATION_ID,
    });
    await client.listPendingAssistantScheduleScopes();
    const recoveryId = "33333333-3333-4333-8333-333333333333";
    await client.beginAssistantScheduleScopeRecovery({
      idempotencyKey: "scope-recovery:begin:client-0001",
      recoveryId,
    });
    await client.renewAssistantScheduleScopeRecovery({
      idempotencyKey: "scope-recovery:renew:client-0001:3",
      recoveryId,
      epoch: 3,
    });
    await client.endAssistantScheduleScopeRecovery({
      idempotencyKey: "scope-recovery:end:client-0001:3",
      recoveryId,
      epoch: 3,
    });

    expect(requests.map((request) => request.method)).toEqual([
      "assistant.schedule.scope.prepare",
      "assistant.schedule.scope.commit",
      "assistant.schedule.scope.abort",
      "assistant.schedule.scope.status",
      "assistant.schedule.scope.status",
      "assistant.schedule.scope.pending",
      "assistant.schedule.scope.recovery.begin",
      "assistant.schedule.scope.recovery.renew",
      "assistant.schedule.scope.recovery.end",
    ]);
    expect(requests.slice(0, 3).map((request) => request.idempotencyKey))
      .toEqual([
        prepare.idempotencyKey,
        commit.idempotencyKey,
        abort.idempotencyKey,
      ]);
    expect(requests[4]?.params).toEqual({ operationId: OPERATION_ID });
    expect(requests[5]?.params).toEqual({ limit: 100 });
    expect(requests.slice(6).map((request) => request.idempotencyKey))
      .toEqual([
        "scope-recovery:begin:client-0001",
        "scope-recovery:renew:client-0001:3",
        "scope-recovery:end:client-0001:3",
      ]);
  });

  it("rejects non-strict or unbounded client parameters before fetch", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const client = createClient(fetchImpl);

    await expect(client.prepareAssistantScheduleScope({
      idempotencyKey: "schedule:scope:prepare:client-0002",
      operationId: OPERATION_ID,
      operationIntentHash: HASH_A,
      expectedStoreUpdatedAt: NOW,
      sourceEligibilityHash: HASH_A,
      sourceEligible: true,
      sourceState: "active",
      targetEligibilityHash: HASH_B,
      targetEligible: false,
      scopeKind: "project",
      projectId: PROJECT_ID,
      action: "archive",
      workspacePath: "private-path",
    } as never)).rejects.toMatchObject({
      code: "invalid_request",
      status: 400,
    });
    await expect(client.listPendingAssistantScheduleScopes({ limit: 501 }))
      .rejects.toMatchObject({ code: "invalid_request", status: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

interface CapturedRpcRequest {
  protocolVersion: number;
  requestId: string;
  method: RpcMethod;
  params: unknown;
  idempotencyKey?: string;
}

function createClient(fetchImpl: typeof fetch) {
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
  return vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as CapturedRpcRequest;
    requests.push(request);
    return new Response(JSON.stringify({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: request.requestId,
      ok: true,
      result: result(request),
    }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

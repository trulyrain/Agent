import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import {
  AGENT_HOST_PROTOCOL_VERSION,
  rpcRequestSchema,
  type RpcMethod,
} from "../protocol";
import { AgentHostService } from "../service";

const roots: string[] = [];
const databases: AgentHostDatabase[] = [];
const NOW = "2026-08-05T03:04:05.000Z";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

afterEach(() => {
  while (databases.length) databases.pop()!.close();
  while (roots.length) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("AC-10G assistant Schedule scope Host RPC", () => {
  it("prepares, reports, aborts and commits with Host-owned timestamps", async () => {
    const service = fixture();
    const firstOperationId = "22222222-2222-4222-8222-222222222222";
    const firstPrepare = prepareParams(
      "schedule:scope:prepare:rpc-0001",
      firstOperationId,
    );

    await expect(service.handle({
      protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
      requestId: "request-schedule-scope-mismatch",
      method: "assistant.schedule.scope.prepare",
      idempotencyKey: "schedule:scope:prepare:rpc-other",
      params: firstPrepare,
    })).rejects.toMatchObject({
      code: "idempotency_key_mismatch",
      status: 400,
    });

    const prepared = await service.handle(request(
      "assistant.schedule.scope.prepare",
      firstPrepare,
      firstPrepare.idempotencyKey,
    ));
    expect(prepared).toMatchObject({
      replayed: false,
      scope: {
        scopeKind: "project",
        scopeId: PROJECT_ID,
        state: "preparing",
        version: 1,
        updatedAt: NOW,
      },
    });

    await expect(service.handle(request(
      "assistant.schedule.scope.status",
      { scopeKind: "project", projectId: PROJECT_ID },
    ))).resolves.toMatchObject({
      scope: { state: "preparing", version: 1 },
    });
    await expect(service.handle(request(
      "assistant.schedule.scope.pending",
      {},
    ))).resolves.toMatchObject({
      scopes: [{ scopeId: PROJECT_ID, state: "preparing" }],
    });

    const abort = {
      idempotencyKey: "schedule:scope:abort:rpc-0001",
      operationId: firstOperationId,
      operationIntentHash: HASH_A,
      expectedVersion: 1,
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.abort",
      abort,
      abort.idempotencyKey,
    ))).resolves.toMatchObject({
      replayed: false,
      scope: { state: "active", version: 2, updatedAt: NOW },
    });

    const secondOperationId = "33333333-3333-4333-8333-333333333333";
    const secondPrepare = prepareParams(
      "schedule:scope:prepare:rpc-0002",
      secondOperationId,
    );
    const preparedAgain = await service.handle(request(
      "assistant.schedule.scope.prepare",
      secondPrepare,
      secondPrepare.idempotencyKey,
    ));
    expect(preparedAgain).toMatchObject({
      scope: { state: "preparing", version: 3 },
    });

    const commit = {
      idempotencyKey: "schedule:scope:commit:rpc-0001",
      operationId: secondOperationId,
      operationIntentHash: HASH_A,
      expectedVersion: 3,
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
      committedStoreUpdatedAt: NOW,
      committedEligibilityHash: HASH_B,
      committedEligible: false,
    };
    const committed = await service.handle(request(
      "assistant.schedule.scope.commit",
      commit,
      commit.idempotencyKey,
    ));
    expect(committed).toMatchObject({
      replayed: false,
      scope: { state: "archived", version: 4, updatedAt: NOW },
    });
    await expect(service.handle(request(
      "assistant.schedule.scope.status",
      { operationId: secondOperationId },
    ))).resolves.toMatchObject({
      operation: {
        operationId: secondOperationId,
        resolution: "committed",
        preparedScope: { state: "preparing", version: 3 },
        resultingScope: { state: "archived", version: 4 },
      },
    });
    await expect(service.handle(request(
      "assistant.schedule.scope.commit",
      commit,
      commit.idempotencyKey,
    ))).resolves.toMatchObject({
      replayed: true,
      scope: { state: "archived", version: 4 },
    });
  });
});

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ari-schedule-scope-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.db"));
  databases.push(database);
  return new AgentHostService(database, {
    hostId: "host-schedule-scope-rpc",
    now: () => Date.parse(NOW),
  });
}

function prepareParams(idempotencyKey: string, operationId: string) {
  return {
    idempotencyKey,
    operationId,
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
}

function request(
  method: RpcMethod,
  params: unknown,
  idempotencyKey?: string,
) {
  return rpcRequestSchema.parse({
    protocolVersion: AGENT_HOST_PROTOCOL_VERSION,
    requestId: `request-${method}`,
    method,
    params,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });
}

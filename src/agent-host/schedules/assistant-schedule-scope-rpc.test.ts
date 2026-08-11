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

  it("serializes recovery across clients and fences prepare in the same DB transaction", async () => {
    let nowMs = Date.parse(NOW);
    const service = fixture(() => nowMs);
    const recoveryA = "44444444-4444-4444-8444-444444444444";
    const recoveryB = "55555555-5555-4555-8555-555555555555";
    const beginA = {
      idempotencyKey: "scope-recovery:begin:rpc-client-a",
      recoveryId: recoveryA,
    };
    const first = await service.handle(request(
      "assistant.schedule.scope.recovery.begin",
      beginA,
      beginA.idempotencyKey,
    ));
    expect(first).toMatchObject({ acquired: true, epoch: 1 });

    // A lost begin response is safe to replay and does not extend the lease.
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.begin",
      beginA,
      beginA.idempotencyKey,
    ))).resolves.toEqual(first);

    const beginB = {
      idempotencyKey: "scope-recovery:begin:rpc-client-b",
      recoveryId: recoveryB,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.begin",
      beginB,
      beginB.idempotencyKey,
    ))).resolves.toEqual({ acquired: false });

    const blockedPrepare = prepareParams(
      "schedule:scope:prepare:blocked-by-recovery",
      "66666666-6666-4666-8666-666666666666",
    );
    await expect(service.handle(request(
      "assistant.schedule.scope.prepare",
      blockedPrepare,
      blockedPrepare.idempotencyKey,
    ))).rejects.toMatchObject({
      code: "assistant_schedule_scope_recovery_active",
      status: 503,
    });
    await expect(service.handle(request(
      "assistant.schedule.scope.pending",
      {},
    ))).resolves.toEqual({ scopes: [] });

    nowMs += 10_000;
    const renewA = {
      idempotencyKey: "scope-recovery:renew:rpc-client-a:1",
      recoveryId: recoveryA,
      epoch: 1,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.renew",
      renewA,
      renewA.idempotencyKey,
    ))).resolves.toMatchObject({ acquired: true, epoch: 1 });

    const endA = {
      idempotencyKey: "scope-recovery:end:rpc-client-a:1",
      recoveryId: recoveryA,
      epoch: 1,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.end",
      endA,
      endA.idempotencyKey,
    ))).resolves.toEqual({ acquired: false });
    await expect(service.handle(request(
      "assistant.schedule.scope.prepare",
      blockedPrepare,
      blockedPrepare.idempotencyKey,
    ))).resolves.toMatchObject({
      replayed: false,
      scope: { state: "preparing", version: 1 },
    });
  });

  it("takes over only an expired recovery fence and rejects the stale owner", async () => {
    let nowMs = Date.parse(NOW);
    const service = fixture(() => nowMs);
    const recoveryA = "77777777-7777-4777-8777-777777777777";
    const recoveryB = "88888888-8888-4888-8888-888888888888";
    const beginA = {
      idempotencyKey: "scope-recovery:begin:expiry-client-a",
      recoveryId: recoveryA,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.begin",
      beginA,
      beginA.idempotencyKey,
    ))).resolves.toMatchObject({ acquired: true, epoch: 1 });

    nowMs += 60_001;
    const beginB = {
      idempotencyKey: "scope-recovery:begin:expiry-client-b",
      recoveryId: recoveryB,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.begin",
      beginB,
      beginB.idempotencyKey,
    ))).resolves.toMatchObject({ acquired: true, epoch: 2 });

    const staleRenew = {
      idempotencyKey: "scope-recovery:renew:expiry-client-a:1",
      recoveryId: recoveryA,
      epoch: 1,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.renew",
      staleRenew,
      staleRenew.idempotencyKey,
    ))).resolves.toEqual({ acquired: false });
    const staleEnd = {
      idempotencyKey: "scope-recovery:end:expiry-client-a:1",
      recoveryId: recoveryA,
      epoch: 1,
    };
    await expect(service.handle(request(
      "assistant.schedule.scope.recovery.end",
      staleEnd,
      staleEnd.idempotencyKey,
    ))).rejects.toMatchObject({
      code: "assistant_schedule_scope_recovery_fence_lost",
      status: 503,
    });
  });
});

function fixture(now: () => number = () => Date.parse(NOW)) {
  const root = mkdtempSync(path.join(tmpdir(), "ari-schedule-scope-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.db"));
  databases.push(database);
  return new AgentHostService(database, {
    hostId: "host-schedule-scope-rpc",
    now,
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

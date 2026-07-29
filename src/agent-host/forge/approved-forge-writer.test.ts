import { createHmac } from "node:crypto";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_CLOUD_SCHEMA_V8_SQL } from "../orchestration/agent-cloud-schema-v8";
import { DurableOrchestrationJournalV8 } from "../orchestration/durable-orchestration-journal-v8";
import { ApprovedForgeWriter } from "./approved-forge-writer";
import { DurableForgeJournalV8 } from "./durable-forge-journal-v8";
import { ForgeWebhookVerifier } from "./forge-webhook-verifier";
import {
  forgePayloadHash,
  type ExecutableForgeWriteAction,
  type ForgeApprovalProof,
  type ForgeWriteAdapter,
  type ForgeWriteReceipt,
} from "./forge-write-contract";

const NOW = "2026-07-25T07:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const SHA = "a".repeat(40);
const databases: RawDatabase.Database[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe("ApprovedForgeWriter", () => {
  it("performs zero remote calls until an exact unexpired approval exists", async () => {
    const { writer, adapter } = fixture();
    const action = push(false);
    const input = approvedInput(action);
    input.approval.payloadHash = "f".repeat(64);
    await expect(writer.execute(input)).rejects.toMatchObject({
      code: "forge_approval_mismatch",
    });
    expect(adapter.execute).not.toHaveBeenCalled();

    const protectedAction = push(true);
    const protectedInput = approvedInput(protectedAction);
    protectedInput.approval.riskLevel = "R2";
    await expect(writer.execute(protectedInput)).rejects.toMatchObject({
      code: "forge_approval_mismatch",
    });
    expect(adapter.execute).not.toHaveBeenCalled();
  });

  it("executes an approved payload exactly once across identical retries", async () => {
    const { writer, adapter } = fixture();
    const input = approvedInput(push(false));
    const first = await writer.execute(input);
    const second = await writer.execute(input);
    expect(first.state).toBe("applied");
    expect(second).toEqual(first);
    expect(adapter.execute).toHaveBeenCalledTimes(1);
  });

  it("reconciles a crash after the remote side effect without creating a duplicate", async () => {
    const { writer, adapter, receipts } = fixture();
    const input = approvedInput(push(false));
    adapter.execute.mockImplementationOnce(async (action, correlationKey) => {
      receipts.set(correlationKey, receipt(action, correlationKey));
      throw new Error("synthetic host crash after remote push");
    });
    await expect(writer.execute(input)).rejects.toThrow(/synthetic host crash/u);
    expect(adapter.execute).toHaveBeenCalledTimes(1);
    const recovered = await writer.execute(input);
    expect(recovered.state).toBe("applied");
    expect(adapter.execute).toHaveBeenCalledTimes(1);
    expect(adapter.reconcile).toHaveBeenCalledTimes(1);
  });

  it("keeps merge, deploy and delete disabled even with an approval", async () => {
    const { writer, adapter } = fixture();
    const action = {
      kind: "merge" as const,
      repositoryExternalId: "repo-1",
      targetExternalId: "mr-4",
      protectedTarget: true,
    };
    await expect(writer.execute(approvedInput(action))).rejects.toMatchObject({
      code: "forge_protected_action_disabled",
    });
    expect(adapter.execute).not.toHaveBeenCalled();
  });

  it("blocks every remote action when the Run budget is exactly exhausted", async () => {
    const { writer, adapter, database } = fixture();
    exhaustBudget(database);
    await expect(
      writer.execute(approvedInput(push(false))),
    ).rejects.toMatchObject({ code: "budget_exhausted" });
    expect(adapter.execute).not.toHaveBeenCalled();
  });
});

describe("ForgeWebhookVerifier", () => {
  it("rejects bad signatures and stale timestamps and applies one delivery only once", async () => {
    const database = databaseFixture();
    const journal = new DurableForgeJournalV8(database);
    const secret = "test-only-webhook-secret";
    const verifier = new ForgeWebhookVerifier(journal, {
      connectionId: "gitlab-one",
      connectionRevision: 1,
      resolveSecret: async () => secret,
      now: () => NOW_MS,
    });
    const body = Buffer.from('{"object_kind":"pipeline"}', "utf8");
    const signature = createHmac("sha256", secret)
      .update(Buffer.concat([Buffer.from(`${NOW_MS}.`), body]))
      .digest("hex");
    const request = {
      deliveryId: "delivery-one",
      eventKind: "pipeline",
      occurredAtMs: NOW_MS,
      signature: `sha256=${signature}`,
      body,
    };
    await expect(
      verifier.accept({ ...request, signature: `sha256=${"0".repeat(64)}` }),
    ).rejects.toMatchObject({ code: "forge_webhook_signature_invalid" });
    await expect(
      verifier.accept({
        ...request,
        occurredAtMs: NOW_MS - 600_000,
      }),
    ).rejects.toMatchObject({ code: "forge_webhook_invalid" });
    const results = [];
    for (let index = 0; index < 10; index += 1) {
      results.push(await verifier.accept(request));
    }
    expect(results).toEqual([
      "accepted",
      ...Array(9).fill("duplicate"),
    ]);
    const row = database
      .prepare(
        `SELECT state, delivery_version
         FROM forge_webhook_deliveries`,
      )
      .get() as { state: string; delivery_version: number };
    expect(row).toEqual({ state: "received", delivery_version: 1 });
  });
});

function fixture() {
  const database = databaseFixture();
  const journal = new DurableForgeJournalV8(database);
  const receipts = new Map<string, ForgeWriteReceipt>();
  const adapter = {
    connection: {
      connectionId: "gitlab-one",
      revision: 1,
      kind: "gitlab" as const,
    },
    execute: vi.fn(
      async (
        action: ExecutableForgeWriteAction,
        correlationKey: string,
      ) => {
        const value = receipt(action, correlationKey);
        receipts.set(correlationKey, value);
        return value;
      },
    ),
    reconcile: vi.fn(
      async (
        _action: ExecutableForgeWriteAction,
        correlationKey: string,
      ) => receipts.get(correlationKey),
    ),
  } satisfies ForgeWriteAdapter;
  return {
    database,
    journal,
    adapter,
    receipts,
    writer: new ApprovedForgeWriter(journal, adapter),
  };
}

function exhaustBudget(database: RawDatabase.Database) {
  const orchestration = new DurableOrchestrationJournalV8(database);
  orchestration.proposePlan(
    {
      protocolVersion: 1,
      runId: "run-one",
      revision: 1,
      proposedByAgentId: "main-agent",
      summary: "Budget",
      tasks: [
        {
          taskId: "task-one",
          title: "Task",
          role: "researcher",
          dependsOn: [],
          requiredCapabilities: ["web-search"],
          privacyClass: "internal",
          completionAuthority: "specialist",
          maxAttempts: 1,
        },
      ],
    },
    NOW,
  );
  orchestration.approvePlan("run-one", 1, NOW);
  orchestration.reserveAttempt({
    attemptId: "attempt-budget",
    dispatchId: "dispatch-budget",
    runId: "run-one",
    planRevision: 1,
    taskId: "task-one",
    expectedTaskVersion: 2,
    agentDefinitionId: "agent-one",
    agentDefinitionRevision: 1,
    reasoningEffort: "high",
    routeRequest: {
      requiredCapabilities: ["web-search"],
      privacyClass: "internal",
      localOnly: true,
      reasoningEffort: "high",
      policy: "balanced",
      budgetRemainingMicrousd: 100,
    },
    routeCandidates: [
      {
        profileId: "profile-one",
        providerConnectionId: "provider-one",
        providerConnectionRevision: 1,
        modelProfileId: "model-one",
        modelProfileRevision: 1,
        model: "model-one",
        capabilities: ["web-search"],
        maximumPrivacyClass: "restricted",
        local: true,
        enabled: true,
        health: "ready",
        circuit: "closed",
        quotaAvailable: true,
        concurrencyAvailable: true,
        estimatedCostMicrousd: 100,
        expectedLatencyMs: 10,
        reliabilityPermille: 990,
        reasoningEfforts: ["high"],
      },
    ],
    ownerHostId: "host-one",
    schedulerEpoch: 1,
    leaseExpiresAtMs: NOW_MS + 60_000,
    timestamp: NOW,
  });
  orchestration.settleUsage({
    usageId: "usage-budget",
    attemptId: "attempt-budget",
    source: "provider",
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    costMicrousd: 100,
    timestamp: NOW,
  });
}

function databaseFixture() {
  const database = new RawDatabase(":memory:");
  databases.push(database);
  database.pragma("foreign_keys = ON");
  database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
  new DurableOrchestrationJournalV8(database).createRun({
    runId: "run-one",
    projectId: "project-one",
    threadId: "thread-one",
    requestHash: "a".repeat(64),
    policySnapshotHash: "b".repeat(64),
    budgetLimitMicrousd: 100,
    timestamp: NOW,
  });
  return database;
}

function push(protectedBranch: boolean) {
  return {
    kind: "push" as const,
    repositoryExternalId: "repo-1",
    branch: "ari/run-one/task-one",
    sourceSha: SHA,
    protectedBranch,
  };
}

function approvedInput(action: Parameters<typeof forgePayloadHash>[0]) {
  const riskLevel =
    action.kind === "merge" ||
    action.kind === "deploy" ||
    action.kind === "delete" ||
    (action.kind === "push" && action.protectedBranch)
      ? "R3"
      : "R2";
  const approval: ForgeApprovalProof = {
    approvalId: "approval-one",
    actionKind: action.kind,
    payloadHash: forgePayloadHash(action),
    riskLevel,
    approvedBy: "user-one",
    approvedAt: "2026-07-25T06:59:00.000Z",
    expiresAt: "2026-07-25T07:10:00.000Z",
  };
  return {
    actionId: "action-one",
    projectId: "project-one",
    runId: "run-one",
    connectionId: "gitlab-one",
    connectionRevision: 1,
    forgeKind: "gitlab" as const,
    action,
    approval,
    idempotencyKey: "run-one:task-one:push",
    timestamp: NOW,
  };
}

function receipt(
  action: ExecutableForgeWriteAction,
  correlationKey: string,
): ForgeWriteReceipt {
  return {
    connection: {
      connectionId: "gitlab-one",
      revision: 1,
      kind: "gitlab",
    },
    actionKind: action.kind,
    repositoryExternalId: action.repositoryExternalId,
    correlationKey,
    externalObjectId: `${action.kind}-one`,
    status: "applied",
    observedAt: NOW,
  };
}

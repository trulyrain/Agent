import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApprovedForgeWriter } from "../forge/approved-forge-writer";
import { DurableForgeJournalV8 } from "../forge/durable-forge-journal-v8";
import {
  forgePayloadHash,
  type ForgeWriteAdapter,
} from "../forge/forge-write-contract";
import { AGENT_CLOUD_SCHEMA_V8_SQL } from "./agent-cloud-schema-v8";
import { DurableOrchestrationJournalV8 } from "./durable-orchestration-journal-v8";
import { ORCHESTRATION_PROTOCOL_VERSION } from "./orchestration-protocol-v1";

const NOW = "2026-07-25T10:00:00.000Z";
const databases: RawDatabase.Database[] = [];

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe("AC-05 first multi-Agent Run", () => {
  it("runs Local research and Codex coding in parallel, verifies, synthesizes evidence, and creates one approved draft", async () => {
    const database = new RawDatabase(":memory:");
    databases.push(database);
    database.pragma("foreign_keys = ON");
    database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
    const journal = new DurableOrchestrationJournalV8(database);
    journal.createRun({
      runId: "run-first",
      projectId: "project-one",
      threadId: "thread-one",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 100,
      timestamp: NOW,
    });
    journal.proposePlan(
      {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        runId: "run-first",
        revision: 1,
        proposedByAgentId: "main-agent",
        summary: "Research, implement, verify",
        tasks: [
          task("research", "researcher", []),
          task("code", "coder", []),
          task("verify", "verifier", ["research", "code"]),
        ],
      },
      NOW,
    );
    journal.approvePlan("run-first", 1, NOW);

    runAttempt(journal, "research", 2, "local-research", "provider", 10);
    runAttempt(journal, "code", 2, "codex-code", "runtime", 20);
    runAttempt(journal, "verify", 3, "codex-verify", "runtime", 10);
    expect(
      journal.completeRun({
        runId: "run-first",
        finalEvidenceHash: "f".repeat(64),
        timestamp: NOW,
      }),
    ).toBe(true);

    const remoteCalls = vi.fn(async () => ({
      connection: {
        connectionId: "gitlab-one",
        revision: 1,
        kind: "gitlab" as const,
      },
      actionKind: "draft-change-request" as const,
      repositoryExternalId: "42",
      correlationKey: "",
      externalObjectId: "5",
      status: "applied" as const,
      observedAt: NOW,
    }));
    const adapter = {
      connection: {
        connectionId: "gitlab-one",
        revision: 1,
        kind: "gitlab" as const,
      },
      execute: vi.fn(async (action, correlationKey) => ({
        ...(await remoteCalls()),
        actionKind: action.kind,
        repositoryExternalId: action.repositoryExternalId,
        correlationKey,
      })),
      reconcile: vi.fn(async () => undefined),
    } satisfies ForgeWriteAdapter;
    const action = {
      kind: "draft-change-request" as const,
      repositoryExternalId: "42",
      sourceBranch: "ari/run-first/code",
      targetBranch: "main",
      title: "Ari Work result",
      description: "Verified evidence",
      targetProtected: true,
    };
    const writer = new ApprovedForgeWriter(
      new DurableForgeJournalV8(database),
      adapter,
    );
    const forgeResult = await writer.execute({
      actionId: "forge-action-one",
      projectId: "project-one",
      runId: "run-first",
      connectionId: "gitlab-one",
      connectionRevision: 1,
      forgeKind: "gitlab",
      action,
      approval: {
        approvalId: "approval-one",
        actionKind: action.kind,
        payloadHash: forgePayloadHash(action),
        riskLevel: "R2",
        approvedBy: "user-one",
        approvedAt: "2026-07-25T09:59:00.000Z",
        expiresAt: "2026-07-25T10:10:00.000Z",
      },
      idempotencyKey: "run-first:draft-change-request",
      timestamp: NOW,
    });
    expect(forgeResult.state).toBe("applied");
    expect(adapter.execute).toHaveBeenCalledTimes(1);

    const snapshot = journal.snapshot("run-first")!;
    expect(snapshot.run).toMatchObject({
      state: "completed",
      final_evidence_hash: "f".repeat(64),
      budget_reserved_microusd: 0,
      budget_settled_microusd: 40,
    });
    expect(
      (snapshot.attempts as Array<Record<string, unknown>>).map(
        (attempt) => ({
          agent: attempt.agent_definition_id,
          provider: attempt.provider_connection_id,
          model: attempt.model_profile_id,
          state: attempt.state,
        }),
      ),
    ).toEqual(expect.arrayContaining([
      {
        agent: "agent-research",
        provider: "provider-local-research",
        model: "model-local-research",
        state: "completed",
      },
      {
        agent: "agent-code",
        provider: "provider-codex-code",
        model: "model-codex-code",
        state: "completed",
      },
      {
        agent: "agent-verify",
        provider: "provider-codex-verify",
        model: "model-codex-verify",
        state: "completed",
      },
    ]));
    expect(snapshot.usage).toHaveLength(6);
  });

  it("records unavailable usage and releases the exact reservation on cancel", () => {
    const database = new RawDatabase(":memory:");
    databases.push(database);
    database.pragma("foreign_keys = ON");
    database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
    const journal = new DurableOrchestrationJournalV8(database);
    journal.createRun({
      runId: "run-cancel",
      projectId: "project-one",
      threadId: "thread-one",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 10,
      timestamp: NOW,
    });
    journal.proposePlan(
      {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        runId: "run-cancel",
        revision: 1,
        proposedByAgentId: "main-agent",
        summary: "Cancel",
        tasks: [task("research", "researcher", [])],
      },
      NOW,
    );
    journal.approvePlan("run-cancel", 1, NOW);
    reserve(journal, "run-cancel", "research", 2, "local", 10);
    expect(journal.cancelRun({ runId: "run-cancel", timestamp: NOW })).toEqual({
      attempts: 1,
      tasks: 1,
      cancelled: true,
    });
    const snapshot = journal.snapshot("run-cancel")!;
    expect(snapshot.run).toMatchObject({
      state: "cancelled",
      budget_reserved_microusd: 0,
    });
    expect(
      (snapshot.usage as Array<Record<string, unknown>>).find(
        (entry) => entry.state === "settled",
      ),
    ).toMatchObject({
      source: "unavailable",
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
    });
  });

  it("fails active work durably and releases reserved usage without a success claim", () => {
    const database = new RawDatabase(":memory:");
    databases.push(database);
    database.pragma("foreign_keys = ON");
    database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
    const journal = new DurableOrchestrationJournalV8(database);
    journal.createRun({
      runId: "run-fail",
      projectId: "project-one",
      threadId: "thread-one",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 10,
      timestamp: NOW,
    });
    journal.proposePlan(
      {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        runId: "run-fail",
        revision: 1,
        proposedByAgentId: "main-agent",
        summary: "Fail safely",
        tasks: [task("research", "researcher", [])],
      },
      NOW,
    );
    journal.approvePlan("run-fail", 1, NOW);
    reserve(journal, "run-fail", "research", 2, "local", 10);
    expect(journal.failRun({
      runId: "run-fail",
      failureCode: "provider_failed",
      failureEvidenceHash: "e".repeat(64),
      timestamp: NOW,
    })).toEqual({ attempts: 1, tasks: 1, failed: true });
    const snapshot = journal.snapshot("run-fail")!;
    expect(snapshot.run).toMatchObject({
      state: "failed",
      final_evidence_hash: "e".repeat(64),
      budget_reserved_microusd: 0,
    });
    expect(snapshot.attempts).toEqual([
      expect.objectContaining({
        state: "cancelled",
        failure_code: "provider_failed",
      }),
    ]);
  });

  it("reassigns a failed task to an eligible fallback and preserves both attempt records", () => {
    const database = new RawDatabase(":memory:");
    databases.push(database);
    database.pragma("foreign_keys = ON");
    database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
    const journal = new DurableOrchestrationJournalV8(database);
    journal.createRun({
      runId: "run-fallback",
      projectId: "project-one",
      threadId: "thread-one",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 20,
      timestamp: NOW,
    });
    journal.proposePlan(
      {
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        runId: "run-fallback",
        revision: 1,
        proposedByAgentId: "main-agent",
        summary: "Fallback",
        tasks: [task("research", "researcher", [])],
      },
      NOW,
    );
    journal.approvePlan("run-fallback", 1, NOW);
    const first = reserve(
      journal,
      "run-fallback",
      "research",
      2,
      "local-primary",
      10,
    );
    journal.markDispatched(
      first.attempt.attemptId,
      first.attempt.dispatchId,
      1,
      NOW,
    );
    journal.markRunning(
      first.attempt.attemptId,
      first.attempt.dispatchId,
      1,
      NOW,
    );
    expect(
      journal.failAttempt({
        attemptId: first.attempt.attemptId,
        dispatchId: first.attempt.dispatchId,
        schedulerEpoch: 1,
        failureCode: "provider_retryable",
        timestamp: NOW,
      }),
    ).toEqual({ accepted: true, retryable: true });
    journal.settleUsage({
      usageId: "settled-primary-failure",
      attemptId: first.attempt.attemptId,
      source: "unavailable",
      costMicrousd: 0,
      timestamp: NOW,
    });
    const second = reserve(
      journal,
      "run-fallback",
      "research",
      5,
      "local-fallback",
      10,
    );
    expect(second.route.selected.profileId).toBe("local-fallback");
    const snapshot = journal.snapshot("run-fallback")!;
    expect(snapshot.attempts).toHaveLength(2);
    expect(snapshot.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "failed",
          failure_code: "provider_retryable",
          model_profile_id: "model-local-primary",
        }),
        expect.objectContaining({
          state: "reserved",
          model_profile_id: "model-local-fallback",
        }),
      ]),
    );
  });
});

function task(
  taskId: string,
  role: string,
  dependsOn: string[],
) {
  return {
    taskId,
    title: taskId,
    role,
    dependsOn,
    requiredCapabilities:
      role === "researcher" ? ["web-search"] : ["workspace"],
    privacyClass: "internal" as const,
    completionAuthority: "specialist" as const,
    maxAttempts: 2,
  };
}

function runAttempt(
  journal: DurableOrchestrationJournalV8,
  taskId: string,
  taskVersion: number,
  profile: string,
  usageSource: "provider" | "runtime",
  cost: number,
) {
  const value = reserve(
    journal,
    "run-first",
    taskId,
    taskVersion,
    profile,
    cost,
  );
  journal.markDispatched(
    value.attempt.attemptId,
    value.attempt.dispatchId,
    1,
    NOW,
  );
  journal.markRunning(
    value.attempt.attemptId,
    value.attempt.dispatchId,
    1,
    NOW,
  );
  journal.completeAttempt({
    attemptId: value.attempt.attemptId,
    dispatchId: value.attempt.dispatchId,
    schedulerEpoch: 1,
    evidenceHash: "c".repeat(64),
    timestamp: NOW,
  });
  journal.settleUsage({
    usageId: `settled-${taskId}`,
    attemptId: value.attempt.attemptId,
    source: usageSource,
    inputTokens: 10,
    outputTokens: 10,
    totalTokens: 20,
    costMicrousd: cost,
    timestamp: NOW,
  });
}

function reserve(
  journal: DurableOrchestrationJournalV8,
  runId: string,
  taskId: string,
  taskVersion: number,
  profile: string,
  cost: number,
) {
  const capability = taskId === "research" ? "web-search" : "workspace";
  return journal.reserveAttempt({
    attemptId: `attempt-${taskId}-${profile}`,
    dispatchId: `dispatch-${taskId}-${profile}`,
    runId,
    planRevision: 1,
    taskId,
    expectedTaskVersion: taskVersion,
    agentDefinitionId: `agent-${taskId}`,
    agentDefinitionRevision: 1,
    reasoningEffort: "high",
    routeRequest: {
      requiredCapabilities: [capability],
      privacyClass: "internal",
      localOnly: profile.startsWith("local"),
      reasoningEffort: "high",
      policy: "balanced",
      budgetRemainingMicrousd: cost,
      manualProfileId: profile,
    },
    routeCandidates: [
      {
        profileId: profile,
        providerConnectionId: `provider-${profile}`,
        providerConnectionRevision: 1,
        modelProfileId: `model-${profile}`,
        modelProfileRevision: 1,
        model: profile,
        capabilities: [capability],
        maximumPrivacyClass: "restricted",
        local: profile.startsWith("local"),
        enabled: true,
        health: "ready",
        circuit: "closed",
        quotaAvailable: true,
        concurrencyAvailable: true,
        estimatedCostMicrousd: cost,
        expectedLatencyMs: 10,
        reliabilityPermille: 990,
        reasoningEfforts: ["high"],
      },
    ],
    ownerHostId: "host-one",
    schedulerEpoch: 1,
    leaseExpiresAtMs: Date.parse(NOW) + 60_000,
    timestamp: NOW,
  });
}

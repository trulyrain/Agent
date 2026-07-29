import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_CLOUD_SCHEMA_V8_SQL,
} from "./agent-cloud-schema-v8";
import {
  DurableOrchestrationJournalV8,
} from "./durable-orchestration-journal-v8";
import { ORCHESTRATION_PROTOCOL_VERSION } from "./orchestration-protocol-v1";

const databases: RawDatabase.Database[] = [];
const NOW = "2026-07-25T06:00:00.000Z";

afterEach(() => {
  while (databases.length) databases.pop()!.close();
});

describe("DurableOrchestrationJournalV8", () => {
  it("blocks dispatch on a gate and advances a dependency only after authorized completion", () => {
    const journal = fixture();
    prepare(journal);
    journal.openGate({
      gateId: "gate-research",
      runId: "run-one",
      planRevision: 1,
      taskId: "research",
      gateKind: "approval",
      requestHash: "c".repeat(64),
      timestamp: NOW,
    });
    expect(() => reserve(journal, "research", 2, "attempt-one", "dispatch-one")).toThrow(
      /gate/i,
    );
    expect(
      journal.resolveGate({
        gateId: "gate-research",
        resolutionHash: "d".repeat(64),
        accepted: true,
        timestamp: NOW,
      }),
    ).toBe(true);
    const first = reserve(
      journal,
      "research",
      2,
      "attempt-one",
      "dispatch-one",
    );
    journal.markDispatched("attempt-one", "dispatch-one", 1, NOW);
    journal.markRunning("attempt-one", "dispatch-one", 1, NOW);
    expect(
      journal.completeAttempt({
        attemptId: "attempt-one",
        dispatchId: "dispatch-one",
        schedulerEpoch: 1,
        evidenceHash: "e".repeat(64),
        timestamp: NOW,
      }),
    ).toEqual({ accepted: true, taskState: "verifying" });
    expect(journal.taskState("run-one", 1, "code")).toBe("blocked");
    journal.authorizeTaskCompletion({
      runId: "run-one",
      planRevision: 1,
      taskId: "research",
      authority: "verifier",
      evidenceHash: "f".repeat(64),
      timestamp: NOW,
    });
    expect(journal.taskState("run-one", 1, "code")).toBe("ready");
    expect(first.route.selected.profileId).toBe("profile-local");
  });

  it("rejects stale completion and retries with a new dispatch without overwriting evidence", () => {
    const journal = fixture();
    prepare(journal, [task("research", [], "specialist")]);
    reserve(journal, "research", 2, "attempt-one", "dispatch-one");
    journal.markDispatched("attempt-one", "dispatch-one", 1, NOW);
    journal.markRunning("attempt-one", "dispatch-one", 1, NOW);
    expect(
      journal.failAttempt({
        attemptId: "attempt-one",
        dispatchId: "dispatch-one",
        schedulerEpoch: 1,
        failureCode: "provider_retryable",
        timestamp: NOW,
      }),
    ).toEqual({ accepted: true, retryable: true });
    reserve(journal, "research", 5, "attempt-two", "dispatch-two");
    journal.markDispatched("attempt-two", "dispatch-two", 2, NOW);
    journal.markRunning("attempt-two", "dispatch-two", 2, NOW);
    expect(
      journal.completeAttempt({
        attemptId: "attempt-one",
        dispatchId: "dispatch-one",
        schedulerEpoch: 1,
        evidenceHash: "a".repeat(64),
        timestamp: NOW,
      }).accepted,
    ).toBe(false);
    expect(journal.taskState("run-one", 1, "research")).toBe("running");
    expect(
      journal.completeAttempt({
        attemptId: "attempt-two",
        dispatchId: "dispatch-two",
        schedulerEpoch: 2,
        evidenceHash: "b".repeat(64),
        timestamp: NOW,
      }).accepted,
    ).toBe(true);
  });

  it("enforces exact budget reservation and records unavailable usage without invented tokens", () => {
    const journal = fixture();
    prepare(journal, [task("research", [], "specialist")], 100);
    reserve(journal, "research", 2, "attempt-one", "dispatch-one", 100);
    journal.settleUsage({
      usageId: "usage-settle-one",
      attemptId: "attempt-one",
      source: "unavailable",
      costMicrousd: 80,
      timestamp: NOW,
    });
    expect(() =>
      journal.settleUsage({
        usageId: "usage-overrun",
        attemptId: "attempt-one",
        source: "provider",
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        costMicrousd: 101,
        timestamp: NOW,
      }),
    ).toThrow(/reservation/i);
  });

  it("normalizes active work to interrupted on restart and never auto-dispatches it", () => {
    const journal = fixture();
    prepare(journal, [task("research", [], "specialist")]);
    reserve(journal, "research", 2, "attempt-one", "dispatch-one");
    journal.markDispatched("attempt-one", "dispatch-one", 1, NOW);
    journal.markRunning("attempt-one", "dispatch-one", 1, NOW);
    expect(journal.interruptActiveOnRestart(NOW)).toEqual({
      attempts: 1,
      tasks: 1,
      runs: 1,
    });
    expect(journal.attempt("attempt-one")?.state).toBe("interrupted");
    expect(journal.taskState("run-one", 1, "research")).toBe(
      "interrupted",
    );
  });
});

function fixture() {
  const database = new RawDatabase(":memory:");
  databases.push(database);
  database.pragma("foreign_keys = ON");
  database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
  return new DurableOrchestrationJournalV8(database);
}

function prepare(
  journal: DurableOrchestrationJournalV8,
  tasks = [
    task("research", [], "verifier"),
    task("code", ["research"], "verifier"),
  ],
  budgetLimitMicrousd = 1_000,
) {
  journal.createRun({
    runId: "run-one",
    projectId: "project-one",
    threadId: "thread-one",
    requestHash: "a".repeat(64),
    policySnapshotHash: "b".repeat(64),
    budgetLimitMicrousd,
    timestamp: NOW,
  });
  journal.proposePlan(
    {
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      runId: "run-one",
      revision: 1,
      proposedByAgentId: "main-agent",
      summary: "Plan",
      tasks,
    },
    NOW,
  );
  journal.approvePlan("run-one", 1, NOW);
}

function task(
  taskId: string,
  dependsOn: string[],
  completionAuthority: "specialist" | "verifier" | "main-agent",
) {
  return {
    taskId,
    title: taskId,
    role: taskId === "code" ? "coder" : "researcher",
    dependsOn,
    requiredCapabilities: ["web-search"],
    privacyClass: "internal" as const,
    completionAuthority,
    maxAttempts: 2,
  };
}

function reserve(
  journal: DurableOrchestrationJournalV8,
  taskId: string,
  expectedTaskVersion: number,
  attemptId: string,
  dispatchId: string,
  estimatedCostMicrousd = 10,
) {
  const epoch = attemptId.endsWith("two") ? 2 : 1;
  return journal.reserveAttempt({
    attemptId,
    dispatchId,
    runId: "run-one",
    planRevision: 1,
    taskId,
    expectedTaskVersion,
    agentDefinitionId: `agent-${taskId}`,
    agentDefinitionRevision: 1,
    reasoningEffort: "high",
    routeRequest: {
      requiredCapabilities: ["web-search"],
      privacyClass: "internal",
      localOnly: true,
      reasoningEffort: "high",
      policy: "balanced",
      budgetRemainingMicrousd: estimatedCostMicrousd,
    },
    routeCandidates: [
      {
        profileId: "profile-local",
        providerConnectionId: "provider-local",
        providerConnectionRevision: 1,
        modelProfileId: "model-local",
        modelProfileRevision: 1,
        model: "local-model",
        capabilities: ["web-search"],
        maximumPrivacyClass: "restricted",
        local: true,
        enabled: true,
        health: "ready",
        circuit: "closed",
        quotaAvailable: true,
        concurrencyAvailable: true,
        estimatedCostMicrousd,
        expectedLatencyMs: 100,
        reliabilityPermille: 900,
        reasoningEfforts: ["high"],
      },
    ],
    ownerHostId: "host-one",
    schedulerEpoch: epoch,
    leaseExpiresAtMs: Date.parse(NOW) + 60_000,
    timestamp: NOW,
  });
}

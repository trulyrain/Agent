import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AGENT_CLOUD_SCHEMA_V8_SQL } from
  "../orchestration/agent-cloud-schema-v8";
import { DurableOrchestrationJournalV8 } from
  "../orchestration/durable-orchestration-journal-v8";
import { ORCHESTRATION_PROTOCOL_VERSION } from
  "../orchestration/orchestration-protocol-v1";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { assistantSchedulePolicySnapshotHash } from
  "./assistant-schedule-policy";
import { AssistantScheduleRequestStore } from
  "./assistant-schedule-request-store";

const roots: string[] = [];
const rawDatabases: RawDatabase.Database[] = [];
let openAgentDatabase: AgentHostDatabase | undefined;
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const SCOPE = {
  project: { version: 0, eligibilityHash: "e".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "f".repeat(64),
    projectId: PROJECT_ID,
  },
};
const COMPOSITION_CORE = {
  schemaVersion: 1 as const,
  snapshotId: "snapshot:operational-canary",
  routingPolicy: "balanced" as const,
  budgetLimitMicrousd: 100,
  assignments: ["main", "verifier", "researcher"].map((role) => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 1,
    packageDigestSha256: "c".repeat(64),
    providerConnectionId: "provider:canary",
    providerConnectionRevision: 1,
    modelProfileId: "model:canary",
    modelProfileRevision: 1,
    reasoningEffort: "low" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "d".repeat(64),
  })),
  capturedAt: "2026-01-01T00:00:00.000Z",
};
const COMPOSITION = {
  ...COMPOSITION_CORE,
  policySnapshotHash: assistantSchedulePolicySnapshotHash(COMPOSITION_CORE),
};

afterEach(async () => {
  try {
    openAgentDatabase?.close();
  } catch {
    // A completed canary may already have closed the exact handle.
  }
  openAgentDatabase = undefined;
  while (rawDatabases.length > 0) rawDatabases.pop()!.close();
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("AC-10G operational canary", () => {
  it("survives 90 scheduled days, restart/takeover, backward clock and a long-offline jump without duplicates", async () => {
    const root = await temporaryRoot("ari-schedule-operational-");
    const databasePath = path.join(root, "host.sqlite");
    const requestRoot = path.join(root, "requests");
    const secret = `ARI_SCHEDULE_SECRET_${"x".repeat(48)}`;
    const secretBytes = Buffer.from(secret, "utf8");
    let database = new AgentHostDatabase(databasePath);
    openAgentDatabase = database;
    const binding = database.assistantScheduleRequestNamespaceBinding();
    const requestStore = new AssistantScheduleRequestStore(
      path.join(requestRoot, "databases", binding.namespaceId),
      undefined,
      undefined,
      { ownerId: binding.namespaceId, legacyRoot: requestRoot },
    );
    const request = await requestStore.put(secretBytes);
    secretBytes.fill(0);
    let journal = new AssistantScheduleJournal(database);
    const created = journal.create({
      idempotencyKey: "schedule:create:operational-canary",
      scheduleId: "schedule:operational-canary",
      displayName: "Operational canary",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request,
      scopeCommitment: SCOPE,
      composition: COMPOSITION,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
        dstGapPolicy: "skip",
        dstOverlapPolicy: "earlier",
      },
      misfirePolicy: "run-once",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    journal.activate({
      idempotencyKey: "schedule:activate:operational-canary",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: "2026-01-01T00:00:00.000Z",
    });

    const dispatchedJobIds = new Set<string>();
    for (let day = 0; day < 90; day += 1) {
      const current = journal.get(created.schedule.scheduleId)!;
      const dueMs = Date.parse(current.nextRunAt!);
      const beforeDue = new Date(dueMs - 60_000).toISOString();
      const nowMs = day === 45
        ? dueMs + (7 * 24 * 60 * 60 * 1_000)
        : dueMs;
      const ownerId = `host-operational-${day}`;
      const stale = database.acquireLease(
        "scheduler",
        `stale-${day}`,
        1_000,
        nowMs - 1_001,
      );
      expect(stale.acquired).toBe(true);
      const lease = database.acquireLease(
        "scheduler",
        ownerId,
        60_000,
        nowMs,
      );
      expect(lease).toMatchObject({ acquired: true, epoch: stale.epoch! + 1 });
      expect(journal.dispatchDue({
        schedulerLeaseName: "scheduler",
        ownerId,
        schedulerEpoch: lease.epoch!,
        now: beforeDue,
      })).toEqual([]);

      const result = journal.dispatchDue({
        schedulerLeaseName: "scheduler",
        ownerId,
        schedulerEpoch: lease.epoch!,
        now: new Date(nowMs).toISOString(),
        misfireGraceMs: 60_000,
      });
      expect(result).toHaveLength(1);
      expect(result[0]!.outcome).toBe("dispatched");
      const jobId = result[0]!.job!.jobId;
      expect(dispatchedJobIds.has(jobId)).toBe(false);
      dispatchedJobIds.add(jobId);
      expect(journal.dispatchDue({
        schedulerLeaseName: "scheduler",
        ownerId,
        schedulerEpoch: lease.epoch!,
        now: new Date(nowMs).toISOString(),
        misfireGraceMs: 60_000,
      })).toEqual([]);
      const claimed = database.claimJobsByType({
        jobType: "assistant.schedule.dispatch",
        schedulerLeaseName: "scheduler",
        ownerId,
        epoch: lease.epoch!,
        nowMs,
        jobLeaseMs: 30_000,
      });
      expect(claimed.map((job) => job.jobId)).toContain(jobId);
      expect(database.completeJob({
        jobId,
        schedulerLeaseName: "scheduler",
        ownerId,
        epoch: lease.epoch!,
        nowMs,
      })).toBe(true);

      if ((day + 1) % 15 === 0 && day < 89) {
        database.close();
        openAgentDatabase = undefined;
        database = new AgentHostDatabase(databasePath);
        openAgentDatabase = database;
        expect(database.assistantScheduleRequestNamespaceId())
          .toBe(binding.namespaceId);
        journal = new AssistantScheduleJournal(database);
      }
    }

    expect(dispatchedJobIds).toHaveLength(90);
    const publicState = JSON.stringify(journal.get(created.schedule.scheduleId));
    expect(publicState).not.toContain(secret);
    database.close();
    openAgentDatabase = undefined;
    const databaseBytes = await readFile(databasePath);
    expect(databaseBytes.includes(Buffer.from(secret, "utf8"))).toBe(false);
    const restoredSecret = await requestStore.get(
      request.blobRef,
      request.sha256,
      request.byteCount,
    );
    expect(restoredSecret).toEqual(Buffer.from(secret, "utf8"));
    restoredSecret.fill(0);
  });

  it("blocks the next Agent attempt at the exact settled budget boundary", () => {
    const database = new RawDatabase(":memory:");
    rawDatabases.push(database);
    database.pragma("foreign_keys = ON");
    database.exec(AGENT_CLOUD_SCHEMA_V8_SQL);
    const journal = new DurableOrchestrationJournalV8(database);
    const timestamp = "2026-01-01T00:00:00.000Z";
    journal.createRun({
      runId: "run-budget-canary",
      projectId: "project-budget-canary",
      threadId: "thread-budget-canary",
      requestHash: "a".repeat(64),
      policySnapshotHash: "b".repeat(64),
      budgetLimitMicrousd: 100,
      timestamp,
    });
    journal.proposePlan({
      protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      runId: "run-budget-canary",
      revision: 1,
      proposedByAgentId: "agent:main",
      summary: "Budget boundary",
      tasks: ["first", "second"].map((taskId) => ({
        taskId,
        title: taskId,
        role: "researcher",
        dependsOn: [],
        requiredCapabilities: ["text"],
        privacyClass: "internal" as const,
        completionAuthority: "specialist" as const,
        maxAttempts: 1,
      })),
    }, timestamp);
    journal.approvePlan("run-budget-canary", 1, timestamp);
    journal.reserveAttempt(reservation("first", 2, "first", 100, 100));
    journal.settleUsage({
      usageId: "usage:first",
      attemptId: "attempt:first",
      source: "unavailable",
      costMicrousd: 100,
      timestamp,
    });
    expect(() => journal.reserveAttempt(
      reservation("second", 2, "second", 1, 1),
    )).toThrow(expect.objectContaining({ code: "budget_exhausted" }));
    expect(journal.snapshot("run-budget-canary")!.attempts).toHaveLength(1);
  });
});

function reservation(
  taskId: string,
  expectedTaskVersion: number,
  suffix: string,
  estimatedCostMicrousd: number,
  budgetRemainingMicrousd: number,
) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return {
    attemptId: `attempt:${suffix}`,
    dispatchId: `dispatch:${suffix}`,
    runId: "run-budget-canary",
    planRevision: 1,
    taskId,
    expectedTaskVersion,
    agentDefinitionId: "agent:researcher",
    agentDefinitionRevision: 1,
    reasoningEffort: "low" as const,
    routeRequest: {
      requiredCapabilities: ["text"],
      privacyClass: "internal" as const,
      localOnly: true,
      reasoningEffort: "low" as const,
      policy: "balanced" as const,
      budgetRemainingMicrousd,
      manualProfileId: "model:canary",
    },
    routeCandidates: [{
      profileId: "model:canary",
      providerConnectionId: "provider:canary",
      providerConnectionRevision: 1,
      modelProfileId: "model:canary",
      modelProfileRevision: 1,
      model: "canary-model",
      capabilities: ["text"],
      maximumPrivacyClass: "restricted" as const,
      local: true,
      enabled: true,
      health: "ready" as const,
      circuit: "closed" as const,
      quotaAvailable: true,
      concurrencyAvailable: true,
      estimatedCostMicrousd,
      expectedLatencyMs: 1,
      reliabilityPermille: 1_000,
      reasoningEfforts: ["low" as const],
    }],
    ownerHostId: "host-budget-canary",
    schedulerEpoch: 1,
    leaseExpiresAtMs: Date.parse(timestamp) + 60_000,
    timestamp,
  };
}

async function temporaryRoot(prefix: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

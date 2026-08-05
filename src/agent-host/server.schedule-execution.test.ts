import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import { AssistantScheduleRequestStore } from "./schedules/assistant-schedule-request-store";
import {
  ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
  ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
  type AssistantScheduleExecutionJob,
} from "./schedules/assistant-schedule-protocol";
import { AgentHostServer } from "./server";

const roots: string[] = [];
const CONSUMER = ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID;
const SOURCE_ONE = `assistant-schedule:${"1".repeat(64)}`;
const SOURCE_TWO = `assistant-schedule:${"2".repeat(64)}`;
const SOURCE_PROVENANCE = `assistant-schedule:${"3".repeat(64)}`;
const SOURCE_TAMPER = `assistant-schedule:${"4".repeat(64)}`;
const RUN_ONE = scheduledRunId(SOURCE_ONE);
const RUN_TWO = scheduledRunId(SOURCE_TWO);
const RUN_PROVENANCE = scheduledRunId(SOURCE_PROVENANCE);
const EXECUTION_ONE = scheduledExecutionJobId(SOURCE_ONE);
const EXECUTION_TWO = scheduledExecutionJobId(SOURCE_TWO);
const EXECUTION_PROVENANCE = scheduledExecutionJobId(SOURCE_PROVENANCE);
const EXECUTION_TAMPER = scheduledExecutionJobId(SOURCE_TAMPER);

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("AC-10D scheduled execution handoff RPC", () => {
  it("claims only execution jobs and fences renew, defer, and ack by exact attempt", async () => {
    const fixture = await hostFixture();
    try {
      const requestBytes = Buffer.from(
        "private scheduled research request",
        "utf8",
      );
      const requestRef = await fixture.requestStore.put(requestBytes);
      const firstExecution = execution(SOURCE_ONE, requestRef);
      seedCompletedDispatch(fixture.database, firstExecution);
      fixture.database.enqueueJob({
        jobId: EXECUTION_ONE,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: firstExecution,
        recoveryPolicy: "retry",
      });
      fixture.database.enqueueJob({
        jobId: "runtime:unrelated",
        jobType: "runtime.session.start",
        payload: { sessionId: "runtime:unrelated" },
        recoveryPolicy: "interrupt",
      });

      const claimed = await fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      });
      expect(claimed.executions).toHaveLength(1);
      expect(claimed.executions[0]).toMatchObject({
        jobId: EXECUTION_ONE,
        attemptCount: 1,
        execution: {
          runId: RUN_ONE,
          projectId: "11111111-1111-4111-8111-111111111111",
          threadId: "22222222-2222-4222-8222-222222222222",
        },
      });
      expect(await fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      })).toMatchObject({ executions: [] });
      expect(fixture.database.getJob("runtime:unrelated")).toMatchObject({
        state: "queued",
        attemptCount: 0,
      });
      const loaded = await fixture.client.readScheduledExecutionRequest({
        consumerId: CONSUMER,
        jobId: EXECUTION_ONE,
        attemptCount: 1,
        expectedSha256: requestRef.sha256,
        expectedByteCount: requestRef.byteCount,
      });
      expect(loaded.toString("utf8")).toBe(
        "private scheduled research request",
      );
      loaded.fill(0);
      await expect(fixture.client.readScheduledExecutionRequest({
        consumerId: CONSUMER,
        jobId: EXECUTION_ONE,
        attemptCount: 2,
        expectedSha256: requestRef.sha256,
        expectedByteCount: requestRef.byteCount,
      })).rejects.toMatchObject({
        code: "schedule_execution_claim_changed",
        status: 409,
      });

      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_ONE,
        attemptCount: 2,
      })).rejects.toMatchObject({
        code: "schedule_execution_claim_changed",
        status: 409,
      });
      const renewed = await fixture.client.renewScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_ONE,
        attemptCount: 1,
        leaseMs: 60_000,
      });
      expect(Date.parse(renewed.claimExpiresAt)).toBeGreaterThan(Date.now());
      const deferred = await fixture.client.deferScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_ONE,
        attemptCount: 1,
        retryDelayMs: 60_000,
        failureCode: "provider-temporarily-unavailable",
      });
      expect(deferred).toMatchObject({
        deferred: true,
        failureCode: "provider-temporarily-unavailable",
      });
      expect(fixture.database.getJob(EXECUTION_ONE)).toMatchObject({
        state: "queued",
        attemptCount: 1,
      });

      const secondExecution = execution(
        SOURCE_TWO,
        requestRef,
      );
      seedCompletedDispatch(fixture.database, secondExecution);
      fixture.database.enqueueJob({
        jobId: EXECUTION_TWO,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: secondExecution,
        recoveryPolicy: "retry",
      });
      seedFailedRun(fixture.database, secondExecution);
      const second = await fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      });
      expect(second.executions[0]).toMatchObject({
        jobId: EXECUTION_TWO,
        attemptCount: 1,
      });
      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_TWO,
        attemptCount: 1,
      })).resolves.toEqual({ acknowledged: true });
      expect(fixture.database.getJob(EXECUTION_TWO)).toMatchObject({
        state: "completed",
        attemptCount: 1,
      });
      expect(fixture.server.service.assistantNotifications.list()).toMatchObject([
        {
          kind: "failed",
          outcomeCode: "failed",
          source: { runId: RUN_TWO },
        },
      ]);
      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_TWO,
        attemptCount: 1,
      })).rejects.toMatchObject({
        code: "schedule_execution_claim_changed",
        status: 409,
      });
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("rejects an ACK when durable Run provenance differs from the frozen execution", async () => {
    const fixture = await hostFixture();
    try {
      const requestRef = await fixture.requestStore.put(
        Buffer.from("private provenance test request", "utf8"),
      );
      const scheduled = execution(
        SOURCE_PROVENANCE,
        requestRef,
      );
      seedCompletedDispatch(fixture.database, scheduled);
      fixture.database.enqueueJob({
        jobId: EXECUTION_PROVENANCE,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: scheduled,
        recoveryPolicy: "retry",
      });
      seedFailedRun(fixture.database, {
        ...scheduled,
        projectId: "33333333-3333-4333-8333-333333333333",
      });
      const claimed = await fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      });
      expect(claimed.executions).toMatchObject([{
        jobId: EXECUTION_PROVENANCE,
        attemptCount: 1,
      }]);

      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: EXECUTION_PROVENANCE,
        attemptCount: 1,
      })).rejects.toMatchObject({
        code: "schedule_execution_not_terminal",
        status: 409,
      });
      expect(fixture.database.getJob(EXECUTION_PROVENANCE))
        .toMatchObject({ state: "running", attemptCount: 1 });
      expect(fixture.server.service.assistantNotifications.list()).toEqual([]);
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("does not expose an execution whose schedule provenance differs from its sealed dispatch", async () => {
    const fixture = await hostFixture();
    try {
      const requestRef = await fixture.requestStore.put(
        Buffer.from("private dispatch provenance test request", "utf8"),
      );
      const canonical = execution(SOURCE_TAMPER, requestRef);
      seedCompletedDispatch(fixture.database, canonical);
      const tampered = { ...canonical, scheduleId: "schedule:tampered" };
      fixture.database.enqueueJob({
        jobId: EXECUTION_TAMPER,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: tampered,
        recoveryPolicy: "retry",
      });
      await expect(fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      })).rejects.toMatchObject({
        code: "schedule_execution_not_terminal",
        status: 409,
      });
      expect(fixture.database.getJob(EXECUTION_TAMPER))
        .toMatchObject({ state: "running", attemptCount: 1 });
      expect(fixture.server.service.assistantNotifications.list()).toEqual([]);
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });
});

async function hostFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-execution-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
  const requestDirectory = path.join(root, "assistant-schedules");
  const namespaceId = database.assistantScheduleRequestNamespaceId();
  const requestStore = new AssistantScheduleRequestStore(
    path.join(requestDirectory, "databases", namespaceId),
    undefined,
    undefined,
    { ownerId: namespaceId, legacyRoot: requestDirectory },
  );
  const token = "s".repeat(48);
  const server = new AgentHostServer({
    database,
    token,
    hostId: "host-scheduled-execution",
    port: 0,
    assistantScheduleRequestDirectory: requestDirectory,
  });
  await server.start();
  return {
    database,
    requestStore,
    server,
    client: new AgentHostClient({ baseUrl: server.url, token }),
  };
}

function seedFailedRun(
  database: AgentHostDatabase,
  scheduled: AssistantScheduleExecutionJob,
) {
  const journal = database.orchestrationJournalV8();
  journal.createRun({
    runId: scheduled.runId,
    projectId: scheduled.projectId,
    threadId: scheduled.threadId,
    requestHash: scheduled.request.sha256,
    policySnapshotHash: scheduled.composition.policySnapshotHash,
    timestamp: "2026-08-05T00:00:02.000Z",
  });
  journal.failRun({
    runId: scheduled.runId,
    failureCode: "scheduled-test-failure",
    failureEvidenceHash: "e".repeat(64),
    timestamp: "2026-08-05T00:00:03.000Z",
  });
}

function execution(
  sourceJobId: string,
  request: AssistantScheduleExecutionJob["request"],
): AssistantScheduleExecutionJob {
  return {
    schemaVersion: 1,
    sourceJobId,
    runId: scheduledRunId(sourceJobId),
    scheduleId: "schedule:daily-research",
    scheduleVersion: 2,
    projectId: "11111111-1111-4111-8111-111111111111",
    threadId: "22222222-2222-4222-8222-222222222222",
    mode: "work",
    request,
    composition: {
      schemaVersion: 1,
      snapshotId: "snapshot:daily-research",
      policySnapshotHash: "b".repeat(64),
      routingPolicy: "balanced",
      assignments: [
        {
          role: "main",
          agentDefinitionId: "agent:main",
          agentDefinitionRevision: 1,
          packageId: "package:main",
          packageCatalogVersion: 3,
          packageDigestSha256: "c".repeat(64),
          providerConnectionId: "provider:codex",
          providerConnectionRevision: 1,
          modelProfileId: "model:gpt",
          modelProfileRevision: 1,
          reasoningEffort: "medium",
          permissionPolicyId: "policy:main",
          permissionPolicyHash: "d".repeat(64),
        },
      ],
      capturedAt: "2026-08-04T00:30:00.000Z",
    },
    scheduledFor: "2026-08-05T00:00:00.000Z",
    composedAt: "2026-08-05T00:00:02.000Z",
  };
}

function seedCompletedDispatch(
  database: AgentHostDatabase,
  scheduled: AssistantScheduleExecutionJob,
) {
  const nowMs = Date.now();
  const lease = database.currentLease("scheduler", nowMs);
  if (!lease.ownerId || !lease.epoch) throw new Error("Scheduler lease is unavailable.");
  database.enqueueJob({
    jobId: scheduled.sourceJobId,
    jobType: "assistant.schedule.dispatch",
    payload: {
      schemaVersion: 1,
      scheduleId: scheduled.scheduleId,
      scheduleVersion: scheduled.scheduleVersion,
      projectId: scheduled.projectId,
      threadId: scheduled.threadId,
      mode: scheduled.mode,
      request: scheduled.request,
      composition: scheduled.composition,
      scheduledFor: scheduled.scheduledFor,
      enqueuedAt: scheduled.composedAt,
    },
    recoveryPolicy: "retry",
    availableAtMs: nowMs,
  });
  const claimed = database.claimJobsByType({
    jobType: "assistant.schedule.dispatch",
    schedulerLeaseName: "scheduler",
    ownerId: lease.ownerId,
    epoch: lease.epoch,
    nowMs,
    jobLeaseMs: 30_000,
  });
  if (claimed.length !== 1 || !database.completeJob({
    jobId: scheduled.sourceJobId,
    schedulerLeaseName: "scheduler",
    ownerId: lease.ownerId,
    epoch: lease.epoch,
    nowMs,
  })) {
    throw new Error("Source dispatch could not be sealed for the test.");
  }
}

function scheduledRunId(sourceJobId: string) {
  return `scheduled-run:${sha256(sourceJobId).slice(0, 48)}`;
}

function scheduledExecutionJobId(sourceJobId: string) {
  return `schedule-execution:${sha256(sourceJobId).slice(0, 48)}`;
}

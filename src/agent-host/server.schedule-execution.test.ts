import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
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
      fixture.database.enqueueJob({
        jobId: "schedule-execution:one",
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: execution(
          "schedule-execution:one",
          "scheduled-run:one",
          requestRef,
        ),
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
        jobId: "schedule-execution:one",
        attemptCount: 1,
        execution: {
          runId: "scheduled-run:one",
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
        jobId: "schedule-execution:one",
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
        jobId: "schedule-execution:one",
        attemptCount: 2,
        expectedSha256: requestRef.sha256,
        expectedByteCount: requestRef.byteCount,
      })).rejects.toMatchObject({
        code: "schedule_execution_claim_changed",
        status: 409,
      });

      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: "schedule-execution:one",
        attemptCount: 2,
      })).rejects.toMatchObject({
        code: "schedule_execution_claim_changed",
        status: 409,
      });
      const renewed = await fixture.client.renewScheduledExecution({
        consumerId: CONSUMER,
        jobId: "schedule-execution:one",
        attemptCount: 1,
        leaseMs: 60_000,
      });
      expect(Date.parse(renewed.claimExpiresAt)).toBeGreaterThan(Date.now());
      const deferred = await fixture.client.deferScheduledExecution({
        consumerId: CONSUMER,
        jobId: "schedule-execution:one",
        attemptCount: 1,
        retryDelayMs: 60_000,
        failureCode: "provider-temporarily-unavailable",
      });
      expect(deferred).toMatchObject({
        deferred: true,
        failureCode: "provider-temporarily-unavailable",
      });
      expect(fixture.database.getJob("schedule-execution:one")).toMatchObject({
        state: "queued",
        attemptCount: 1,
      });

      fixture.database.enqueueJob({
        jobId: "schedule-execution:two",
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: execution(
          "schedule-execution:two",
          "scheduled-run:two",
          requestRef,
        ),
        recoveryPolicy: "retry",
      });
      const second = await fixture.client.claimScheduledExecutions({
        consumerId: CONSUMER,
        limit: 1,
        leaseMs: 30_000,
      });
      expect(second.executions[0]).toMatchObject({
        jobId: "schedule-execution:two",
        attemptCount: 1,
      });
      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: "schedule-execution:two",
        attemptCount: 1,
      })).resolves.toEqual({ acknowledged: true });
      expect(fixture.database.getJob("schedule-execution:two")).toMatchObject({
        state: "completed",
        attemptCount: 1,
      });
      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: CONSUMER,
        jobId: "schedule-execution:two",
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
});

async function hostFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-execution-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
  const requestDirectory = path.join(root, "assistant-schedules");
  const requestStore = new AssistantScheduleRequestStore(requestDirectory);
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

function execution(
  sourceJobId: string,
  runId: string,
  request: AssistantScheduleExecutionJob["request"],
): AssistantScheduleExecutionJob {
  return {
    schemaVersion: 1,
    sourceJobId,
    runId,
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

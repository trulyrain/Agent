import { describe, expect, it, vi } from "vitest";

import {
  ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
  type AssistantScheduleExecutionClaimResult,
  type AssistantScheduleExecutionJob,
} from "@/agent-host/schedules/assistant-schedule-protocol";
import {
  ScheduledExecutionWorker,
  type ScheduledExecutionHostClient,
} from "./scheduled-execution-worker";

const execution: AssistantScheduleExecutionJob = {
  schemaVersion: 1,
  sourceJobId: "schedule-dispatch:test",
  runId: `scheduled-run:${"1".repeat(48)}`,
  scheduleId: "schedule:test",
  scheduleVersion: 2,
  projectId: "11111111-1111-4111-8111-111111111111",
  threadId: "22222222-2222-4222-8222-222222222222",
  mode: "work",
  request: {
    blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
    sha256: "a".repeat(64),
    byteCount: 24,
  },
  composition: {
    schemaVersion: 1,
    snapshotId: "snapshot:test",
    policySnapshotHash: "b".repeat(64),
    routingPolicy: "balanced",
    assignments: [{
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
    }],
    capturedAt: "2026-08-04T00:30:00.000Z",
  },
  scheduledFor: "2026-08-05T00:00:00.000Z",
  composedAt: "2026-08-05T00:00:02.000Z",
};

describe("ScheduledExecutionWorker", () => {
  it("executes one exact claim, acknowledges it, and zeroizes request bytes", async () => {
    const requestBytes = Buffer.from("scheduled request bytes!", "utf8");
    execution.request.byteCount = requestBytes.byteLength;
    const host = fakeHost(requestBytes);
    const execute = vi.fn(async ({ requestBytes: received }) => {
      expect(received.toString("utf8")).toBe("scheduled request bytes!");
    });
    const worker = new ScheduledExecutionWorker({ host, execute });

    await Promise.all([worker.runOnce(), worker.runOnce()]);

    expect(host.claimScheduledExecutions).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(host.acknowledgeScheduledExecution).toHaveBeenCalledWith({
      consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
      jobId: "schedule-execution:test",
      attemptCount: 1,
    });
    expect(host.deferScheduledExecution).not.toHaveBeenCalled();
    expect([...requestBytes]).toEqual(new Array(requestBytes.byteLength).fill(0));
  });

  it("defers a failed handler without persisting its exception detail", async () => {
    const requestBytes = Buffer.from("scheduled request bytes!", "utf8");
    execution.request.byteCount = requestBytes.byteLength;
    const host = fakeHost(requestBytes);
    const worker = new ScheduledExecutionWorker({
      host,
      execute: async () => {
        throw new Error("private provider failure detail");
      },
      retryDelayMs: 5_000,
    });

    await worker.runOnce();

    expect(host.acknowledgeScheduledExecution).not.toHaveBeenCalled();
    expect(host.deferScheduledExecution).toHaveBeenCalledWith({
      consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
      jobId: "schedule-execution:test",
      attemptCount: 1,
      retryDelayMs: 5_000,
      failureCode: "scheduled-executor-temporary-failure",
    });
    expect(JSON.stringify(host.deferScheduledExecution.mock.calls))
      .not.toContain("private provider failure detail");
    expect([...requestBytes]).toEqual(new Array(requestBytes.byteLength).fill(0));
  });
});

function fakeHost(requestBytes: Buffer) {
  const claimed: AssistantScheduleExecutionClaimResult = {
    consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
    executions: [{
      jobId: "schedule-execution:test",
      attemptCount: 1,
      claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      execution: structuredClone(execution),
    }],
  };
  return {
    claimScheduledExecutions: vi.fn(async () => claimed),
    readScheduledExecutionRequest: vi.fn(async () => requestBytes),
    renewScheduledExecution: vi.fn(async () => ({
      renewed: true as const,
      claimExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    acknowledgeScheduledExecution: vi.fn(async () => ({
      acknowledged: true as const,
    })),
    deferScheduledExecution: vi.fn(async (input) => ({
      deferred: true as const,
      nextAttemptAt: new Date(Date.now() + input.retryDelayMs).toISOString(),
      failureCode: input.failureCode,
    })),
  } satisfies ScheduledExecutionHostClient;
}

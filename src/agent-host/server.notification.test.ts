import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import {
  ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
  ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
  ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
  assistantNotificationDeliveryJobSchema,
} from "./schedules/assistant-notification-protocol";
import { notificationDeliveryJobId } from "./schedules/assistant-notification-journal";
import {
  ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
  ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
  type AssistantScheduleExecutionJob,
} from "./schedules/assistant-schedule-protocol";
import { AgentHostServer } from "./server";

const roots: string[] = [];
const SOURCE_JOB_ID = `assistant-schedule:${"4".repeat(64)}`;
const EXECUTION_JOB_ID = scheduledExecutionJobId(SOURCE_JOB_ID);
const SCHEDULED_RUN_ID = scheduledRunId(SOURCE_JOB_ID);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("AC-10E notification Host RPC", () => {
  it.each([
    {
      aggregateType: "assistant-notification",
      aggregateId: "assistant-notification:forged",
      eventType: "run.started",
    },
    {
      aggregateType: "assistant-notification-policy",
      aggregateId: "assistant-notification-policy:default",
      eventType: "assistant.notification.forged",
    },
    {
      aggregateType: "run",
      aggregateId: "run:forged-notification-event",
      eventType: "assistant.notification.forged",
    },
  ])("reserves notification state from generic RPC: $aggregateType/$eventType", async (attempt) => {
    const fixture = await hostFixture();
    try {
      await expect(fixture.client.rpc(
        "state.transition",
        {
          ...attempt,
          expectedVersion: 0,
          nextState: "unread",
          statePayload: { objective: "must not persist" },
          eventPayload: { result: "must not persist" },
        },
        `notification-forgery:${attempt.aggregateType}:${attempt.eventType}`,
      )).rejects.toMatchObject({ code: "conflict", status: 409 });
      expect(fixture.database.aggregateState(
        attempt.aggregateType,
        attempt.aggregateId,
      )).toBeUndefined();
      expect(JSON.stringify(fixture.database.listOutbox()))
        .not.toContain("must not persist");
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("atomically records terminal ACK and independently settles each channel", async () => {
    const fixture = await hostFixture();
    try {
      const policy = {
        idempotencyKey: "notification-policy:rpc:one",
        expectedVersion: 0,
        channels: { browser: true, desktop: true },
        quietHours: {
          enabled: false,
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timeZone: "UTC",
        },
        timestamp: new Date().toISOString(),
      } as const;
      expect(await fixture.client.updateAssistantNotificationPolicy(policy))
        .toMatchObject({ replayed: false, policy: { version: 1 } });
      expect(await fixture.client.updateAssistantNotificationPolicy(policy))
        .toMatchObject({ replayed: true, policy: { version: 1 } });

      const scheduled = execution();
      seedCompletedDispatch(fixture.database, scheduled, fixture.now());
      fixture.database.enqueueJob({
        jobId: EXECUTION_JOB_ID,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: scheduled,
        recoveryPolicy: "retry",
        availableAtMs: fixture.now(),
      });
      seedFailedRun(fixture.database, scheduled);
      const claim = await fixture.client.claimScheduledExecutions({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        limit: 1,
        leaseMs: 30_000,
      });
      expect(claim.executions).toHaveLength(1);
      await expect(fixture.client.acknowledgeScheduledExecution({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        jobId: EXECUTION_JOB_ID,
        attemptCount: 1,
      })).resolves.toEqual({ acknowledged: true });

      const listed = await fixture.client.listAssistantNotifications({ limit: 10 });
      expect(listed.notifications).toHaveLength(1);
      const notification = listed.notifications[0]!;
      expect(notification).toMatchObject({
        kind: "failed",
        outcomeCode: "failed",
        state: "unread",
        deliveries: {
          browser: { state: "pending" },
          desktop: { state: "pending" },
        },
      });

      const [browser, desktop] = await Promise.all([
        fixture.client.claimAssistantNotificationDeliveries({
          consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
          channel: "browser",
          limit: 1,
          leaseMs: 30_000,
        }),
        fixture.client.claimAssistantNotificationDeliveries({
          consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
          channel: "desktop",
          limit: 1,
          leaseMs: 30_000,
        }),
      ]);
      expect(browser.deliveries).toHaveLength(1);
      expect(desktop.deliveries).toHaveLength(1);
      const browserClaim = browser.deliveries[0]!;
      const desktopClaim = desktop.deliveries[0]!;
      const browserAck = await fixture.client.acknowledgeAssistantNotificationDelivery({
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        jobId: browserClaim.jobId,
        attemptCount: browserClaim.attemptCount,
      });
      expect(browserAck.notification).toMatchObject({
        deliveries: {
          browser: { state: "delivered" },
          desktop: { state: "pending" },
        },
      });
      await fixture.client.deferAssistantNotificationDelivery({
        consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
        channel: "desktop",
        jobId: desktopClaim.jobId,
        attemptCount: desktopClaim.attemptCount,
        retryDelayMs: 1_000,
        failureCode: "desktop-consumer-unavailable",
      });

      const readInput = {
        idempotencyKey: "notification-read:rpc:one",
        notificationId: notification.notificationId,
        expectedVersion: browserAck.notification.version,
        timestamp: new Date().toISOString(),
      } as const;
      expect(await fixture.client.markAssistantNotificationRead(readInput))
        .toMatchObject({ replayed: false, notification: { state: "read" } });
      expect(await fixture.client.markAssistantNotificationRead(readInput))
        .toMatchObject({ replayed: true, notification: { state: "read" } });
      expect(JSON.stringify(await fixture.client.getAssistantNotification(
        notification.notificationId,
      ))).not.toContain("private scheduled request canary");
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("rechecks changed quiet hours and channel disablement before delivery", async () => {
    const fixture = await hostFixture("2026-08-05T14:29:50.000Z");
    try {
      await fixture.client.updateAssistantNotificationPolicy({
        idempotencyKey: "notification-policy:rpc:recheck:one",
        expectedVersion: 0,
        channels: { browser: true, desktop: true },
        quietHours: {
          enabled: false,
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timeZone: "Asia/Seoul",
        },
        timestamp: "2026-08-05T14:29:50.000Z",
      });
      const scheduled = execution();
      seedCompletedDispatch(fixture.database, scheduled, fixture.now());
      fixture.database.enqueueJob({
        jobId: EXECUTION_JOB_ID,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: scheduled,
        recoveryPolicy: "retry",
        availableAtMs: fixture.now(),
      });
      seedFailedRun(fixture.database, scheduled);
      await fixture.client.claimScheduledExecutions({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        limit: 1,
        leaseMs: 30_000,
      });
      await fixture.client.acknowledgeScheduledExecution({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        jobId: EXECUTION_JOB_ID,
        attemptCount: 1,
      });
      const notification = (await fixture.client.listAssistantNotifications({
        limit: 10,
      })).notifications[0]!;

      fixture.setNow("2026-08-05T14:30:00.000Z");
      await fixture.client.updateAssistantNotificationPolicy({
        idempotencyKey: "notification-policy:rpc:recheck:two",
        expectedVersion: 1,
        channels: { browser: true, desktop: true },
        quietHours: {
          enabled: true,
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timeZone: "Asia/Seoul",
        },
        timestamp: "2026-08-05T14:30:00.000Z",
      });
      expect(await fixture.client.claimAssistantNotificationDeliveries({
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        limit: 1,
        leaseMs: 30_000,
      })).toMatchObject({ deliveries: [] });
      expect(fixture.database.getJob(notificationDeliveryJobId(
        notification.notificationId,
        "browser",
      ))).toMatchObject({
        state: "queued",
        availableAt: "2026-08-05T22:00:00.000Z",
      });

      await fixture.client.updateAssistantNotificationPolicy({
        idempotencyKey: "notification-policy:rpc:recheck:three",
        expectedVersion: 2,
        channels: { browser: true, desktop: false },
        quietHours: {
          enabled: true,
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timeZone: "Asia/Seoul",
        },
        timestamp: "2026-08-05T14:30:00.000Z",
      });
      expect(await fixture.client.claimAssistantNotificationDeliveries({
        consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
        channel: "desktop",
        limit: 1,
        leaseMs: 30_000,
      })).toMatchObject({ deliveries: [] });
      expect(await fixture.client.getAssistantNotification(
        notification.notificationId,
      )).toMatchObject({
        notification: {
          deliveries: { desktop: { state: "disabled" } },
        },
      });
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("does not expose a schema-valid delivery job that differs from the ledger identity", async () => {
    const fixture = await hostFixture();
    try {
      await fixture.client.updateAssistantNotificationPolicy({
        idempotencyKey: "notification-policy:rpc:tamper",
        expectedVersion: 0,
        channels: { browser: true, desktop: false },
        quietHours: {
          enabled: false,
          startLocalTime: "22:00",
          endLocalTime: "07:00",
          timeZone: "UTC",
        },
        timestamp: "2026-08-05T10:00:00.000Z",
      });
      const scheduled = execution();
      seedCompletedDispatch(fixture.database, scheduled, fixture.now());
      fixture.database.enqueueJob({
        jobId: EXECUTION_JOB_ID,
        jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
        payload: scheduled,
        recoveryPolicy: "retry",
        availableAtMs: fixture.now(),
      });
      seedFailedRun(fixture.database, scheduled);
      await fixture.client.claimScheduledExecutions({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        limit: 1,
        leaseMs: 30_000,
      });
      await fixture.client.acknowledgeScheduledExecution({
        consumerId: ASSISTANT_SCHEDULE_EXECUTION_CONSUMER_ID,
        jobId: EXECUTION_JOB_ID,
        attemptCount: 1,
      });
      const notification = (await fixture.client.listAssistantNotifications({
        limit: 1,
      })).notifications[0]!;
      const browser = notification.deliveries.browser;
      expect(browser.state).toBe("pending");
      if (browser.state !== "pending") throw new Error("Expected pending browser delivery.");
      fixture.database.enqueueJob({
        jobId: "assistant-notification-delivery:browser:tampered",
        jobType: ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
        payload: assistantNotificationDeliveryJobSchema.parse({
          schemaVersion: 1,
          notificationId: notification.notificationId,
          source: notification.source,
          kind: notification.kind,
          outcomeCode: notification.outcomeCode,
          channel: "browser",
          availableAt: browser.availableAt,
          createdAt: notification.createdAt,
        }),
        recoveryPolicy: "retry",
        availableAtMs: fixture.now() - 1,
      });

      await expect(fixture.client.claimAssistantNotificationDeliveries({
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        limit: 1,
        leaseMs: 30_000,
      })).rejects.toMatchObject({ code: "integrity_error", status: 500 });
      expect(fixture.database.getJob(
        "assistant-notification-delivery:browser:tampered",
      )).toMatchObject({ state: "running", attemptCount: 1 });
      expect(await fixture.client.getAssistantNotification(
        notification.notificationId,
      )).toMatchObject({
        notification: { deliveries: { browser: { state: "pending" } } },
      });
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });
});

async function hostFixture(now = "2026-08-05T10:00:00.000Z") {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-notification-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
  const token = "n".repeat(48);
  let nowMs = Date.parse(now);
  const server = new AgentHostServer({
    database,
    token,
    hostId: "host-notification-rpc",
    port: 0,
    now: () => nowMs,
  });
  await server.start();
  return {
    database,
    server,
    now: () => nowMs,
    setNow: (value: string) => { nowMs = Date.parse(value); },
    client: new AgentHostClient({ baseUrl: server.url, token }),
  };
}

function execution(): AssistantScheduleExecutionJob {
  return {
    schemaVersion: 1,
    sourceJobId: SOURCE_JOB_ID,
    runId: SCHEDULED_RUN_ID,
    scheduleId: "schedule:notification-rpc",
    scheduleVersion: 2,
    projectId: "11111111-1111-4111-8111-111111111111",
    threadId: "22222222-2222-4222-8222-222222222222",
    mode: "work",
    request: {
      blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
      sha256: "a".repeat(64),
      byteCount: 32,
    },
    composition: {
      schemaVersion: 1,
      snapshotId: "snapshot:notification-rpc",
      policySnapshotHash: "b".repeat(64),
      routingPolicy: "balanced",
      assignments: [{
        role: "main",
        agentDefinitionId: "agent:main",
        agentDefinitionRevision: 1,
        packageId: "package:main",
        packageCatalogVersion: 1,
        packageDigestSha256: "c".repeat(64),
        providerConnectionId: "provider:demo",
        providerConnectionRevision: 1,
        modelProfileId: "model:demo",
        modelProfileRevision: 1,
        reasoningEffort: "medium",
        permissionPolicyId: "policy:main",
        permissionPolicyHash: "d".repeat(64),
      }],
      capturedAt: "2026-08-05T00:00:00.000Z",
    },
    scheduledFor: "2026-08-05T00:00:00.000Z",
    composedAt: "2026-08-05T00:00:02.000Z",
  };
}

function seedCompletedDispatch(
  database: AgentHostDatabase,
  scheduled: AssistantScheduleExecutionJob,
  nowMs: number,
) {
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
    timestamp: new Date().toISOString(),
  });
  journal.failRun({
    runId: scheduled.runId,
    failureCode: "notification-rpc-test",
    failureEvidenceHash: "e".repeat(64),
    timestamp: new Date().toISOString(),
  });
}

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { sha256 } from "./canonical";
import { AgentHostDatabase } from "./database";
import { ORCHESTRATION_PROTOCOL_VERSION } from
  "./orchestration/orchestration-protocol-v1";
import {
  ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
  ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
  ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
  assistantNotificationDeliveryJobSchema,
  assistantNotificationSchema,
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
  it("records a Work approval notification only from the durable awaiting gate and replays exactly", async () => {
    const fixture = await hostFixture();
    const projectId = "11111111-1111-4111-8111-111111111111";
    const threadId = "22222222-2222-4222-8222-222222222222";
    const runId = "33333333-3333-4333-8333-333333333333";
    try {
      await fixture.client.updateAssistantNotificationPolicy({
        idempotencyKey: "notification-policy:approval-rpc",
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
      const journal = fixture.database.orchestrationJournalV8();
      journal.createRun({
        runId,
        projectId,
        threadId,
        requestHash: "a".repeat(64),
        policySnapshotHash: "b".repeat(64),
        timestamp: "2026-08-05T10:00:00.000Z",
      });
      journal.proposePlan({
        protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        runId,
        revision: 1,
        proposedByAgentId: "agent:system:main",
        summary: "Approval notification canary",
        tasks: [{
          taskId: "research",
          title: "Research",
          role: "researcher",
          dependsOn: [],
          requiredCapabilities: ["web-search"],
          privacyClass: "internal",
          completionAuthority: "verifier",
          maxAttempts: 2,
        }],
      }, "2026-08-05T10:00:00.000Z");

      const input = { operationId: "44444444-4444-4444-8444-444444444444", projectId, threadId, runId };
      const first = await fixture.client.recordApprovalRequiredNotification(input);
      expect(first).toMatchObject({
        replayed: false,
        notification: {
          kind: "approval-required",
          outcomeCode: "approval-required",
          source: { sourceKind: "work-run", planRevision: 1, projectId, threadId, runId },
          deliveries: { browser: { state: "pending" }, desktop: { state: "disabled" } },
        },
      });
      expect(await fixture.client.recordApprovalRequiredNotification(input))
        .toEqual(first);
      expect(await fixture.client.recordApprovalRequiredNotification({
        ...input,
        operationId: "55555555-5555-4555-8555-555555555555",
      })).toMatchObject({ replayed: true, notification: { notificationId: first.notification.notificationId } });
      expect((await fixture.client.listAssistantNotifications({ limit: 10 })).notifications)
        .toHaveLength(1);

      await expect(fixture.client.recordApprovalRequiredNotification({
        ...input,
        operationId: "66666666-6666-4666-8666-666666666666",
        projectId: "77777777-7777-4777-8777-777777777777",
      })).rejects.toMatchObject({ code: "conflict", status: 409 });
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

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
      const firstPolicy = await fixture.client
        .updateAssistantNotificationPolicy(policy);
      expect(firstPolicy)
        .toMatchObject({ replayed: false, policy: { version: 1 } });
      fixture.setNow("2026-08-05T10:00:00.100Z");
      const replayedPolicy = await fixture.client
        .updateAssistantNotificationPolicy({
          ...policy,
          timestamp: "2026-08-05T10:00:00.100Z",
        });
      expect(replayedPolicy)
        .toMatchObject({ replayed: true, policy: { version: 1 } });
      expect(replayedPolicy.policy.updatedAt).toBe(firstPolicy.policy.updatedAt);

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
      const browserAckInput = {
        idempotencyKey: "notification-delivery-ack:rpc:one",
        consumerId: ASSISTANT_NOTIFICATION_BROWSER_CONSUMER_ID,
        channel: "browser",
        jobId: browserClaim.jobId,
        attemptCount: browserClaim.attemptCount,
      } as const;
      const browserAck = await fixture.client
        .acknowledgeAssistantNotificationDelivery(browserAckInput);
      expect(browserAck.notification).toMatchObject({
        deliveries: {
          browser: { state: "delivered" },
          desktop: { state: "pending" },
        },
      });
      expect(await fixture.client.acknowledgeAssistantNotificationDelivery(
        browserAckInput,
      )).toEqual(browserAck);
      const desktopDeferInput = {
        idempotencyKey: "notification-delivery-defer:rpc:one",
        consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
        channel: "desktop",
        jobId: desktopClaim.jobId,
        attemptCount: desktopClaim.attemptCount,
        retryDelayMs: 1_000,
        failureCode: "desktop-consumer-unavailable",
      } as const;
      const desktopDefer = await fixture.client
        .deferAssistantNotificationDelivery(desktopDeferInput);
      expect(await fixture.client.deferAssistantNotificationDelivery(
        desktopDeferInput,
      )).toEqual(desktopDefer);

      const readInput = {
        idempotencyKey: "notification-read:rpc:one",
        notificationId: notification.notificationId,
        expectedVersion: browserAck.notification.version,
        timestamp: new Date().toISOString(),
      } as const;
      const firstRead = await fixture.client
        .markAssistantNotificationRead(readInput);
      expect(firstRead)
        .toMatchObject({ replayed: false, notification: { state: "read" } });
      fixture.setNow("2026-08-05T10:00:00.200Z");
      const replayedRead = await fixture.client.markAssistantNotificationRead({
        ...readInput,
        timestamp: "2026-08-05T10:00:00.200Z",
      });
      expect(replayedRead)
        .toMatchObject({ replayed: true, notification: { state: "read" } });
      expect(replayedRead.notification.updatedAt)
        .toBe(firstRead.notification.updatedAt);

      const archiveInput = {
        idempotencyKey: "notification-archive:rpc:one",
        notificationId: notification.notificationId,
        expectedVersion: firstRead.notification.version,
        timestamp: "2026-08-05T10:00:00.200Z",
      } as const;
      const firstArchive = await fixture.client
        .archiveAssistantNotification(archiveInput);
      fixture.setNow("2026-08-05T10:00:00.300Z");
      const replayedArchive = await fixture.client
        .archiveAssistantNotification({
          ...archiveInput,
          timestamp: "2026-08-05T10:00:00.300Z",
        });
      expect(replayedArchive).toMatchObject({
        replayed: true,
        notification: { state: "archived" },
      });
      expect(replayedArchive.notification.updatedAt)
        .toBe(firstArchive.notification.updatedAt);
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

  it("returns and validates opaque notification list cursors over Host RPC", async () => {
    const fixture = await hostFixture();
    try {
      seedRpcListNotification(
        fixture.database,
        "assistant-notification:rpc-cursor-a",
      );
      seedRpcListNotification(
        fixture.database,
        "assistant-notification:rpc-cursor-b",
      );

      const first = await fixture.client.listAssistantNotifications({ limit: 1 });
      expect(first.notifications).toMatchObject([
        { notificationId: "assistant-notification:rpc-cursor-b" },
      ]);
      expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/u);
      if (!first.nextCursor) throw new Error("Expected a notification cursor.");
      await expect(fixture.client.listAssistantNotifications({
        limit: 1,
        cursor: first.nextCursor,
      })).resolves.toMatchObject({
        notifications: [
          { notificationId: "assistant-notification:rpc-cursor-a" },
        ],
      });

      const forged = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        createdAt: "2026-08-05T10:00:00.000Z",
        notificationId: "assistant-notification:rpc-cursor-b",
        integrity: "0".repeat(64),
      }), "utf8").toString("base64url");
      await expect(fixture.client.listAssistantNotifications({ cursor: forged }))
        .rejects.toMatchObject({ code: "invalid_request", status: 400 });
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

function seedRpcListNotification(
  database: AgentHostDatabase,
  notificationId: string,
) {
  const notification = assistantNotificationSchema.parse({
    schemaVersion: 1,
    notificationId,
    version: 1,
    source: {
      sourceKind: "scheduled-work",
      executionRef: `sha256:${sha256(`execution:${notificationId}`)}`,
      dispatchRef: `sha256:${sha256(`dispatch:${notificationId}`)}`,
      scheduleRef: `sha256:${sha256(`schedule:${notificationId}`)}`,
      scheduleVersion: 1,
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "22222222-2222-4222-8222-222222222222",
      runId: `scheduled-run:${sha256(notificationId).slice(0, 48)}`,
    },
    kind: "completed",
    outcomeCode: "completed",
    state: "unread",
    deliveries: {
      browser: { state: "disabled" },
      desktop: { state: "disabled" },
    },
    createdAt: "2026-08-05T10:00:00.000Z",
    updatedAt: "2026-08-05T10:00:00.000Z",
  });
  database.transitionAssistantNotificationState({
    aggregateType: "assistant-notification",
    aggregateId: notification.notificationId,
    expectedVersion: 0,
    nextState: "unread",
    statePayload: notification,
    eventType: "assistant.notification.rpc-cursor-test",
    eventPayload: { runId: notification.source.runId },
    idempotencyKey: `assistant-notification:rpc-cursor-test:${sha256(notificationId)}`,
    commandPayload: { notification },
  });
}

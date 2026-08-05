import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { sha256 } from "../canonical";
import {
  AssistantNotificationJournal,
  notificationDeliveryJobId,
  scheduledNotificationId,
} from "./assistant-notification-journal";
import { assistantNotificationDeliveryAvailableAt } from "./assistant-notification-quiet-hours";
import {
  ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
  ASSISTANT_NOTIFICATION_DESKTOP_DELIVERY_JOB_TYPE,
  assistantNotificationSchema,
  assistantNotificationDeliveryJobSchema,
} from "./assistant-notification-protocol";
import {
  assistantScheduleExecutionJobSchema,
  type AssistantScheduleExecutionJob,
} from "./assistant-schedule-protocol";

const directories: string[] = [];
const SCHEDULED_RUN_ID = `scheduled-run:${"1".repeat(48)}`;
const execution: AssistantScheduleExecutionJob = {
  schemaVersion: 1,
  sourceJobId: "schedule-dispatch:notification",
  runId: SCHEDULED_RUN_ID,
  scheduleId: "schedule:notification",
  scheduleVersion: 3,
  projectId: "11111111-1111-4111-8111-111111111111",
  threadId: "22222222-2222-4222-8222-222222222222",
  mode: "work",
  request: {
    blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
    sha256: "a".repeat(64),
    byteCount: 128,
  },
  composition: {
    schemaVersion: 1,
    snapshotId: "snapshot:notification",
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

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("AC-10E notification quiet hours", () => {
  it("defers overnight delivery to the local quiet-hours end", () => {
    const policy = {
      schemaVersion: 1 as const,
      policyId: "assistant-notification-policy:default" as const,
      version: 1,
      channels: { browser: true, desktop: false },
      quietHours: {
        enabled: true,
        startLocalTime: "22:00",
        endLocalTime: "07:00",
        timeZone: "Asia/Seoul",
      },
      createdAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-05T00:00:00.000Z",
    };
    expect(assistantNotificationDeliveryAvailableAt(
      policy,
      "2026-08-05T14:30:00.000Z",
    )).toBe("2026-08-05T22:00:00.000Z");
    expect(assistantNotificationDeliveryAvailableAt(
      policy,
      "2026-08-05T07:00:00.000Z",
    )).toBe("2026-08-05T07:00:00.000Z");
  });

  it("skips a DST gap at the quiet-hours end conservatively", () => {
    const policy = {
      schemaVersion: 1 as const,
      policyId: "assistant-notification-policy:default" as const,
      version: 1,
      channels: { browser: true, desktop: false },
      quietHours: {
        enabled: true,
        startLocalTime: "22:00",
        endLocalTime: "02:30",
        timeZone: "America/New_York",
      },
      createdAt: "2026-03-08T00:00:00.000Z",
      updatedAt: "2026-03-08T00:00:00.000Z",
    };
    expect(assistantNotificationDeliveryAvailableAt(
      policy,
      "2026-03-08T06:30:00.000Z",
    )).toBe("2026-03-08T07:00:00.000Z");
  });

  it("uses the later quiet-hours end during a DST overlap", () => {
    const policy = {
      schemaVersion: 1 as const,
      policyId: "assistant-notification-policy:default" as const,
      version: 1,
      channels: { browser: true, desktop: false },
      quietHours: {
        enabled: true,
        startLocalTime: "22:00",
        endLocalTime: "01:30",
        timeZone: "America/New_York",
      },
      createdAt: "2026-10-31T00:00:00.000Z",
      updatedAt: "2026-10-31T00:00:00.000Z",
    };
    expect(assistantNotificationDeliveryAvailableAt(
      policy,
      "2026-11-01T05:15:00.000Z",
    )).toBe("2026-11-01T06:30:00.000Z");
    expect(assistantNotificationDeliveryAvailableAt(
      policy,
      "2026-11-01T06:45:00.000Z",
    )).toBe("2026-11-01T06:45:00.000Z");
  });
});

describe("AC-10E durable notification ledger", () => {
  it("rejects a noncanonical scheduled Run ID before execution handoff", () => {
    expect(assistantScheduleExecutionJobSchema.safeParse({
      ...execution,
      runId: "scheduled-run:semantic-name",
    }).success).toBe(false);
  });

  it.each([
    "after-transition",
    "after-first-queue",
    "after-queue",
    "before-claim-complete",
  ] as const)("rolls back notification, delivery jobs and execution ACK at %s", async (failPoint) => {
    const { database, journal, lease } = await fixture(
      true,
      "2026-08-05T09:00:00.000Z",
      true,
    );
    expect(() => journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      nowMs: Date.parse("2026-08-05T09:00:00.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "completed",
      failPoint,
    })).toThrow(/Injected failure/iu);
    const notificationId = scheduledNotificationId(
      "schedule-execution:notification",
      execution.runId,
    );
    expect(journal.get(notificationId)).toBeUndefined();
    expect(database.getJob("schedule-execution:notification"))
      .toMatchObject({ state: "running", attemptCount: 1 });
    expect(database.getJob(notificationDeliveryJobId(notificationId, "browser")))
      .toBeUndefined();
    expect(database.getJob(notificationDeliveryJobId(notificationId, "desktop")))
      .toBeUndefined();

    expect(journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      nowMs: Date.parse("2026-08-05T09:00:01.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "completed",
    })).toMatchObject({ notification: { notificationId } });
    database.close();
  });

  it("records a content-free inbox item while external channels are disabled", async () => {
    const { database, journal, lease } = await fixture(
      false,
      "2026-08-05T00:05:00.000Z",
    );
    const result = journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      nowMs: Date.parse("2026-08-05T00:05:00.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "completed",
    });
    expect(result).toMatchObject({
      replayed: false,
      notification: {
        kind: "completed",
        state: "unread",
        deliveries: {
          browser: { state: "disabled" },
          desktop: { state: "disabled" },
        },
      },
    });
    expect(database.getJob("schedule-execution:notification"))
      .toMatchObject({ state: "completed" });
    expect(database.getJob(
      notificationDeliveryJobId(result.notification.notificationId, "browser"),
    )).toBeUndefined();
    const durableProjection = JSON.stringify({
      notification: result.notification,
      outbox: database.listOutbox().filter((event) =>
        event.aggregateType === "assistant-notification"),
    });
    expect(durableProjection).not.toMatch(
      /"(?:objective|result|error|provider|model|path|sha256)"/u,
    );
    expect(durableProjection).not.toContain("private scheduled request canary");
    database.close();
  });

  it("persists a quiet-hours delivery job and exact replay across restart", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    const database = new AgentHostDatabase(databasePath);
    const journal = new AssistantNotificationJournal(database);
    journal.updatePolicy({
      idempotencyKey: "notification-policy:update:one",
      expectedVersion: 0,
      channels: { browser: true, desktop: true },
      quietHours: {
        enabled: true,
        startLocalTime: "22:00",
        endLocalTime: "07:00",
        timeZone: "Asia/Seoul",
      },
      timestamp: "2026-08-05T00:00:00.000Z",
    });
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      24 * 60 * 60_000,
      Date.parse("2026-08-05T14:30:00.000Z"),
    );
    claimExecution(database, "host-a", lease.epoch!, Date.parse("2026-08-05T14:30:00.000Z"));
    const first = journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T14:30:00.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "failed",
    });
    expect(first.notification).toMatchObject({
      kind: "failed",
      deliveries: {
        browser: { state: "pending", availableAt: "2026-08-05T22:00:00.000Z" },
        desktop: { state: "pending", availableAt: "2026-08-05T22:00:00.000Z" },
      },
    });
    const browserJob = database.getJob(
      notificationDeliveryJobId(first.notification.notificationId, "browser"),
    );
    const desktopJob = database.getJob(
      notificationDeliveryJobId(first.notification.notificationId, "desktop"),
    );
    expect(browserJob).toMatchObject({
      jobType: ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
      state: "queued",
      availableAt: "2026-08-05T22:00:00.000Z",
    });
    expect(desktopJob).toMatchObject({
      jobType: ASSISTANT_NOTIFICATION_DESKTOP_DELIVERY_JOB_TYPE,
      state: "queued",
      availableAt: "2026-08-05T22:00:00.000Z",
    });
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantNotificationJournal(restartedDatabase);
    expect(restarted.list()).toEqual([first.notification]);
    expect(restartedDatabase.getJob("schedule-execution:notification"))
      .toMatchObject({ state: "completed", attemptCount: 1 });
    restartedDatabase.close();
  });

  it("tracks delivery, read and archive without changing immutable provenance", async () => {
    const { database, journal, lease } = await fixture(
      true,
      "2026-08-05T10:00:00.000Z",
    );
    const recorded = journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      nowMs: Date.parse("2026-08-05T10:00:00.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "cancelled",
    });
    const job = database.getJob(
      notificationDeliveryJobId(recorded.notification.notificationId, "browser"),
    )!;
    const delivery = assistantNotificationDeliveryJobSchema.parse(job.payload);
    expect(database.claimJobsByType({
      jobType: ASSISTANT_NOTIFICATION_BROWSER_DELIVERY_JOB_TYPE,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      epoch: lease,
      nowMs: Date.parse("2026-08-05T10:00:01.000Z"),
      jobLeaseMs: 60_000,
    })).toHaveLength(1);
    const delivered = journal.recordDelivered({
      delivery,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      deliveryJobId: job.jobId,
      deliveryAttemptCount: 1,
      nowMs: Date.parse("2026-08-05T10:00:01.000Z"),
    });
    expect(delivered.notification).toMatchObject({
      deliveries: {
        browser: {
          state: "delivered",
          deliveredAt: "2026-08-05T10:00:01.000Z",
        },
        desktop: { state: "disabled" },
      },
      state: "unread",
    });
    expect(() => journal.recordDelivered({
      delivery,
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease,
      deliveryJobId: job.jobId,
      deliveryAttemptCount: 1,
      nowMs: Date.parse("2026-08-05T10:00:02.000Z"),
    })).toThrow(/pending ledger/iu);
    const read = journal.markRead({
      idempotencyKey: "notification:read:one",
      notificationId: delivered.notification.notificationId,
      expectedVersion: delivered.notification.version,
      timestamp: "2026-08-05T10:01:00.000Z",
    });
    const archived = journal.archive({
      idempotencyKey: "notification:archive:one",
      notificationId: read.notification.notificationId,
      expectedVersion: read.notification.version,
      timestamp: "2026-08-05T10:02:00.000Z",
    });
    expect(archived.notification).toMatchObject({
      state: "archived",
      deliveries: delivered.notification.deliveries,
      source: recorded.notification.source,
    });
    database.close();
  });

  it("replays policy, read and archive mutations after a lost response", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-replay-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantNotificationJournal(database);
    const policyInput = {
      idempotencyKey: "notification-policy:update:replay",
      expectedVersion: 0,
      channels: { browser: false, desktop: false },
      quietHours: {
        enabled: false,
        startLocalTime: "22:00",
        endLocalTime: "07:00",
        timeZone: "UTC",
      },
      timestamp: "2026-08-05T11:00:00.000Z",
    } as const;
    expect(journal.updatePolicy(policyInput)).toMatchObject({ replayed: false });
    expect(journal.updatePolicy({
      ...policyInput,
      timestamp: "2026-08-05T11:00:09.000Z",
    })).toMatchObject({
      replayed: true,
      policy: { version: 1, updatedAt: policyInput.timestamp },
    });
    expect(() => journal.updatePolicy({
      ...policyInput,
      idempotencyKey: "notification-policy:update:stale",
      timestamp: "2026-08-05T11:00:01.000Z",
    })).toThrow(/version changed/iu);
    expect(journal.getPolicy()).toMatchObject({ version: 1 });
    expect(journal.updatePolicy({
      ...policyInput,
      idempotencyKey: "notification-policy:update:second",
      expectedVersion: 1,
      channels: { browser: true, desktop: false },
      timestamp: "2026-08-05T11:00:02.000Z",
    })).toMatchObject({
      replayed: false,
      policy: { version: 2, channels: { browser: true, desktop: false } },
    });
    expect(journal.updatePolicy({
      ...policyInput,
      timestamp: "2026-08-05T11:00:10.000Z",
    })).toMatchObject({
      replayed: true,
      policy: {
        version: 1,
        channels: { browser: false, desktop: false },
        updatedAt: policyInput.timestamp,
      },
    });
    const lease = database.acquireLease(
      "scheduler",
      "host-a",
      60_000,
      Date.parse("2026-08-05T11:00:00.000Z"),
    );
    claimExecution(
      database,
      "host-a",
      lease.epoch!,
      Date.parse("2026-08-05T11:00:00.000Z"),
    );
    const recorded = journal.recordScheduledExecution({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T11:00:01.000Z"),
      executionJobId: "schedule-execution:notification",
      executionAttemptCount: 1,
      execution,
      outcomeCode: "completed",
    });
    const readInput = {
      idempotencyKey: "notification:read:replay",
      notificationId: recorded.notification.notificationId,
      expectedVersion: 1,
      timestamp: "2026-08-05T11:01:00.000Z",
    } as const;
    expect(journal.markRead(readInput)).toMatchObject({ replayed: false });
    expect(journal.markRead({
      ...readInput,
      timestamp: "2026-08-05T11:01:09.000Z",
    })).toMatchObject({
      replayed: true,
      notification: { state: "read", version: 2, updatedAt: readInput.timestamp },
    });
    expect(() => journal.markRead({
      ...readInput,
      idempotencyKey: "notification:read:stale",
      timestamp: "2026-08-05T11:01:01.000Z",
    })).toThrow(/version changed/iu);
    expect(journal.get(recorded.notification.notificationId))
      .toMatchObject({ state: "read", version: 2 });
    const archiveInput = {
      idempotencyKey: "notification:archive:replay",
      notificationId: recorded.notification.notificationId,
      expectedVersion: 2,
      timestamp: "2026-08-05T11:02:00.000Z",
    } as const;
    expect(journal.archive(archiveInput)).toMatchObject({ replayed: false });
    expect(journal.archive({
      ...archiveInput,
      timestamp: "2026-08-05T11:02:09.000Z",
    })).toMatchObject({
      replayed: true,
      notification: {
        state: "archived",
        version: 3,
        updatedAt: archiveInput.timestamp,
      },
    });
    expect(journal.markRead({
      ...readInput,
      timestamp: "2026-08-05T11:03:00.000Z",
    })).toMatchObject({
      replayed: true,
      notification: { state: "read", version: 2, updatedAt: readInput.timestamp },
    });
    expect(() => journal.archive({
      ...archiveInput,
      idempotencyKey: "notification:archive:stale",
      timestamp: "2026-08-05T11:02:01.000Z",
    })).toThrow(/version changed/iu);
    expect(journal.get(recorded.notification.notificationId))
      .toMatchObject({ state: "archived", version: 3 });
    database.close();
  });

  it("filters by project before applying the 500-item bound", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-list-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantNotificationJournal(database);
    const targetProject = "33333333-3333-4333-8333-333333333333";
    for (let index = 0; index <= 500; index += 1) {
      const suffix = index.toString().padStart(3, "0");
      const createdAt = new Date(Date.parse("2026-08-01T00:00:00.000Z") + index * 1_000)
        .toISOString();
      const notification = assistantNotificationSchema.parse({
        schemaVersion: 1,
        notificationId: `assistant-notification:bulk-${suffix}`,
        version: 1,
        source: {
          sourceKind: "scheduled-work",
          executionRef: reference(`schedule-execution:bulk-${suffix}`),
          dispatchRef: reference(`schedule-dispatch:bulk-${suffix}`),
          scheduleRef: reference(`schedule:bulk-${suffix}`),
          scheduleVersion: 1,
          projectId: index === 500
            ? targetProject
            : "44444444-4444-4444-8444-444444444444",
          threadId: "55555555-5555-4555-8555-555555555555",
          runId: `scheduled-run:${sha256(`bulk-${suffix}`).slice(0, 48)}`,
        },
        kind: "completed",
        outcomeCode: "completed",
        state: "unread",
        deliveries: {
          browser: { state: "disabled" },
          desktop: { state: "disabled" },
        },
        createdAt,
        updatedAt: createdAt,
      });
      database.transitionAssistantNotificationState({
        aggregateType: "assistant-notification",
        aggregateId: notification.notificationId,
        expectedVersion: 0,
        nextState: "unread",
        statePayload: notification,
        eventType: "assistant.notification.completed",
        eventPayload: { runId: notification.source.runId },
        idempotencyKey: `assistant-notification:bulk:${suffix}`,
        commandPayload: { notification },
      });
    }
    expect(journal.list({ projectId: targetProject, limit: 10 }))
      .toMatchObject([{ notificationId: "assistant-notification:bulk-500" }]);
    database.close();
  });

  it("pages by createdAt and notificationId across restart after applying filters", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-cursor-"));
    directories.push(directory);
    const databasePath = path.join(directory, "host.sqlite");
    let database = new AgentHostDatabase(databasePath);
    const targetProject = "33333333-3333-4333-8333-333333333333";
    const otherProject = "44444444-4444-4444-8444-444444444444";

    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-other-project",
      projectId: otherProject,
      createdAt: "2026-08-05T12:03:00.000Z",
    });
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-read",
      projectId: targetProject,
      state: "read",
      createdAt: "2026-08-05T12:02:00.000Z",
    });
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-newer",
      projectId: targetProject,
      createdAt: "2026-08-05T12:01:00.000Z",
    });
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-same-b",
      projectId: targetProject,
      createdAt: "2026-08-05T12:00:00.000Z",
    });
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-same-a",
      projectId: targetProject,
      createdAt: "2026-08-05T12:00:00.000Z",
    });
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-older",
      projectId: targetProject,
      createdAt: "2026-08-05T11:59:00.000Z",
    });

    const first = new AssistantNotificationJournal(database).listPage({
      projectId: targetProject,
      state: "unread",
      limit: 2,
    });
    expect(first.notifications.map(({ notificationId }) => notificationId))
      .toEqual([
        "assistant-notification:cursor-newer",
        "assistant-notification:cursor-same-b",
      ]);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/u);

    database.close();
    database = new AgentHostDatabase(databasePath);
    const second = new AssistantNotificationJournal(database).listPage({
      projectId: targetProject,
      state: "unread",
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(second).toMatchObject({
      notifications: [
        { notificationId: "assistant-notification:cursor-same-a" },
        { notificationId: "assistant-notification:cursor-older" },
      ],
    });
    expect(second.nextCursor).toBeUndefined();
    database.close();
  });

  it("rejects malformed and invalid-integrity list cursors without returning data", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-cursor-invalid-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantNotificationJournal(database);
    seedListNotification(database, {
      notificationId: "assistant-notification:cursor-invalid",
      projectId: "33333333-3333-4333-8333-333333333333",
      createdAt: "2026-08-05T12:00:00.000Z",
    });

    expect(() => journal.listPage({ cursor: "not+base64" }))
      .toThrow();
    const forged = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      createdAt: "2026-08-05T12:00:00.000Z",
      notificationId: "assistant-notification:cursor-invalid",
      integrity: "0".repeat(64),
    }), "utf8").toString("base64url");
    expect(() => journal.listPage({ cursor: forged }))
      .toThrow(/cursor is invalid/iu);
    database.close();
  });

  it("fails closed when list row metadata differs from its notification payload", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-list-integrity-"));
    directories.push(directory);
    const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
    const journal = new AssistantNotificationJournal(database);
    const notification = assistantNotificationSchema.parse({
      schemaVersion: 1,
      notificationId: "assistant-notification:corrupt-list-row",
      version: 1,
      source: {
        sourceKind: "scheduled-work",
        executionRef: reference("schedule-execution:corrupt-list-row"),
        dispatchRef: reference("schedule-dispatch:corrupt-list-row"),
        scheduleRef: reference("schedule:corrupt-list-row"),
        scheduleVersion: 1,
        projectId: "33333333-3333-4333-8333-333333333333",
        threadId: "55555555-5555-4555-8555-555555555555",
        runId: `scheduled-run:${"f".repeat(48)}`,
      },
      kind: "completed",
      outcomeCode: "completed",
      state: "unread",
      deliveries: {
        browser: { state: "disabled" },
        desktop: { state: "disabled" },
      },
      createdAt: "2026-08-05T12:00:00.000Z",
      updatedAt: "2026-08-05T12:00:00.000Z",
    });
    database.transitionAssistantNotificationState({
      aggregateType: "assistant-notification",
      aggregateId: notification.notificationId,
      expectedVersion: 0,
      nextState: "archived",
      statePayload: notification,
      eventType: "assistant.notification.test-corruption",
      eventPayload: {},
      idempotencyKey: "assistant-notification:test-corruption",
      commandPayload: { notification },
    });

    expect(() => journal.list({ state: "archived", limit: 10 }))
      .toThrow(/list aggregate is invalid/iu);
    database.close();
  });
});

async function fixture(
  externalDelivery = false,
  now = "2026-08-05T00:00:00.000Z",
  desktopDelivery = false,
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-notification-"));
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
  const journal = new AssistantNotificationJournal(database);
  if (externalDelivery) {
    journal.updatePolicy({
      idempotencyKey: "notification-policy:update:fixture",
      expectedVersion: 0,
      channels: { browser: true, desktop: desktopDelivery },
      quietHours: {
        enabled: false,
        startLocalTime: "22:00",
        endLocalTime: "07:00",
        timeZone: "UTC",
      },
      timestamp: "2026-08-05T00:00:00.000Z",
    });
  }
  const lease = database.acquireLease(
    "scheduler",
    "host-a",
    24 * 60 * 60_000,
    Date.parse(now),
  );
  claimExecution(
    database,
    "host-a",
    lease.epoch!,
    Date.parse(now),
  );
  return { database, journal, lease: lease.epoch! };
}

function claimExecution(
  database: AgentHostDatabase,
  ownerId: string,
  epoch: number,
  nowMs: number,
) {
  database.enqueueJob({
    jobId: "schedule-execution:notification",
    jobType: "assistant.schedule.execute",
    payload: execution,
    recoveryPolicy: "retry",
    availableAtMs: nowMs,
  });
  expect(database.claimJobsByType({
    jobType: "assistant.schedule.execute",
    schedulerLeaseName: "scheduler",
    ownerId,
    epoch,
    nowMs,
    jobLeaseMs: 60_000,
  })).toHaveLength(1);
}

function reference(value: string): string {
  return `sha256:${sha256(value)}`;
}

function seedListNotification(
  database: AgentHostDatabase,
  input: {
    notificationId: string;
    projectId: string;
    createdAt: string;
    state?: "unread" | "read" | "archived";
  },
) {
  const state = input.state ?? "unread";
  const notification = assistantNotificationSchema.parse({
    schemaVersion: 1,
    notificationId: input.notificationId,
    version: 1,
    source: {
      sourceKind: "scheduled-work",
      executionRef: reference(`execution:${input.notificationId}`),
      dispatchRef: reference(`dispatch:${input.notificationId}`),
      scheduleRef: reference(`schedule:${input.notificationId}`),
      scheduleVersion: 1,
      projectId: input.projectId,
      threadId: "55555555-5555-4555-8555-555555555555",
      runId: `scheduled-run:${sha256(input.notificationId).slice(0, 48)}`,
    },
    kind: "completed",
    outcomeCode: "completed",
    state,
    deliveries: {
      browser: { state: "disabled" },
      desktop: { state: "disabled" },
    },
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  });
  database.transitionAssistantNotificationState({
    aggregateType: "assistant-notification",
    aggregateId: notification.notificationId,
    expectedVersion: 0,
    nextState: state,
    statePayload: notification,
    eventType: "assistant.notification.cursor-test",
    eventPayload: { runId: notification.source.runId },
    idempotencyKey: `assistant-notification:cursor-test:${sha256(input.notificationId)}`,
    commandPayload: { notification },
  });
}

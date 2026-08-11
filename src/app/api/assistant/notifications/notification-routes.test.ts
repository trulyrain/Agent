import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({
  listAssistantNotifications: vi.fn(),
  getAssistantNotificationPolicy: vi.fn(),
  updateAssistantNotificationPolicy: vi.fn(),
  getAssistantNotification: vi.fn(),
  markAssistantNotificationRead: vi.fn(),
  archiveAssistantNotification: vi.fn(),
  claimAssistantNotificationDeliveries: vi.fn(),
  acknowledgeAssistantNotificationDelivery: vi.fn(),
  deferAssistantNotificationDelivery: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ initialize: vi.fn() }));
const capability = vi.hoisted(() => ({ desktop: vi.fn() }));

vi.mock("@/server/agent-host/client", () => ({
  requireAgentHostClient: () => host,
}));
vi.mock("@/server/runtime", () => ({
  ariRuntime: { initialize: runtime.initialize },
}));
vi.mock("@/server/assistant-notifications/desktop-consumer-status", () => ({
  resolveAssistantDesktopNotificationCapability: capability.desktop,
}));

import { GET as listNotifications } from "./route";
import {
  GET as getPolicy,
  PATCH as updatePolicy,
} from "./policy/route";
import {
  GET as getNotification,
  PATCH as transitionNotification,
} from "./[notificationId]/route";
import { POST as browserDelivery } from "./deliveries/browser/route";

describe("AC-10F assistant notification same-origin routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capability.desktop.mockResolvedValue("unavailable");
    host.listAssistantNotifications.mockResolvedValue({
      notifications: [notification()],
    });
    host.getAssistantNotificationPolicy.mockResolvedValue({ policy: policy() });
    host.updateAssistantNotificationPolicy.mockResolvedValue({
      policy: { ...policy(), version: 2 },
      replayed: false,
    });
    host.getAssistantNotification.mockResolvedValue({
      notification: notification(),
    });
    host.markAssistantNotificationRead.mockResolvedValue({
      notification: { ...notification(), version: 2, state: "read" },
      replayed: false,
    });
    host.archiveAssistantNotification.mockResolvedValue({
      notification: { ...notification(), version: 2, state: "archived" },
      replayed: false,
    });
    host.claimAssistantNotificationDeliveries.mockResolvedValue({
      consumerId: "ari-web-notification-browser-v1",
      channel: "browser",
      deliveries: [],
    });
    host.acknowledgeAssistantNotificationDelivery.mockResolvedValue({
      acknowledged: true,
      notification: notification(),
    });
    host.deferAssistantNotificationDelivery.mockResolvedValue({
      deferred: true,
      nextAttemptAt: "2026-08-05T01:00:00.000Z",
      failureCode: "browser-display-failed",
    });
  });

  it("lists a bounded project ledger with no-store", async () => {
    const response = await listNotifications(request(
      "/api/assistant/notifications?projectId=11111111-1111-4111-8111-111111111111&state=unread&limit=25",
      "GET",
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantNotifications).toHaveBeenCalledWith({
      projectId: "11111111-1111-4111-8111-111111111111",
      state: "unread",
      limit: 25,
    });
    expect(JSON.stringify(await response.json())).not.toContain("scheduled objective");
  });

  it("gets and updates policy while sealing the timestamp on the server", async () => {
    const read = await getPolicy(request(
      "/api/assistant/notifications/policy",
      "GET",
    ));
    expect(read.status).toBe(200);
    const response = await updatePolicy(request(
      "/api/assistant/notifications/policy",
      "PATCH",
      {
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        requestedAt: "2026-08-05T00:30:00.000Z",
        expectedVersion: 1,
        channels: { browser: true, desktop: false },
        quietHours: policy().quietHours,
      },
    ));
    expect(response.status).toBe(200);
    expect(host.updateAssistantNotificationPolicy).toHaveBeenCalledWith({
      idempotencyKey:
        "assistant-notification-policy:web:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expectedVersion: 1,
      channels: { browser: true, desktop: false },
      quietHours: policy().quietHours,
      timestamp: "2026-08-05T00:30:00.000Z",
    });
  });

  it("rejects an attempt to enable the unavailable desktop channel", async () => {
    const response = await updatePolicy(request(
      "/api/assistant/notifications/policy",
      "PATCH",
      {
        operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        requestedAt: "2026-08-05T00:30:00.000Z",
        expectedVersion: 1,
        channels: { browser: true, desktop: true },
        quietHours: policy().quietHours,
      },
    ));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.updateAssistantNotificationPolicy).not.toHaveBeenCalled();
  });

  it("persists the desktop channel only while the user-session consumer is live", async () => {
    capability.desktop.mockResolvedValue("user-session");
    const response = await updatePolicy(request(
      "/api/assistant/notifications/policy",
      "PATCH",
      {
        operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        requestedAt: "2026-08-05T00:31:00.000Z",
        expectedVersion: 1,
        channels: { browser: false, desktop: true },
        quietHours: policy().quietHours,
      },
    ));
    expect(response.status).toBe(200);
    expect(host.updateAssistantNotificationPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        channels: { browser: false, desktop: true },
      }),
    );
  });

  it("returns the authoritative current policy after a replay", async () => {
    host.updateAssistantNotificationPolicy.mockResolvedValueOnce({
      policy: { ...policy(), version: 2 },
      replayed: true,
    });
    host.getAssistantNotificationPolicy.mockResolvedValueOnce({
      policy: {
        ...policy(),
        version: 3,
        updatedAt: "2026-08-05T00:45:00.000Z",
      },
    });
    const response = await updatePolicy(request(
      "/api/assistant/notifications/policy",
      "PATCH",
      {
        operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        requestedAt: "2026-08-05T00:30:00.000Z",
        expectedVersion: 1,
        channels: { browser: true, desktop: false },
        quietHours: policy().quietHours,
      },
    ));
    expect(await response.json()).toMatchObject({
      replayed: true,
      policy: { version: 3 },
    });
  });

  it("reads and transitions one notification using the path identity", async () => {
    const context = {
      params: Promise.resolve({ notificationId: notification().notificationId }),
    };
    const read = await getNotification(request(
      `/api/assistant/notifications/${notification().notificationId}`,
      "GET",
    ), context);
    expect(read.status).toBe(200);
    const changed = await transitionNotification(request(
      `/api/assistant/notifications/${notification().notificationId}`,
      "PATCH",
      {
        action: "read",
        operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        requestedAt: "2026-08-05T00:35:00.000Z",
        expectedVersion: 1,
      },
    ), context);
    expect(changed.status).toBe(200);
    expect(host.markAssistantNotificationRead).toHaveBeenCalledWith({
      idempotencyKey:
        "assistant-notification-read:web:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      notificationId: notification().notificationId,
      expectedVersion: 1,
      timestamp: "2026-08-05T00:35:00.000Z",
    });
  });

  it("injects the fixed browser consumer boundary for claim, ack and defer", async () => {
    await browserDelivery(request(
      "/api/assistant/notifications/deliveries/browser",
      "POST",
      { action: "claim" },
    ));
    expect(host.claimAssistantNotificationDeliveries).toHaveBeenCalledWith({
      consumerId: "ari-web-notification-browser-v1",
      channel: "browser",
      limit: 1,
      leaseMs: 60_000,
    });
    await browserDelivery(request(
      "/api/assistant/notifications/deliveries/browser",
      "POST",
      {
        action: "ack",
        operationId: "11111111-1111-4111-8111-111111111111",
        jobId: "assistant-notification-delivery:browser:abc",
        attemptCount: 1,
      },
    ));
    expect(host.acknowledgeAssistantNotificationDelivery).toHaveBeenCalledWith({
      idempotencyKey:
        "assistant-notification-delivery-ack:web:11111111-1111-4111-8111-111111111111",
      consumerId: "ari-web-notification-browser-v1",
      channel: "browser",
      jobId: "assistant-notification-delivery:browser:abc",
      attemptCount: 1,
    });
    await browserDelivery(request(
      "/api/assistant/notifications/deliveries/browser",
      "POST",
      {
        action: "defer",
        operationId: "22222222-2222-4222-8222-222222222222",
        jobId: "assistant-notification-delivery:browser:abc",
        attemptCount: 2,
        reason: "display-failed",
      },
    ));
    expect(host.deferAssistantNotificationDelivery).toHaveBeenCalledWith({
      idempotencyKey:
        "assistant-notification-delivery-defer:web:22222222-2222-4222-8222-222222222222",
      consumerId: "ari-web-notification-browser-v1",
      channel: "browser",
      jobId: "assistant-notification-delivery:browser:abc",
      attemptCount: 2,
      retryDelayMs: 60_000,
      failureCode: "browser-display-failed",
    });
  });

  it("rejects cross-site policy mutation before Agent Host", async () => {
    const response = await updatePolicy(new Request(
      "http://127.0.0.1:3100/api/assistant/notifications/policy",
      {
        method: "PATCH",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: "{}",
      },
    ));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.updateAssistantNotificationPolicy).not.toHaveBeenCalled();
  });

  it("returns only the privacy-safe public notification projection", async () => {
    const response = await listNotifications(request(
      "/api/assistant/notifications",
      "GET",
    ));
    const body = await response.json();
    expect(body.notifications[0]).toEqual({
      schemaVersion: 1,
      notificationId: notification().notificationId,
      version: 1,
      source: {
        projectId: notification().source.projectId,
        threadId: notification().source.threadId,
        runId: notification().source.runId,
      },
      kind: "completed",
      outcomeCode: "completed",
      state: "unread",
      deliveries: {
        browser: { state: "disabled" },
        desktop: { state: "disabled" },
      },
      createdAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-05T00:00:00.000Z",
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("executionRef");
    expect(serialized).not.toContain("dispatchRef");
    expect(serialized).not.toContain("scheduleRef");
    expect(serialized).not.toContain("scheduleVersion");
  });

  it("wraps Host cursors and binds them to exact Web filters", async () => {
    host.listAssistantNotifications.mockResolvedValueOnce({
      notifications: [notification()],
      nextCursor: "Host_cursor-1",
    });
    const first = await listNotifications(request(
      "/api/assistant/notifications?state=unread&limit=25",
      "GET",
    ));
    const cursor = (await first.json()).nextCursor as string;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/u);

    host.listAssistantNotifications.mockResolvedValueOnce({ notifications: [] });
    const second = await listNotifications(request(
      `/api/assistant/notifications?state=unread&limit=25&cursor=${encodeURIComponent(cursor)}`,
      "GET",
    ));
    expect(second.status).toBe(200);
    expect(host.listAssistantNotifications).toHaveBeenLastCalledWith({
      projectId: undefined,
      state: "unread",
      limit: 25,
      cursor: "Host_cursor-1",
    });

    const callsBeforeMismatch = host.listAssistantNotifications.mock.calls.length;
    const mismatch = await listNotifications(request(
      `/api/assistant/notifications?state=read&limit=25&cursor=${encodeURIComponent(cursor)}`,
      "GET",
    ));
    expect(mismatch.status).toBe(400);
    expect(mismatch.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantNotifications).toHaveBeenCalledTimes(
      callsBeforeMismatch,
    );

    const projectMismatch = await listNotifications(request(
      `/api/assistant/notifications?state=unread&projectId=11111111-1111-4111-8111-111111111111&limit=25&cursor=${encodeURIComponent(cursor)}`,
      "GET",
    ));
    expect(projectMismatch.status).toBe(400);
    expect(host.listAssistantNotifications).toHaveBeenCalledTimes(
      callsBeforeMismatch,
    );
  });

  it("rejects malformed cursors and JSON with fixed no-store 400 responses", async () => {
    const cursor = await listNotifications(request(
      "/api/assistant/notifications?cursor=not%2Acanonical",
      "GET",
    ));
    expect(cursor.status).toBe(400);
    expect(cursor.headers.get("cache-control")).toBe("no-store");
    expect(host.listAssistantNotifications).not.toHaveBeenCalled();

    const malformed = await browserDelivery(new Request(
      "http://127.0.0.1:3100/api/assistant/notifications/deliveries/browser",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "http://127.0.0.1:3100",
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
        body: "{",
      },
    ));
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("cache-control")).toBe("no-store");
    expect(host.claimAssistantNotificationDeliveries).not.toHaveBeenCalled();
  });

  it("rejects unsupported or oversized browser delivery bodies", async () => {
    const endpoint =
      "http://127.0.0.1:3100/api/assistant/notifications/deliveries/browser";
    const sameOriginHeaders = {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
    };
    const unsupported = await browserDelivery(new Request(endpoint, {
      method: "POST",
      headers: { ...sameOriginHeaders, "content-type": "text/plain" },
      body: JSON.stringify({ action: "claim" }),
    }));
    expect(unsupported.status).toBe(400);
    expect(unsupported.headers.get("cache-control")).toBe("no-store");

    const declaredOversized = await browserDelivery(new Request(endpoint, {
      method: "POST",
      headers: {
        ...sameOriginHeaders,
        "content-type": "application/json",
        "content-length": String(16 * 1024 + 1),
      },
      body: JSON.stringify({ action: "claim" }),
    }));
    expect(declaredOversized.status).toBe(400);
    expect(declaredOversized.headers.get("cache-control")).toBe("no-store");

    const actualOversized = await browserDelivery(new Request(endpoint, {
      method: "POST",
      headers: { ...sameOriginHeaders, "content-type": "application/json" },
      body: JSON.stringify({ action: "claim", padding: "x".repeat(16 * 1024) }),
    }));
    expect(actualOversized.status).toBe(400);
    expect(actualOversized.headers.get("cache-control")).toBe("no-store");
    expect(host.claimAssistantNotificationDeliveries).not.toHaveBeenCalled();
  });

  it("rejects cross-site browser delivery before Agent Host", async () => {
    const response = await browserDelivery(new Request(
      "http://127.0.0.1:3100/api/assistant/notifications/deliveries/browser",
      {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "claim" }),
      },
    ));
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.claimAssistantNotificationDeliveries).not.toHaveBeenCalled();
  });

  it("rejects browser delivery knobs controlled by the server", async () => {
    const response = await browserDelivery(request(
      "/api/assistant/notifications/deliveries/browser",
      "POST",
      { action: "claim", limit: 500 },
    ));
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(host.claimAssistantNotificationDeliveries).not.toHaveBeenCalled();
  });

  it("returns the authoritative current aggregate after a replay", async () => {
    host.markAssistantNotificationRead.mockResolvedValueOnce({
      notification: { ...notification(), version: 2, state: "read" },
      replayed: true,
    });
    host.getAssistantNotification
      .mockResolvedValueOnce({
        notification: {
          ...notification(),
          version: 3,
          state: "archived",
          updatedAt: "2026-08-05T00:40:00.000Z",
        },
      });
    const context = {
      params: Promise.resolve({ notificationId: notification().notificationId }),
    };
    const response = await transitionNotification(request(
      `/api/assistant/notifications/${notification().notificationId}`,
      "PATCH",
      {
        action: "read",
        operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        requestedAt: "2026-08-05T00:35:00.000Z",
        expectedVersion: 1,
      },
    ), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      replayed: true,
      notification: { version: 3, state: "archived" },
    });
  });
});

function request(
  pathname: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
) {
  return new Request(`http://127.0.0.1:3100${pathname}`, {
    method,
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function policy() {
  return {
    schemaVersion: 1 as const,
    policyId: "assistant-notification-policy:default" as const,
    version: 1,
    channels: { browser: false, desktop: false },
    quietHours: {
      enabled: false,
      startLocalTime: "22:00",
      endLocalTime: "07:00",
      timeZone: "Asia/Seoul",
    },
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

function notification() {
  return {
    schemaVersion: 1 as const,
    notificationId: `assistant-notification:${"a".repeat(64)}`,
    version: 1,
    source: {
      sourceKind: "scheduled-work" as const,
      executionRef: `sha256:${"b".repeat(64)}`,
      dispatchRef: `sha256:${"c".repeat(64)}`,
      scheduleRef: `sha256:${"d".repeat(64)}`,
      scheduleVersion: 1,
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "22222222-2222-4222-8222-222222222222",
      runId: `scheduled-run:${"e".repeat(48)}`,
    },
    kind: "completed" as const,
    outcomeCode: "completed" as const,
    state: "unread" as const,
    deliveries: {
      browser: { state: "disabled" as const },
      desktop: { state: "disabled" as const },
    },
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

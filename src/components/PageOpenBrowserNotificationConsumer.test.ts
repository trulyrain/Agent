import { describe, expect, it, vi } from "vitest";

import {
  isLoopbackHostname,
  notificationBody,
  PAGE_OPEN_NOTIFICATION_TITLE,
  pageOpenNotificationOptions,
  processPageOpenDelivery,
  requestDeliveryMutationWithReplay,
  waitForNotificationDisplay,
} from "./PageOpenBrowserNotificationConsumer";

describe("AC-10F page-open notification privacy helpers", () => {
  it("accepts only exact loopback hostnames", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
    expect(isLoopbackHostname("[::1]")).toBe(true);
    expect(isLoopbackHostname("localhost.attacker.example")).toBe(false);
    expect(isLoopbackHostname("192.168.0.3")).toBe(false);
  });

  it("uses fixed content-free messages", () => {
    const canary = "objective-secret-canary";
    const messages = [
      notificationBody("completed"),
      notificationBody("failed"),
      notificationBody("cancelled"),
      notificationBody("interrupted"),
      notificationBody("approval-required"),
    ];
    expect(messages.join(" ")).not.toContain(canary);
    expect(new Set(messages).size).toBe(3);
  });

  it("builds a stable-tag, non-renotifying, content-free OS notification", () => {
    const item = claim().notification;
    const options = pageOpenNotificationOptions(item);
    expect(PAGE_OPEN_NOTIFICATION_TITLE).toBe("Ari 업무 알림");
    expect(options).toMatchObject({
      tag: item.notificationId,
      renotify: false,
    });
    expect(`${PAGE_OPEN_NOTIFICATION_TITLE} ${options.body}`).not.toContain(
      "objective-secret-canary",
    );
  });

  it("ACKs only after display and defers only display failures", async () => {
    const order: string[] = [];
    const acknowledge = vi.fn(async () => { order.push("ack"); });
    const defer = vi.fn(async () => { order.push("defer"); });
    const displayed = await processPageOpenDelivery(claim(), {
      display: async () => { order.push("display"); },
      acknowledge,
      defer,
    });
    expect(displayed).toBe("acknowledged");
    expect(order).toEqual(["display", "ack"]);
    expect(defer).not.toHaveBeenCalled();

    order.length = 0;
    acknowledge.mockClear();
    defer.mockClear();
    const failed = await processPageOpenDelivery(claim(), {
      display: async () => { order.push("display"); throw new Error("canary"); },
      acknowledge,
      defer,
    });
    expect(failed).toBe("deferred");
    expect(order).toEqual(["display", "defer"]);
    expect(acknowledge).not.toHaveBeenCalled();
  });

  it("does not defer after a displayed notification loses its ACK", async () => {
    const defer = vi.fn(async () => undefined);
    const outcome = await processPageOpenDelivery(claim(), {
      display: async () => undefined,
      acknowledge: async () => { throw new Error("lost response"); },
      defer,
    });
    expect(outcome).toBe("displayed-unacknowledged");
    expect(defer).not.toHaveBeenCalled();
  });

  it("retries a lost delivery mutation response with the exact same operation", async () => {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body));
      if (bodies.length === 1) throw new Error("lost response");
      return new Response(JSON.stringify({ acknowledged: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(requestDeliveryMutationWithReplay("ack", claim()))
        .resolves.toEqual({ acknowledged: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(bodies[0]).toBe(bodies[1]);
      expect(JSON.parse(bodies[0]!)).toMatchObject({
        action: "ack",
        jobId: claim().jobId,
        attemptCount: claim().attemptCount,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("waits for onshow and rejects an asynchronous display error", async () => {
    const shown = fakeNotification();
    const shownPromise = waitForNotificationDisplay(shown, 100);
    shown.onshow?.call(shown as unknown as Notification, new Event("show"));
    await expect(shownPromise).resolves.toBeUndefined();
    expect(shown.close).not.toHaveBeenCalled();

    const failed = fakeNotification();
    const failedPromise = waitForNotificationDisplay(failed, 100);
    failed.onerror?.call(failed as unknown as Notification, new Event("error"));
    await expect(failedPromise).rejects.toThrow("not shown");
    expect(failed.close).toHaveBeenCalledOnce();
  });
});

function fakeNotification() {
  return {
    close: vi.fn(),
    onshow: null as Notification["onshow"],
    onerror: null as Notification["onerror"],
  };
}

function claim() {
  return {
    jobId: "assistant-notification-delivery:browser:test",
    attemptCount: 1,
    claimExpiresAt: "2026-08-05T00:01:00.000Z",
    notification: {
      notificationId: "assistant-notification:test",
      kind: "completed" as const,
      outcomeCode: "completed" as const,
      createdAt: "2026-08-05T00:00:00.000Z",
    },
  };
}

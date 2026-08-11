import { describe, expect, it, vi } from "vitest";

import {
  consumeAssistantDesktopNotifications,
  desktopEnvelope,
  type AssistantDesktopNotificationHostClient,
} from "./assistant-notification-desktop-consumer";
import type {
  AssistantNotificationDeliveryJob,
} from "./assistant-notification-protocol";

describe("page-independent desktop notification consumer", () => {
  it("displays content-free copy and ACKs only the exact desktop claim", async () => {
    const delivery = scheduledDelivery("completed", "completed");
    const client = clientWith(delivery);
    const display = vi.fn(async (envelope) => ({
      displayed: true as const,
      deliveryId: envelope.deliveryId,
    }));

    await expect(consumeAssistantDesktopNotifications({
      client,
      adapter: { display },
    })).resolves.toEqual({
      claimed: 1,
      displayed: 1,
      acknowledged: 1,
      deferred: 0,
    });
    expect(display).toHaveBeenCalledWith(expect.objectContaining({
      schemaVersion: 1,
      deliveryId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      title: "Ari 업무 완료",
      body: "Ari에서 완료 결과를 확인하세요.",
      kind: "completed",
      outcomeCode: "completed",
    }));
    const serialized = JSON.stringify(display.mock.calls[0]![0]);
    expect(serialized).not.toContain(delivery.notificationId);
    expect(serialized).not.toContain(delivery.source.projectId);
    expect(client.acknowledgeAssistantNotificationDelivery)
      .toHaveBeenCalledWith(expect.objectContaining({
        consumerId: "ari-desktop-notification-v1",
        channel: "desktop",
        jobId: "desktop-job",
        attemptCount: 1,
      }));
    expect(client.deferAssistantNotificationDelivery).not.toHaveBeenCalled();
  });

  it("defers without ACK when native display fails", async () => {
    const delivery = scheduledDelivery("approval-required", "approval-required");
    const client = clientWith(delivery);
    const result = await consumeAssistantDesktopNotifications({
      client,
      adapter: {
        display: async () => {
          throw new Error("native details must not escape");
        },
      },
    });

    expect(result).toEqual({
      claimed: 1,
      displayed: 0,
      acknowledged: 0,
      deferred: 1,
    });
    expect(client.acknowledgeAssistantNotificationDelivery)
      .not.toHaveBeenCalled();
    expect(client.deferAssistantNotificationDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        consumerId: "ari-desktop-notification-v1",
        channel: "desktop",
        retryDelayMs: 60_000,
        failureCode: "desktop-display-failed",
      }),
    );
  });

  it("uses one stable replacement ID for replayed native display", () => {
    const delivery = scheduledDelivery("failed", "interrupted");
    expect(desktopEnvelope(delivery)).toEqual(desktopEnvelope(delivery));
    expect(desktopEnvelope(delivery)).toMatchObject({
      title: "Ari 업무 확인 필요",
      body: "Ari에서 실행 상태를 확인하세요.",
    });
  });
});

function clientWith(
  delivery: AssistantNotificationDeliveryJob,
): AssistantDesktopNotificationHostClient & {
  acknowledgeAssistantNotificationDelivery: ReturnType<typeof vi.fn>;
  deferAssistantNotificationDelivery: ReturnType<typeof vi.fn>;
} {
  return {
    claimAssistantNotificationDeliveries: vi.fn(async () => ({
      consumerId: "ari-desktop-notification-v1" as const,
      channel: "desktop" as const,
      deliveries: [{
        jobId: "desktop-job",
        attemptCount: 1,
        claimExpiresAt: "2026-08-09T08:00:00.000Z",
        delivery,
      }],
    })),
    acknowledgeAssistantNotificationDelivery: vi.fn(async () => ({
      acknowledged: true,
    })),
    deferAssistantNotificationDelivery: vi.fn(async () => ({
      deferred: true,
    })),
  };
}

function scheduledDelivery(
  kind: AssistantNotificationDeliveryJob["kind"],
  outcomeCode: AssistantNotificationDeliveryJob["outcomeCode"],
): AssistantNotificationDeliveryJob {
  return {
    schemaVersion: 1,
    notificationId: "notification:desktop-canary",
    source: {
      sourceKind: "scheduled-work",
      executionRef: `sha256:${"a".repeat(64)}`,
      dispatchRef: `sha256:${"b".repeat(64)}`,
      scheduleRef: `sha256:${"c".repeat(64)}`,
      scheduleVersion: 1,
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "22222222-2222-4222-8222-222222222222",
      runId: "scheduled:33333333-3333-4333-8333-333333333333",
    },
    kind,
    outcomeCode,
    channel: "desktop",
    availableAt: "2026-08-09T07:59:00.000Z",
    createdAt: "2026-08-09T07:58:00.000Z",
  };
}

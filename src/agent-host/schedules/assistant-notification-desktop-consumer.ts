import { createHash } from "node:crypto";

import {
  ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
  type AssistantNotificationDeliveryAckParams,
  type AssistantNotificationDeliveryClaimParams,
  type AssistantNotificationDeliveryClaimResult,
  type AssistantNotificationDeliveryDeferParams,
  type AssistantNotificationDeliveryJob,
} from "./assistant-notification-protocol";

export interface AssistantDesktopNotificationEnvelope {
  schemaVersion: 1;
  deliveryId: string;
  title: string;
  body: string;
  kind: AssistantNotificationDeliveryJob["kind"];
  outcomeCode: AssistantNotificationDeliveryJob["outcomeCode"];
}

export interface AssistantDesktopNotificationAdapter {
  /** Must replace, not duplicate, an existing toast with the same deliveryId. */
  display(
    envelope: AssistantDesktopNotificationEnvelope,
  ): Promise<{ displayed: true; deliveryId: string }>;
}

export interface AssistantDesktopNotificationHostClient {
  claimAssistantNotificationDeliveries(
    params: AssistantNotificationDeliveryClaimParams,
  ): Promise<AssistantNotificationDeliveryClaimResult>;
  acknowledgeAssistantNotificationDelivery(
    params: AssistantNotificationDeliveryAckParams,
  ): Promise<unknown>;
  deferAssistantNotificationDelivery(
    params: AssistantNotificationDeliveryDeferParams,
  ): Promise<unknown>;
}

export interface AssistantDesktopNotificationConsumerResult {
  claimed: number;
  displayed: number;
  acknowledged: number;
  deferred: number;
}

/**
 * One page-independent delivery pass. This contract intentionally carries no
 * prompt, provider credential, model output, filesystem path, or raw source
 * identifier into the native display adapter.
 */
export async function consumeAssistantDesktopNotifications(input: {
  client: AssistantDesktopNotificationHostClient;
  adapter: AssistantDesktopNotificationAdapter;
  limit?: number;
  leaseMs?: number;
  retryDelayMs?: number;
}): Promise<AssistantDesktopNotificationConsumerResult> {
  const limit = input.limit ?? 1;
  const leaseMs = input.leaseMs ?? 60_000;
  const retryDelayMs = input.retryDelayMs ?? 60_000;
  const claimed = await input.client.claimAssistantNotificationDeliveries({
    consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
    channel: "desktop",
    limit,
    leaseMs,
  });
  const result = {
    claimed: claimed.deliveries.length,
    displayed: 0,
    acknowledged: 0,
    deferred: 0,
  };
  for (const claim of claimed.deliveries) {
    const envelope = desktopEnvelope(claim.delivery);
    try {
      const receipt = await input.adapter.display(envelope);
      if (
        !receipt ||
        receipt.displayed !== true ||
        receipt.deliveryId !== envelope.deliveryId
      ) {
        throw new Error("desktop display receipt mismatch");
      }
      result.displayed += 1;
      await input.client.acknowledgeAssistantNotificationDelivery({
        idempotencyKey: deliveryOperationKey(
          "ack",
          claim.jobId,
          claim.attemptCount,
        ),
        consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
        channel: "desktop",
        jobId: claim.jobId,
        attemptCount: claim.attemptCount,
      });
      result.acknowledged += 1;
    } catch {
      await input.client.deferAssistantNotificationDelivery({
        idempotencyKey: deliveryOperationKey(
          "defer",
          claim.jobId,
          claim.attemptCount,
        ),
        consumerId: ASSISTANT_NOTIFICATION_DESKTOP_CONSUMER_ID,
        channel: "desktop",
        jobId: claim.jobId,
        attemptCount: claim.attemptCount,
        retryDelayMs,
        failureCode: "desktop-display-failed",
      });
      result.deferred += 1;
    }
  }
  return Object.freeze(result);
}

export function desktopEnvelope(
  delivery: AssistantNotificationDeliveryJob,
): AssistantDesktopNotificationEnvelope {
  const copy = notificationCopy(delivery.kind);
  return Object.freeze({
    schemaVersion: 1,
    deliveryId: `sha256:${createHash("sha256")
      .update(`ari:desktop-notification:v1\0${delivery.notificationId}`)
      .digest("hex")}`,
    title: copy.title,
    body: copy.body,
    kind: delivery.kind,
    outcomeCode: delivery.outcomeCode,
  });
}

function notificationCopy(kind: AssistantNotificationDeliveryJob["kind"]) {
  if (kind === "completed") {
    return { title: "Ari 업무 완료", body: "Ari에서 완료 결과를 확인하세요." };
  }
  if (kind === "approval-required") {
    return { title: "Ari 승인 필요", body: "Ari에서 승인 요청을 확인하세요." };
  }
  return { title: "Ari 업무 확인 필요", body: "Ari에서 실행 상태를 확인하세요." };
}

function deliveryOperationKey(
  operation: "ack" | "defer",
  jobId: string,
  attemptCount: number,
): string {
  const digest = createHash("sha256")
    .update(
      `ari:desktop-notification:${operation}:v1\0${jobId}\0${attemptCount}`,
    )
    .digest("hex")
    .slice(0, 32);
  return `assistant-notification-${operation}:desktop:${digest}`;
}

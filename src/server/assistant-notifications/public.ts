import type {
  AssistantNotification,
  AssistantNotificationDeliveryClaimResult,
  AssistantNotificationPolicy,
} from "@/agent-host/schedules/assistant-notification-protocol";

export function publicAssistantNotification(
  notification: AssistantNotification,
) {
  return {
    schemaVersion: notification.schemaVersion,
    notificationId: notification.notificationId,
    version: notification.version,
    source: {
      projectId: notification.source.projectId,
      threadId: notification.source.threadId,
      runId: notification.source.runId,
    },
    kind: notification.kind,
    outcomeCode: notification.outcomeCode,
    state: notification.state,
    deliveries: {
      browser: publicDeliveryState(notification.deliveries.browser),
      desktop: publicDeliveryState(notification.deliveries.desktop),
    },
    createdAt: notification.createdAt,
    updatedAt: notification.updatedAt,
  };
}

function publicDeliveryState(
  delivery: AssistantNotification["deliveries"]["browser"],
) {
  if (delivery.state === "disabled") return { state: delivery.state };
  if (delivery.state === "pending") {
    return { state: delivery.state, availableAt: delivery.availableAt };
  }
  return {
    state: delivery.state,
    availableAt: delivery.availableAt,
    deliveredAt: delivery.deliveredAt,
  };
}

export function publicAssistantNotificationPolicy(
  policy: AssistantNotificationPolicy,
  desktopCapability: "user-session" | "unavailable" = "unavailable",
) {
  return {
    schemaVersion: policy.schemaVersion,
    version: policy.version,
    channels: policy.channels,
    quietHours: policy.quietHours,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    capabilities: {
      browser: "page-open" as const,
      desktop: desktopCapability,
    },
  };
}

export function publicBrowserDeliveryClaims(
  result: AssistantNotificationDeliveryClaimResult,
) {
  return {
    deliveries: result.deliveries.map((claim) => ({
      jobId: claim.jobId,
      attemptCount: claim.attemptCount,
      claimExpiresAt: claim.claimExpiresAt,
      notification: {
        notificationId: claim.delivery.notificationId,
        kind: claim.delivery.kind,
        outcomeCode: claim.delivery.outcomeCode,
        createdAt: claim.delivery.createdAt,
      },
    })),
  };
}

export type PublicAssistantNotification = ReturnType<
  typeof publicAssistantNotification
>;
export type PublicAssistantNotificationPolicy = ReturnType<
  typeof publicAssistantNotificationPolicy
>;
export type PublicBrowserDeliveryClaims = ReturnType<
  typeof publicBrowserDeliveryClaims
>;

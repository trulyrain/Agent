"use client";

import { useCallback, useEffect, useRef } from "react";

import type {
  PublicAssistantNotification,
  PublicBrowserDeliveryClaims,
} from "@/server/assistant-notifications/public";

type DeliveryClaim = PublicBrowserDeliveryClaims["deliveries"][number];

export function PageOpenBrowserNotificationConsumer({
  onDelivered,
  onOpen,
}: {
  onDelivered?: () => void;
  onOpen: (notification: PublicAssistantNotification) => void;
}) {
  const claiming = useRef(false);
  const onDeliveredRef = useRef(onDelivered);
  const onOpenRef = useRef(onOpen);

  useEffect(() => { onDeliveredRef.current = onDelivered; }, [onDelivered]);
  useEffect(() => { onOpenRef.current = onOpen; }, [onOpen]);

  const claimOnce = useCallback(async () => {
    if (
      claiming.current ||
      !canDisplayPageOpenNotification()
    ) return;
    claiming.current = true;
    try {
      const result = await requestJson<PublicBrowserDeliveryClaims>(
        "/api/assistant/notifications/deliveries/browser",
        { method: "POST", body: JSON.stringify({ action: "claim" }) },
      );
      const claim = result.deliveries[0];
      if (!claim) return;
      const outcome = await processPageOpenDelivery(claim, {
        display: (item) => displayClaim(
          item,
          (notification) => onOpenRef.current(notification),
        ),
        acknowledge: (item) => requestDeliveryMutationWithReplay("ack", item),
        defer: (item) => requestDeliveryMutationWithReplay("defer", item),
      });
      if (outcome !== "deferred") {
        onDeliveredRef.current?.();
      }
    } catch {
      // Host/network failures are recovered by the durable queue and the next
      // bounded poll. No browser exception or request content is persisted.
    } finally {
      claiming.current = false;
    }
  }, []);

  useEffect(() => {
    const run = () => void claimOnce();
    const visible = () => {
      if (document.visibilityState === "visible") run();
    };
    run();
    window.addEventListener("focus", run);
    window.addEventListener("online", run);
    document.addEventListener("visibilitychange", visible);
    const interval = window.setInterval(run, 60_000);
    return () => {
      window.removeEventListener("focus", run);
      window.removeEventListener("online", run);
      document.removeEventListener("visibilitychange", visible);
      window.clearInterval(interval);
    };
  }, [claimOnce]);

  return null;
}

export async function requestDeliveryMutationWithReplay(
  action: "ack" | "defer",
  claim: DeliveryClaim,
) {
  const operationId = crypto.randomUUID();
  const body = JSON.stringify({
    action,
    operationId,
    jobId: claim.jobId,
    attemptCount: claim.attemptCount,
    ...(action === "defer" ? { reason: "display-failed" as const } : {}),
  });
  try {
    return await requestJson(
      "/api/assistant/notifications/deliveries/browser",
      { method: "POST", body },
    );
  } catch {
    // The same operation ID lets Agent Host replay a committed ACK/defer
    // without applying a second queue or notification transition when only
    // the first HTTP response was lost.
    return requestJson(
      "/api/assistant/notifications/deliveries/browser",
      { method: "POST", body },
    );
  }
}

export async function processPageOpenDelivery(
  claim: DeliveryClaim,
  dependencies: {
    display: (claim: DeliveryClaim) => Promise<void>;
    acknowledge: (claim: DeliveryClaim) => Promise<unknown>;
    defer: (claim: DeliveryClaim) => Promise<unknown>;
  },
): Promise<"acknowledged" | "displayed-unacknowledged" | "deferred"> {
  try {
    await dependencies.display(claim);
  } catch {
    try {
      await dependencies.defer(claim);
    } catch {
      // The durable lease makes a lost defer retryable.
    }
    return "deferred";
  }
  try {
    await dependencies.acknowledge(claim);
    return "acknowledged";
  } catch {
    // Never defer after display. The stable Notification tag bounds duplicate
    // delivery when the ACK response is lost.
    return "displayed-unacknowledged";
  }
}

async function displayClaim(
  claim: DeliveryClaim,
  onOpen: (notification: PublicAssistantNotification) => void,
) {
  let toast: Notification;
  try {
    toast = new Notification(
      PAGE_OPEN_NOTIFICATION_TITLE,
      pageOpenNotificationOptions(claim.notification),
    );
  } catch {
    throw new Error("The page-open notification could not be displayed.");
  }
  toast.onclick = () => {
    window.focus();
    toast.close();
    void openNotification(claim.notification.notificationId, onOpen);
  };
  await waitForNotificationDisplay(toast);
}

export function waitForNotificationDisplay(
  toast: Pick<Notification, "close" | "onshow" | "onerror">,
  timeoutMs = 10_000,
) {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (result: "shown" | "failed") => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timeout);
      if (result === "shown") resolve();
      else {
        toast.close();
        reject(new Error("The page-open notification was not shown."));
      }
    };
    const timeout = globalThis.setTimeout(() => finish("failed"), timeoutMs);
    toast.onshow = () => finish("shown");
    toast.onerror = () => finish("failed");
  });
}

async function openNotification(
  notificationId: string,
  onOpen: (notification: PublicAssistantNotification) => void,
) {
  try {
    const result = await requestJson<{ notification: PublicAssistantNotification }>(
      `/api/assistant/notifications/${encodeURIComponent(notificationId)}`,
      { cache: "no-store" },
    );
    onOpen(result.notification);
  } catch {
    // The Inbox remains the durable recovery path when a click races a
    // transition or the local Agent Host is temporarily unavailable.
  }
}

function canDisplayPageOpenNotification() {
  if (typeof Notification === "undefined") return false;
  if (Notification.permission !== "granted") return false;
  if (document.visibilityState !== "visible") return false;
  return isLoopbackHostname(window.location.hostname);
}

export function isLoopbackHostname(hostname: string) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  return normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1";
}

export function notificationBody(
  outcomeCode: DeliveryClaim["notification"]["outcomeCode"],
) {
  if (outcomeCode === "completed") {
    return "예약된 업무가 완료되었습니다. Ari에서 결과를 확인하세요.";
  }
  if (outcomeCode === "approval-required") {
    return "예약된 업무에 확인이 필요합니다. Ari에서 요청을 검토하세요.";
  }
  return "예약된 업무가 종료되었습니다. Ari에서 상태를 확인하세요.";
}

export const PAGE_OPEN_NOTIFICATION_TITLE = "Ari 업무 알림";

export function pageOpenNotificationOptions(
  notification: DeliveryClaim["notification"],
) {
  const options: NotificationOptions & { renotify: boolean } = {
    body: notificationBody(notification.outcomeCode),
    tag: notification.notificationId,
    renotify: false,
  };
  return options;
}

async function requestJson<T = unknown>(url: string, init?: RequestInit) {
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof body.error === "string" ? body.error : `HTTP ${response.status}`,
    );
  }
  return body as T;
}

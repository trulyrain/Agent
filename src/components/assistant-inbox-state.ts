import type { PublicAssistantNotification } from "@/server/assistant-notifications/public";

export type NotificationLedgerState = "unread" | "read" | "archived";

type InboxMergeItem = {
  id: string;
  runId: string;
  kind: "question" | "approval" | "review" | "error" | "completed";
  createdAt: string;
  notificationState?: NotificationLedgerState;
};

export function mergeNotificationLedgerPage(
  current: PublicAssistantNotification[],
  incoming: PublicAssistantNotification[],
  state: NotificationLedgerState,
  append: boolean,
) {
  const byId = new Map<string, PublicAssistantNotification>();
  for (const notification of current) {
    if (append || notification.state !== state) {
      byId.set(notification.notificationId, notification);
    }
  }
  for (const notification of incoming) {
    byId.set(notification.notificationId, notification);
  }
  return [...byId.values()].sort(
    (left, right) =>
      right.createdAt.localeCompare(left.createdAt) ||
      right.notificationId.localeCompare(left.notificationId),
  );
}

export function mergeAssistantInboxItems<
  TLive extends InboxMergeItem,
  TScheduled extends InboxMergeItem,
>(
  liveItems: TLive[],
  scheduledItems: TScheduled[],
) {
  const scheduledApprovalByRun = new Map(
    scheduledItems
      .filter((item) => item.kind === "approval")
      .map((item) => [item.runId, item]),
  );
  const mergedApprovalIds = new Set<string>();
  const terminalNotificationRunIds = new Set(
    scheduledItems
      .filter((item) => item.kind === "completed" || item.kind === "error")
      .map((item) => item.runId),
  );
  return [
    ...liveItems.flatMap((item): Array<TLive | (TLive & TScheduled)> => {
      const scheduledApproval = item.kind === "approval"
        ? scheduledApprovalByRun.get(item.runId)
        : undefined;
      if (scheduledApproval) {
        mergedApprovalIds.add(scheduledApproval.id);
        return [{ ...item, ...scheduledApproval }];
      }
      if (
        terminalNotificationRunIds.has(item.runId) &&
        (item.kind === "completed" || item.kind === "error")
      ) return [];
      return [item];
    }),
    ...scheduledItems.filter((item) => !mergedApprovalIds.has(item.id)),
  ].sort(
    (left, right) =>
      inboxPriority(left.kind) - inboxPriority(right.kind) ||
      right.createdAt.localeCompare(left.createdAt),
  );
}

export function assistantInboxAttentionCount(items: InboxMergeItem[]) {
  return items.filter((item) => item.notificationState
    ? item.notificationState === "unread"
    : item.kind !== "completed"
  ).length;
}

export function assistantInboxItemVisible(
  item: InboxMergeItem,
  filter: NotificationLedgerState,
) {
  if (item.notificationState) return item.notificationState === filter;
  if (filter === "archived") return false;
  return filter === "unread"
    ? item.kind !== "completed"
    : item.kind === "completed";
}

export function findExactInboxRun<T extends { id: string; threadId: string }>(
  runs: T[],
  item: Pick<InboxMergeItem, "runId"> & { threadId: string },
) {
  return runs.find(
    (run) => run.id === item.runId && run.threadId === item.threadId,
  );
}

function inboxPriority(kind: InboxMergeItem["kind"]) {
  return { question: 0, approval: 1, error: 2, review: 3, completed: 4 }[kind];
}

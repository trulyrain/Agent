import { describe, expect, it } from "vitest";

import type { PublicAssistantNotification } from "@/server/assistant-notifications/public";
import {
  assistantInboxAttentionCount,
  assistantInboxItemVisible,
  findExactInboxRun,
  mergeAssistantInboxItems,
  mergeNotificationLedgerPage,
} from "./assistant-inbox-state";

describe("AC-10F Inbox state merge", () => {
  it("does not starve an unread page behind newer archived items", () => {
    const archived = Array.from({ length: 30 }, (_, index) =>
      notification(`archived-${index}`, "archived", index + 2)
    );
    const unread = notification("older-unread", "unread", 1);
    const merged = mergeNotificationLedgerPage(
      archived,
      [unread],
      "unread",
      false,
    );
    expect(merged).toHaveLength(31);
    expect(merged.some((item) => item.notificationId === unread.notificationId))
      .toBe(true);
  });

  it("replaces only a matching live terminal Run with its ledger item", () => {
    const live = [
      inbox("live-terminal", "run-a", "completed", "2026-08-05T00:00:00.000Z"),
      inbox("live-approval", "run-b", "approval", "2026-08-05T00:01:00.000Z"),
    ];
    const scheduled = [
      { ...inbox("ledger-terminal", "run-a", "completed", "2026-08-05T00:02:00.000Z"), notificationState: "unread" as const },
    ];
    const merged = mergeAssistantInboxItems(live, scheduled);
    expect(merged.map((item) => item.id)).toEqual([
      "live-approval",
      "ledger-terminal",
    ]);
  });

  it("classifies ledger states without hiding live approvals", () => {
    const items = [
      inbox("live-approval", "run-a", "approval", "2026-08-05T00:00:00.000Z"),
      { ...inbox("ledger-unread", "run-b", "completed", "2026-08-05T00:00:00.000Z"), notificationState: "unread" as const },
      { ...inbox("ledger-read", "run-c", "completed", "2026-08-05T00:00:00.000Z"), notificationState: "read" as const },
      { ...inbox("ledger-archived", "run-d", "error", "2026-08-05T00:00:00.000Z"), notificationState: "archived" as const },
    ];
    expect(assistantInboxAttentionCount(items)).toBe(2);
    expect(items.filter((item) => assistantInboxItemVisible(item, "unread")))
      .toHaveLength(2);
    expect(items.filter((item) => assistantInboxItemVisible(item, "read")))
      .toHaveLength(1);
    expect(items.filter((item) => assistantInboxItemVisible(item, "archived")))
      .toHaveLength(1);
  });

  it("merges future scheduled approval metadata into the live actionable item", () => {
    const live = [{
      ...inbox("live-approval", "run-a", "approval", "2026-08-05T00:00:00.000Z"),
      canApprove: true,
    }];
    const scheduled = [{
      ...inbox("ledger-approval", "run-a", "approval", "2026-08-05T00:01:00.000Z"),
      notificationState: "unread" as const,
      notificationVersion: 2,
    }];
    const merged = mergeAssistantInboxItems(live, scheduled);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: "ledger-approval",
      canApprove: true,
      notificationState: "unread",
      notificationVersion: 2,
    });
  });

  it("selects the exact historical Run instead of the newest Run in a thread", () => {
    const runs = [
      { id: "newest-run", threadId: "thread-a" },
      { id: "scheduled-run", threadId: "thread-a" },
    ];
    expect(findExactInboxRun(runs, {
      runId: "scheduled-run",
      threadId: "thread-a",
    }))?.toEqual({ id: "scheduled-run", threadId: "thread-a" });
    expect(findExactInboxRun(runs, {
      runId: "scheduled-run",
      threadId: "thread-b",
    })).toBeUndefined();
  });
});

function inbox(
  id: string,
  runId: string,
  kind: "question" | "approval" | "review" | "error" | "completed",
  createdAt: string,
) {
  return { id, runId, kind, createdAt };
}

function notification(
  suffix: string,
  state: "unread" | "read" | "archived",
  minute: number,
): PublicAssistantNotification {
  return {
    schemaVersion: 1,
    notificationId: `assistant-notification:${suffix}`,
    version: 1,
    source: {
      projectId: "11111111-1111-4111-8111-111111111111",
      threadId: "22222222-2222-4222-8222-222222222222",
      runId: `scheduled-run:${"a".repeat(48)}`,
    },
    kind: "completed",
    outcomeCode: "completed",
    state,
    deliveries: {
      browser: { state: "disabled" },
      desktop: { state: "disabled" },
    },
    createdAt: `2026-08-05T00:${String(minute).padStart(2, "0")}:00.000Z`,
    updatedAt: `2026-08-05T00:${String(minute).padStart(2, "0")}:00.000Z`,
  };
}

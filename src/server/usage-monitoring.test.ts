import { describe, expect, it } from "vitest";

import type { AriStoreData, UsageEntry } from "@/core/types";
import { summarizeUsage } from "./runtime";
import {
  createUsageMonitoringSnapshot,
  projectUsageEntries,
} from "./usage-monitoring";

const capturedAt = "2026-08-11T00:00:00.000Z";

describe("usage monitoring projection", () => {
  it("selects only project-attributable attempts and preserves unavailable telemetry", () => {
    const entries: UsageEntry[] = [
      measuredEntry("usage:a", { threadId: "thread:a", agentRole: "researcher" }),
      unavailableEntry("usage:a-unavailable", { runId: "run:a", agentRole: "planner" }),
      measuredEntry("usage:b", { threadId: "thread:b", agentRole: "coder" }),
      measuredEntry("usage:unscoped"),
    ];
    const data = {
      threads: [
        { id: "thread:a", projectId: "project:a" },
        { id: "thread:b", projectId: "project:b" },
      ],
      runs: [
        { id: "run:a", projectId: "project:a" },
        { id: "run:b", projectId: "project:b" },
      ],
      runTasks: [
        { id: "task:a", runId: "run:a" },
        { id: "task:b", runId: "run:b" },
      ],
      usageEntries: entries,
    } as unknown as Pick<
      AriStoreData,
      "threads" | "runs" | "runTasks" | "usageEntries"
    >;

    const selected = projectUsageEntries(data, "project:a");
    const snapshot = createUsageMonitoringSnapshot(
      summarizeUsage(selected),
      capturedAt,
    );

    expect(selected.map((entry) => entry.id)).toEqual([
      "usage:a",
      "usage:a-unavailable",
    ]);
    expect(snapshot).toMatchObject({
      schemaVersion: 1,
      scope: "project",
      capturedAt,
      status: "available",
      requests: 2,
      measuredRequests: 1,
      unavailableRequests: 1,
      totalTokens: 30,
      costMeasuredRequests: 0,
      costUnavailableRequests: 2,
    });
    expect(snapshot).not.toHaveProperty("estimatedCostUsd");
    expect(snapshot.byAgent).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentRole: "researcher", totalTokens: 30 }),
      expect.objectContaining({ agentRole: "planner", unavailableRequests: 1 }),
    ]));
  });

  it("omits token and cost totals when every attempt is unavailable", () => {
    const snapshot = createUsageMonitoringSnapshot(
      summarizeUsage([unavailableEntry("usage:unavailable")]),
      capturedAt,
    );

    expect(snapshot).toMatchObject({
      status: "available",
      requests: 1,
      measuredRequests: 0,
      unavailableRequests: 1,
      costMeasuredRequests: 0,
      costUnavailableRequests: 1,
    });
    expect(snapshot).not.toHaveProperty("totalTokens");
    expect(snapshot).not.toHaveProperty("estimatedCostUsd");
  });

  it("bounds each breakdown independently", () => {
    const entries = Array.from({ length: 55 }, (_, index) =>
      measuredEntry(`usage:${index}`, {
        provider: `provider:${String(index).padStart(2, "0")}`,
        model: `model:${index}`,
        agentRole: `custom-role:${index}` as UsageEntry["agentRole"],
      }));
    const snapshot = createUsageMonitoringSnapshot(
      summarizeUsage(entries),
      capturedAt,
    );

    expect(snapshot.byProvider).toHaveLength(50);
    expect(snapshot.byModel).toHaveLength(50);
    expect(snapshot.byAgent).toEqual([
      expect.objectContaining({ agentRole: "unknown", requests: 55 }),
    ]);
    expect(snapshot.omittedBreakdownRows).toEqual({
      providers: 5,
      models: 5,
      agents: 0,
    });
  });
});

function measuredEntry(
  id: string,
  overrides: Partial<UsageEntry> = {},
): UsageEntry {
  return {
    id,
    provider: "provider:a",
    model: "model:a",
    inputTokens: 20,
    outputTokens: 10,
    totalTokens: 30,
    source: "provider_reported",
    costSource: "unavailable",
    createdAt: capturedAt,
    ...overrides,
  };
}

function unavailableEntry(
  id: string,
  overrides: Partial<UsageEntry> = {},
): UsageEntry {
  return {
    id,
    provider: "provider:a",
    model: "model:a",
    source: "unavailable",
    costSource: "unavailable",
    createdAt: capturedAt,
    ...overrides,
  };
}

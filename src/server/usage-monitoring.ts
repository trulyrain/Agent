import type { AriStoreData, UsageEntry } from "@/core/types";
import type {
  AgentUsageSummary,
  ModelUsageSummary,
  ProviderUsageSummary,
  UsageEstimateSummary,
  UsageSummary,
} from "./runtime";

const MAX_BREAKDOWN_ROWS = 50;

export interface UsageMonitoringMetric {
  requests: number;
  measuredRequests: number;
  unavailableRequests: number;
  costMeasuredRequests: number;
  costUnavailableRequests: number;
  totalTokens?: number;
  estimatedCostUsd?: number;
}

export interface UsageMonitoringSnapshot extends UsageMonitoringMetric {
  schemaVersion: 1;
  scope: "project";
  capturedAt: string;
  status: "available" | "empty";
  tokenSources: UsageSummary["sources"];
  costSources: UsageSummary["costSources"];
  estimates: UsageEstimateSummary[];
  byProvider: Array<UsageMonitoringMetric & { provider: string }>;
  byModel: Array<UsageMonitoringMetric & { provider: string; model: string }>;
  byAgent: Array<UsageMonitoringMetric & { agentRole: string }>;
  omittedBreakdownRows: {
    providers: number;
    models: number;
    agents: number;
  };
}

/**
 * Selects only usage attempts attributable to the requested Project. Global
 * probes and orphaned/unscoped records are deliberately excluded.
 */
export function projectUsageEntries(
  data: Pick<AriStoreData, "threads" | "runs" | "runTasks" | "usageEntries">,
  projectId: string,
): UsageEntry[] {
  const threadIds = new Set(
    data.threads
      .filter((thread) => thread.projectId === projectId)
      .map((thread) => thread.id),
  );
  const runIds = new Set(
    data.runs
      .filter((run) => run.projectId === projectId)
      .map((run) => run.id),
  );
  const taskIds = new Set(
    data.runTasks
      .filter((task) => runIds.has(task.runId))
      .map((task) => task.id),
  );
  return data.usageEntries.filter((entry) =>
    (entry.threadId !== undefined && threadIds.has(entry.threadId)) ||
    (entry.runId !== undefined && runIds.has(entry.runId)) ||
    (entry.taskId !== undefined && taskIds.has(entry.taskId))
  );
}

/**
 * Produces a bounded, content-free telemetry projection for the Usage
 * Monitoring Agent. Totals are omitted when no attempt actually measured
 * them; unavailable telemetry must never be represented as numeric zero.
 */
export function createUsageMonitoringSnapshot(
  summary: UsageSummary,
  capturedAt: string,
): UsageMonitoringSnapshot {
  const byProvider = boundedBreakdown(
    summary.byProvider,
    (entry) => entry.provider,
  ).map((entry) => ({ provider: entry.provider, ...metric(entry) }));
  const byModel = boundedBreakdown(
    summary.byModel,
    (entry) => `${entry.provider}\u0000${entry.model}`,
  ).map((entry) => ({
    provider: entry.provider,
    model: entry.model,
    ...metric(entry),
  }));
  const byAgent = boundedBreakdown(
    summary.byAgent,
    (entry) => entry.agentRole,
  ).map((entry) => ({ agentRole: entry.agentRole, ...metric(entry) }));
  return {
    schemaVersion: 1,
    scope: "project",
    capturedAt,
    status: summary.requests > 0 ? "available" : "empty",
    ...metric(summary),
    tokenSources: [...summary.sources],
    costSources: [...summary.costSources],
    estimates: summary.estimates.map((entry) => ({ ...entry })),
    byProvider,
    byModel,
    byAgent,
    omittedBreakdownRows: {
      providers: Math.max(0, summary.byProvider.length - byProvider.length),
      models: Math.max(0, summary.byModel.length - byModel.length),
      agents: Math.max(0, summary.byAgent.length - byAgent.length),
    },
  };
}

function metric(input: {
  requests: number;
  measuredRequests: number;
  unavailableRequests: number;
  costMeasuredRequests: number;
  costUnavailableRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}): UsageMonitoringMetric {
  return {
    requests: input.requests,
    measuredRequests: input.measuredRequests,
    unavailableRequests: input.unavailableRequests,
    costMeasuredRequests: input.costMeasuredRequests,
    costUnavailableRequests: input.costUnavailableRequests,
    ...(input.measuredRequests > 0
      ? { totalTokens: input.totalTokens }
      : {}),
    ...(input.costMeasuredRequests > 0
      ? { estimatedCostUsd: input.estimatedCostUsd }
      : {}),
  };
}

function boundedBreakdown<
  T extends ProviderUsageSummary | ModelUsageSummary | AgentUsageSummary,
>(entries: readonly T[], identity: (entry: T) => string): T[] {
  return [...entries]
    .sort((left, right) =>
      right.requests - left.requests ||
      identity(left).localeCompare(identity(right)))
    .slice(0, MAX_BREAKDOWN_ROWS);
}

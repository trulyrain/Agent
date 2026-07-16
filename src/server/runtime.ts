import type {
  ProviderReadiness,
  ProviderStatus,
  ReasoningEffort,
  RunEvent,
  RunTask,
  Sensitivity,
  UsageEntry,
  UsageSource,
  WorkRun,
} from "@/core/types";
import {
  AriOrchestrator,
  createOrchestrator,
  createStorePersistence,
} from "./orchestrator";
import { createProviderGateway, type ProviderGateway } from "./providers";
import { reasoningEffortsForModel } from "./providers/reasoning";
import { DeterministicModelRouter } from "./router";
import { redactText } from "./security";
import { AriJsonStore, StoreConflictError, StoreNotFoundError, store } from "./store";

export interface EnrichedRun extends WorkRun {
  tasks: RunTask[];
  events: RunEvent[];
}

export interface ProviderUsageSummary {
  provider: string;
  requests: number;
  measuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ModelUsageSummary {
  provider: string;
  model: string;
  requests: number;
  measuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AgentUsageSummary {
  agentRole: string;
  requests: number;
  measuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface UsageSummary {
  requests: number;
  measuredRequests: number;
  unavailableRequests: number;
  sources: UsageSource[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  byProvider: ProviderUsageSummary[];
  byModel: ModelUsageSummary[];
  byAgent: AgentUsageSummary[];
}

export class AriRuntime {
  readonly store: AriJsonStore;
  readonly gateway: ProviderGateway;
  readonly orchestrator: AriOrchestrator;
  private readonly controllers = new Map<string, AbortController>();
  private readonly executions = new Map<string, Promise<unknown>>();
  private initialization?: Promise<void>;

  constructor(options: { store?: AriJsonStore; gateway?: ProviderGateway } = {}) {
    this.store = options.store ?? store;
    this.gateway = options.gateway ?? createProviderGateway();
    const router = new DeterministicModelRouter(this.gateway);
    this.orchestrator = createOrchestrator({
      gateway: this.gateway,
      router,
      persistence: createStorePersistence(this.store),
      maxParallel: Number(process.env.ARI_MAX_PARALLEL_AGENTS) || 3,
    });
  }

  initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.initializeOnce().catch((error) => {
        this.initialization = undefined;
        throw error;
      });
    }
    return this.initialization;
  }

  async providerStatuses(): Promise<ProviderStatus[]> {
    await this.initialize();
    const [readiness, descriptors, snapshot] = await Promise.all([
      this.gateway.readiness(),
      Promise.resolve(this.gateway.descriptors()),
      this.store.snapshot(),
    ]);
    const byId = new Map(readiness.map((item) => [item.id, item]));
    const persistedById = new Map(
      snapshot.providerStatuses.map((status) => [status.id, status]),
    );
    return descriptors.map((descriptor) => {
      const configured = byId.get(descriptor.id) ?? {
        id: descriptor.id,
        configured: false,
        ready: false,
        reason: "Provider readiness is unavailable.",
      };
      const persisted = persistedById.get(descriptor.id);
      const safeReason = sanitizeProviderDetail(configured.reason);
      const circuit = this.gateway.circuitSnapshot(descriptor.id);

      if (!configured.configured) {
        return {
          ...configured,
          reason: safeReason,
          label: descriptor.label,
          kind: descriptor.id,
          available: false,
          status: "disabled",
          model: descriptor.model,
          detail: safeReason ?? "Provider is not configured.",
          costClass: descriptor.costClass,
          roles: [...descriptor.roles],
          reasoningEfforts: descriptor.reasoningEfforts,
        };
      }

      if (!configured.ready) {
        return {
          ...configured,
          reason: safeReason,
          label: descriptor.label,
          kind: descriptor.id,
          available: false,
          status: "unavailable",
          model: descriptor.model,
          detail: safeReason ?? "Provider is currently unavailable.",
          costClass: descriptor.costClass,
          roles: [...descriptor.roles],
          reasoningEfforts: descriptor.reasoningEfforts,
          latencyMs: persisted?.latencyMs,
          checkedAt: persisted?.checkedAt,
        };
      }

      if (circuit.state === "open") {
        const retryInSeconds = circuit.openUntil
          ? Math.max(1, Math.ceil((circuit.openUntil - Date.now()) / 1_000))
          : 60;
        return {
          ...configured,
          label: descriptor.label,
          kind: descriptor.id,
          available: false,
          status: "unavailable",
          model: descriptor.model,
          detail: `Temporarily paused after repeated failures. Retry in about ${retryInSeconds}s.`,
          costClass: descriptor.costClass,
          roles: [...descriptor.roles],
          reasoningEfforts: descriptor.reasoningEfforts,
          latencyMs: persisted?.latencyMs,
          checkedAt: persisted?.checkedAt,
        };
      }

      const persistedMatchesModel =
        persisted?.configured &&
        (!persisted.model || persisted.model === descriptor.model);
      if (persistedMatchesModel) {
        return {
          ...persisted,
          configured: true,
          reason: sanitizeProviderDetail(persisted.reason),
          label: descriptor.label,
          kind: descriptor.id,
          model: descriptor.model,
          detail: sanitizeProviderDetail(persisted.detail ?? persisted.reason),
          costClass: descriptor.costClass,
          roles: [...descriptor.roles],
          reasoningEfforts: descriptor.reasoningEfforts,
        };
      }

      return {
        ...configured,
        reason: safeReason,
        label: descriptor.label,
        kind: descriptor.id,
        available: true,
        status: "degraded",
        model: descriptor.model,
        detail: "Configured; explicit connection diagnostics have not run yet.",
        costClass: descriptor.costClass,
        roles: [...descriptor.roles],
      };
    });
  }

  async diagnoseProviders(): Promise<ProviderStatus[]> {
    await this.initialize();
    return this.diagnoseProvidersInternal();
  }

  async assertSelectableModel(
    providerId: string,
    model: string,
    reasoningEffort?: ReasoningEffort,
  ): Promise<void> {
    const provider = (await this.providerStatuses()).find((item) => item.id === providerId);
    if (!provider?.configured || !provider.available) {
      throw new StoreConflictError("선택한 Provider는 현재 서버에서 사용할 수 없습니다.");
    }
    if (!provider.roles?.includes("main")) {
      throw new StoreConflictError("선택한 Provider는 Chat 모델로 사용할 수 없습니다.");
    }
    const models = provider.models?.length ? provider.models : provider.model ? [provider.model] : [];
    if (!models.includes(model)) {
      throw new StoreConflictError("선택한 모델은 서버가 확인한 Provider 모델 목록에 없습니다.");
    }
    if (
      reasoningEffort &&
      reasoningEffort !== "auto" &&
      !reasoningEffortsForModel(providerId, model).includes(reasoningEffort)
    ) {
      throw new StoreConflictError("선택한 추론 강도는 이 모델에서 사용할 수 없습니다.");
    }
  }

  private async diagnoseProvidersInternal(): Promise<ProviderStatus[]> {
    const descriptors = this.gateway.descriptors();
    return Promise.all(
      descriptors.map(async (descriptor) => {
        const provider = this.gateway.get(descriptor.id);
        const startedAt = Date.now();
        let configured: ProviderReadiness = {
          id: descriptor.id,
          configured: false,
          ready: false,
        };
        try {
          configured = await provider.readiness();
          if (configured.configured) {
            configured = await provider.readiness({ probe: true });
          }
        } catch (error) {
          configured = {
            id: descriptor.id,
            configured: configured.configured,
            ready: false,
            reason: sanitizeProviderDetail(
              error instanceof Error ? error.message : "Provider diagnostics failed.",
            ),
          };
        }
        const latencyMs = Math.max(0, Date.now() - startedAt);
        const detail = sanitizeProviderDetail(configured.reason);
        const status: ProviderStatus = {
          ...configured,
          reason: detail,
          label: descriptor.label,
          kind: descriptor.id,
          available: configured.ready,
          status: configured.ready
            ? "ready"
            : configured.configured
              ? "unavailable"
              : "disabled",
          model: descriptor.model,
          detail:
            detail ??
            (configured.ready
              ? "Connection diagnostics succeeded."
              : "Provider diagnostics failed."),
          costClass: descriptor.costClass,
          roles: [...descriptor.roles],
          reasoningEfforts: descriptor.reasoningEfforts,
          latencyMs,
          checkedAt: new Date().toISOString(),
        };
        if (configured.ready) this.gateway.resetCircuit(descriptor.id);
        return this.store.upsertProviderStatus(status);
      }),
    );
  }

  async enrichedRuns(runs?: readonly WorkRun[]): Promise<EnrichedRun[]> {
    const source = runs ? [...runs] : await this.store.listRuns();
    return Promise.all(
      source.map(async (run) => ({
        ...run,
        tasks: await this.store.listRunTasks(run.id),
        events: await this.store.listRunEvents(run.id),
      })),
    );
  }

  async startApprovedRun(runId: string, feedback?: string): Promise<WorkRun> {
    const current = await this.store.getRun(runId);
    if (!current) throw new Error(`Work run '${runId}' was not found.`);
    if (this.executions.has(runId)) throw new Error("This Work run is already executing.");

    const controller = new AbortController();
    this.controllers.set(runId, controller);
    const execution = this.orchestrator
      .approveWork({ runId, approved: true, feedback, signal: controller.signal })
      .catch(async (error) => {
        const run = await this.store.getRun(runId);
        if (
          run &&
          run.status !== "failed" &&
          run.status !== "cancelled" &&
          run.status !== "interrupted"
        ) {
          await this.store.updateRun(runId, {
            status: controller.signal.aborted ? "cancelled" : "failed",
            error: redactText(
              error instanceof Error ? error.message : "Work execution failed.",
            ),
            completedAt: new Date().toISOString(),
          });
        }
      })
      .finally(() => {
        this.controllers.delete(runId);
        this.executions.delete(runId);
      });
    this.executions.set(runId, execution);

    for (let attempt = 0; attempt < 25; attempt += 1) {
      const run = await this.store.getRun(runId);
      if (run && run.status !== "awaiting_approval") return run;
      await delay(20);
    }
    return (await this.store.getRun(runId)) ?? current;
  }

  async rejectRun(runId: string, feedback?: string): Promise<WorkRun> {
    const result = await this.orchestrator.approveWork({
      runId,
      approved: false,
      feedback,
    });
    return result.run;
  }

  async reviseRun(runId: string, feedback: string): Promise<WorkRun> {
    const current = await this.store.getRun(runId);
    if (!current) throw new StoreNotFoundError("Work run", runId);
    if (current.status !== "awaiting_approval") {
      throw new StoreConflictError("Only a Work plan awaiting approval can be revised.");
    }
    return (await this.orchestrator.reviseWork({ runId, feedback })).run;
  }

  async cancelRun(runId: string): Promise<WorkRun> {
    const run = await this.store.getRun(runId);
    if (!run) throw new Error(`Work run '${runId}' was not found.`);
    if (
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled" ||
      run.status === "interrupted"
    ) {
      return run;
    }
    const controller = this.controllers.get(runId);
    if (controller) {
      await this.store.updateRun(runId, { cancelRequestedAt: new Date().toISOString() });
      controller.abort();
      return (await this.store.getRun(runId)) ?? run;
    }
    const cancelled = await this.store.updateRun(runId, {
      status: "cancelled",
      error: "Cancelled by the user.",
      cancelRequestedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    await this.store.appendRunEvent({
      runId,
      type: "run.cancelled",
      label: "사용자가 실행을 취소했습니다",
    });
    return cancelled;
  }

  private async initializeOnce(): Promise<void> {
    await this.store.initialize();
    await this.store.normalizeInterruptedRuns();
    await this.store.purgeExpiredTemporaryThreads();
  }
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

declare global {
  var __ariRuntime: AriRuntime | undefined;
}

export const ariRuntime = globalThis.__ariRuntime ?? new AriRuntime();
if (process.env.NODE_ENV !== "production") globalThis.__ariRuntime = ariRuntime;

export function resolveSensitivity(
  requested: unknown,
  fallback: Sensitivity = "internal",
): Sensitivity {
  return requested === "public" || requested === "internal" || requested === "confidential"
    ? requested
    : fallback;
}

export function summarizeUsage(entries: readonly UsageEntry[]): UsageSummary {
  const byProvider = new Map<string, ProviderUsageSummary>();
  const byModel = new Map<string, ModelUsageSummary>();
  const byAgent = new Map<string, AgentUsageSummary>();
  const summary: UsageSummary = {
    requests: 0,
    measuredRequests: 0,
    unavailableRequests: 0,
    sources: [],
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    byProvider: [],
    byModel: [],
    byAgent: [],
  };

  const sources = new Set<UsageSource>();
  for (const entry of entries) {
    const source = entry.source ?? "unavailable";
    sources.add(source);
    summary.requests += 1;
    const measured = source !== "unavailable";
    if (measured) {
      summary.measuredRequests += 1;
      summary.inputTokens += entry.inputTokens;
      summary.outputTokens += entry.outputTokens;
      summary.totalTokens += entry.totalTokens;
      summary.estimatedCostUsd += entry.estimatedCostUsd;
    } else {
      summary.unavailableRequests += 1;
    }
    const provider = byProvider.get(entry.provider) ?? {
      provider: entry.provider,
      requests: 0,
      measuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    provider.requests += 1;
    if (measured) {
      provider.measuredRequests += 1;
      provider.totalTokens += entry.totalTokens;
      provider.estimatedCostUsd += entry.estimatedCostUsd;
    }
    byProvider.set(entry.provider, provider);
    const modelKey = `${entry.provider}\u0000${entry.model}`;
    const model = byModel.get(modelKey) ?? {
      provider: entry.provider,
      model: entry.model,
      requests: 0,
      measuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    model.requests += 1;
    if (measured) {
      model.measuredRequests += 1;
      model.totalTokens += entry.totalTokens;
      model.estimatedCostUsd += entry.estimatedCostUsd;
    }
    byModel.set(modelKey, model);
    const agentRole = entry.agentRole ?? "unknown";
    const agent = byAgent.get(agentRole) ?? {
      agentRole,
      requests: 0,
      measuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    agent.requests += 1;
    if (measured) {
      agent.measuredRequests += 1;
      agent.totalTokens += entry.totalTokens;
      agent.estimatedCostUsd += entry.estimatedCostUsd;
    }
    byAgent.set(agentRole, agent);
  }

  summary.byProvider = [...byProvider.values()].sort((left, right) =>
    left.provider.localeCompare(right.provider),
  );
  summary.byModel = [...byModel.values()].sort(
    (left, right) => left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model),
  );
  summary.byAgent = [...byAgent.values()].sort((left, right) => left.agentRole.localeCompare(right.agentRole));
  summary.sources = [...sources].sort();
  return summary;
}

export function sanitizeProviderDetail(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  const safe = redactText(detail, [
    process.env.LOCAL_LLM_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
  ])
    .replace(
      /\b(?:ARI|LOCAL_LLM|OPENAI|GEMINI|CODEX|ANTIGRAVITY)_[A-Z0-9_]+\b/g,
      "server setting",
    )
    .replace(/server setting and server setting are required\./gi, "Required server settings are missing.")
    .replace(/server setting is false\./gi, "Disabled in server settings.")
    .replace(/\s+/g, " ")
    .trim();
  return safe.slice(0, 500);
}

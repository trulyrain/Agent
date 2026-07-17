import type {
  ProviderReadiness,
  ProviderStatus,
  ReasoningEffort,
  ResolvedModelSelection,
  Role,
  RunMode,
  RunEvent,
  RunTask,
  SelectableModelCatalogEntry,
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
import { createRegistryHttpProviders } from "./providers/registry-factory";
import { secretStore, type SecretStore } from "./secrets/store";
import { isLikelyChatModel } from "./registry/model-qualification";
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
  costMeasuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ModelUsageSummary {
  provider: string;
  model: string;
  requests: number;
  measuredRequests: number;
  costMeasuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface AgentUsageSummary {
  agentRole: string;
  requests: number;
  measuredRequests: number;
  costMeasuredRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface UsageSummary {
  requests: number;
  measuredRequests: number;
  unavailableRequests: number;
  costMeasuredRequests: number;
  costUnavailableRequests: number;
  sources: UsageSource[];
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  byProvider: ProviderUsageSummary[];
  byModel: ModelUsageSummary[];
  byAgent: AgentUsageSummary[];
}

export interface ResolvedAgentModelSelection {
  agentDefinitionId: string;
  agentDefinitionRevision: number;
  providerId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
}

interface DispatchSelectionContext {
  mode?: RunMode;
  sensitivity?: Sensitivity;
}

const WORK_DISPATCH_ROLES: readonly Role[] = [
  "planner",
  "researcher",
  "coder",
  "analyst",
  "verifier",
  "synthesizer",
];

export class AriRuntime {
  readonly store: AriJsonStore;
  readonly gateway: ProviderGateway;
  readonly orchestrator: AriOrchestrator;
  private readonly controllers = new Map<string, AbortController>();
  private readonly executions = new Map<string, Promise<unknown>>();
  private initialization?: Promise<void>;
  private readonly registryProviderIds = new Set<string>();
  private readonly secrets: SecretStore;
  private registrySyncQueue: Promise<void> = Promise.resolve();

  constructor(options: { store?: AriJsonStore; gateway?: ProviderGateway; secrets?: SecretStore } = {}) {
    this.store = options.store ?? store;
    this.gateway = options.gateway ?? createProviderGateway();
    this.secrets = options.secrets ?? secretStore;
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
        reasoningEfforts: descriptor.reasoningEfforts,
      };
    });
  }

  async diagnoseProviders(): Promise<ProviderStatus[]> {
    await this.initialize();
    return this.diagnoseProvidersInternal();
  }

  async syncRegisteredProviders(): Promise<void> {
    const queued = this.registrySyncQueue.then(() => this.syncRegisteredProvidersOnce());
    this.registrySyncQueue = queued.catch(() => undefined);
    return queued;
  }

  private async syncRegisteredProvidersOnce(): Promise<void> {
    const registry = await this.store.registrySnapshot();
    const providers = await createRegistryHttpProviders(registry, this.secrets);
    const nextIds = new Set(providers.map((provider) => provider.descriptor.id));
    for (const id of this.registryProviderIds) if (!nextIds.has(id)) this.gateway.remove(id);
    for (const provider of providers) this.gateway.upsert(provider);
    this.registryProviderIds.clear();
    for (const id of nextIds) this.registryProviderIds.add(id);
  }

  async selectableModelCatalog(): Promise<SelectableModelCatalogEntry[]> {
    await this.initialize();
    await this.syncRegisteredProviders();
    const registry = await this.store.registrySnapshot();
    const descriptorList = this.gateway.descriptors();
    const descriptors = new Map(descriptorList.map((item) => [item.id, item]));
    const readiness = new Map(
      (await this.gateway.readiness()).map((item) => [item.id, item]),
    );
    const catalog: SelectableModelCatalogEntry[] = [];

    const append = (owner: {
      id: string;
      displayName: string;
      managedBy: string;
      enabled: boolean;
      userDisabled?: boolean;
      kind: string;
    }, ownerType: "provider" | "runtime", ready: boolean) => {
      if (owner.managedBy !== "user" || !owner.enabled || owner.userDisabled || !ready) return;
      const descriptor = descriptors.get(owner.id);
      const adapterReadiness = readiness.get(owner.id);
      if (!descriptor?.roles.has("main") || !adapterReadiness?.ready) return;
      const adapterModels = adapterReadiness.models?.length
        ? new Set(adapterReadiness.models)
        : undefined;
      const models = registry.modelProfiles
        .filter((model) =>
          model.managedBy === "user" &&
          model.enabled &&
          !model.userDisabled &&
          model.availability === "verified" &&
          model.capabilities.includes("chat") &&
          isLikelyChatModel(owner.kind, model.modelId) &&
          (ownerType === "provider"
            ? model.providerConnectionId === owner.id
            : model.runtimeProfileId === owner.id) &&
          (!adapterModels || adapterModels.has(model.modelId)))
        .map((model) => {
          const modes: RunMode[] = ["chat"];
          if (
            model.capabilities.includes("json") &&
            descriptor.capabilities.has("json") &&
            WORK_DISPATCH_ROLES.every((role) => descriptor.roles.has(role))
          ) {
            modes.push("work");
          }
          return {
            id: model.modelId,
            label: model.displayName,
            reasoningEfforts: [...model.reasoningEfforts],
            modes,
          };
        })
        .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
      if (!models.length) return;
      catalog.push({
        id: owner.id,
        label: owner.displayName,
        ownerType,
        kind: owner.kind,
        source: "registered",
        maxSensitivity: descriptor.maxSensitivity,
        models,
      });
    };

    for (const provider of registry.providerConnections) {
      append(provider, "provider", provider.health === "ready");
    }
    for (const runtime of registry.runtimeProfiles) {
      append(runtime, "runtime", runtime.availability === "ready");
    }
    if (!catalog.length && ["1", "true", "yes", "on"].includes((process.env.ARI_DEMO_MODE ?? "").trim().toLowerCase())) {
      const demo = descriptors.get("demo");
      const demoReadiness = readiness.get("demo");
      if (demo?.roles.has("main") && demoReadiness?.ready) {
        catalog.push({
          id: demo.id,
          label: demo.label,
          ownerType: "provider",
          kind: "demo",
          source: "demo",
          maxSensitivity: demo.maxSensitivity,
          models: [{
            id: demo.model,
            label: demo.model,
            reasoningEfforts: [],
            modes: [
              "chat",
              ...(demo.capabilities.has("json") && WORK_DISPATCH_ROLES.every((role) => demo.roles.has(role))
                ? ["work" as const]
                : []),
            ],
          }],
        });
      }
    }
    return catalog.sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  }

  async assertSelectableModel(
    providerId: string,
    model: string,
    reasoningEffort?: ReasoningEffort,
    context: DispatchSelectionContext = {},
  ): Promise<void> {
    const owner = (await this.selectableModelCatalog()).find((item) => item.id === providerId);
    if (!owner) throw new StoreConflictError("선택한 Provider는 등록되어 있지 않거나 현재 사용할 수 없습니다.");
    const selectedModel = owner.models.find((item) => item.id === model);
    if (!selectedModel) throw new StoreConflictError("선택한 모델은 활성화된 등록 모델 목록에 없습니다.");
    if (context.mode && !selectedModel.modes.includes(context.mode)) {
      throw new StoreConflictError(
        context.mode === "work"
          ? "선택한 모델은 Work 계획·검증에 필요한 역할과 JSON 출력을 지원하지 않습니다."
          : "선택한 모델은 Chat 실행을 지원하지 않습니다.",
      );
    }
    if (context.sensitivity && !allowsSensitivity(owner.maxSensitivity, context.sensitivity)) {
      throw new StoreConflictError(
        `선택한 공급자는 '${context.sensitivity}' 프로젝트 데이터를 처리하도록 허용되지 않았습니다. 프로젝트 민감도 또는 공급자 정책을 확인하세요.`,
      );
    }
    if (reasoningEffort && reasoningEffort !== "auto") {
      if (!selectedModel.reasoningEfforts.includes(reasoningEffort)) {
        throw new StoreConflictError("선택한 추론 강도는 이 모델에서 사용할 수 없습니다.");
      }
    }
  }

  async resolveAgentModelSelection(
    role: Role,
    context: DispatchSelectionContext = {},
  ): Promise<ResolvedAgentModelSelection | undefined> {
    const [registry, catalog] = await Promise.all([
      this.store.registrySnapshot(),
      this.selectableModelCatalog(),
    ]);
    const agent = registry.agentDefinitions
      .filter((item) => item.enabled && !item.userDisabled && item.isCurrent && item.roles.includes(role))
      .sort((left, right) =>
        Number(right.managedBy === "user") - Number(left.managedBy === "user") ||
        right.updatedAt.localeCompare(left.updatedAt) ||
        right.revision - left.revision ||
        left.id.localeCompare(right.id))[0];
    if (!agent) return undefined;

    const allowedModelIds = new Set(agent.modelSelector.allowedModelIds);
    if (agent.modelSelector.mode === "manual" && !allowedModelIds.size) return undefined;
    const allowedRuntimeIds = new Set(agent.runtimeSelector.allowedRuntimeIds);
    const descriptors = new Map(this.gateway.descriptors().map((descriptor) => [descriptor.id, descriptor]));
    const candidates = registry.modelProfiles
      .filter((model) =>
        model.enabled &&
        !model.userDisabled &&
        model.availability !== "unavailable" &&
        (!allowedModelIds.size || allowedModelIds.has(model.id)) &&
        (!agent.modelSelector.requiredCapabilities.length ||
          agent.modelSelector.requiredCapabilities.every((capability) => model.capabilities.includes(capability))) &&
        (!allowedRuntimeIds.size || Boolean(model.runtimeProfileId && allowedRuntimeIds.has(model.runtimeProfileId))))
      .flatMap((profile) => {
        const providerId = profile.providerConnectionId ?? profile.runtimeProfileId;
        const owner = providerId ? catalog.find((item) => item.id === providerId) : undefined;
        const model = owner?.models.find((item) => item.id === profile.modelId);
        const descriptor = providerId ? descriptors.get(providerId) : undefined;
        return providerId && owner && model && descriptor && catalogModelAllowed(owner, model, context)
          ? [{ profile, providerId, model, descriptor }]
          : [];
      })
      .sort((left, right) =>
        (right.descriptor.qualityByRole[role] ?? 0) - (left.descriptor.qualityByRole[role] ?? 0) ||
        left.descriptor.costClass - right.descriptor.costClass ||
        left.model.label.localeCompare(right.model.label) ||
        left.providerId.localeCompare(right.providerId) ||
        left.profile.id.localeCompare(right.profile.id));
    const selected = candidates[0];
    if (!selected) return undefined;
    const requestedReasoning = agent.defaultReasoning;
    const reasoningEffort = requestedReasoning === "auto" || selected.model.reasoningEfforts.includes(requestedReasoning)
      ? requestedReasoning
      : "auto";
    return {
      agentDefinitionId: agent.id,
      agentDefinitionRevision: agent.revision,
      providerId: selected.providerId,
      model: selected.model.id,
      reasoningEffort,
    };
  }

  async defaultModelSelection(
    context: DispatchSelectionContext = {},
  ): Promise<ResolvedModelSelection | undefined> {
    const [settings, catalog] = await Promise.all([
      this.store.getSettings(),
      this.selectableModelCatalog(),
    ]);
    const stored = settings.modelSelection;
    if (stored?.providerId && stored.model) {
      const owner = catalog.find((item) => item.id === stored.providerId);
      const model = owner?.models.find((item) => item.id === stored.model);
      const reasoning = stored.reasoningEffort ?? "auto";
      if (owner && model && catalogModelAllowed(owner, model, context) &&
        (reasoning === "auto" || model.reasoningEfforts.includes(reasoning))) {
        return {
          providerId: stored.providerId,
          model: stored.model,
          reasoningEffort: reasoning,
          source: "settings",
        };
      }
    }
    const agent = await this.resolveAgentModelSelection("main", context);
    if (agent) {
      return {
        providerId: agent.providerId,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        source: "agent",
        agentDefinitionId: agent.agentDefinitionId,
        agentDefinitionRevision: agent.agentDefinitionRevision,
      };
    }
    const eligible = catalog.flatMap((owner) =>
      owner.models
        .filter((model) => catalogModelAllowed(owner, model, context))
        .map((model) => ({ owner, model })),
    );
    const { owner, model } = eligible[0] ?? {};
    if (!owner || !model) return undefined;
    return {
      providerId: owner.id,
      model: model.id,
      reasoningEffort: "auto",
      source: owner.source === "demo" ? "demo" : "catalog",
    };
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
    await this.syncRegisteredProviders();
  }
}

function catalogModelAllowed(
  owner: SelectableModelCatalogEntry,
  model: SelectableModelCatalogEntry["models"][number],
  context: DispatchSelectionContext,
): boolean {
  return (!context.mode || model.modes.includes(context.mode)) &&
    (!context.sensitivity || allowsSensitivity(owner.maxSensitivity, context.sensitivity));
}

function allowsSensitivity(maximum: Sensitivity, requested: Sensitivity): boolean {
  const rank: Record<Sensitivity, number> = {
    public: 0,
    internal: 1,
    confidential: 2,
  };
  return rank[requested] <= rank[maximum];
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
    costMeasuredRequests: 0,
    costUnavailableRequests: 0,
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
    const costMeasured = entry.costSource
      ? entry.costSource !== "unavailable"
      : entry.estimatedCostUsd > 0;
    if (measured) {
      summary.measuredRequests += 1;
      summary.inputTokens += entry.inputTokens;
      summary.outputTokens += entry.outputTokens;
      summary.totalTokens += entry.totalTokens;
    } else {
      summary.unavailableRequests += 1;
    }
    if (costMeasured) {
      summary.costMeasuredRequests += 1;
      summary.estimatedCostUsd += entry.estimatedCostUsd;
    } else {
      summary.costUnavailableRequests += 1;
    }
    const provider = byProvider.get(entry.provider) ?? {
      provider: entry.provider,
      requests: 0,
      measuredRequests: 0,
      costMeasuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    provider.requests += 1;
    if (measured) {
      provider.measuredRequests += 1;
      provider.totalTokens += entry.totalTokens;
    }
    if (costMeasured) {
      provider.costMeasuredRequests += 1;
      provider.estimatedCostUsd += entry.estimatedCostUsd;
    }
    byProvider.set(entry.provider, provider);
    const modelKey = `${entry.provider}\u0000${entry.model}`;
    const model = byModel.get(modelKey) ?? {
      provider: entry.provider,
      model: entry.model,
      requests: 0,
      measuredRequests: 0,
      costMeasuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    model.requests += 1;
    if (measured) {
      model.measuredRequests += 1;
      model.totalTokens += entry.totalTokens;
    }
    if (costMeasured) {
      model.costMeasuredRequests += 1;
      model.estimatedCostUsd += entry.estimatedCostUsd;
    }
    byModel.set(modelKey, model);
    const agentRole = entry.agentRole ?? "unknown";
    const agent = byAgent.get(agentRole) ?? {
      agentRole,
      requests: 0,
      measuredRequests: 0,
      costMeasuredRequests: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    };
    agent.requests += 1;
    if (measured) {
      agent.measuredRequests += 1;
      agent.totalTokens += entry.totalTokens;
    }
    if (costMeasured) {
      agent.costMeasuredRequests += 1;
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

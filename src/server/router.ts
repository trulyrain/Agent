import type { ReasoningEffort, Role, RunMode, Sensitivity } from "@/core/types";
import type {
  ProviderCapability,
  ProviderDescriptor,
  ProviderGateway,
  ProviderId,
} from "./providers";

export type RoutingPolicy =
  | "economy"
  | "balanced"
  | "quality"
  | "fast"
  | "local-only";

export interface RouteRequest {
  role: Role;
  mode: RunMode;
  sensitivity: Sensitivity;
  requiredCapabilities?: readonly ProviderCapability[];
  estimatedInputTokens?: number;
  maxOutputTokens?: number;
  budgetUsd?: number;
  preferredProvider?: ProviderId;
  preferredModel?: string;
  reasoningEffort?: ReasoningEffort;
  excludedProviders?: readonly ProviderId[];
  policy?: RoutingPolicy;
}

export interface RouteCandidate {
  providerId: ProviderId;
  model: string;
  eligible: boolean;
  score?: number;
  estimatedCostUsd?: number;
  reasons: string[];
}

export interface RoutingDecision {
  providerId: ProviderId;
  model: string;
  score: number;
  estimatedCostUsd?: number;
  policy: RoutingPolicy;
  reasons: string[];
  candidates: RouteCandidate[];
}

export class NoEligibleProviderError extends Error {
  constructor(readonly candidates: RouteCandidate[]) {
    super("No ready provider satisfies the role, sensitivity, capability, and budget policy.");
    this.name = "NoEligibleProviderError";
  }
}

const SENSITIVITY_RANK: Record<Sensitivity, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
};

const POLICY_COST_PENALTY: Record<RoutingPolicy, number> = {
  economy: 18,
  balanced: 8,
  quality: 2,
  fast: 8,
  "local-only": 8,
};

export class DeterministicModelRouter {
  constructor(
    private readonly gateway: ProviderGateway,
    private readonly defaultPolicy: RoutingPolicy = routingPolicy(process.env.ARI_ROUTING_POLICY),
  ) {}

  async route(request: RouteRequest): Promise<RoutingDecision> {
    const policy = request.policy ?? this.defaultPolicy;
    const readiness = new Map(
      (await this.gateway.readiness()).map((entry) => [entry.id, entry]),
    );
    const descriptors = this.gateway
      .descriptors()
      .slice()
      .sort((left, right) => left.id.localeCompare(right.id));
    const excluded = new Set(request.excludedProviders ?? []);
    const hasReadyNonDemo = descriptors.some(
      (descriptor) => descriptor.id !== "demo" && readiness.get(descriptor.id)?.ready,
    );

    const candidates = descriptors.map((descriptor) =>
      this.evaluate({
        descriptor,
        request,
        policy,
        ready: readiness.get(descriptor.id)?.ready ?? false,
        readinessReason: readiness.get(descriptor.id)?.reason,
        excluded: excluded.has(descriptor.id),
        suppressDemo:
          descriptor.id === "demo" &&
          hasReadyNonDemo &&
          request.preferredProvider !== "demo",
      }),
    );
    const ranked = candidates
      .filter((candidate) => candidate.eligible)
      .sort(
        (left, right) =>
          (right.score ?? Number.NEGATIVE_INFINITY) -
            (left.score ?? Number.NEGATIVE_INFINITY) ||
          left.providerId.localeCompare(right.providerId),
      );
    const selected = ranked[0];
    if (!selected || selected.score === undefined) {
      throw new NoEligibleProviderError(candidates);
    }
    return {
      providerId: selected.providerId,
      model: selected.model,
      score: selected.score,
      estimatedCostUsd: selected.estimatedCostUsd,
      policy,
      reasons: selected.reasons,
      candidates,
    };
  }

  private evaluate(options: {
    descriptor: ProviderDescriptor;
    request: RouteRequest;
    policy: RoutingPolicy;
    ready: boolean;
    readinessReason?: string;
    excluded: boolean;
    suppressDemo: boolean;
  }): RouteCandidate {
    const { descriptor, request, policy } = options;
    const reasons: string[] = [];
    const selectedModel =
      request.preferredProvider === descriptor.id && request.preferredModel
        ? request.preferredModel
        : descriptor.model;
    const reject = (reason: string): RouteCandidate => ({
      providerId: descriptor.id,
      model: selectedModel,
      eligible: false,
      reasons: [reason, ...reasons],
    });

    if (!options.ready) {
      return reject(options.readinessReason || "Provider is not ready.");
    }
    if (request.preferredProvider && request.preferredProvider !== descriptor.id) {
      return reject("A different Provider was selected by the user.");
    }
    if (options.excluded) return reject("Provider was explicitly excluded.");
    if (options.suppressDemo) return reject("Demo is disabled while a real provider is ready.");
    if (policy === "local-only" && descriptor.remote) {
      return reject("The local-only policy rejects remote providers.");
    }
    if (!descriptor.roles.has(request.role)) {
      return reject(`Role '${request.role}' is not supported.`);
    }
    if (
      SENSITIVITY_RANK[descriptor.maxSensitivity] <
      SENSITIVITY_RANK[request.sensitivity]
    ) {
      return reject(
        `Sensitivity '${request.sensitivity}' exceeds provider policy '${descriptor.maxSensitivity}'.`,
      );
    }
    for (const capability of request.requiredCapabilities ?? []) {
      if (!descriptor.capabilities.has(capability)) {
        return reject(`Required capability '${capability}' is missing.`);
      }
    }
    if (request.reasoningEffort && request.reasoningEffort !== "auto") {
      const supported = descriptor.reasoningEfforts?.[selectedModel] ?? [];
      if (!supported.includes(request.reasoningEffort)) {
        return reject(
          `Reasoning effort '${request.reasoningEffort}' is not supported by model '${selectedModel}'.`,
        );
      }
    }

    const estimatedCostUsd = estimateDescriptorCost(descriptor, request);
    if (
      request.budgetUsd !== undefined &&
      ((estimatedCostUsd !== undefined && estimatedCostUsd > request.budgetUsd) ||
        (request.budgetUsd === 0 && descriptor.costClass > 0))
    ) {
      return reject("Estimated usage exceeds this call's budget.");
    }

    const quality = descriptor.qualityByRole[request.role] ?? 0;
    let score = quality - descriptor.costClass * POLICY_COST_PENALTY[policy];
    reasons.push(`Role fit ${quality}; cost class ${descriptor.costClass}.`);

    if (request.preferredProvider === descriptor.id) {
      score += 12;
      reasons.push("User/provider preference bonus applied.");
    }
    if (!descriptor.remote && request.sensitivity !== "public") {
      score += 12;
      reasons.push("Local privacy bonus applied.");
    }
    if (
      request.mode === "work" &&
      (request.role === "planner" || request.role === "verifier")
    ) {
      score += quality * 0.05;
      reasons.push("Work planning/verification quality bonus applied.");
    }
    if (request.role === "coder" && descriptor.capabilities.has("workspace")) {
      score += 8;
      reasons.push("Workspace-capable coding specialist bonus applied.");
    }

    return {
      providerId: descriptor.id,
      model: selectedModel,
      eligible: true,
      score: round(score, 4),
      estimatedCostUsd,
      reasons,
    };
  }
}

function estimateDescriptorCost(
  descriptor: ProviderDescriptor,
  request: RouteRequest,
): number | undefined {
  if (descriptor.costClass === 0) return 0;
  if (
    descriptor.inputCostUsdPerMillion === undefined ||
    descriptor.outputCostUsdPerMillion === undefined
  ) {
    return undefined;
  }
  const input = Math.max(0, request.estimatedInputTokens ?? 0);
  const output = Math.max(0, request.maxOutputTokens ?? 0);
  return round(
    (input * descriptor.inputCostUsdPerMillion +
      output * descriptor.outputCostUsdPerMillion) /
      1_000_000,
    8,
  );
}

function routingPolicy(value: string | undefined): RoutingPolicy {
  return value === "economy" ||
    value === "quality" ||
    value === "fast" ||
    value === "local-only" ||
    value === "balanced"
    ? value
    : "balanced";
}

function round(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

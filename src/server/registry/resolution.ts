import { createHash } from "node:crypto";

import type { ExecutionSnapshot, RegistryCollections } from "@/core/registry";
import type { ReasoningEffort, Role, Sensitivity } from "@/core/types";
import type { ProviderCapability, ProviderId } from "../providers/types";
import type { RoutingPolicy } from "../router";

export interface ExecutionResolutionInput {
  role: Role;
  sensitivity: Sensitivity;
  policy: RoutingPolicy;
  requiredCapabilities: readonly ProviderCapability[];
  requestedProviderId?: ProviderId;
  requestedModel?: string;
  requestedReasoning?: ReasoningEffort;
  resolvedProviderId: ProviderId;
  resolvedModel: string;
  resolvedReasoning?: ReasoningEffort;
  capturedAt?: string;
  toolGrant?: readonly string[];
}

export function resolveExecutionSnapshot(
  registry: Pick<
    RegistryCollections,
    "providerConnections" | "modelProfiles" | "runtimeProfiles" | "agentDefinitions"
  >,
  input: ExecutionResolutionInput,
): ExecutionSnapshot {
  const agent = registry.agentDefinitions
    .filter(
      (candidate) =>
        candidate.enabled && candidate.isCurrent && candidate.roles.includes(input.role),
    )
    .sort((left, right) => right.revision - left.revision)[0];
  const runtimeId = runtimeIdForProvider(input.resolvedProviderId);
  const runtime = registry.runtimeProfiles.find(
    (candidate) => candidate.id === runtimeId && candidate.enabled,
  );
  const owner = modelOwnerForProvider(input.resolvedProviderId);
  const model = registry.modelProfiles.find(
    (candidate) =>
      candidate.enabled &&
      candidate.modelId === input.resolvedModel &&
      (owner.kind === "provider"
        ? candidate.providerConnectionId === owner.id
        : candidate.runtimeProfileId === owner.id),
  );
  const requestedProviderId = input.requestedProviderId ?? input.resolvedProviderId;
  const requestedModel = input.requestedModel ?? input.resolvedModel;
  const requestedReasoning = input.requestedReasoning ?? "auto";
  const resolvedReasoning = input.resolvedReasoning ?? requestedReasoning;
  const policyMaterial = JSON.stringify({
    policy: input.policy,
    sensitivity: input.sensitivity,
    role: input.role,
    requiredCapabilities: [...input.requiredCapabilities].sort(),
  });

  return {
    schemaVersion: 1,
    resolutionStatus: "resolved",
    ...(agent
      ? { agentDefinitionId: agent.id, agentDefinitionRevision: agent.revision }
      : {}),
    ...(runtime
      ? { runtimeProfileId: runtime.id, runtimeProfileRevision: runtime.revision }
      : {}),
    ...(model ? { modelProfileId: model.id, modelProfileRevision: model.revision } : {}),
    requestedProviderId,
    requestedModel,
    requestedReasoning,
    resolvedProviderId: input.resolvedProviderId,
    resolvedModel: input.resolvedModel,
    resolvedReasoning,
    policyVersion: `router:${input.policy}:v1`,
    policyHash: createHash("sha256").update(policyMaterial).digest("hex"),
    toolGrant: [...new Set(input.toolGrant ?? [])].sort(),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
  };
}

function runtimeIdForProvider(providerId: ProviderId): string {
  if (providerId === "local") return "runtime:env:local-llm";
  if (providerId === "codex") return "runtime:env:codex";
  if (providerId === "antigravity") return "runtime:env:antigravity";
  return "runtime:system:direct-llm";
}

function modelOwnerForProvider(providerId: ProviderId): {
  kind: "provider" | "runtime";
  id: string;
} {
  if (providerId === "codex") return { kind: "runtime", id: "runtime:env:codex" };
  if (providerId === "antigravity") {
    return { kind: "runtime", id: "runtime:env:antigravity" };
  }
  if (providerId === "demo") return { kind: "provider", id: "provider:system:demo" };
  return { kind: "provider", id: `provider:env:${providerId}` };
}

import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import type {
  AgentDefinition,
  ModelProfile,
  ProviderConnection,
  RegistryAuditEvent,
  RegistryCollections,
  RuntimeProfile,
} from "@/core/registry";
import {
  agentRoleSchema,
  maxSensitivitySchema,
  modelCapabilitySchema,
  reasoningEffortSchema,
  runtimeCapabilitySchema,
} from "@/core/registry";
import { providerAdapterManifest, runtimeDispatchSupported } from "@/core/provider-manifests";
import { connectionModelIdsEqual } from "@/core/model-identity";
import type { DiscoveredConnectionModel } from "./connection-discovery";
import { isLikelyChatModel } from "./model-qualification";
import { StoreConflictError, StoreNotFoundError, type AriJsonStore } from "../store";

export const registryCollectionSchema = z.enum(["providers", "models", "runtimes", "agents"]);
export type RegistryCollectionName = z.infer<typeof registryCollectionSchema>;

const displayNameSchema = z.string().trim().min(1).max(160);
const idSchema = z.string().trim().min(1).max(160);

export const providerCreateSchema = z
  .object({
    displayName: displayNameSchema,
    kind: z.enum(["openai-compatible", "openai-api", "gemini-api", "anthropic-api"]),
    baseUrl: z.string().trim().min(1).max(2_048),
    enabled: z.boolean().default(false),
    networkPolicy: z.enum(["local-only", "fixed-origin", "allowlisted"]).default("fixed-origin"),
    discovery: z.enum(["endpoint", "configured", "unavailable"]).default("configured"),
    maxSensitivity: maxSensitivitySchema.optional(),
  })
  .strict();

export const providerPatchSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    baseUrl: z.string().trim().min(1).max(2_048).optional(),
    enabled: z.boolean().optional(),
    networkPolicy: z.enum(["local-only", "fixed-origin", "allowlisted"]).optional(),
    discovery: z.enum(["endpoint", "configured", "unavailable"]).optional(),
    maxSensitivity: maxSensitivitySchema.optional(),
  })
  .strict()
  .refine(hasFields, "At least one provider field is required.");

export const modelCreateSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    ownerType: z.enum(["provider", "runtime"]),
    ownerId: idSchema,
    modelId: z.string().trim().min(1).max(300),
    enabled: z.boolean().default(false),
    capabilities: z.array(modelCapabilitySchema).max(20).default(["chat"]),
    reasoningEfforts: z.array(reasoningEffortSchema).max(20).default([]),
  })
  .strict();

export const modelPatchSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    enabled: z.boolean().optional(),
    capabilities: z.array(modelCapabilitySchema).max(20).optional(),
    reasoningEfforts: z.array(reasoningEffortSchema).max(20).optional(),
  })
  .strict()
  .refine(hasFields, "At least one model field is required.");

export const runtimeCreateSchema = z
  .object({
    displayName: displayNameSchema,
    kind: z.enum(["codex-cli", "gemini-cli", "claude-code-cli", "antigravity-cli", "generic-cli"]).optional(),
    enabled: z.boolean().default(false),
    commandRef: z.string().trim().regex(/^server-command:[a-z0-9:-]+$/).optional(),
    supportedRoles: z.array(agentRoleSchema).min(1).max(30).default(["custom"]),
    capabilities: z.array(runtimeCapabilitySchema).max(30).default(["chat"]),
    workspaceMode: z.enum(["none", "scoped-folder"]).default("none"),
    inputProtocol: z.enum(["argv", "stdin", "jsonl"]).default("argv"),
    outputProtocol: z.enum(["text", "json", "jsonl"]).default("text"),
    maxSensitivity: maxSensitivitySchema.optional(),
  })
  .strict();

export const runtimePatchSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    enabled: z.boolean().optional(),
    supportedRoles: z.array(agentRoleSchema).min(1).max(30).optional(),
    capabilities: z.array(runtimeCapabilitySchema).max(30).optional(),
    workspaceMode: z.enum(["none", "scoped-folder"]).optional(),
    maxSensitivity: maxSensitivitySchema.optional(),
  })
  .strict()
  .refine(hasFields, "At least one runtime field is required.");

const agentInputSchema = z
  .object({
    displayName: displayNameSchema,
    roles: z.array(agentRoleSchema).min(1).max(30),
    enabled: z.boolean(),
    allowedRuntimeIds: z.array(idSchema).max(100),
    allowedModelIds: z.array(idSchema).max(200),
    selectionMode: z.enum(["auto", "manual"]).optional(),
    requiredCapabilities: z.array(modelCapabilitySchema).max(20),
    fallbackPolicy: z.enum(["none", "same-provider", "policy-routed"]),
    defaultReasoning: reasoningEffortSchema,
    toolAllowlist: z.array(z.enum(["web-search"])).max(1).optional(),
    permissionPolicyId: idSchema,
    workspaceAccess: z.enum(["none", "read", "git-worktree"]),
    concurrency: z.number().int().positive().max(100),
    timeoutMs: z.number().int().positive().max(86_400_000),
    retryLimit: z.number().int().min(0).max(20),
    budgetUsd: z.number().finite().nonnegative().optional(),
  })
  .strict();

export const agentCreateSchema = agentInputSchema.extend({
  enabled: z.boolean().default(true),
  allowedRuntimeIds: z.array(idSchema).max(100).default([]),
  allowedModelIds: z.array(idSchema).max(200).default([]),
  requiredCapabilities: z
    .array(modelCapabilitySchema)
    .max(20)
    .default(["chat"]),
  fallbackPolicy: z
    .enum(["none", "same-provider", "policy-routed"])
    .default("policy-routed"),
  defaultReasoning: reasoningEffortSchema.default("auto"),
  permissionPolicyId: idSchema.default("policy:default:ask"),
  workspaceAccess: z
    .enum(["none", "read", "git-worktree"])
    .default("read"),
  concurrency: z.number().int().positive().max(100).default(1),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(86_400_000)
    .default(600_000),
  retryLimit: z.number().int().min(0).max(20).default(1),
}).strict();

export const agentPatchSchema = agentInputSchema
  .partial()
  .strict()
  .refine(hasFields, "At least one Agent field is required.");

export type ProviderCreateInput = z.infer<typeof providerCreateSchema>;
export type ProviderPatchInput = z.infer<typeof providerPatchSchema>;
export type ModelCreateInput = z.infer<typeof modelCreateSchema>;
export type ModelPatchInput = z.infer<typeof modelPatchSchema>;
export type RuntimeCreateInput = z.infer<typeof runtimeCreateSchema>;
export type RuntimePatchInput = z.infer<typeof runtimePatchSchema>;
export type AgentCreateInput = z.infer<typeof agentCreateSchema>;
export type AgentPatchInput = z.infer<typeof agentPatchSchema>;

export interface PackagedAgentBinding {
  packageId: string;
  version: string;
  digestSha256: string;
  publisherId: string;
  instructionsRef: string;
  instructionsHash: string;
}

export interface ConnectionModelSyncInput {
  ownerType: "provider" | "runtime";
  ownerId: string;
  discoveredModels: readonly DiscoveredConnectionModel[];
  selectedModelIds: readonly string[];
  manualModelIds: readonly string[];
  enabled?: boolean;
  version?: string;
  providerCommit?: {
    createIfMissing: boolean;
    displayName: string;
    kind: ProviderConnection["kind"];
    baseUrl: string;
    networkPolicy: ProviderConnection["networkPolicy"];
    credentialConfigured: boolean;
    secretReference?: string;
    maxSensitivity?: ProviderConnection["maxSensitivity"];
  };
  runtimeCommit?: {
    createIfMissing: boolean;
    displayName: string;
    kind: RuntimeProfile["kind"];
    maxSensitivity?: RuntimeProfile["maxSensitivity"];
  };
}

export class RegistryService {
  constructor(private readonly store: AriJsonStore) {}

  async snapshot() {
    return this.store.registrySnapshot();
  }

  async createProvider(input: ProviderCreateInput) {
    const now = new Date().toISOString();
    const baseUrl = validateProviderUrl(input.kind, input.baseUrl);
    return this.store.mutateRegistry((registry) => {
      const provider: ProviderConnection = {
        schemaVersion: 2,
        id: `provider:user:${randomUUID()}`,
        revision: 1,
        displayName: input.displayName,
        enabled: input.enabled,
        managedBy: "user",
        kind: input.kind,
        baseUrl,
        secretConfigured: false,
        networkPolicy: input.networkPolicy,
        discovery: input.discovery,
        health: "unknown",
        maxSensitivity: input.maxSensitivity ?? "internal",
        createdAt: now,
        updatedAt: now,
      };
      registry.providerConnections.push(provider);
      appendAudit(registry, "provider", provider.id, "created", undefined, 1, Object.keys(input), now);
      return provider;
    });
  }

  async updateProvider(id: string, patch: ProviderPatchInput) {
    return this.store.mutateRegistry((registry) => {
      const provider = required(registry.providerConnections, id, "Provider connection");
      assertMutableFields(provider, patch, ["enabled"]);
      const now = new Date().toISOString();
      const previousRevision = provider.revision;
      if (patch.displayName !== undefined) provider.displayName = patch.displayName;
      if (patch.baseUrl !== undefined) provider.baseUrl = validateProviderUrl(provider.kind, patch.baseUrl);
      if (patch.networkPolicy !== undefined) provider.networkPolicy = patch.networkPolicy;
      if (patch.discovery !== undefined) provider.discovery = patch.discovery;
      if (patch.maxSensitivity !== undefined) provider.maxSensitivity = patch.maxSensitivity;
      applyEnabled(provider, patch.enabled);
      if (patch.baseUrl !== undefined || patch.discovery !== undefined || patch.enabled === true) provider.health = "unknown";
      provider.revision += 1;
      provider.updatedAt = now;
      appendAudit(registry, "provider", id, actionForEnabled(patch.enabled), previousRevision, provider.revision, Object.keys(patch), now);
      return provider;
    });
  }

  async setProviderCredential(id: string, reference: string, configured: boolean) {
    return this.store.mutateRegistry((registry) => {
      const provider = required(registry.providerConnections, id, "Provider connection");
      if (provider.managedBy !== "user") {
        throw new StoreConflictError("Environment-managed credentials cannot be changed in Settings.");
      }
      const now = new Date().toISOString();
      const previousRevision = provider.revision;
      provider.secretConfigured = configured;
      if (configured) provider.secretRef = { kind: "windows-dpapi", reference };
      else delete provider.secretRef;
      provider.health = "unknown";
      provider.enabled = configured ? provider.enabled : false;
      provider.revision += 1;
      provider.updatedAt = now;
      appendAudit(
        registry,
        "provider",
        id,
        "updated",
        previousRevision,
        provider.revision,
        ["secretConfigured"],
        now,
      );
      return provider;
    });
  }

  async createModel(input: ModelCreateInput) {
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      requireModelOwner(registry, input.ownerType, input.ownerId);
      if (
        registry.modelProfiles.some(
          (item) =>
            item.modelId === input.modelId &&
            (input.ownerType === "provider"
              ? item.providerConnectionId === input.ownerId
              : item.runtimeProfileId === input.ownerId),
        )
      ) {
        throw new StoreConflictError("This model is already registered for the selected owner.");
      }
      const model: ModelProfile = {
        schemaVersion: 1,
        id: `model:user:${randomUUID()}`,
        revision: 1,
        displayName: input.displayName ?? input.modelId,
        enabled: input.enabled,
        managedBy: "user",
        ...(input.ownerType === "provider"
          ? { providerConnectionId: input.ownerId }
          : { runtimeProfileId: input.ownerId }),
        modelId: input.modelId,
        capabilities: unique(input.capabilities),
        reasoningEfforts: unique(input.reasoningEfforts),
        contextWindowSource: "unknown",
        availability: "configured",
        usageSource: "unavailable",
        createdAt: now,
        updatedAt: now,
      };
      registry.modelProfiles.push(model);
      appendAudit(registry, "model", model.id, "created", undefined, 1, Object.keys(input), now);
      return model;
    });
  }

  async updateModel(id: string, patch: ModelPatchInput) {
    return this.store.mutateRegistry((registry) => {
      const model = required(registry.modelProfiles, id, "Model profile");
      assertMutableFields(model, patch, ["enabled"]);
      const now = new Date().toISOString();
      const previousRevision = model.revision;
      if (patch.displayName !== undefined) model.displayName = patch.displayName;
      if (patch.capabilities !== undefined) model.capabilities = unique(patch.capabilities);
      if (patch.reasoningEfforts !== undefined) model.reasoningEfforts = unique(patch.reasoningEfforts);
      applyEnabled(model, patch.enabled);
      model.revision += 1;
      model.updatedAt = now;
      appendAudit(registry, "model", id, actionForEnabled(patch.enabled), previousRevision, model.revision, Object.keys(patch), now);
      return model;
    });
  }

  async syncConnectionModels(input: ConnectionModelSyncInput) {
    const discovered = new Map(input.discoveredModels.map((model) => [model.modelId, model]));
    const sensitivityRequested = input.ownerType === "provider"
      ? input.providerCommit?.maxSensitivity !== undefined
      : input.runtimeCommit?.maxSensitivity !== undefined;

    return this.store.mutateRegistry((registry) => {
      const now = new Date().toISOString();
      let created = false;
      let owner: ProviderConnection | RuntimeProfile;
      if (input.ownerType === "provider") {
        let provider = registry.providerConnections.find((item) => item.id === input.ownerId);
        const commit = input.providerCommit;
        if (!provider && commit?.createIfMissing) {
          provider = {
            schemaVersion: 2,
            id: input.ownerId,
            revision: 1,
            displayName: commit.displayName,
            enabled: false,
            managedBy: "user",
            kind: commit.kind,
            baseUrl: validateProviderUrl(commit.kind, commit.baseUrl),
            secretConfigured: commit.credentialConfigured,
            ...(commit.secretReference ? { secretRef: { kind: "windows-dpapi" as const, reference: commit.secretReference } } : {}),
            networkPolicy: commit.networkPolicy,
            discovery: "endpoint",
            health: "unknown",
            maxSensitivity: commit.maxSensitivity ?? "internal",
            createdAt: now,
            updatedAt: now,
          };
          registry.providerConnections.push(provider);
          created = true;
        }
        provider = provider ?? required(registry.providerConnections, input.ownerId, "Provider connection");
        if (commit) {
          if (provider.kind !== commit.kind) throw new StoreConflictError("A Provider connection kind cannot be changed in place.");
          provider.displayName = commit.displayName;
          provider.baseUrl = validateProviderUrl(commit.kind, commit.baseUrl);
          provider.networkPolicy = commit.networkPolicy;
          provider.discovery = "endpoint";
          if (commit.maxSensitivity !== undefined) provider.maxSensitivity = commit.maxSensitivity;
          provider.secretConfigured = commit.credentialConfigured;
          if (commit.secretReference) provider.secretRef = { kind: "windows-dpapi", reference: commit.secretReference };
          else delete provider.secretRef;
        }
        owner = provider;
      } else {
        let runtime = registry.runtimeProfiles.find((item) => item.id === input.ownerId);
        const commit = input.runtimeCommit;
        if (!runtime && commit?.createIfMissing) {
          const manifest = providerAdapterManifest(commit.kind);
          const preset = manifest?.runtimePreset;
          if (!preset || !manifest?.commandRef) throw new StoreConflictError("The Runtime adapter manifest is unavailable.");
          runtime = {
            schemaVersion: 2,
            id: input.ownerId,
            revision: 1,
            displayName: commit.displayName,
            enabled: false,
            managedBy: "user",
            kind: commit.kind,
            commandRef: manifest.commandRef,
            availability: "unavailable",
            supportedRoles: unique(preset.supportedRoles),
            capabilities: unique(preset.capabilities),
            workspaceMode: preset.workspaceMode,
            inputProtocol: preset.inputProtocol,
            outputProtocol: preset.outputProtocol,
            maxSensitivity: commit.maxSensitivity ?? "internal",
            createdAt: now,
            updatedAt: now,
          };
          registry.runtimeProfiles.push(runtime);
          created = true;
        }
        runtime = runtime ?? required(registry.runtimeProfiles, input.ownerId, "Runtime profile");
        if (commit) {
          if (runtime.kind !== commit.kind) throw new StoreConflictError("A Runtime kind cannot be changed in place.");
          runtime.displayName = commit.displayName;
          if (commit.maxSensitivity !== undefined) runtime.maxSensitivity = commit.maxSensitivity;
        }
        owner = runtime;
      }
      if (owner.managedBy !== "user" || owner.userDisabled) {
        throw new StoreConflictError("Only an active user-managed connection can synchronize models.");
      }

      const connectionKind = owner.kind;
      const resolveDiscovered = (modelId: string) => input.discoveredModels.find((model) =>
        connectionModelIdsEqual(connectionKind, modelId, model.modelId));
      const invalid = input.selectedModelIds.filter((modelId) => !resolveDiscovered(modelId));
      if (invalid.length) throw new StoreConflictError("Selected models must come from the server discovery result.");
      const selected = unique([
        ...input.selectedModelIds.map((modelId) => resolveDiscovered(modelId)!.modelId),
        ...input.manualModelIds,
      ]);
      const selectedIncludes = (modelId: string) => selected.some((selectedId) =>
        connectionModelIdsEqual(connectionKind, modelId, selectedId));

      const owned = registry.modelProfiles.filter((model) => input.ownerType === "provider"
        ? model.providerConnectionId === input.ownerId
        : model.runtimeProfileId === input.ownerId);
      const affectedModelIds = owned
        .filter((model) => !selectedIncludes(model.modelId) || input.enabled === false)
        .map((model) => model.id);
      const dependentAgents = currentEnabledAgentsUsingModels(registry, affectedModelIds);
      if (dependentAgents.length) {
        throw new StoreConflictError(`이 변경은 활성 Agent(${dependentAgents.slice(0, 3).map((agent) => agent.displayName).join(", ")})가 사용하는 모델을 비활성화합니다. 먼저 Agent 모델 정책을 변경하거나 Agent를 끄세요.`);
      }
      for (const modelId of selected) {
        const metadata = discovered.get(modelId);
        const existing = owned.find((model) => connectionModelIdsEqual(connectionKind, model.modelId, modelId));
        if (existing) {
          const previousRevision = existing.revision;
          existing.modelId = modelId;
          existing.displayName = metadata?.displayName ?? modelId;
          existing.capabilities = unique(metadata?.capabilities ?? ["chat"]);
          existing.reasoningEfforts = unique(metadata?.reasoningEfforts ?? []);
          existing.availability = metadata ? "verified" : "configured";
          existing.enabled = true;
          existing.userDisabled = false;
          existing.revision += 1;
          existing.updatedAt = now;
          appendAudit(registry, "model", existing.id, "enabled", previousRevision, existing.revision, ["discovery-sync"], now);
          continue;
        }
        const model: ModelProfile = {
          schemaVersion: 1,
          id: `model:user:${randomUUID()}`,
          revision: 1,
          displayName: metadata?.displayName ?? modelId,
          enabled: true,
          managedBy: "user",
          ...(input.ownerType === "provider"
            ? { providerConnectionId: input.ownerId }
            : { runtimeProfileId: input.ownerId }),
          modelId,
          capabilities: unique(metadata?.capabilities ?? ["chat"]),
          reasoningEfforts: unique(metadata?.reasoningEfforts ?? []),
          contextWindowSource: "unknown",
          availability: metadata ? "verified" : "configured",
          usageSource: "unavailable",
          createdAt: now,
          updatedAt: now,
        };
        registry.modelProfiles.push(model);
        appendAudit(registry, "model", model.id, "created", undefined, 1, ["discovery-sync"], now);
      }
      for (const existing of owned.filter((model) => !selectedIncludes(model.modelId))) {
        if (!existing.enabled && existing.availability === "unavailable") continue;
        const previousRevision = existing.revision;
        existing.enabled = false;
        existing.userDisabled = true;
        existing.availability = "unavailable";
        existing.revision += 1;
        existing.updatedAt = now;
        appendAudit(registry, "model", existing.id, "disabled", previousRevision, existing.revision, ["discovery-sync"], now);
      }

      const previousRevision = created ? undefined : owner.revision;
      owner.enabled = (input.enabled ?? true) && selected.length > 0;
      owner.userDisabled = false;
      if (input.ownerType === "provider") owner.health = "ready";
      else {
        owner.availability = "ready";
        if (input.version) owner.version = input.version;
      }
      if (!created) owner.revision += 1;
      owner.updatedAt = now;
      appendAudit(
        registry,
        input.ownerType,
        owner.id,
        created ? "created" : "updated",
        previousRevision,
        owner.revision,
        created || sensitivityRequested
          ? ["model-sync", "maxSensitivity"]
          : ["model-sync"],
        now,
      );
    });
  }

  async createRuntime(input: RuntimeCreateInput) {
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      const kind = input.kind ?? "generic-cli";
      const preset = providerAdapterManifest(kind)?.runtimePreset;
      const runtime: RuntimeProfile = {
        schemaVersion: 2,
        id: `runtime:user:${randomUUID()}`,
        revision: 1,
        displayName: input.displayName,
        enabled: input.enabled,
        managedBy: "user",
        kind,
        commandRef: preset ? providerAdapterManifest(kind)?.commandRef : input.commandRef,
        availability: "unavailable",
        supportedRoles: unique(preset?.supportedRoles ?? input.supportedRoles),
        capabilities: unique(preset?.capabilities ?? input.capabilities),
        workspaceMode: preset?.workspaceMode ?? input.workspaceMode,
        inputProtocol: preset?.inputProtocol ?? input.inputProtocol,
        outputProtocol: preset?.outputProtocol ?? input.outputProtocol,
        maxSensitivity: input.maxSensitivity ?? "internal",
        createdAt: now,
        updatedAt: now,
      };
      registry.runtimeProfiles.push(runtime);
      appendAudit(registry, "runtime", runtime.id, "created", undefined, 1, Object.keys(input), now);
      return runtime;
    });
  }

  async updateRuntime(id: string, patch: RuntimePatchInput) {
    return this.store.mutateRegistry((registry) => {
      const runtime = required(registry.runtimeProfiles, id, "Runtime profile");
      assertMutableFields(runtime, patch, ["enabled"]);
      if (
        providerAdapterManifest(runtime.kind) &&
        Object.keys(patch).some((key) => key !== "displayName" && key !== "enabled" && key !== "maxSensitivity")
      ) {
        throw new StoreConflictError("Built-in Runtime capabilities are owned by the server adapter manifest.");
      }
      const now = new Date().toISOString();
      const previousRevision = runtime.revision;
      if (patch.displayName !== undefined) runtime.displayName = patch.displayName;
      if (patch.supportedRoles !== undefined) runtime.supportedRoles = unique(patch.supportedRoles);
      if (patch.capabilities !== undefined) runtime.capabilities = unique(patch.capabilities);
      if (patch.workspaceMode !== undefined) runtime.workspaceMode = patch.workspaceMode;
      if (patch.maxSensitivity !== undefined) runtime.maxSensitivity = patch.maxSensitivity;
      applyEnabled(runtime, patch.enabled);
      runtime.revision += 1;
      runtime.updatedAt = now;
      appendAudit(registry, "runtime", id, actionForEnabled(patch.enabled), previousRevision, runtime.revision, Object.keys(patch), now);
      return runtime;
    });
  }

  async createAgent(input: AgentCreateInput) {
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      validateAgentWorkspaceAccess(input);
      validateAgentSelection(
        registry,
        input.selectionMode ?? "auto",
        input.roles,
        input.allowedRuntimeIds,
        input.allowedModelIds,
        input.requiredCapabilities,
        input.defaultReasoning,
        input.toolAllowlist ?? [],
      );
      validateAgentReferences(registry, input.allowedRuntimeIds, input.allowedModelIds);
      const familyId = `agent:user:${randomUUID()}`;
      const agent = userAgentDefinition(familyId, 1, input, now);
      registry.agentDefinitions.push(agent);
      appendAudit(registry, "agent", agent.id, "created", undefined, 1, Object.keys(input), now);
      return agent;
    });
  }

  async createPackagedAgent(
    input: AgentCreateInput,
    binding: PackagedAgentBinding,
  ) {
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      validateAgentWorkspaceAccess(input);
      validateAgentSelection(
        registry,
        input.selectionMode ?? "auto",
        input.roles,
        input.allowedRuntimeIds,
        input.allowedModelIds,
        input.requiredCapabilities,
        input.defaultReasoning,
        input.toolAllowlist ?? [],
      );
      validateAgentReferences(registry, input.allowedRuntimeIds, input.allowedModelIds);
      const familyId = `agent:package:${createHash("sha256").update(binding.packageId).digest("hex").slice(0, 24)}`;
      const family = registry.agentDefinitions.filter((item) => item.familyId === familyId);
      const existing = family.find(
        (item) => item.packageBinding?.digestSha256 === binding.digestSha256,
      );
      if (existing) return existing;
      const revision = Math.max(0, ...family.map((item) => item.revision)) + 1;
      for (const current of family.filter((item) => item.isCurrent)) {
        current.isCurrent = false;
        current.updatedAt = now;
      }
      const agent = userAgentDefinition(familyId, revision, input, now);
      agent.instructionsRef = binding.instructionsRef;
      agent.instructionsHash = binding.instructionsHash;
      agent.packageBinding = {
        packageId: binding.packageId,
        version: binding.version,
        digestSha256: binding.digestSha256,
        publisherId: binding.publisherId,
      };
      registry.agentDefinitions.push(agent);
      appendAudit(registry, "agent", agent.id, "created", undefined, revision, ["packageBinding"], now);
      return agent;
    });
  }

  async updateAgent(id: string, patch: AgentPatchInput) {
    return this.store.mutateRegistry((registry) => {
      const current = required(registry.agentDefinitions, id, "Agent definition");
      if (!current.isCurrent) throw new StoreConflictError("Only the current Agent version can be updated.");
      assertMutableFields(current, patch, ["enabled"]);
      if (current.managedBy !== "user") {
        const now = new Date().toISOString();
        const previousRevision = current.revision;
        applyEnabled(current, patch.enabled);
        current.revision += 1;
        current.updatedAt = now;
        appendAudit(registry, "agent", id, actionForEnabled(patch.enabled), previousRevision, current.revision, Object.keys(patch), now);
        return current;
      }
      const nextInput = agentInputFrom(current, patch);
      validateAgentWorkspaceAccess(nextInput);
      validateAgentSelection(
        registry,
        nextInput.selectionMode ?? "auto",
        nextInput.roles,
        nextInput.allowedRuntimeIds,
        nextInput.allowedModelIds,
        nextInput.requiredCapabilities,
        nextInput.defaultReasoning,
        nextInput.toolAllowlist ?? [],
      );
      validateAgentReferences(registry, nextInput.allowedRuntimeIds, nextInput.allowedModelIds);
      const now = new Date().toISOString();
      const nextRevision = current.revision + 1;
      current.isCurrent = false;
      current.enabled = false;
      current.updatedAt = now;
      const next = userAgentDefinition(current.familyId, nextRevision, nextInput, now);
      registry.agentDefinitions.push(next);
      appendAudit(registry, "agent", next.id, "versioned", current.revision, nextRevision, Object.keys(patch), now);
      return next;
    });
  }

  async delete(collection: RegistryCollectionName, id: string) {
    return this.store.mutateRegistry((registry) => {
      const target = collectionTarget(registry, collection);
      const record = required(target, id, collection);
      if (record.managedBy !== "user") {
        throw new StoreConflictError("Environment and system registry records cannot be deleted.");
      }
      const affectedModelIds = collection === "providers"
        ? registry.modelProfiles.filter((model) => model.providerConnectionId === id).map((model) => model.id)
        : collection === "runtimes"
          ? registry.modelProfiles.filter((model) => model.runtimeProfileId === id).map((model) => model.id)
          : collection === "models"
            ? [id]
            : [];
      const dependentAgents = currentEnabledAgentsUsingModels(registry, affectedModelIds).filter((agent) => agent.id !== id);
      if (dependentAgents.length) {
        throw new StoreConflictError(`이 연결은 활성 Agent(${dependentAgents.slice(0, 3).map((agent) => agent.displayName).join(", ")})에서 사용 중입니다. 먼저 Agent 모델 정책을 변경하거나 Agent를 끄세요.`);
      }
      const now = new Date().toISOString();
      const previousRevision = record.revision;
      record.enabled = false;
      record.userDisabled = true;
      record.revision += 1;
      record.updatedAt = now;
      if (collection === "agents") {
        (record as AgentDefinition).isCurrent = false;
      }
      appendAudit(registry, entityType(collection), id, "deleted", previousRevision, record.revision, ["enabled"], now);
      return record;
    });
  }
}

function currentEnabledAgentsUsingModels(registry: RegistryCollections, modelIds: readonly string[]) {
  if (!modelIds.length) return [];
  const ids = new Set(modelIds);
  return registry.agentDefinitions.filter((agent) => agent.isCurrent
    && agent.enabled
    && !agent.userDisabled
    && agent.modelSelector.allowedModelIds.some((modelId) => ids.has(modelId)));
}

type MutableRegistryRecord = {
  id: string;
  revision: number;
  enabled: boolean;
  userDisabled?: boolean;
  managedBy: "environment" | "system" | "user";
  updatedAt: string;
};

function applyEnabled(record: MutableRegistryRecord, enabled: boolean | undefined): void {
  if (enabled === undefined) return;
  record.enabled = enabled;
  if (record.managedBy === "user") record.userDisabled = undefined;
  else record.userDisabled = !enabled;
}

function assertMutableFields(
  record: MutableRegistryRecord,
  patch: Record<string, unknown>,
  allowedForManaged: readonly string[],
): void {
  if (record.managedBy === "user") return;
  const forbidden = Object.keys(patch).filter((key) => !allowedForManaged.includes(key));
  if (forbidden.length) {
    throw new StoreConflictError(
      `Environment and system registry records only allow: ${allowedForManaged.join(", ")}.`,
    );
  }
}

function required<T extends { id: string }>(records: T[], id: string, label: string): T {
  const record = records.find((item) => item.id === id);
  if (!record) throw new StoreNotFoundError(label, id);
  return record;
}

function requireModelOwner(
  registry: RegistryCollections,
  ownerType: "provider" | "runtime",
  ownerId: string,
): void {
  if (ownerType === "provider") required(registry.providerConnections, ownerId, "Provider connection");
  else required(registry.runtimeProfiles, ownerId, "Runtime profile");
}

function validateAgentReferences(
  registry: RegistryCollections,
  runtimeIds: readonly string[],
  modelIds: readonly string[],
): void {
  for (const id of runtimeIds) required(registry.runtimeProfiles, id, "Runtime profile");
  for (const id of modelIds) required(registry.modelProfiles, id, "Model profile");
}

function validateAgentWorkspaceAccess(
  input: Pick<AgentCreateInput, "roles" | "workspaceAccess">,
): void {
  if (
    input.workspaceAccess === "git-worktree" &&
    !input.roles.includes("coder")
  ) {
    throw new StoreConflictError(
      "Git worktree materialization is only available to a Coder Agent.",
    );
  }
}

function validateAgentSelection(
  registry: RegistryCollections,
  mode: NonNullable<AgentCreateInput["selectionMode"]>,
  roles: readonly AgentCreateInput["roles"][number][],
  runtimeIds: readonly string[],
  modelIds: readonly string[],
  requiredCapabilities: readonly AgentCreateInput["requiredCapabilities"][number][],
  defaultReasoning: AgentCreateInput["defaultReasoning"],
  toolAllowlist: readonly "web-search"[],
) {
  if (toolAllowlist.includes("web-search") && !roles.includes("researcher")) {
    throw new StoreConflictError("Web Search can only be granted to an Agent with the researcher role.");
  }
  if (toolAllowlist.includes("web-search") && !requiredCapabilities.includes("tools")) {
    throw new StoreConflictError("Web Search requires the tools model capability.");
  }
  if (mode === "manual" && modelIds.length !== 1) {
    throw new StoreConflictError("Manual Agent selection requires exactly one model.");
  }
  if (mode !== "manual") return;
  const model = required(registry.modelProfiles, modelIds[0]!, "Model profile");
  if (!model.enabled || model.userDisabled) throw new StoreConflictError("The selected Agent model is not enabled.");
  if (model.availability !== "verified") {
    throw new StoreConflictError("The selected Agent model has not passed catalog verification.");
  }
  const modelOwnerKind = model.providerConnectionId
    ? required(registry.providerConnections, model.providerConnectionId, "Provider connection").kind
    : model.runtimeProfileId
      ? required(registry.runtimeProfiles, model.runtimeProfileId, "Runtime profile").kind
      : "unknown";
  if (!isLikelyChatModel(modelOwnerKind, model.modelId)) {
    throw new StoreConflictError("The selected Agent model is not a Chat response model.");
  }
  const missingModelCapabilities = requiredCapabilities.filter((capability) => !model.capabilities.includes(capability));
  if (missingModelCapabilities.length) {
    throw new StoreConflictError("The selected Agent model does not provide all required capabilities.");
  }
  if (model.runtimeProfileId && (runtimeIds.length !== 1 || runtimeIds[0] !== model.runtimeProfileId)) {
    throw new StoreConflictError("The selected Agent model does not belong to the selected Runtime.");
  }
  if (model.runtimeProfileId) {
    const runtime = required(registry.runtimeProfiles, model.runtimeProfileId, "Runtime profile");
    if (!runtime.enabled || runtime.userDisabled || runtime.availability !== "ready") {
      throw new StoreConflictError("The selected Agent Runtime is not ready.");
    }
    if (!runtimeDispatchSupported(runtime.kind)) {
      throw new StoreConflictError("The selected Agent Runtime is registered for diagnostics only and cannot dispatch yet.");
    }
    if (roles.some((role) => !runtime.supportedRoles.includes(role))) {
      throw new StoreConflictError("The selected Agent Runtime does not support every configured Agent role.");
    }
  }
  if (model.providerConnectionId && runtimeIds.length) {
    throw new StoreConflictError("A direct Provider model cannot be combined with a CLI Runtime.");
  }
  if (model.providerConnectionId) {
    const provider = required(registry.providerConnections, model.providerConnectionId, "Provider connection");
    if (!provider.enabled || provider.userDisabled || provider.health !== "ready") {
      throw new StoreConflictError("The selected Agent Provider is not ready.");
    }
  }
  if (defaultReasoning !== "auto" && !model.reasoningEfforts.includes(defaultReasoning)) {
    throw new StoreConflictError("The selected reasoning effort is not supported by the Agent model.");
  }
}

function userAgentDefinition(
  familyId: string,
  revision: number,
  input: AgentCreateInput,
  now: string,
): AgentDefinition {
  const id = `${familyId}:v${revision}`;
  return {
    schemaVersion: 2,
    id,
    familyId,
    isCurrent: true,
    revision,
    displayName: input.displayName,
    enabled: input.enabled,
    managedBy: "user",
    roles: unique(input.roles),
    instructionsRef: `${familyId}:instructions:v${revision}`,
    instructionsHash: createHash("sha256")
      .update(`${familyId}:${revision}:${input.displayName}`)
      .digest("hex"),
    runtimeSelector: {
      allowedRuntimeIds: unique(input.allowedRuntimeIds),
      allowedKinds: [],
    },
    modelSelector: {
      mode: input.selectionMode ?? "auto",
      allowedModelIds: unique(input.allowedModelIds),
      requiredCapabilities: unique(input.requiredCapabilities),
      fallbackPolicy: input.fallbackPolicy,
    },
    defaultReasoning: input.defaultReasoning,
    toolAllowlist: unique(input.toolAllowlist ?? []),
    permissionPolicyId: input.permissionPolicyId,
    workspaceAccess: input.workspaceAccess,
    concurrency: input.concurrency,
    timeoutMs: input.timeoutMs,
    retryLimit: input.retryLimit,
    ...(input.budgetUsd === undefined ? {} : { budgetUsd: input.budgetUsd }),
    createdAt: now,
    updatedAt: now,
  };
}

function agentInputFrom(current: AgentDefinition, patch: AgentPatchInput): AgentCreateInput {
  return {
    displayName: patch.displayName ?? current.displayName,
    roles: patch.roles ?? current.roles,
    enabled: patch.enabled ?? current.enabled,
    allowedRuntimeIds: patch.allowedRuntimeIds ?? current.runtimeSelector.allowedRuntimeIds,
    allowedModelIds: patch.allowedModelIds ?? current.modelSelector.allowedModelIds,
    selectionMode: patch.selectionMode ?? current.modelSelector.mode ?? (current.modelSelector.allowedModelIds.length === 1 ? "manual" : "auto"),
    requiredCapabilities:
      patch.requiredCapabilities ?? current.modelSelector.requiredCapabilities,
    fallbackPolicy: patch.fallbackPolicy ?? current.modelSelector.fallbackPolicy,
    defaultReasoning: patch.defaultReasoning ?? current.defaultReasoning,
    toolAllowlist: patch.toolAllowlist ?? current.toolAllowlist.filter((tool): tool is "web-search" => tool === "web-search"),
    permissionPolicyId: patch.permissionPolicyId ?? current.permissionPolicyId,
    workspaceAccess:
      patch.workspaceAccess === "none" ||
        patch.workspaceAccess === "read" ||
        patch.workspaceAccess === "git-worktree"
        ? patch.workspaceAccess
        : current.workspaceAccess === "none" ||
            current.workspaceAccess === "read" ||
            current.workspaceAccess === "git-worktree"
          ? current.workspaceAccess
          : "read",
    concurrency: patch.concurrency ?? current.concurrency,
    timeoutMs: patch.timeoutMs ?? current.timeoutMs,
    retryLimit: patch.retryLimit ?? current.retryLimit,
    budgetUsd: patch.budgetUsd ?? current.budgetUsd,
  };
}

function collectionTarget(registry: RegistryCollections, collection: RegistryCollectionName): MutableRegistryRecord[] {
  if (collection === "providers") return registry.providerConnections;
  if (collection === "models") return registry.modelProfiles;
  if (collection === "runtimes") return registry.runtimeProfiles;
  return registry.agentDefinitions;
}

function appendAudit(
  registry: RegistryCollections,
  entityType: RegistryAuditEvent["entityType"],
  entityId: string,
  action: RegistryAuditEvent["action"],
  fromRevision: number | undefined,
  toRevision: number | undefined,
  changedFields: string[],
  createdAt: string,
): void {
  registry.registryEvents.push({
    schemaVersion: 1,
    id: `registry-event:${randomUUID()}`,
    entityType,
    entityId,
    action,
    ...(fromRevision ? { fromRevision } : {}),
    ...(toRevision ? { toRevision } : {}),
    changedFields: unique(changedFields).filter((field) => !isSecretField(field)),
    createdAt,
  });
}

export function validateProviderUrl(kind: ProviderConnection["kind"], value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new StoreConflictError("Provider base URL is invalid.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new StoreConflictError("Provider base URL cannot include credentials, query, or fragment.");
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new StoreConflictError("Provider base URL requires HTTPS; HTTP is loopback-only.");
  }
  const officialHost: Partial<Record<ProviderConnection["kind"], string>> = {
    "openai-api": "api.openai.com",
    "gemini-api": "generativelanguage.googleapis.com",
    "anthropic-api": "api.anthropic.com",
  };
  if (officialHost[kind] && host !== officialHost[kind]) {
    throw new StoreConflictError("This Provider kind is pinned to its official API origin.");
  }
  return parsed.toString().replace(/\/$/, "");
}

function entityType(collection: RegistryCollectionName): RegistryAuditEvent["entityType"] {
  if (collection === "providers") return "provider";
  if (collection === "models") return "model";
  if (collection === "runtimes") return "runtime";
  return "agent";
}

function actionForEnabled(enabled: boolean | undefined): RegistryAuditEvent["action"] {
  if (enabled === true) return "enabled";
  if (enabled === false) return "disabled";
  return "updated";
}

function hasFields(value: Record<string, unknown>): boolean {
  return Object.keys(value).length > 0;
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function isSecretField(field: string): boolean {
  return /key|token|authorization|password|secret/i.test(field);
}

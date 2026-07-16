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
  modelCapabilitySchema,
  reasoningEffortSchema,
  runtimeCapabilitySchema,
} from "@/core/registry";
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
  })
  .strict();

export const providerPatchSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    baseUrl: z.string().trim().min(1).max(2_048).optional(),
    enabled: z.boolean().optional(),
    networkPolicy: z.enum(["local-only", "fixed-origin", "allowlisted"]).optional(),
    discovery: z.enum(["endpoint", "configured", "unavailable"]).optional(),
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
    enabled: z.boolean().default(false),
    commandRef: z.string().trim().regex(/^server-command:[a-z0-9:-]+$/).optional(),
    supportedRoles: z.array(agentRoleSchema).min(1).max(30),
    capabilities: z.array(runtimeCapabilitySchema).max(30).default(["chat"]),
    workspaceMode: z.enum(["none", "scoped-folder"]).default("none"),
    inputProtocol: z.enum(["argv", "stdin", "jsonl"]).default("argv"),
    outputProtocol: z.enum(["text", "json", "jsonl"]).default("text"),
  })
  .strict();

export const runtimePatchSchema = z
  .object({
    displayName: displayNameSchema.optional(),
    enabled: z.boolean().optional(),
    supportedRoles: z.array(agentRoleSchema).min(1).max(30).optional(),
    capabilities: z.array(runtimeCapabilitySchema).max(30).optional(),
    workspaceMode: z.enum(["none", "scoped-folder"]).optional(),
  })
  .strict()
  .refine(hasFields, "At least one runtime field is required.");

export const agentCreateSchema = z
  .object({
    displayName: displayNameSchema,
    roles: z.array(agentRoleSchema).min(1).max(30),
    enabled: z.boolean().default(true),
    allowedRuntimeIds: z.array(idSchema).max(100).default([]),
    allowedModelIds: z.array(idSchema).max(200).default([]),
    requiredCapabilities: z.array(modelCapabilitySchema).max(20).default(["chat"]),
    fallbackPolicy: z.enum(["none", "same-provider", "policy-routed"]).default("policy-routed"),
    defaultReasoning: reasoningEffortSchema.default("auto"),
    permissionPolicyId: idSchema.default("policy:default:ask"),
    workspaceAccess: z.enum(["none", "read"]).default("read"),
    concurrency: z.number().int().positive().max(100).default(1),
    timeoutMs: z.number().int().positive().max(86_400_000).default(600_000),
    retryLimit: z.number().int().min(0).max(20).default(1),
  })
  .strict();

export const agentPatchSchema = agentCreateSchema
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
        schemaVersion: 1,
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
      applyEnabled(provider, patch.enabled);
      provider.revision += 1;
      provider.updatedAt = now;
      appendAudit(registry, "provider", id, actionForEnabled(patch.enabled), previousRevision, provider.revision, Object.keys(patch), now);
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

  async createRuntime(input: RuntimeCreateInput) {
    const now = new Date().toISOString();
    return this.store.mutateRegistry((registry) => {
      const runtime: RuntimeProfile = {
        schemaVersion: 1,
        id: `runtime:user:${randomUUID()}`,
        revision: 1,
        displayName: input.displayName,
        enabled: input.enabled,
        managedBy: "user",
        kind: "generic-cli",
        commandRef: input.commandRef,
        availability: "unavailable",
        supportedRoles: unique(input.supportedRoles),
        capabilities: unique(input.capabilities),
        workspaceMode: input.workspaceMode,
        inputProtocol: input.inputProtocol,
        outputProtocol: input.outputProtocol,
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
      const now = new Date().toISOString();
      const previousRevision = runtime.revision;
      if (patch.displayName !== undefined) runtime.displayName = patch.displayName;
      if (patch.supportedRoles !== undefined) runtime.supportedRoles = unique(patch.supportedRoles);
      if (patch.capabilities !== undefined) runtime.capabilities = unique(patch.capabilities);
      if (patch.workspaceMode !== undefined) runtime.workspaceMode = patch.workspaceMode;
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
      validateAgentReferences(registry, input.allowedRuntimeIds, input.allowedModelIds);
      const familyId = `agent:user:${randomUUID()}`;
      const agent = userAgentDefinition(familyId, 1, input, now);
      registry.agentDefinitions.push(agent);
      appendAudit(registry, "agent", agent.id, "created", undefined, 1, Object.keys(input), now);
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

function userAgentDefinition(
  familyId: string,
  revision: number,
  input: AgentCreateInput,
  now: string,
): AgentDefinition {
  const id = `${familyId}:v${revision}`;
  return {
    schemaVersion: 1,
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
      allowedModelIds: unique(input.allowedModelIds),
      requiredCapabilities: unique(input.requiredCapabilities),
      fallbackPolicy: input.fallbackPolicy,
    },
    defaultReasoning: input.defaultReasoning,
    toolAllowlist: [],
    permissionPolicyId: input.permissionPolicyId,
    workspaceAccess: input.workspaceAccess,
    concurrency: input.concurrency,
    timeoutMs: input.timeoutMs,
    retryLimit: input.retryLimit,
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
    requiredCapabilities:
      patch.requiredCapabilities ?? current.modelSelector.requiredCapabilities,
    fallbackPolicy: patch.fallbackPolicy ?? current.modelSelector.fallbackPolicy,
    defaultReasoning: patch.defaultReasoning ?? current.defaultReasoning,
    permissionPolicyId: patch.permissionPolicyId ?? current.permissionPolicyId,
    workspaceAccess:
      patch.workspaceAccess === "none" || patch.workspaceAccess === "read"
        ? patch.workspaceAccess
        : current.workspaceAccess === "none"
          ? "none"
          : "read",
    concurrency: patch.concurrency ?? current.concurrency,
    timeoutMs: patch.timeoutMs ?? current.timeoutMs,
    retryLimit: patch.retryLimit ?? current.retryLimit,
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

function validateProviderUrl(kind: ProviderConnection["kind"], value: string): string {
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

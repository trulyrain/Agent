import { z } from "zod";

const idSchema = z.string().trim().min(1).max(160);
const displayNameSchema = z.string().trim().min(1).max(160);
const isoDateTimeSchema = z.string().datetime({ offset: true });

export const registryManagedBySchema = z.enum(["environment", "system", "user"]);
export const maxSensitivitySchema = z.enum(["public", "internal", "confidential"]);
export const reasoningEffortSchema = z.enum([
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
export const agentRoleSchema = z.enum([
  "main",
  "planner",
  "researcher",
  "coder",
  "tester",
  "architect",
  "deployer",
  "usage-monitor",
  "analyst",
  "verifier",
  "synthesizer",
  "custom",
]);
const legacyAgentRoleSchema = z.enum([
  "main", "planner", "researcher", "coder", "analyst", "verifier", "synthesizer", "custom",
]);

const registryRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: idSchema,
    revision: z.number().int().positive(),
    displayName: displayNameSchema,
    enabled: z.boolean(),
    userDisabled: z.boolean().optional(),
    managedBy: registryManagedBySchema,
    createdAt: isoDateTimeSchema,
    updatedAt: isoDateTimeSchema,
  })
  .passthrough();

const registryRecordV2Schema = registryRecordSchema.extend({
  schemaVersion: z.literal(2),
});

export const secretReferenceSchema = z
  .object({
    kind: z.enum(["environment", "windows-credential", "windows-dpapi", "external-secret-store"]),
    reference: z.string().trim().min(1).max(300),
  })
  .passthrough();

const providerConnectionFields = {
  kind: z.enum(["openai-compatible", "openai-api", "gemini-api", "anthropic-api"]),
  baseUrl: z.string().url().max(2_048).optional(),
  secretRef: secretReferenceSchema.optional(),
  secretConfigured: z.boolean(),
  networkPolicy: z.enum(["local-only", "fixed-origin", "allowlisted"]),
  discovery: z.enum(["endpoint", "configured", "unavailable"]),
  health: z.enum(["unknown", "ready", "degraded", "unavailable"]),
};

const providerConnectionV1Schema = registryRecordSchema.extend(providerConnectionFields);
const providerConnectionV2Schema = registryRecordV2Schema.extend({
  ...providerConnectionFields,
  maxSensitivity: maxSensitivitySchema,
});

export const providerConnectionSchema = z
  .discriminatedUnion("schemaVersion", [
    providerConnectionV1Schema,
    providerConnectionV2Schema,
  ])
  .superRefine(rejectRawCredentialFields);

export const modelCapabilitySchema = z.enum([
  "chat",
  "json",
  "tools",
  "vision",
  "streaming",
]);

export const modelProfileSchema = registryRecordSchema
  .extend({
    providerConnectionId: idSchema.optional(),
    runtimeProfileId: idSchema.optional(),
    modelId: z.string().trim().min(1).max(300),
    capabilities: z.array(modelCapabilitySchema).max(20),
    reasoningEfforts: z.array(reasoningEffortSchema).max(20),
    contextWindow: z.number().int().positive().optional(),
    contextWindowSource: z.enum(["reported", "configured", "unknown"]),
    availability: z.enum(["discovered", "configured", "verified", "unavailable"]),
    usageSource: z.enum([
      "provider_reported",
      "cli_reported",
      "estimated",
      "unavailable",
    ]),
  })
  .superRefine((value, context) => {
    if (Boolean(value.providerConnectionId) === Boolean(value.runtimeProfileId)) {
      context.addIssue({
        code: "custom",
        message: "A model profile must belong to exactly one provider connection or runtime profile.",
        path: ["providerConnectionId"],
      });
    }
  });

export const runtimeCapabilitySchema = z.enum([
  "chat",
  "json",
  "tools",
  "vision",
  "streaming",
  "workspace-read",
  "workspace-write",
  "shell",
  "git",
]);

export const runtimeKindSchema = z.enum([
  "direct-llm",
  "local-llm",
  "codex-cli",
  "gemini-cli",
  "claude-code-cli",
  "antigravity-cli",
  "generic-cli",
]);

const runtimeProfileFields = {
  kind: runtimeKindSchema,
  commandRef: z.string().trim().min(1).max(300).optional(),
  version: z.string().trim().min(1).max(160).optional(),
  availability: z.enum(["unknown", "ready", "degraded", "unavailable"]),
  supportedRoles: z.array(agentRoleSchema).min(1).max(30),
  capabilities: z.array(runtimeCapabilitySchema).max(30),
  workspaceMode: z.enum(["none", "scoped-folder", "git-worktree"]),
  inputProtocol: z.enum(["argv", "stdin", "jsonl", "pty"]),
  outputProtocol: z.enum(["text", "json", "jsonl", "pty"]),
};

const runtimeProfileV1Schema = registryRecordSchema.extend(runtimeProfileFields);
const runtimeProfileV2Schema = registryRecordV2Schema.extend({
  ...runtimeProfileFields,
  maxSensitivity: maxSensitivitySchema,
});

export const runtimeProfileSchema = z
  .discriminatedUnion("schemaVersion", [
    runtimeProfileV1Schema,
    runtimeProfileV2Schema,
  ])
  .superRefine(rejectRawCredentialFields);

const RAW_CREDENTIAL_KEY =
  /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|bearer[-_]?token|authorization|password|passphrase|secret|client[-_]?secret|private[-_]?key|credential|credentials)$/i;

function rejectRawCredentialFields(value: unknown, context: z.RefinementCtx) {
  const pending: Array<{ value: unknown; path: Array<string | number> }> = [
    { value, path: [] },
  ];
  const visited = new WeakSet<object>();

  while (pending.length) {
    const current = pending.pop()!;
    if (!current.value || typeof current.value !== "object") continue;
    if (visited.has(current.value)) continue;
    visited.add(current.value);

    if (Array.isArray(current.value)) {
      current.value.forEach((item, index) => {
        pending.push({ value: item, path: [...current.path, index] });
      });
      continue;
    }

    for (const [key, nested] of Object.entries(current.value)) {
      const path = [...current.path, key];
      if (RAW_CREDENTIAL_KEY.test(key)) {
        context.addIssue({
          code: "custom",
          message: "Raw credentials are not allowed in Registry connection data.",
          path,
        });
      }
      pending.push({ value: nested, path });
    }
  }
}

const agentDefinitionCommonFields = {
    familyId: idSchema,
    isCurrent: z.boolean(),
    instructionsRef: z.string().trim().min(1).max(300),
    instructionsHash: z.string().trim().min(1).max(300),
    runtimeSelector: z
      .object({
        allowedRuntimeIds: z.array(idSchema).max(100),
        allowedKinds: z.array(runtimeKindSchema).max(30),
      })
      .passthrough(),
    defaultReasoning: reasoningEffortSchema,
    toolAllowlist: z.array(z.string().trim().min(1).max(160)).max(200),
    permissionPolicyId: idSchema,
    workspaceAccess: z.enum(["none", "read", "write", "git-worktree"]),
    concurrency: z.number().int().positive().max(100),
    timeoutMs: z.number().int().positive(),
    retryLimit: z.number().int().min(0).max(20),
    budgetUsd: z.number().finite().nonnegative().optional(),
};

const modelSelectorFields = {
  allowedModelIds: z.array(idSchema).max(200),
  requiredCapabilities: z.array(modelCapabilitySchema).max(20),
  fallbackPolicy: z.enum(["none", "same-provider", "policy-routed"]),
};

const agentDefinitionV1Schema = registryRecordSchema.extend({
  ...agentDefinitionCommonFields,
  roles: z.array(legacyAgentRoleSchema).min(1).max(30),
  modelSelector: z.object({ mode: z.enum(["auto", "manual"]).optional(), ...modelSelectorFields }).passthrough(),
}).passthrough();

const agentDefinitionV2Schema = registryRecordSchema.extend({
  schemaVersion: z.literal(2),
  ...agentDefinitionCommonFields,
  roles: z.array(agentRoleSchema).min(1).max(30),
  modelSelector: z.object({ mode: z.enum(["auto", "manual"]), ...modelSelectorFields }).passthrough(),
}).passthrough();

export const agentDefinitionSchema = z.discriminatedUnion("schemaVersion", [
  agentDefinitionV1Schema,
  agentDefinitionV2Schema,
]);

export const agentSessionSchema = registryRecordSchema
  .extend({
    projectId: idSchema,
    runId: idSchema,
    taskId: idSchema.optional(),
    agentDefinitionId: idSchema,
    agentDefinitionRevision: z.number().int().positive(),
    runtimeProfileId: idSchema,
    runtimeProfileRevision: z.number().int().positive(),
    modelProfileId: idSchema.optional(),
    modelProfileRevision: z.number().int().positive().optional(),
    state: z.enum(["created", "running", "waiting", "completed", "failed", "cancelled"]),
    startedAt: isoDateTimeSchema.optional(),
    completedAt: isoDateTimeSchema.optional(),
  })
  .passthrough();

export const workspaceBindingSchema = registryRecordSchema
  .extend({
    projectId: idSchema,
    kind: z.enum(["managed", "linked-folder", "git-worktree"]),
    rootPath: z.string().trim().min(1).max(4_096),
    access: z.enum(["read", "write"]),
    status: z.enum(["unknown", "ready", "unavailable"]),
  })
  .passthrough();

export const registryAuditEventSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: idSchema,
    entityType: z.enum(["provider", "model", "runtime", "agent", "workspace"]),
    entityId: idSchema,
    action: z.enum(["created", "updated", "disabled", "enabled", "deleted", "versioned"]),
    fromRevision: z.number().int().positive().optional(),
    toRevision: z.number().int().positive().optional(),
    changedFields: z.array(z.string().trim().min(1).max(100)).max(100),
    createdAt: isoDateTimeSchema,
  })
  .passthrough();

export const executionSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    resolutionStatus: z.enum(["resolved", "legacy-unresolved"]),
    agentDefinitionId: idSchema.optional(),
    agentDefinitionRevision: z.number().int().positive().optional(),
    runtimeProfileId: idSchema.optional(),
    runtimeProfileRevision: z.number().int().positive().optional(),
    modelProfileId: idSchema.optional(),
    modelProfileRevision: z.number().int().positive().optional(),
    requestedProviderId: idSchema.optional(),
    requestedModel: z.string().trim().min(1).max(300).optional(),
    requestedReasoning: reasoningEffortSchema.optional(),
    resolvedProviderId: idSchema.optional(),
    resolvedModel: z.string().trim().min(1).max(300).optional(),
    resolvedReasoning: reasoningEffortSchema.optional(),
    policyVersion: z.string().trim().min(1).max(160),
    policyHash: z.string().trim().min(1).max(300),
    toolGrant: z.array(z.string().trim().min(1).max(160)).max(200),
    environmentFingerprint: z.string().trim().min(1).max(300).optional(),
    capturedAt: isoDateTimeSchema,
  })
  .passthrough();

export const registryCollectionsSchema = z
  .object({
    providerConnections: z.array(providerConnectionSchema),
    modelProfiles: z.array(modelProfileSchema),
    runtimeProfiles: z.array(runtimeProfileSchema),
    agentDefinitions: z.array(agentDefinitionSchema),
    agentSessions: z.array(agentSessionSchema),
    workspaceBindings: z.array(workspaceBindingSchema),
    registryEvents: z.array(registryAuditEventSchema),
  })
  .passthrough();

export type RegistryManagedBy = z.infer<typeof registryManagedBySchema>;
export type AgentRole = z.infer<typeof agentRoleSchema>;
export type RuntimeCapability = z.infer<typeof runtimeCapabilitySchema>;
export type SecretReference = z.infer<typeof secretReferenceSchema>;
export type LegacyProviderConnection = z.infer<typeof providerConnectionV1Schema>;
export type ProviderConnection = z.infer<typeof providerConnectionV2Schema>;
export type ProviderConnectionRecord = z.infer<typeof providerConnectionSchema>;
export type ModelProfile = z.infer<typeof modelProfileSchema>;
export type LegacyRuntimeProfile = z.infer<typeof runtimeProfileV1Schema>;
export type RuntimeProfile = z.infer<typeof runtimeProfileV2Schema>;
export type RuntimeProfileRecord = z.infer<typeof runtimeProfileSchema>;
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;
export type AgentSession = z.infer<typeof agentSessionSchema>;
export type WorkspaceBinding = z.infer<typeof workspaceBindingSchema>;
export type RegistryAuditEvent = z.infer<typeof registryAuditEventSchema>;
export type ExecutionSnapshot = z.infer<typeof executionSnapshotSchema>;
export interface RegistryCollections {
  providerConnections: ProviderConnection[];
  modelProfiles: ModelProfile[];
  runtimeProfiles: RuntimeProfile[];
  agentDefinitions: AgentDefinition[];
  agentSessions: AgentSession[];
  workspaceBindings: WorkspaceBinding[];
  registryEvents: RegistryAuditEvent[];
}

export function createUnresolvedExecutionSnapshot(input: {
  provider?: string;
  model?: string;
  reasoning?: z.infer<typeof reasoningEffortSchema>;
  capturedAt: string;
}): ExecutionSnapshot {
  return {
    schemaVersion: 1,
    resolutionStatus: "legacy-unresolved",
    ...(input.provider ? { requestedProviderId: input.provider, resolvedProviderId: input.provider } : {}),
    ...(input.model ? { requestedModel: input.model, resolvedModel: input.model } : {}),
    ...(input.reasoning
      ? { requestedReasoning: input.reasoning, resolvedReasoning: input.reasoning }
      : {}),
    policyVersion: "legacy-unresolved:v1",
    policyHash: "legacy-unresolved",
    toolGrant: [],
    capturedAt: input.capturedAt,
  };
}

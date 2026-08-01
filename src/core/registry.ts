import { z } from "zod";

const idSchema = z.string().trim().min(1).max(160);
const displayNameSchema = z.string().trim().min(1).max(160);
const isoDateTimeSchema = z.string().datetime({ offset: true });
const safePositiveRevisionSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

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

export const forgeConnectionSchema = registryRecordSchema
  .extend({
    kind: z.enum(["github", "gitlab"]),
    baseUrl: z.string().url().max(2_048),
    secretRef: secretReferenceSchema.optional(),
    secretConfigured: z.boolean(),
    health: z.enum(["unknown", "ready", "degraded", "unavailable"]),
    authenticatedAccountId: z.string().trim().min(1).max(300).optional(),
  })
  .superRefine(rejectRawCredentialFields);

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
    packageBinding: z
      .object({
        packageId: idSchema,
        version: z.string().trim().min(1).max(80),
        digestSha256: z.string().regex(/^[a-f0-9]{64}$/),
        publisherId: idSchema,
      })
      .strict()
      .optional(),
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

export const defaultPermissionPolicyIdSchema = z.enum([
  "policy:default:ask",
  "policy:default:auto-safe",
  "policy:default:full",
]);

export const permissionApprovalModeSchema = z.enum([
  "ask",
  "auto-safe",
  "full",
]);

const DEFAULT_PERMISSION_POLICY_APPROVAL_MODE = {
  "policy:default:ask": "ask",
  "policy:default:auto-safe": "auto-safe",
  "policy:default:full": "full",
} as const;

export function approvalModeForDefaultPermissionPolicy(
  permissionPolicyId: z.infer<typeof defaultPermissionPolicyIdSchema>,
): z.infer<typeof permissionApprovalModeSchema> {
  return DEFAULT_PERMISSION_POLICY_APPROVAL_MODE[permissionPolicyId];
}

/**
 * Safe, deterministic input to the AC-03A permission-policy hash.
 *
 * This snapshot deliberately contains only effective, non-secret policy
 * values. Chat AgentSession v2 stores this safe snapshot with its hash so
 * terminal/cancel verification remains reproducible even when a
 * system-managed AgentDefinition advances in place. Unknown policies and
 * write-capable workspace grants fail closed in this read-only Codex slice.
 */
export const permissionPolicySnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.literal("chat-runtime"),
    agentDefinitionId: idSchema,
    agentDefinitionRevision: safePositiveRevisionSchema,
    permissionPolicyId: defaultPermissionPolicyIdSchema,
    approvalMode: permissionApprovalModeSchema,
    workspaceAccess: z.enum(["none", "read"]),
    toolAllowlist: z.array(z.string().trim().min(1).max(160)).max(200),
    effectiveSandbox: z.literal("read-only"),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      DEFAULT_PERMISSION_POLICY_APPROVAL_MODE[value.permissionPolicyId] !==
      value.approvalMode
    ) {
      context.addIssue({
        code: "custom",
        message: "The permission policy ID and approval mode do not match.",
        path: ["approvalMode"],
      });
    }
    if (new Set(value.toolAllowlist).size !== value.toolAllowlist.length) {
      context.addIssue({
        code: "custom",
        message: "The permission policy tool allowlist must not contain duplicates.",
        path: ["toolAllowlist"],
      });
    }
  });

/**
 * Returns the sole canonical JSON representation used as SHA-256 input.
 * Hashing stays in the server boundary so this shared Registry module remains
 * browser-safe and does not import Node crypto.
 */
export function canonicalizePermissionPolicySnapshot(value: unknown): string {
  const parsed = permissionPolicySnapshotSchema.parse(value);
  return JSON.stringify({
    schemaVersion: parsed.schemaVersion,
    scope: parsed.scope,
    agentDefinitionId: parsed.agentDefinitionId,
    agentDefinitionRevision: parsed.agentDefinitionRevision,
    permissionPolicyId: parsed.permissionPolicyId,
    approvalMode: parsed.approvalMode,
    workspaceAccess: parsed.workspaceAccess,
    toolAllowlist: [...parsed.toolAllowlist].sort(),
    effectiveSandbox: parsed.effectiveSandbox,
  });
}

const workAgentSessionStateSchema = z.enum([
  "created",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
]);

const agentSessionExecutionFields = {
  projectId: idSchema,
  agentDefinitionId: idSchema,
  agentDefinitionRevision: z.number().int().positive(),
  runtimeProfileId: idSchema,
  runtimeProfileRevision: z.number().int().positive(),
  startedAt: isoDateTimeSchema.optional(),
  completedAt: isoDateTimeSchema.optional(),
};

/**
 * Legacy Work sessions remain byte-for-byte compatible. Their Work run
 * reference is intentionally not inferred or migrated into a Chat scope.
 */
export const workAgentSessionV1Schema = registryRecordSchema
  .extend({
    ...agentSessionExecutionFields,
    runId: idSchema,
    taskId: idSchema.optional(),
    modelProfileId: idSchema.optional(),
    modelProfileRevision: z.number().int().positive().optional(),
    state: workAgentSessionStateSchema,
  })
  .passthrough();

/**
 * Additive Chat-only AgentSession. Its authorization provenance is immutable,
 * system-owned and strict while revision/state may advance through the
 * lifecycle. Work references, prompt material and arbitrary passthrough
 * metadata cannot be persisted in this authorization join.
 */
const chatAgentSessionV2ObjectSchema = registryRecordV2Schema
  .extend({
    ...agentSessionExecutionFields,
    revision: safePositiveRevisionSchema,
    agentDefinitionRevision: safePositiveRevisionSchema,
    runtimeProfileRevision: safePositiveRevisionSchema,
    enabled: z.literal(true),
    userDisabled: z.never().optional(),
    managedBy: z.literal("system"),
    scope: z.literal("chat"),
    executionProjectId: idSchema,
    threadId: idSchema,
    responseId: idSchema,
    runId: z.never().optional(),
    taskId: z.never().optional(),
    agentFamilyId: idSchema,
    modelProfileId: idSchema,
    modelProfileRevision: safePositiveRevisionSchema,
    workspaceBindingId: idSchema,
    workspaceBindingRevision: safePositiveRevisionSchema,
    permissionPolicyId: defaultPermissionPolicyIdSchema,
    permissionPolicySnapshot: permissionPolicySnapshotSchema,
    permissionPolicyHash: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum([
      "created",
      "running",
      "waiting",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ]),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.agentDefinitionId !==
        value.permissionPolicySnapshot.agentDefinitionId ||
      value.agentDefinitionRevision !==
        value.permissionPolicySnapshot.agentDefinitionRevision
    ) {
      context.addIssue({
        code: "custom",
        message:
          "The Chat Agent session and permission snapshot Agent revision do not match.",
        path: ["permissionPolicySnapshot", "agentDefinitionId"],
      });
    }
    if (
      value.permissionPolicyId !==
      value.permissionPolicySnapshot.permissionPolicyId
    ) {
      context.addIssue({
        code: "custom",
        message:
          "The Chat Agent session and permission snapshot policy ID do not match.",
        path: ["permissionPolicySnapshot", "permissionPolicyId"],
      });
    }
    const terminal =
      value.state === "completed" ||
      value.state === "failed" ||
      value.state === "cancelled" ||
      value.state === "interrupted";
    if (terminal !== Boolean(value.completedAt)) {
      context.addIssue({
        code: "custom",
        message:
          "A terminal Chat Agent session must have completedAt and an active session must not.",
        path: ["completedAt"],
      });
    }
  });

export const chatAgentSessionV2Schema = chatAgentSessionV2ObjectSchema;

export const agentSessionSchema = z.union([
  workAgentSessionV1Schema,
  chatAgentSessionV2Schema,
]);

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
    entityType: z.enum(["provider", "model", "runtime", "agent", "workspace", "forge"]),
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
    forgeConnections: z.array(forgeConnectionSchema),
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
export type ForgeConnection = z.infer<typeof forgeConnectionSchema>;
export type LegacyProviderConnection = z.infer<typeof providerConnectionV1Schema>;
export type ProviderConnection = z.infer<typeof providerConnectionV2Schema>;
export type ProviderConnectionRecord = z.infer<typeof providerConnectionSchema>;
export type ModelProfile = z.infer<typeof modelProfileSchema>;
export type LegacyRuntimeProfile = z.infer<typeof runtimeProfileV1Schema>;
export type RuntimeProfile = z.infer<typeof runtimeProfileV2Schema>;
export type RuntimeProfileRecord = z.infer<typeof runtimeProfileSchema>;
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;
export type DefaultPermissionPolicyId = z.infer<
  typeof defaultPermissionPolicyIdSchema
>;
export type PermissionApprovalMode = z.infer<
  typeof permissionApprovalModeSchema
>;
export type PermissionPolicySnapshot = z.infer<
  typeof permissionPolicySnapshotSchema
>;
export type WorkAgentSessionV1 = z.infer<typeof workAgentSessionV1Schema>;
export type ChatAgentSessionV2 = z.infer<typeof chatAgentSessionV2Schema>;
export type AgentSession = z.infer<typeof agentSessionSchema>;
export type WorkspaceBinding = z.infer<typeof workspaceBindingSchema>;
export type RegistryAuditEvent = z.infer<typeof registryAuditEventSchema>;
export type ExecutionSnapshot = z.infer<typeof executionSnapshotSchema>;
export interface RegistryCollections {
  providerConnections: ProviderConnection[];
  forgeConnections: ForgeConnection[];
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

import { z } from "zod";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const commandRefSchema = z.string().regex(/^server-command:[a-z0-9:-]+$/u);
const credentialSlotIdSchema = z.string().regex(/^credential-slot:[a-z0-9][a-z0-9._:-]{1,143}$/u);
const timestampSchema = z.string().datetime();
export const managedToolOperationSchema = z.string().trim().min(1).max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u);

const managedToolRuntimeProfileObjectSchema = z
  .object({
    toolId: idSchema,
    capabilityRegistryRevision: z.number().int().positive().safe(),
    adapterKind: z.enum(["built-in", "mcp-stdio", "mcp-http"]),
    commandRef: commandRefSchema.optional(),
    endpointOrigin: z.string().url().max(2_048).optional(),
    credentialSlotIds: z.array(credentialSlotIdSchema).max(20),
    operationAllowlist: z.array(managedToolOperationSchema).max(100).optional(),
    workspaceAccess: z.enum(["none", "read"]),
    approvalPolicy: z.enum(["always", "risk-gated"]),
    enabled: z.boolean(),
  })
  .strict();

function validateManagedToolProfile(
  value: z.infer<typeof managedToolRuntimeProfileObjectSchema>,
  context: z.RefinementCtx,
) {
    if (new Set(value.credentialSlotIds).size !== value.credentialSlotIds.length) {
      context.addIssue({ code: "custom", message: "Credential slot IDs must be unique.", path: ["credentialSlotIds"] });
    }
    if (value.operationAllowlist && new Set(value.operationAllowlist).size !== value.operationAllowlist.length) {
      context.addIssue({ code: "custom", message: "Tool operations must be unique.", path: ["operationAllowlist"] });
    }
    if (value.adapterKind === "built-in" && (value.commandRef || value.endpointOrigin)) {
      context.addIssue({ code: "custom", message: "A built-in tool cannot declare a process or network endpoint." });
    }
    if (value.adapterKind === "mcp-stdio" && (!value.commandRef || value.endpointOrigin)) {
      context.addIssue({ code: "custom", message: "An MCP stdio tool requires only a server command reference." });
    }
    if (value.adapterKind === "mcp-http" && (value.commandRef || !value.endpointOrigin)) {
      context.addIssue({ code: "custom", message: "An MCP HTTP tool requires only an exact HTTPS origin." });
    }
    if (value.endpointOrigin) {
      const parsed = new URL(value.endpointOrigin);
      if (parsed.protocol !== "https:" || parsed.origin !== value.endpointOrigin || parsed.pathname !== "/") {
        context.addIssue({ code: "custom", message: "The MCP endpoint must be an exact HTTPS origin.", path: ["endpointOrigin"] });
      }
    }
}

export const managedToolRuntimeProfileSchema = managedToolRuntimeProfileObjectSchema
  .superRefine(validateManagedToolProfile);

export const managedToolRuntimeSchema = managedToolRuntimeProfileObjectSchema.extend({
  configurationRevision: z.number().int().positive().safe().default(1),
  runtimeRevision: z.number().int().positive().safe(),
  state: z.enum(["unprobed", "probed", "ready", "unhealthy", "disabled"]),
  stateCode: z.enum([
    "probe_required",
    "probe_succeeded",
    "ready",
    "disabled_by_user",
    "adapter_unavailable",
    "authentication_required",
    "policy_blocked",
    "probe_failed",
  ]),
  dispatchReady: z.boolean(),
  lastProbedAt: timestampSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  validateManagedToolProfile(value, context);
  if (value.state === "ready" && (!value.dispatchReady || value.stateCode !== "ready" || !value.lastProbedAt)) {
    context.addIssue({ code: "custom", message: "A ready tool runtime requires a successful probe." });
  }
  if (value.state !== "ready" && value.dispatchReady) {
    context.addIssue({ code: "custom", message: "Only a ready tool runtime may be dispatchable." });
  }
  if (!value.enabled && (value.state !== "disabled" || value.stateCode !== "disabled_by_user")) {
    context.addIssue({ code: "custom", message: "A disabled tool runtime must have disabled state." });
  }
  if (value.enabled && value.state === "disabled") {
    context.addIssue({ code: "custom", message: "An enabled tool runtime cannot have disabled state." });
  }
  if (value.state === "unprobed" && value.stateCode !== "probe_required") {
    context.addIssue({ code: "custom", message: "An unprobed tool runtime requires the probe-required state code." });
  }
  if (value.state === "probed" && (value.stateCode !== "probe_succeeded" || value.dispatchReady || !value.lastProbedAt)) {
    context.addIssue({ code: "custom", message: "A probed tool runtime is not dispatchable until invocation activation." });
  }
  if (value.state === "unhealthy" && ![
    "adapter_unavailable",
    "authentication_required",
    "policy_blocked",
    "probe_failed",
  ].includes(value.stateCode)) {
    context.addIssue({ code: "custom", message: "An unhealthy tool runtime requires a bounded failure code." });
  }
});

export const managedToolRuntimeRegistrySchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.number().int().positive().safe(),
    runtimes: z.array(managedToolRuntimeSchema).max(500),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.runtimes.map((item) => item.toolId)).size !== value.runtimes.length) {
      context.addIssue({ code: "custom", message: "Managed tool IDs must be unique.", path: ["runtimes"] });
    }
  });

export const managedToolRuntimeGetParamsSchema = z.object({}).strict();
export const managedToolRuntimeGetResultSchema = z.object({ registry: managedToolRuntimeRegistrySchema.optional() }).strict();
export const managedToolRuntimeUpsertParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    expectedRevision: z.number().int().nonnegative().safe(),
    profile: managedToolRuntimeProfileSchema,
    updatedAt: timestampSchema,
  })
  .strict();
export const managedToolRuntimeMutationResultSchema = z
  .object({ registry: managedToolRuntimeRegistrySchema, replayed: z.boolean() })
  .strict();

export type ManagedToolRuntime = z.infer<typeof managedToolRuntimeSchema>;
export type ManagedToolRuntimeRegistry = z.infer<typeof managedToolRuntimeRegistrySchema>;
export type ManagedToolRuntimeUpsertParams = z.infer<typeof managedToolRuntimeUpsertParamsSchema>;

export const managedToolRuntimeProbeParamsSchema = z.object({
  idempotencyKey: idSchema,
  toolId: idSchema,
  expectedRegistryRevision: z.number().int().positive().safe(),
  expectedRuntimeRevision: z.number().int().positive().safe(),
  timestamp: timestampSchema,
}).strict();
export type ManagedToolRuntimeProbeParams = z.infer<typeof managedToolRuntimeProbeParamsSchema>;
export const managedToolRuntimeActivateParamsSchema = managedToolRuntimeProbeParamsSchema;
export type ManagedToolRuntimeActivateParams = ManagedToolRuntimeProbeParams;

import { z } from "zod";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime();

export const trustedPublisherSchema = z
  .object({
    keyId: idSchema,
    displayName: z.string().trim().min(1).max(160),
    algorithm: z.literal("ed25519"),
    publicKeyBase64: z.string().length(44).regex(/^[A-Za-z0-9+/]{43}=$/u),
    enabled: z.boolean(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();

export const registeredAgentToolSchema = z
  .object({
    toolId: idSchema,
    displayName: z.string().trim().min(1).max(160),
    kind: z.enum(["built-in", "mcp"]),
    commandRef: z.string().regex(/^server-command:[a-z0-9:-]+$/u).optional(),
    networkOrigins: z.array(z.string().url().max(2_048)).max(50),
    risk: z.enum(["R0", "R1", "R2", "R3"]),
    enabled: z.boolean(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.kind === "mcp" && !value.commandRef && value.networkOrigins.length === 0) {
      context.addIssue({ code: "custom", message: "An MCP tool requires a server command or exact network origin." });
    }
    for (const [index, origin] of value.networkOrigins.entries()) {
      const parsed = new URL(origin);
      if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.pathname !== "/") {
        context.addIssue({ code: "custom", message: "Tool origins must be exact HTTPS origins.", path: ["networkOrigins", index] });
      }
    }
  });

export const agentCapabilityRegistrySchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.number().int().positive().safe(),
    publishers: z.array(trustedPublisherSchema).max(100),
    tools: z.array(registeredAgentToolSchema).max(500),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.publishers.map((item) => item.keyId)).size !== value.publishers.length) {
      context.addIssue({ code: "custom", message: "Publisher key IDs must be unique.", path: ["publishers"] });
    }
    if (new Set(value.tools.map((item) => item.toolId)).size !== value.tools.length) {
      context.addIssue({ code: "custom", message: "Tool IDs must be unique.", path: ["tools"] });
    }
  });

export type AgentCapabilityRegistry = z.infer<typeof agentCapabilityRegistrySchema>;

export const capabilityRegistryGetParamsSchema = z.object({}).strict();
export const capabilityRegistryGetResultSchema = z.object({ registry: agentCapabilityRegistrySchema.optional() }).strict();
export const capabilityPublisherUpsertParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    expectedRevision: z.number().int().nonnegative().safe(),
    publisher: trustedPublisherSchema,
  })
  .strict();
export const capabilityToolUpsertParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    expectedRevision: z.number().int().nonnegative().safe(),
    tool: registeredAgentToolSchema,
  })
  .strict();
export const capabilityRegistryMutationResultSchema = z
  .object({ registry: agentCapabilityRegistrySchema, replayed: z.boolean() })
  .strict();

export type CapabilityPublisherUpsertParams = z.infer<typeof capabilityPublisherUpsertParamsSchema>;
export type CapabilityToolUpsertParams = z.infer<typeof capabilityToolUpsertParamsSchema>;

import { z } from "zod";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime();

export const managedToolCredentialSlotSchema = z.object({
  toolId: idSchema,
  slotId: z.string().regex(/^credential-slot:[a-z0-9][a-z0-9._:-]{1,143}$/u),
  configurationRevision: z.number().int().positive().safe(),
  revision: z.number().int().positive().safe(),
  configured: z.boolean(),
  updatedAt: timestampSchema,
}).strict();

export const managedToolCredentialRegistrySchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().positive().safe(),
  slots: z.array(managedToolCredentialSlotSchema).max(2_000),
  updatedAt: timestampSchema,
}).strict().superRefine((value, context) => {
  const keys = value.slots.map((item) => `${item.toolId}\0${item.slotId}`);
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: "custom", message: "Managed tool credential slots must be unique.", path: ["slots"] });
  }
});

export const managedToolCredentialGetParamsSchema = z.object({}).strict();
export const managedToolCredentialGetResultSchema = z.object({ registry: managedToolCredentialRegistrySchema.optional() }).strict();
export const managedToolCredentialRecordParamsSchema = z.object({
  idempotencyKey: idSchema,
  expectedRegistryRevision: z.number().int().nonnegative().safe(),
  toolId: idSchema,
  slotId: z.string().regex(/^credential-slot:[a-z0-9][a-z0-9._:-]{1,143}$/u),
  configurationRevision: z.number().int().positive().safe(),
  configured: z.boolean(),
  timestamp: timestampSchema,
}).strict();
export const managedToolCredentialMutationResultSchema = z.object({
  registry: managedToolCredentialRegistrySchema,
  replayed: z.boolean(),
}).strict();

export type ManagedToolCredentialRegistry = z.infer<typeof managedToolCredentialRegistrySchema>;
export type ManagedToolCredentialRecordParams = z.infer<typeof managedToolCredentialRecordParamsSchema>;

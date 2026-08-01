import { z } from "zod";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const timestampSchema = z.string().datetime();

export const agentTeamTemplateSchema = z
  .object({
    templateId: idSchema,
    version: z.number().int().positive().safe(),
    displayName: z.string().trim().min(1).max(160),
    assignments: z.array(z.object({ role: idSchema, packageId: idSchema }).strict()).min(1).max(30),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.assignments.map((item) => item.role)).size !== value.assignments.length) {
      context.addIssue({ code: "custom", message: "Team template roles must be unique.", path: ["assignments"] });
    }
  });

export const projectTemplateSchema = z
  .object({
    templateId: idSchema,
    version: z.number().int().positive().safe(),
    displayName: z.string().trim().min(1).max(160),
    description: z.string().max(500),
    instructions: z.string().max(10_000),
    sensitivity: z.enum(["public", "internal", "confidential"]),
    defaultMode: z.enum(["chat", "work"]),
    managedWorkspace: z.boolean(),
    teamTemplateId: idSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();

export const customAgentTemplateRegistrySchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.number().int().positive().safe(),
    teams: z.array(agentTeamTemplateSchema).max(100),
    projects: z.array(projectTemplateSchema).max(100),
    updatedAt: timestampSchema,
  })
  .strict();

export type CustomAgentTemplateRegistry = z.infer<typeof customAgentTemplateRegistrySchema>;

export const templateRegistryGetParamsSchema = z.object({}).strict();
export const templateRegistryGetResultSchema = z.object({ registry: customAgentTemplateRegistrySchema.optional() }).strict();
export const teamTemplateUpsertParamsSchema = z.object({ idempotencyKey: idSchema, expectedRevision: z.number().int().nonnegative().safe(), template: agentTeamTemplateSchema }).strict();
export const projectTemplateUpsertParamsSchema = z.object({ idempotencyKey: idSchema, expectedRevision: z.number().int().nonnegative().safe(), template: projectTemplateSchema }).strict();
export const templateRegistryMutationResultSchema = z.object({ registry: customAgentTemplateRegistrySchema, replayed: z.boolean() }).strict();

export type TeamTemplateUpsertParams = z.infer<typeof teamTemplateUpsertParamsSchema>;
export type ProjectTemplateUpsertParams = z.infer<typeof projectTemplateUpsertParamsSchema>;

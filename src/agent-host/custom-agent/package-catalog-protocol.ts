import { z } from "zod";

const idSchema = z.string().trim().min(2).max(160).regex(/^[a-z0-9][a-z0-9._:-]*$/u);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const timestampSchema = z.string().datetime();
const positiveRevisionSchema = z.number().int().positive().safe();

export const packageEvaluationSchema = z
  .object({
    status: z.enum(["pending", "passed", "failed"]),
    evaluationId: idSchema.optional(),
    resultDigestSha256: digestSchema.optional(),
    evaluatedAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.status !== "pending" &&
      (!value.evaluationId || !value.resultDigestSha256 || !value.evaluatedAt)
    ) {
      context.addIssue({
        code: "custom",
        message: "A terminal package evaluation requires immutable result provenance.",
      });
    }
  });

export const publishedAgentPackageVersionSchema = z
  .object({
    schemaVersion: z.literal(1),
    packageId: idSchema,
    version: z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u),
    digestSha256: digestSchema,
    publisherId: idSchema,
    sourceKind: z.enum(["local-folder", "signed-archive"]),
    agentDefinitionId: idSchema,
    agentDefinitionRevision: positiveRevisionSchema,
    instructionsSha256: digestSchema,
    instructionsBlobRef: z.string().regex(/^blobs\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u),
    declaredRisk: z.enum(["R0", "R1", "R2", "R3"]),
    workspaceAccess: z.enum(["none", "read", "git-worktree"]),
    requestedTools: z.array(idSchema).max(100),
    requestedRuntimeCapabilities: z.array(idSchema).max(30),
    evaluation: packageEvaluationSchema,
    approvalId: z.string().uuid(),
    publishedAt: timestampSchema,
    status: z.enum(["candidate", "published", "retired"]),
  })
  .strict();

export type PublishedAgentPackageVersion = z.infer<
  typeof publishedAgentPackageVersionSchema
>;

export const agentPackageCatalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    packageId: idSchema,
    catalogVersion: positiveRevisionSchema,
    defaultDigestSha256: digestSchema.optional(),
    versions: z.array(publishedAgentPackageVersionSchema).min(1).max(100),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const digests = value.versions.map((item) => item.digestSha256);
    if (new Set(digests).size !== digests.length) {
      context.addIssue({ code: "custom", message: "Package digests must be unique.", path: ["versions"] });
    }
    const versions = value.versions.map((item) => item.version);
    if (new Set(versions).size !== versions.length) {
      context.addIssue({ code: "custom", message: "Package semantic versions must be unique.", path: ["versions"] });
    }
    if (value.versions.some((item) => item.packageId !== value.packageId)) {
      context.addIssue({ code: "custom", message: "Catalog versions must share the package ID.", path: ["versions"] });
    }
    if (
      value.defaultDigestSha256 &&
      !value.versions.some(
        (item) =>
          item.digestSha256 === value.defaultDigestSha256 &&
          item.status === "published" &&
          item.evaluation.status === "passed",
      )
    ) {
      context.addIssue({ code: "custom", message: "The default package must be published and evaluation-passed.", path: ["defaultDigestSha256"] });
    }
  });

export type AgentPackageCatalog = z.infer<typeof agentPackageCatalogSchema>;

export const agentPackagePublishParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    expectedCatalogVersion: z.number().int().nonnegative().safe(),
    package: publishedAgentPackageVersionSchema.omit({ evaluation: true, status: true }),
  })
  .strict();
export type AgentPackagePublishParams = z.infer<typeof agentPackagePublishParamsSchema>;

export const agentPackageEvaluationParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    packageId: idSchema,
    digestSha256: digestSchema,
    expectedCatalogVersion: positiveRevisionSchema,
    evaluation: packageEvaluationSchema.refine((value) => value.status !== "pending"),
  })
  .strict();
export type AgentPackageEvaluationParams = z.infer<typeof agentPackageEvaluationParamsSchema>;

export const agentPackageSetDefaultParamsSchema = z
  .object({
    idempotencyKey: idSchema,
    packageId: idSchema,
    digestSha256: digestSchema,
    expectedCatalogVersion: positiveRevisionSchema,
    action: z.enum(["promote", "rollback"]),
    approvalId: z.string().uuid(),
  })
  .strict();
export type AgentPackageSetDefaultParams = z.infer<typeof agentPackageSetDefaultParamsSchema>;

export const agentPackageGetParamsSchema = z.object({ packageId: idSchema }).strict();
export const agentPackageListParamsSchema = z.object({}).strict();
export const agentPackageGetResultSchema = z.object({ catalog: agentPackageCatalogSchema.optional() }).strict();
export const agentPackageListResultSchema = z.object({ catalogs: z.array(agentPackageCatalogSchema).max(500) }).strict();
export const agentPackageMutationResultSchema = z
  .object({ catalog: agentPackageCatalogSchema, replayed: z.boolean() })
  .strict();

export type AgentPackageMutationResult = z.infer<typeof agentPackageMutationResultSchema>;

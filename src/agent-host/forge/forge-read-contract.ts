import { z } from "zod";

const id = z.string().min(1).max(200);
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const webUrl = z.string().url().max(2_048);

export const forgeKindSchema = z.enum(["gitlab", "github"]);
export const forgeConnectionRefSchema = z
  .object({
    connectionId: id,
    revision: z.number().int().positive().safe(),
    kind: forgeKindSchema,
  })
  .strict();

const provenanceSchema = z
  .object({
    connection: forgeConnectionRefSchema,
    observedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const forgeRepositorySchema = provenanceSchema
  .extend({
    externalId: id,
    pathWithNamespace: z.string().min(1).max(500),
    defaultBranch: z.string().min(1).max(240),
    webUrl,
  })
  .strict();

export const forgeBranchSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    name: z.string().min(1).max(240),
    headSha: objectId,
    protected: z.boolean(),
  })
  .strict();

export const forgeIssueSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    iid: z.number().int().positive().safe(),
    title: z.string().min(1).max(1_000),
    state: z.enum(["open", "closed"]),
    webUrl,
  })
  .strict();

export const forgeChangeRequestSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    iid: z.number().int().positive().safe(),
    title: z.string().min(1).max(1_000),
    state: z.enum(["open", "closed", "merged"]),
    draft: z.boolean(),
    sourceBranch: z.string().min(1).max(240),
    targetBranch: z.string().min(1).max(240),
    webUrl,
  })
  .strict();

export const forgeApprovalSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    changeRequestIid: z.number().int().positive().safe(),
    approved: z.boolean(),
    approvalsRequired: z.number().int().nonnegative().safe(),
    approvalsLeft: z.number().int().nonnegative().safe(),
  })
  .strict();

export const forgePipelineSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    externalId: id,
    status: z.string().min(1).max(100),
    sha: objectId,
    webUrl,
  })
  .strict();

export const forgeJobSchema = provenanceSchema
  .extend({
    repositoryExternalId: id,
    pipelineExternalId: id,
    externalId: id,
    name: z.string().min(1).max(500),
    stage: z.string().min(1).max(200),
    status: z.string().min(1).max(100),
    webUrl: webUrl.optional(),
  })
  .strict();

export const forgeConnectionHealthSchema = provenanceSchema
  .extend({
    status: z.enum(["ready", "unauthorized", "unavailable"]),
    authenticatedUserExternalId: id.optional(),
    serviceVersion: z.string().min(1).max(200).optional(),
  })
  .strict();

export interface ForgeReadAdapter {
  probe(): Promise<z.infer<typeof forgeConnectionHealthSchema>>;
  repository(
    externalIdOrPath: string,
  ): Promise<z.infer<typeof forgeRepositorySchema>>;
  branches(
    repositoryExternalId: string,
  ): Promise<Array<z.infer<typeof forgeBranchSchema>>>;
  issues(
    repositoryExternalId: string,
  ): Promise<Array<z.infer<typeof forgeIssueSchema>>>;
  changeRequests(
    repositoryExternalId: string,
  ): Promise<Array<z.infer<typeof forgeChangeRequestSchema>>>;
  approval(
    repositoryExternalId: string,
    changeRequestIid: number,
  ): Promise<z.infer<typeof forgeApprovalSchema>>;
  pipelines(
    repositoryExternalId: string,
  ): Promise<Array<z.infer<typeof forgePipelineSchema>>>;
  jobs(
    repositoryExternalId: string,
    pipelineExternalId: string,
  ): Promise<Array<z.infer<typeof forgeJobSchema>>>;
}

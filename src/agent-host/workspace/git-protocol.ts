import { z } from "zod";

export const GIT_WORKSPACE_PROTOCOL_VERSION = 1 as const;

const identifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u);
const positiveIntegerSchema = z.number().int().positive().safe();
const nonnegativeIntegerSchema = z.number().int().nonnegative().safe();
const timestampSchema = z.string().datetime({ offset: true });
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
const gitObjectIdSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u);

export const gitBranchNameSchema = z
  .string()
  .min(1)
  .max(240)
  .superRefine((value, context) => {
    if (
      value.startsWith("-") ||
      value.startsWith("/") ||
      value.startsWith("refs/") ||
      value.endsWith("/") ||
      value.endsWith(".") ||
      value.includes("..") ||
      value.includes("@{") ||
      value.includes("//") ||
      /[\u0000-\u0020\u007f~^:?*[\\]/u.test(value) ||
      value.split("/").some(
        (segment) =>
          segment.length === 0 ||
          segment.startsWith(".") ||
          segment.endsWith(".lock"),
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "The Git branch name is unsafe.",
      });
    }
  });

export const artifactRelativePathSchema = z
  .string()
  .min(1)
  .max(1_024)
  .superRefine((value, context) => {
    if (
      value.startsWith("/") ||
      value.includes("\\") ||
      value.includes(":") ||
      value.includes("\0") ||
      value.split("/").some(
        (segment) =>
          segment.length === 0 ||
          segment === "." ||
          segment === "..",
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "The artifact path must be workspace-relative.",
      });
    }
  });

export const repositoryStateSchema = z.enum([
  "registering",
  "ready",
  "unavailable",
  "disabled",
]);

export const repositoryRecordSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    repositoryId: identifierSchema,
    revision: positiveIntegerSchema,
    projectId: identifierSchema,
    workspaceBindingId: identifierSchema,
    workspaceBindingRevision: positiveIntegerSchema,
    objectFormat: z.enum(["sha1", "sha256"]),
    defaultBranch: gitBranchNameSchema,
    canonicalRepositoryHash: sha256Schema,
    canonicalRepositoryByteCount: positiveIntegerSchema.max(32 * 1024),
    remoteOriginHash: sha256Schema.optional(),
    state: repositoryStateSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();

export const repositoryRegisterParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    repositoryId: identifierSchema,
    repositoryRevision: positiveIntegerSchema,
    projectId: identifierSchema,
    workspaceBindingId: identifierSchema,
    workspaceBindingRevision: positiveIntegerSchema,
    expectedDefaultBranch: gitBranchNameSchema.optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const worktreeStateSchema = z.enum([
  "provisioning",
  "ready",
  "dirty",
  "verifying",
  "retained",
  "removing",
  "removed",
  "failed",
]);

export const baseDriftPolicySchema = z.enum(["stop", "replan"]);

export const worktreeAttemptRecordSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    projectId: identifierSchema,
    repositoryId: identifierSchema,
    repositoryRevision: positiveIntegerSchema,
    baseSha: gitObjectIdSchema,
    headSha: gitObjectIdSchema,
    branchName: gitBranchNameSchema,
    relativeStorageRef: z
      .string()
      .regex(/^attempts\/[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u),
    baseDriftPolicy: baseDriftPolicySchema,
    ownerHostId: identifierSchema,
    ownerHostCreationTime: timestampSchema,
    schedulerLeaseName: identifierSchema,
    schedulerEpoch: positiveIntegerSchema,
    state: worktreeStateSchema,
    stateVersion: positiveIntegerSchema,
    dirty: z.boolean(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    terminalAt: timestampSchema.optional(),
    failureCode: identifierSchema.optional(),
  })
  .strict();

export const worktreeCreateParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    projectId: identifierSchema,
    repositoryId: identifierSchema,
    repositoryRevision: positiveIntegerSchema,
    baseSha: gitObjectIdSchema,
    baseDriftPolicy: baseDriftPolicySchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const artifactKindSchema = z.enum([
  "diff",
  "test-report",
  "validation-report",
  "file",
  "commit",
  "forge-receipt",
]);

export const artifactRecordSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    artifactId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    attemptId: identifierSchema,
    kind: artifactKindSchema,
    relativePath: artifactRelativePathSchema,
    contentSha256: sha256Schema,
    byteCount: nonnegativeIntegerSchema.max(2 * 1024 * 1024 * 1024),
    mediaType: z.string().trim().min(3).max(160),
    createdAt: timestampSchema,
  })
  .strict();

export const repositoryRegisterResultSchema = z
  .object({
    repository: repositoryRecordSchema,
    baseSha: gitObjectIdSchema,
    replayed: z.boolean(),
  })
  .strict();

export const worktreeCreateResultSchema = z
  .object({
    attempt: worktreeAttemptRecordSchema,
    replayed: z.boolean(),
    replanRequired: z.boolean(),
    currentBaseSha: gitObjectIdSchema.optional(),
  })
  .strict();

export const worktreeGetParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
  })
  .strict();

export const worktreeGetResultSchema = z
  .object({
    attempt: worktreeAttemptRecordSchema,
  })
  .strict();

const diffRelativePathSchema = artifactRelativePathSchema.refine(
  (value) => !/[\u0000-\u001f\u007f]/u.test(value),
  "The diff path contains control characters.",
);

export const worktreeDiffParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    expectedStateVersion: positiveIntegerSchema,
    baseSha: gitObjectIdSchema,
    headSha: gitObjectIdSchema,
  })
  .strict();

export const worktreeDiffFileSchema = z
  .object({
    relativePath: diffRelativePathSchema,
    additions: nonnegativeIntegerSchema,
    deletions: nonnegativeIntegerSchema,
    binary: z.boolean(),
  })
  .strict();

export const worktreeDiffResultSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
    baseSha: gitObjectIdSchema,
    headSha: gitObjectIdSchema,
    diffSha256: sha256Schema,
    fileCount: nonnegativeIntegerSchema.max(10_000),
    additions: nonnegativeIntegerSchema,
    deletions: nonnegativeIntegerSchema,
    truncated: z.boolean(),
    files: z.array(worktreeDiffFileSchema).max(500),
  })
  .strict();

export const materializedTextFileSchema = z
  .object({
    path: artifactRelativePathSchema,
    contentSha256: sha256Schema,
    byteCount: nonnegativeIntegerSchema.max(1024 * 1024),
  })
  .strict();

export const worktreeMaterializeParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    attemptId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    expectedStateVersion: positiveIntegerSchema,
    editHash: sha256Schema,
    fileCount: positiveIntegerSchema.max(32),
    totalByteCount: nonnegativeIntegerSchema.max(4 * 1024 * 1024),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const worktreeMaterializeResultSchema = z
  .object({
    attempt: worktreeAttemptRecordSchema,
    files: z.array(materializedTextFileSchema).min(1).max(32),
    artifacts: z.array(artifactRecordSchema).min(1).max(32),
    commitSha: gitObjectIdSchema,
    replayed: z.boolean(),
  })
  .strict();

export const artifactCaptureParamsSchema = z
  .object({
    protocolVersion: z.literal(GIT_WORKSPACE_PROTOCOL_VERSION),
    artifactId: identifierSchema,
    projectId: identifierSchema,
    runId: identifierSchema,
    taskId: identifierSchema,
    attemptId: identifierSchema,
    kind: artifactKindSchema,
    relativePath: artifactRelativePathSchema,
    mediaType: z.string().trim().min(3).max(160),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const artifactCaptureResultSchema = z
  .object({
    artifact: artifactRecordSchema,
    replayed: z.boolean(),
  })
  .strict();

export const gitRiskLevelSchema = z.enum(["R0", "R1", "R2", "R3"]);

export type RepositoryRecord = z.infer<typeof repositoryRecordSchema>;
export type RepositoryRegisterParams = z.infer<
  typeof repositoryRegisterParamsSchema
>;
export type WorktreeAttemptRecord = z.infer<
  typeof worktreeAttemptRecordSchema
>;
export type WorktreeCreateParams = z.infer<
  typeof worktreeCreateParamsSchema
>;
export type ArtifactRecord = z.infer<typeof artifactRecordSchema>;
export type RepositoryRegisterResult = z.infer<
  typeof repositoryRegisterResultSchema
>;
export type WorktreeCreateResult = z.infer<
  typeof worktreeCreateResultSchema
>;
export type WorktreeGetParams = z.infer<typeof worktreeGetParamsSchema>;
export type WorktreeGetResult = z.infer<typeof worktreeGetResultSchema>;
export type WorktreeDiffParams = z.infer<typeof worktreeDiffParamsSchema>;
export type WorktreeDiffResult = z.infer<typeof worktreeDiffResultSchema>;
export type WorktreeMaterializeParams = z.infer<
  typeof worktreeMaterializeParamsSchema
>;
export type WorktreeMaterializeResult = z.infer<
  typeof worktreeMaterializeResultSchema
>;
export type ArtifactCaptureParams = z.infer<
  typeof artifactCaptureParamsSchema
>;
export type ArtifactCaptureResult = z.infer<
  typeof artifactCaptureResultSchema
>;

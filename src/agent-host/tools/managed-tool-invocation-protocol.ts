import { z } from "zod";

const id = z.string().trim().min(2).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const hash = z.string().length(64).regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().datetime();

export const managedToolInvocationProvenanceSchema = z.object({
  projectId: id,
  threadId: id,
  runId: id,
  taskId: id,
  attemptId: id,
  attemptGeneration: z.number().int().positive().safe(),
  packageDigestSha256: hash,
  policyHashSha256: hash,
}).strict();

export const managedToolInvocationSchema = z.object({
  schemaVersion: z.literal(1),
  invocationId: id,
  version: z.number().int().positive().safe(),
  toolId: id,
  configurationRevision: z.number().int().positive().safe(),
  runtimeRevision: z.number().int().positive().safe(),
  capabilityRegistryRevision: z.number().int().positive().safe(),
  provenance: managedToolInvocationProvenanceSchema,
  operation: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u),
  inputHashSha256: hash,
  inputByteCount: z.number().int().nonnegative().max(65_536),
  risk: z.enum(["R0", "R1", "R2"]),
  approvalRequired: z.boolean(),
  approvalPayloadHashSha256: hash.optional(),
  approvalId: id.optional(),
  state: z.enum(["awaiting-approval", "ready", "running", "completed", "failed", "cancelled", "interrupted"]),
  resultHashSha256: hash.optional(),
  resultByteCount: z.number().int().nonnegative().max(2 * 1024 * 1024).optional(),
  resultMediaType: z.enum(["application/json", "text/plain"]).optional(),
  resultBlobRef: z.string().regex(/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u).optional(),
  usageSource: z.enum(["provider_reported", "estimated", "unavailable"]).optional(),
  requestCount: z.number().int().nonnegative().safe().optional(),
  toolCallCount: z.number().int().nonnegative().safe().optional(),
  failureCode: z.enum(["adapter_unavailable", "authentication_required", "policy_blocked", "timeout", "cancelled", "invalid_output", "execution_failed", "host_restarted"]).optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
}).strict().superRefine((value, context) => {
  if (value.approvalRequired !== Boolean(value.approvalPayloadHashSha256)) context.addIssue({ code: "custom", message: "Approval requirement and payload hash must match." });
  if (value.state === "awaiting-approval" && !value.approvalRequired) context.addIssue({ code: "custom", message: "Only approval-bound invocations may await approval." });
  if (["completed"].includes(value.state) && (!value.resultHashSha256 || value.resultByteCount === undefined || !value.resultMediaType || !value.usageSource)) context.addIssue({ code: "custom", message: "Completed invocation result metadata is incomplete." });
  if (["failed", "cancelled", "interrupted"].includes(value.state) && !value.failureCode) context.addIssue({ code: "custom", message: "Terminal failure state requires a bounded code." });
});

export const managedToolInvocationPrepareParamsSchema = z.object({
  idempotencyKey: id,
  invocationId: id,
  expectedRuntimeRegistryRevision: z.number().int().positive().safe(),
  toolId: id,
  configurationRevision: z.number().int().positive().safe(),
  runtimeRevision: z.number().int().positive().safe(),
  provenance: managedToolInvocationProvenanceSchema,
  operation: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u),
  inputHashSha256: hash,
  inputByteCount: z.number().int().nonnegative().max(65_536),
  timestamp,
}).strict();
export const managedToolInvocationApproveParamsSchema = z.object({
  idempotencyKey: id,
  invocationId: id,
  expectedVersion: z.number().int().positive().safe(),
  approvalId: id,
  approvalPayloadHashSha256: hash,
  timestamp,
}).strict();
export const managedToolInvocationExecuteParamsSchema = z.object({
  idempotencyKey: id,
  invocationId: id,
  expectedVersion: z.number().int().positive().safe(),
  arguments: z.record(z.string().min(1).max(120), z.unknown()),
  timestamp,
}).strict();
export const managedToolInvocationCancelParamsSchema = z.object({
  idempotencyKey: id,
  invocationId: id,
  expectedVersion: z.number().int().positive().safe(),
  timestamp,
}).strict();
export const managedToolInvocationGetParamsSchema = z.object({ invocationId: id }).strict();
export const managedToolInvocationResultParamsSchema = z.object({ invocationId: id, expectedResultHashSha256: hash }).strict();
export const managedToolInvocationResultSchema = z.object({
  invocationId: id,
  mediaType: z.enum(["application/json", "text/plain"]),
  sha256: hash,
  byteCount: z.number().int().nonnegative().max(2 * 1024 * 1024),
  contentBase64: z.string().max(3 * 1024 * 1024),
}).strict();
export const managedToolInvocationGetResultSchema = z.object({ invocation: managedToolInvocationSchema.optional() }).strict();
export const managedToolInvocationListParamsSchema = z.object({ runId: id.optional() }).strict();
export const managedToolInvocationListResultSchema = z.object({ invocations: z.array(managedToolInvocationSchema) }).strict();
export const managedToolInvocationMutationResultSchema = z.object({ invocation: managedToolInvocationSchema, replayed: z.boolean() }).strict();

export type ManagedToolInvocation = z.infer<typeof managedToolInvocationSchema>;
export type ManagedToolInvocationPrepareParams = z.infer<typeof managedToolInvocationPrepareParamsSchema>;
export type ManagedToolInvocationApproveParams = z.infer<typeof managedToolInvocationApproveParamsSchema>;
export type ManagedToolInvocationExecuteParams = z.infer<typeof managedToolInvocationExecuteParamsSchema>;
export type ManagedToolInvocationCancelParams = z.infer<typeof managedToolInvocationCancelParamsSchema>;

import { z } from "zod";

const id = z.string().trim().min(2).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const hash = z.string().length(64).regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().datetime();
const origin = z.string().url().max(2_048).superRefine((value, context) => {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/") context.addIssue({ code: "custom", message: "Managed Browser origins must be exact HTTPS origins." });
});

export const managedBrowserProvenanceSchema = z.object({
  projectId: id,
  threadId: id,
  runId: id,
  taskId: id,
  attemptId: id,
  packageDigestSha256: hash,
  policyHashSha256: hash,
}).strict();
export const managedBrowserTabSchema = z.object({ tabId: id, origin, pathHashSha256: hash, titleHashSha256: hash.optional(), updatedAt: timestamp }).strict();
export const managedBrowserArtifactSchema = z.object({ artifactId: id, tabId: id, kind: z.enum(["screenshot", "safe-dom"]), blobRef: z.string().regex(/^sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/u), sha256: hash, byteCount: z.number().int().nonnegative().max(4 * 1024 * 1024), mediaType: z.enum(["image/png", "text/plain"]), createdAt: timestamp }).strict();
export const managedBrowserSessionSchema = z.object({
  schemaVersion: z.literal(1), sessionId: id, version: z.number().int().positive().safe(),
  provenance: managedBrowserProvenanceSchema, allowedOrigins: z.array(origin).min(1).max(20),
  state: z.enum(["active", "closed", "failed", "interrupted"]),
  tabs: z.array(managedBrowserTabSchema).max(20), artifacts: z.array(managedBrowserArtifactSchema).max(500),
  failureCode: z.enum(["adapter_unavailable", "origin_blocked", "navigation_failed", "capture_failed", "host_restarted"]).optional(),
  createdAt: timestamp, updatedAt: timestamp,
}).strict();
export const managedBrowserCreateParamsSchema = z.object({ idempotencyKey: id, sessionId: id, provenance: managedBrowserProvenanceSchema, allowedOrigins: z.array(origin).min(1).max(20), timestamp }).strict();
export const managedBrowserNavigateParamsSchema = z.object({ idempotencyKey: id, sessionId: id, expectedVersion: z.number().int().positive().safe(), tabId: id, url: z.string().url().max(4_096), timestamp }).strict();
export const managedBrowserCaptureParamsSchema = z.object({ idempotencyKey: id, sessionId: id, expectedVersion: z.number().int().positive().safe(), tabId: id, kind: z.enum(["screenshot", "safe-dom"]), timestamp }).strict();
export const managedBrowserCloseParamsSchema = z.object({ idempotencyKey: id, sessionId: id, expectedVersion: z.number().int().positive().safe(), timestamp }).strict();
export const managedBrowserGetParamsSchema = z.object({ sessionId: id }).strict();
export const managedBrowserListParamsSchema = z.object({ runId: id.optional() }).strict();
export const managedBrowserGetResultSchema = z.object({ session: managedBrowserSessionSchema.optional() }).strict();
export const managedBrowserListResultSchema = z.object({ sessions: z.array(managedBrowserSessionSchema).max(500) }).strict();
export const managedBrowserMutationResultSchema = z.object({ session: managedBrowserSessionSchema, replayed: z.boolean() }).strict();

export type ManagedBrowserSession = z.infer<typeof managedBrowserSessionSchema>;
export type ManagedBrowserCreateParams = z.infer<typeof managedBrowserCreateParamsSchema>;
export type ManagedBrowserNavigateParams = z.infer<typeof managedBrowserNavigateParamsSchema>;
export type ManagedBrowserCaptureParams = z.infer<typeof managedBrowserCaptureParamsSchema>;
export type ManagedBrowserCloseParams = z.infer<typeof managedBrowserCloseParamsSchema>;

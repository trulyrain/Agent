import { z } from "zod";

const id = z.string().trim().min(2).max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);

export const deploymentHealthHistorySchema = z.object({
  schemaVersion: z.literal(1),
  runId: id,
  executions: z.array(z.object({
    invocationId: id,
    version: z.number().int().positive().safe(),
    state: z.enum([
      "awaiting-approval",
      "ready",
      "running",
      "completed",
      "failed",
      "cancelled",
      "interrupted",
    ]),
    approved: z.boolean(),
    phase: z.enum(["pre-deploy", "post-deploy"]).optional(),
    status: z.enum(["passed", "failed", "invalid"]).optional(),
    commitSha: gitHash.optional(),
    commitment: hash.optional(),
    checks: z.array(z.object({
      id,
      status: z.enum(["passed", "failed"]),
      durationMs: z.number().int().nonnegative(),
    }).strict()).max(100).optional(),
    bundleId: id.optional(),
    bundleManifestHash: hash.optional(),
    usageSource: z.enum([
      "provider_reported",
      "estimated",
      "unavailable",
    ]).optional(),
    failureCode: z.string().max(100).optional(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  }).strict()).max(100),
}).strict();

export type DeploymentHealthHistory = z.infer<
  typeof deploymentHealthHistorySchema
>;

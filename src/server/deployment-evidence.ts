import { payloadHash } from "@/agent-host/canonical";
import type { RunTask } from "@/core/types";
import { z } from "zod";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const gitHash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const evidenceCategorySchema = z.enum([
  "rollback-plan",
  "pre-deploy-health",
  "post-deploy-health",
  "other",
]);

const receiptArtifactSchema = z.object({
  path: z.string().min(1).max(4_096),
  contentSha256: hash,
  byteCount: z.number().int().nonnegative().max(256 * 1024),
  integrity: z.enum(["verified", "mismatch", "unavailable"]),
  category: evidenceCategorySchema,
  validation: z.enum(["passed", "failed", "not-applicable"]),
}).strict();

const unsignedReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  authority: z.literal("ari-managed-workspace-readback-v1"),
  status: z.enum(["verified", "unavailable"]),
  commitSha: gitHash,
  artifacts: z.array(receiptArtifactSchema).max(32),
}).strict();

export const deploymentEvidenceReceiptSchema = unsignedReceiptSchema.extend({
  commitment: z.object({
    algorithm: z.literal("sha256"),
    value: hash,
  }).strict(),
}).strict();

export type DeploymentEvidenceReceipt = z.infer<
  typeof deploymentEvidenceReceiptSchema
>;

type ReadbackEvidence = {
  status: "verified" | "unavailable";
  commitSha: string;
  artifacts: Array<{
    path: string;
    contentSha256: string;
    byteCount: number;
    integrity: "verified" | "mismatch" | "unavailable";
    content?: string;
  }>;
};

/**
 * Converts a transient verified-content readback into a durable, content-free
 * receipt. Content is inspected here and is deliberately never persisted.
 */
export function createDeploymentEvidenceReceipt(
  evidence: ReadbackEvidence,
): DeploymentEvidenceReceipt {
  const readbackVerified = evidence.status === "verified" &&
    evidence.artifacts.every((artifact) => artifact.integrity === "verified");
  const unsigned = unsignedReceiptSchema.parse({
    schemaVersion: 1,
    authority: "ari-managed-workspace-readback-v1",
    status: readbackVerified ? "verified" : "unavailable",
    commitSha: evidence.commitSha,
    artifacts: evidence.artifacts.map((artifact) => {
      const category = deploymentEvidenceCategory(artifact.path);
      return {
        path: artifact.path,
        contentSha256: artifact.contentSha256,
        byteCount: artifact.byteCount,
        integrity: artifact.integrity,
        category,
        validation: category === "other"
          ? "not-applicable"
          : artifact.integrity === "verified" &&
              artifact.content !== undefined &&
              validateStructuredEvidence(category, artifact.content)
            ? "passed"
            : "failed",
      };
    }),
  });
  return deploymentEvidenceReceiptSchema.parse({
    ...unsigned,
    commitment: { algorithm: "sha256", value: payloadHash(unsigned) },
  });
}

export type DeploymentEvidenceSummary = {
  integrityStatus: "verified" | "unavailable";
  commitment?: string;
  checks: Record<
    "rollback-plan" | "pre-deploy-health" | "post-deploy-health",
    { status: "verified" | "missing" | "unverified"; evidenceCount: number }
  >;
};

export function summarizeDeploymentEvidence(
  tasks: readonly RunTask[],
): DeploymentEvidenceSummary {
  const counts = {
    "rollback-plan": { named: 0, verified: 0 },
    "pre-deploy-health": { named: 0, verified: 0 },
    "post-deploy-health": { named: 0, verified: 0 },
  };
  const commitments: string[] = [];
  let worktreeResults = 0;
  let validReceipts = 0;

  for (const task of tasks) {
    const worktree = record(task.metadata?.worktreeResult);
    if (!worktree || !Array.isArray(worktree.artifacts)) continue;
    worktreeResults += 1;
    for (const artifact of worktree.artifacts) {
      if (!record(artifact) || typeof artifact.path !== "string") continue;
      const category = deploymentEvidenceCategory(artifact.path);
      if (category !== "other") counts[category].named += 1;
    }

    const parsed = deploymentEvidenceReceiptSchema.safeParse(
      task.metadata?.deploymentEvidenceReceipt,
    );
    if (!parsed.success || !receiptMatchesWorktree(parsed.data, worktree)) {
      continue;
    }
    validReceipts += 1;
    commitments.push(parsed.data.commitment.value);
    for (const artifact of parsed.data.artifacts) {
      if (
        artifact.category !== "other" &&
        artifact.integrity === "verified" &&
        artifact.validation === "passed"
      ) {
        counts[artifact.category].verified += 1;
      }
    }
  }

  const checks = Object.fromEntries(
    Object.entries(counts).map(([id, count]) => [
      id,
      {
        status: count.verified > 0
          ? "verified"
          : count.named > 0
            ? "unverified"
            : "missing",
        evidenceCount: Math.min(count.verified, 1_000),
      },
    ]),
  ) as DeploymentEvidenceSummary["checks"];
  const integrityStatus = worktreeResults > 0 && validReceipts === worktreeResults
    ? "verified" as const
    : "unavailable" as const;
  return {
    integrityStatus,
    ...(commitments.length
      ? { commitment: payloadHash([...commitments].sort()) }
      : {}),
    checks,
  };
}

export function hasVerifiedDeploymentEvidence(tasks: readonly RunTask[]) {
  const summary = summarizeDeploymentEvidence(tasks);
  return summary.integrityStatus === "verified" &&
    Object.values(summary.checks).every((check) => check.status === "verified");
}

/** R2 review writes happen before deployment, so post-deploy health is a
 * visible follow-up gate rather than an impossible prerequisite. */
export function hasVerifiedR2ForgeEvidence(tasks: readonly RunTask[]) {
  const summary = summarizeDeploymentEvidence(tasks);
  return summary.integrityStatus === "verified" &&
    summary.checks["rollback-plan"].status === "verified" &&
    summary.checks["pre-deploy-health"].status === "verified";
}

function receiptMatchesWorktree(
  receipt: DeploymentEvidenceReceipt,
  worktree: Record<string, unknown>,
) {
  const { commitment: _commitment, ...unsigned } = receipt;
  const artifacts = worktree.artifacts;
  if (
    payloadHash(unsigned) !== receipt.commitment.value ||
    receipt.status !== "verified" ||
    receipt.commitSha !== worktree.commitSha ||
    !Array.isArray(artifacts) ||
    receipt.artifacts.length !== artifacts.length
  ) return false;
  if (receipt.artifacts.some((artifact) =>
    artifact.category !== deploymentEvidenceCategory(artifact.path) ||
    artifact.integrity !== "verified"
  )) return false;
  const receiptTuples = receipt.artifacts.map(artifactTuple).sort();
  const worktreeTuples = artifacts.map((raw: unknown) => {
    const artifact = record(raw);
    return artifact &&
        typeof artifact.path === "string" &&
        typeof artifact.contentSha256 === "string" &&
        typeof artifact.byteCount === "number"
      ? `${artifact.path}\u0000${artifact.contentSha256}\u0000${artifact.byteCount}`
      : "<invalid>";
  }).sort();
  return receiptTuples.every((tuple, index) => tuple === worktreeTuples[index]);
}

function artifactTuple(artifact: DeploymentEvidenceReceipt["artifacts"][number]) {
  return `${artifact.path}\u0000${artifact.contentSha256}\u0000${artifact.byteCount}`;
}

export function deploymentEvidenceCategory(path: string) {
  const normalized = path.toLocaleLowerCase("en-US").replace(/\\/gu, "/");
  if (/(?:^|\/)(?:rollback|backout|recovery-plan)(?:[-_.\/]|$)/u.test(normalized)) {
    return "rollback-plan" as const;
  }
  if (/(?:pre[-_.]?deploy.*health|health.*pre[-_.]?deploy)/u.test(normalized)) {
    return "pre-deploy-health" as const;
  }
  if (/(?:post[-_.]?deploy.*health|health.*post[-_.]?deploy)/u.test(normalized)) {
    return "post-deploy-health" as const;
  }
  return "other" as const;
}

function validateStructuredEvidence(
  category: Exclude<z.infer<typeof evidenceCategorySchema>, "other">,
  content: string,
) {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return false;
  }
  if (category === "rollback-plan") {
    return rollbackPlanSchema.safeParse(value).success;
  }
  const parsed = healthEvidenceSchema.safeParse(value);
  return parsed.success && parsed.data.kind === category &&
    parsed.data.status === "passed" &&
    parsed.data.checks.length > 0 &&
    parsed.data.checks.every((check) => check.status === "passed");
}

const rollbackPlanSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("rollback-plan"),
  owner: z.string().trim().min(1).max(200),
  triggers: z.array(z.string().trim().min(1).max(1_000)).min(1).max(20),
  steps: z.array(z.string().trim().min(1).max(2_000)).min(1).max(50),
  verification: z.array(z.string().trim().min(1).max(1_000)).min(1).max(20),
}).strict();

const healthEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(["pre-deploy-health", "post-deploy-health"]),
  status: z.enum(["passed", "failed"]),
  checkedAt: z.string().datetime({ offset: true }),
  checks: z.array(z.object({
    id: z.string().trim().min(1).max(200),
    status: z.enum(["passed", "failed"]),
  }).strict()).min(1).max(100),
}).strict();

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

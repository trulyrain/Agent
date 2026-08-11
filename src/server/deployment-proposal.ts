import { z } from "zod";

import type { RunTask, WorkRun } from "@/core/types";
import { summarizeDeploymentEvidence } from "./deployment-evidence";
import type { DeploymentReadinessSnapshot } from "./deployment-readiness";

const deploymentProposalBlockerSchema = z.enum([
  "deployer_task_unavailable",
  "deployer_task_not_completed",
  "current_run_not_completed",
  "current_run_not_verified",
  "current_run_artifact_unavailable",
  "project_not_active",
  "workspace_not_ready",
  "forge_connection_not_ready",
  "completed_work_unavailable",
  "deployment_evidence_incomplete",
]);

export const deploymentProposalSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal("deployment-readiness"),
  state: z.enum(["ready-for-review", "blocked"]),
  generatedAt: z.string().datetime({ offset: true }),
  mutation: z.object({
    status: z.literal("not-authorized"),
    executable: z.literal(false),
  }).strict(),
  readiness: z.object({
    status: z.enum(["ready-for-review", "blocked"]),
    blockers: z.array(deploymentProposalBlockerSchema).max(12),
  }).strict(),
  evidence: z.object({
    deployerTaskStatus: z.enum([
      "pending",
      "queued",
      "running",
      "completed",
      "failed",
      "cancelled",
      "skipped",
      "interrupted",
      "unavailable",
    ]),
    verificationStatus: z.enum([
      "passed",
      "failed",
      "unavailable",
      "invalid",
      "pending",
    ]),
    currentRunArtifacts: z.number().int().nonnegative(),
    verifiedCompletedRuns: z.number().int().nonnegative(),
    projectWorktreeResultTasks: z.number().int().nonnegative(),
    artifactIntegrityStatus: z.enum(["verified", "unavailable"]),
    artifactEvidenceCommitment: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  }).strict(),
  requiredChecks: z.tuple([
    z.object({ id: z.literal("rollback-plan"), status: z.enum(["verified", "unverified", "missing"]), evidenceCount: z.number().int().nonnegative().max(1_000) }).strict(),
    z.object({ id: z.literal("pre-deploy-health"), status: z.enum(["verified", "unverified", "missing"]), evidenceCount: z.number().int().nonnegative().max(1_000) }).strict(),
    z.object({ id: z.literal("post-deploy-health"), status: z.enum(["verified", "unverified", "missing"]), evidenceCount: z.number().int().nonnegative().max(1_000) }).strict(),
    z.object({ id: z.literal("exact-payload-approval"), status: z.literal("user-action-required"), evidenceCount: z.literal(0) }).strict(),
  ]),
  allowedNextActions: z.tuple([
    z.literal("review"),
    z.literal("prepare-r2-forge"),
  ]),
  blockedActions: z.tuple([
    z.literal("deploy"),
    z.literal("merge"),
    z.literal("delete"),
  ]),
  source: z.object({
    role: z.literal("deployer"),
    agent: z.string().max(300).optional(),
    provider: z.string().max(300).optional(),
    model: z.string().max(300).optional(),
  }).strict(),
}).strict();

export type DeploymentProposal = z.infer<typeof deploymentProposalSchema>;

/**
 * Forge mutations may only be prepared from a terminal Work result whose
 * server-owned completion assessment passed verification. A model-authored
 * success sentence or the top-level run status alone is not authorization.
 */
export function hasVerifiedCompletionAssessment(
  run: Pick<WorkRun, "status" | "metadata">,
) {
  if (run.status !== "completed") return false;
  const assessment = run.metadata?.completionAssessment;
  return isRecord(assessment) &&
    assessment.outcome === "completed" &&
    isRecord(assessment.verification) &&
    assessment.verification.status === "passed";
}

/**
 * Builds a review-only public proposal from server-owned evidence. Model text,
 * repository identifiers, paths, credentials and executable payloads are never
 * projected into this object.
 */
export function createDeploymentProposal(
  readiness: DeploymentReadinessSnapshot,
  run: WorkRun,
  tasks: readonly RunTask[],
): DeploymentProposal | undefined {
  const deployerTasks = tasks.filter((task) => task.role === "deployer");
  const plannedDeployer = run.plan?.tasks.some((task) => task.role === "deployer");
  if (!deployerTasks.length && !plannedDeployer) return undefined;

  const deployer = deployerTasks.at(-1);
  const currentRunArtifacts = tasks.reduce(
    (count, task) => count + worktreeArtifactCount(task),
    0,
  );
  const verificationStatus = completionVerificationStatus(run);
  const deploymentEvidence = summarizeDeploymentEvidence(tasks);
  const blockers: DeploymentProposal["readiness"]["blockers"] = [
    ...readiness.blockers,
  ];
  if (!deployer) blockers.push("deployer_task_unavailable");
  else if (deployer.status !== "completed") {
    blockers.push("deployer_task_not_completed");
  }
  if (run.status !== "completed") blockers.push("current_run_not_completed");
  if (verificationStatus !== "passed") blockers.push("current_run_not_verified");
  if (currentRunArtifacts === 0) {
    blockers.push("current_run_artifact_unavailable");
  }
  if (
    deploymentEvidence.integrityStatus !== "verified" ||
    deploymentEvidence.checks["rollback-plan"].status !== "verified" ||
    deploymentEvidence.checks["pre-deploy-health"].status !== "verified"
  ) {
    blockers.push("deployment_evidence_incomplete");
  }
  const boundedBlockers = [...new Set(blockers)].slice(0, 12);
  return deploymentProposalSchema.parse({
    schemaVersion: 1,
    kind: "deployment-readiness",
    state: boundedBlockers.length ? "blocked" : "ready-for-review",
    generatedAt: run.updatedAt,
    mutation: { status: "not-authorized", executable: false },
    readiness: {
      status: boundedBlockers.length ? "blocked" : "ready-for-review",
      blockers: boundedBlockers,
    },
    evidence: {
      deployerTaskStatus: deployer?.status ?? "unavailable",
      verificationStatus,
      currentRunArtifacts,
      verifiedCompletedRuns: readiness.runEvidence.verifiedCompletedRuns,
      projectWorktreeResultTasks: readiness.runEvidence.worktreeResultTasks,
      artifactIntegrityStatus: deploymentEvidence.integrityStatus,
      ...(deploymentEvidence.commitment
        ? { artifactEvidenceCommitment: deploymentEvidence.commitment }
        : {}),
    },
    requiredChecks: [
      { id: "rollback-plan", ...deploymentEvidence.checks["rollback-plan"] },
      { id: "pre-deploy-health", ...deploymentEvidence.checks["pre-deploy-health"] },
      { id: "post-deploy-health", ...deploymentEvidence.checks["post-deploy-health"] },
      { id: "exact-payload-approval", status: "user-action-required", evidenceCount: 0 },
    ],
    allowedNextActions: ["review", "prepare-r2-forge"],
    blockedActions: ["deploy", "merge", "delete"],
    source: {
      role: "deployer",
      ...(deployer?.agent ? { agent: bounded(deployer.agent) } : {}),
      ...(deployer?.provider ? { provider: bounded(deployer.provider) } : {}),
      ...(deployer?.model ? { model: bounded(deployer.model) } : {}),
    },
  });
}

function completionVerificationStatus(
  run: WorkRun,
): DeploymentProposal["evidence"]["verificationStatus"] {
  const assessment = run.metadata?.completionAssessment;
  if (!isRecord(assessment) || !isRecord(assessment.verification)) {
    return "pending";
  }
  const status = assessment.verification.status;
  return status === "passed" || status === "failed" ||
      status === "unavailable" || status === "invalid"
    ? status
    : "pending";
}

function worktreeArtifactCount(task: RunTask) {
  const value = task.metadata?.worktreeResult;
  return isRecord(value) && Array.isArray(value.artifacts)
    ? value.artifacts.length
    : 0;
}

function bounded(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 300);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

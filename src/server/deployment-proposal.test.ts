import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { RunTask, WorkRun } from "@/core/types";
import {
  createDeploymentProposal,
  deploymentProposalSchema,
} from "./deployment-proposal";
import type { DeploymentReadinessSnapshot } from "./deployment-readiness";
import { createDeploymentEvidenceReceipt } from "./deployment-evidence";

const now = "2026-08-11T04:00:00.000Z";

describe("Deployment Proposal", () => {
  it("creates a content-free review proposal only from verified current-run evidence", () => {
    const proposal = createDeploymentProposal(
      readiness(),
      run({ verified: true }),
      [deployerTask("completed"), artifactTask()],
    );

    expect(proposal).toMatchObject({
      schemaVersion: 1,
      kind: "deployment-readiness",
      state: "ready-for-review",
      mutation: { status: "not-authorized", executable: false },
      readiness: { status: "ready-for-review", blockers: [] },
      evidence: {
        deployerTaskStatus: "completed",
        verificationStatus: "passed",
        currentRunArtifacts: 4,
        verifiedCompletedRuns: 2,
        projectWorktreeResultTasks: 3,
        artifactIntegrityStatus: "verified",
      },
      blockedActions: ["deploy", "merge", "delete"],
      requiredChecks: [
        { id: "rollback-plan", status: "verified", evidenceCount: 1 },
        { id: "pre-deploy-health", status: "verified", evidenceCount: 1 },
        { id: "post-deploy-health", status: "verified", evidenceCount: 1 },
        { id: "exact-payload-approval", status: "user-action-required", evidenceCount: 0 },
      ],
      source: {
        role: "deployer",
        agent: "Deployment Agent",
        provider: "provider-safe",
        model: "model-safe",
      },
    });
    const serialized = JSON.stringify(proposal);
    for (const forbidden of [
      "private deployment narrative",
      "C:\\\\private\\\\workspace",
      "owner/private-repository",
      "credential:private",
      "private objective",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("fails closed with deterministic blockers for incomplete or unverified Work", () => {
    const snapshot = readiness({
      blockers: ["forge_connection_not_ready"],
    });
    const proposal = createDeploymentProposal(
      snapshot,
      run({ verified: false, status: "running" }),
      [deployerTask("running")],
    );

    expect(proposal).toMatchObject({
      state: "blocked",
      mutation: { status: "not-authorized", executable: false },
      readiness: {
        blockers: [
          "forge_connection_not_ready",
          "deployer_task_not_completed",
          "current_run_not_completed",
          "current_run_not_verified",
          "current_run_artifact_unavailable",
          "deployment_evidence_incomplete",
        ],
      },
    });
  });

  it("does not project a proposal when the Work has no Deployer assignment", () => {
    expect(createDeploymentProposal(
      readiness(),
      { ...run({ verified: true }), plan: undefined },
      [artifactTask()],
    )).toBeUndefined();
  });

  it("keeps post-deploy health visible as a follow-up without blocking R2 review", () => {
    const proposal = createDeploymentProposal(
      readiness(),
      run({ verified: true }),
      [deployerTask("completed"), artifactTask(false)],
    );
    expect(proposal).toMatchObject({
      state: "ready-for-review",
      readiness: { blockers: [] },
      requiredChecks: [
        { id: "rollback-plan", status: "verified", evidenceCount: 1 },
        { id: "pre-deploy-health", status: "verified", evidenceCount: 1 },
        { id: "post-deploy-health", status: "missing", evidenceCount: 0 },
        { id: "exact-payload-approval", status: "user-action-required", evidenceCount: 0 },
      ],
    });
  });

  it("rejects unknown fields and executable mutation claims", () => {
    const valid = createDeploymentProposal(
      readiness(),
      run({ verified: true }),
      [deployerTask("completed"), artifactTask()],
    )!;
    expect(deploymentProposalSchema.safeParse({
      ...valid,
      mutation: { status: "authorized", executable: true },
      repository: "owner/private-repository",
    }).success).toBe(false);
  });
});

function readiness(
  patch: Partial<DeploymentReadinessSnapshot> = {},
): DeploymentReadinessSnapshot {
  return {
    schemaVersion: 1,
    scope: "project",
    capturedAt: now,
    status: "ready-for-review",
    project: { status: "active", sensitivity: "internal" },
    workspace: { bindings: 1, ready: 1, writable: 1, gitWorktrees: 1 },
    forge: { connections: 1, ready: 1, credentialReady: 1, kinds: ["github"] },
    runEvidence: {
      completedRuns: 2,
      verifiedCompletedRuns: 2,
      failedRuns: 0,
      activeRuns: 0,
      completedTasks: 4,
      failedTasks: 0,
      worktreeResultTasks: 3,
    },
    executionPolicy: {
      externalMutation: "disabled",
      allowedProposalKinds: ["release-readiness", "forge-push", "draft-change-request"],
      blockedActionKinds: ["deploy", "merge", "delete"],
      requiredEvidence: [
        "completed-and-verified-work",
        "rollback-plan",
        "health-check-plan",
        "exact-payload-approval",
      ],
    },
    blockers: [],
    ...patch,
  };
}

function run({
  verified,
  status = "completed",
}: {
  verified: boolean;
  status?: WorkRun["status"];
}): WorkRun {
  return {
    id: "run-private",
    projectId: "project-private",
    threadId: "thread-private",
    mode: "work",
    sensitivity: "internal",
    objective: "private objective",
    status,
    plan: {
      summary: "private plan",
      tasks: [{
        id: "deployment",
        title: "Deployment",
        description: "private deployment narrative",
        role: "deployer",
        dependsOn: [],
      }],
    },
    approvalRequired: false,
    executionSnapshot: {
      schemaVersion: 1,
      resolutionStatus: "legacy-unresolved",
      policyVersion: "test",
      policyHash: "a".repeat(64),
      toolGrant: [],
      capturedAt: now,
    },
    metadata: verified
      ? {
          completionAssessment: {
            outcome: "completed",
            verification: { status: "passed", notes: [] },
          },
        }
      : {},
    createdAt: now,
    updatedAt: now,
  } as WorkRun;
}

function deployerTask(status: RunTask["status"]): RunTask {
  return {
    id: "task-deployer-private",
    runId: "run-private",
    title: "Deployment readiness",
    description: "private deployment narrative",
    role: "deployer",
    agent: "Deployment Agent",
    provider: "provider-safe",
    model: "model-safe",
    dependsOn: [],
    status,
    attempt: 1,
    result: "private deployment narrative C:\\private\\workspace owner/private-repository credential:private",
    createdAt: now,
    updatedAt: now,
  };
}

function artifactTask(includePostHealth = true): RunTask {
  const allContents = [
    "private result",
    JSON.stringify({ schemaVersion: 1, kind: "rollback-plan", owner: "release-owner", triggers: ["health failure"], steps: ["restore prior release"], verification: ["run smoke tests"] }),
    JSON.stringify({ schemaVersion: 1, kind: "pre-deploy-health", status: "passed", checkedAt: now, checks: [{ id: "smoke", status: "passed" }] }),
    JSON.stringify({ schemaVersion: 1, kind: "post-deploy-health", status: "passed", checkedAt: now, checks: [{ id: "smoke", status: "passed" }] }),
  ];
  const allPaths = ["private/result.md", "ops/rollback-plan.json", "ops/pre-deploy-health.json", "ops/post_deploy_health.json"];
  const contents = includePostHealth ? allContents : allContents.slice(0, 3);
  const paths = includePostHealth ? allPaths : allPaths.slice(0, 3);
  const artifacts = paths.map((path, index) => ({
    path,
    contentSha256: createHash("sha256").update(contents[index]!).digest("hex"),
    byteCount: Buffer.byteLength(contents[index]!),
  }));
  const deploymentEvidenceReceipt = createDeploymentEvidenceReceipt({
    status: "verified",
    commitSha: "c".repeat(40),
    artifacts: artifacts.map((artifact, index) => ({
      ...artifact,
      integrity: "verified",
      content: contents[index],
    })),
  });
  return {
    id: "task-code-private",
    runId: "run-private",
    title: "Implementation",
    description: "private implementation",
    role: "coder",
    dependsOn: [],
    status: "completed",
    attempt: 1,
    metadata: {
      worktreeResult: {
        attemptId: "attempt-private",
        commitSha: "c".repeat(40),
        canonicalPath: "C:\\private\\workspace",
        repository: "owner/private-repository",
        artifacts,
      },
      deploymentEvidenceReceipt,
    },
    createdAt: now,
    updatedAt: now,
  };
}

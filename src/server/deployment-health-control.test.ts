import { describe, expect, it } from "vitest";

import { payloadHash } from "@/agent-host/canonical";
import type { RunTask, WorkRun } from "@/core/types";

import { createDeploymentHealthDispatch } from "./deployment-health-control";

describe("deployment health R2 control", () => {
  it("derives content-free invocation provenance from verified server evidence", () => {
    const value = createDeploymentHealthDispatch({
      run: run(),
      tasks: [task()],
      phase: "pre-deploy",
      expectedCommitSha: "a".repeat(40),
    });
    expect(value.invocationId).toMatch(/^deployment-health:[a-f0-9]{48}$/u);
    expect(value.arguments).toEqual({
      schemaVersion: 1,
      profileId: "ari-loopback-production-v1",
      phase: "pre-deploy",
      expectedCommitSha: "a".repeat(40),
    });
    expect(value.provenance).toMatchObject({
      projectId: "project:one",
      threadId: "thread:one",
      runId: "run:one",
      taskId: "task:deployer",
      attemptGeneration: 1,
    });
  });

  it("fails closed without a completed deployer and verified rollback evidence", () => {
    expect(() => createDeploymentHealthDispatch({
      run: run(),
      tasks: [{ ...task(), status: "running" }],
      phase: "pre-deploy",
      expectedCommitSha: "a".repeat(40),
    })).toThrow(/Deployment Agent/u);
    expect(() => createDeploymentHealthDispatch({
      run: run(),
      tasks: [{ ...task(), metadata: {} }],
      phase: "pre-deploy",
      expectedCommitSha: "a".repeat(40),
    })).toThrow(/rollback plan/u);
  });
});

function run(): WorkRun {
  return {
    id: "run:one",
    projectId: "project:one",
    threadId: "thread:one",
    mode: "work",
    sensitivity: "internal",
    objective: "deploy",
    status: "completed",
    executionSnapshot: {} as WorkRun["executionSnapshot"],
    approvalRequired: false,
    metadata: {
      completionAssessment: {
        outcome: "completed",
        verification: { status: "passed", notes: [] },
      },
    },
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

function task(): RunTask {
  const artifact = {
    path: "deploy/rollback-plan.json",
    contentSha256: "b".repeat(64),
    byteCount: 10,
  };
  const unsigned = {
    schemaVersion: 1,
    authority: "ari-managed-workspace-readback-v1",
    status: "verified",
    commitSha: "c".repeat(40),
    artifacts: [{
      ...artifact,
      integrity: "verified",
      category: "rollback-plan",
      validation: "passed",
    }],
  };
  return {
    id: "task:deployer",
    runId: "run:one",
    title: "Deploy",
    description: "Prepare deployment",
    role: "deployer",
    dependsOn: [],
    status: "completed",
    attempt: 1,
    metadata: {
      worktreeResult: {
        attemptId: "attempt:one",
        branchName: "ari/test",
        baseSha: "d".repeat(40),
        commitSha: unsigned.commitSha,
        artifacts: [artifact],
      },
      deploymentEvidenceReceipt: {
        ...unsigned,
        commitment: { algorithm: "sha256", value: payloadHash(unsigned) },
      },
    },
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  };
}

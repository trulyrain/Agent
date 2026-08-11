import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import type { RunTask } from "@/core/types";
import {
  createDeploymentEvidenceReceipt,
  hasVerifiedDeploymentEvidence,
  hasVerifiedR2ForgeEvidence,
  summarizeDeploymentEvidence,
} from "./deployment-evidence";

const rollback = JSON.stringify({
  schemaVersion: 1,
  kind: "rollback-plan",
  owner: "release-owner",
  triggers: ["health check failure"],
  steps: ["restore the prior immutable release"],
  verification: ["run the baseline smoke suite"],
});
const pre = health("pre-deploy-health");
const post = health("post-deploy-health");

describe("deployment evidence receipt", () => {
  it("seals verified readback metadata without persisting content", () => {
    const task = evidenceTask([rollback, pre, post]);
    const summary = summarizeDeploymentEvidence([task]);
    expect(summary).toMatchObject({
      integrityStatus: "verified",
      checks: {
        "rollback-plan": { status: "verified", evidenceCount: 1 },
        "pre-deploy-health": { status: "verified", evidenceCount: 1 },
        "post-deploy-health": { status: "verified", evidenceCount: 1 },
      },
    });
    expect(summary.commitment).toMatch(/^[a-f0-9]{64}$/u);
    expect(hasVerifiedDeploymentEvidence([task])).toBe(true);
    expect(JSON.stringify(task.metadata?.deploymentEvidenceReceipt))
      .not.toContain("restore the prior immutable release");
  });

  it("fails closed for named markdown, a failed check, or receipt drift", () => {
    const invalid = evidenceTask([
      "# rollback plan",
      health("pre-deploy-health", "failed"),
      post,
    ]);
    expect(summarizeDeploymentEvidence([invalid]).checks).toMatchObject({
      "rollback-plan": { status: "unverified" },
      "pre-deploy-health": { status: "unverified" },
      "post-deploy-health": { status: "verified" },
    });
    expect(hasVerifiedDeploymentEvidence([invalid])).toBe(false);
    expect(hasVerifiedR2ForgeEvidence([invalid])).toBe(false);

    const drifted = structuredClone(evidenceTask([rollback, pre, post]));
    const receipt = drifted.metadata?.deploymentEvidenceReceipt as Record<string, unknown>;
    (receipt.commitment as Record<string, unknown>).value = "0".repeat(64);
    expect(summarizeDeploymentEvidence([drifted]).integrityStatus).toBe("unavailable");
    expect(hasVerifiedDeploymentEvidence([drifted])).toBe(false);
  });

  it("rejects incomplete readback and exact-artifact multiset drift", () => {
    const task = evidenceTask([rollback, pre, post]);
    const worktree = task.metadata?.worktreeResult as Record<string, unknown>;
    const artifacts = worktree.artifacts as Array<Record<string, unknown>>;
    artifacts[2] = { ...artifacts[0] };
    expect(summarizeDeploymentEvidence([task]).integrityStatus).toBe("unavailable");

    const content = rollback;
    const unavailable = createDeploymentEvidenceReceipt({
      status: "verified",
      commitSha: "c".repeat(40),
      artifacts: [{
        path: "ops/rollback-plan.json",
        contentSha256: createHash("sha256").update(content).digest("hex"),
        byteCount: Buffer.byteLength(content),
        integrity: "mismatch",
        content,
      }],
    });
    expect(unavailable.status).toBe("unavailable");
  });

  it("allows R2 review evidence before post-deploy health exists", () => {
    const task = evidenceTask([rollback, pre]);
    expect(hasVerifiedR2ForgeEvidence([task])).toBe(true);
    expect(hasVerifiedDeploymentEvidence([task])).toBe(false);
    expect(summarizeDeploymentEvidence([task]).checks["post-deploy-health"])
      .toEqual({ status: "missing", evidenceCount: 0 });
  });
});

function health(
  kind: "pre-deploy-health" | "post-deploy-health",
  status: "passed" | "failed" = "passed",
) {
  return JSON.stringify({
    schemaVersion: 1,
    kind,
    status,
    checkedAt: "2026-08-11T05:00:00.000Z",
    checks: [{ id: "loopback-health", status }],
  });
}

function evidenceTask(contents: string[]): RunTask {
  const paths = [
    "ops/rollback-plan.json",
    "ops/pre-deploy-health.json",
    "ops/post-deploy-health.json",
  ].slice(0, contents.length);
  const artifacts = contents.map((content, index) => ({
    artifactId: `artifact-${index}`,
    path: paths[index]!,
    contentSha256: createHash("sha256").update(content).digest("hex"),
    byteCount: Buffer.byteLength(content),
    mediaType: "application/json",
  }));
  const readback = {
    status: "verified" as const,
    attemptId: "attempt-safe",
    commitSha: "c".repeat(40),
    artifacts: artifacts.map((artifact, index) => ({
      ...artifact,
      integrity: "verified" as const,
      content: contents[index],
    })),
  };
  return {
    id: "task-safe",
    runId: "run-safe",
    title: "Deployment evidence",
    description: "Generate structured deployment evidence",
    role: "coder",
    dependsOn: [],
    status: "completed",
    attempt: 1,
    metadata: {
      worktreeResult: {
        attemptId: readback.attemptId,
        branchName: "ari/evidence",
        baseSha: "b".repeat(40),
        commitSha: readback.commitSha,
        artifacts,
      },
      deploymentEvidenceReceipt: createDeploymentEvidenceReceipt(readback),
    },
    createdAt: "2026-08-11T05:00:00.000Z",
    updatedAt: "2026-08-11T05:00:00.000Z",
  };
}

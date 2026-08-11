import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

import { payloadHash } from "@/agent-host/canonical";
import type { ManagedToolInvocationPrepareParams } from "@/agent-host/protocol";
import type { RunTask, WorkRun } from "@/core/types";

import { hasVerifiedCompletionAssessment } from "./deployment-proposal";
import { summarizeDeploymentEvidence } from "./deployment-evidence";
import { StoreConflictError } from "./store";

export const DEPLOYMENT_HEALTH_TOOL_ID = "mcp:deployment-health";
export const DEPLOYMENT_HEALTH_OPERATION = "deployment.health.run";
export const DEPLOYMENT_HEALTH_PROFILE = "ari-loopback-production-v1";
const COMMIT = /^[a-f0-9]{40}$/u;
const execFileAsync = promisify(execFile);

export type DeploymentHealthPhase = "pre-deploy" | "post-deploy";

export async function readDeploymentCommitSha(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const configuredRoot = environment.ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT?.trim();
  if (!configuredRoot) {
    throw new StoreConflictError(
      "배포 health workspace가 서버에 구성되지 않았습니다.",
    );
  }
  const root = await realpath(configuredRoot);
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
    maxBuffer: 4_096,
    env: {
      NODE_ENV: environment.NODE_ENV,
      SystemRoot: environment.SystemRoot,
      ComSpec: environment.ComSpec,
      PATH: environment.PATH,
    },
  });
  const commitSha = stdout.trim().toLowerCase();
  if (!COMMIT.test(commitSha)) {
    throw new StoreConflictError(
      "배포 workspace의 Git commit을 확인할 수 없습니다.",
    );
  }
  return commitSha;
}

export function createDeploymentHealthDispatch(input: {
  run: WorkRun;
  tasks: readonly RunTask[];
  phase: DeploymentHealthPhase;
  expectedCommitSha: string;
}): {
  invocationId: string;
  arguments: Readonly<Record<string, unknown>>;
  provenance: ManagedToolInvocationPrepareParams["provenance"];
} {
  if (!hasVerifiedCompletionAssessment(input.run)) {
    throw new StoreConflictError(
      "서버 품질 검증을 통과한 완료 Run만 배포 health 검사를 준비할 수 있습니다.",
    );
  }
  const deployer = [...input.tasks]
    .reverse()
    .find((task) => task.role === "deployer" && task.status === "completed");
  if (!deployer) {
    throw new StoreConflictError(
      "완료된 Deployment Agent 작업이 필요합니다.",
    );
  }
  const evidence = summarizeDeploymentEvidence(input.tasks);
  if (
    evidence.integrityStatus !== "verified" ||
    evidence.checks["rollback-plan"].status !== "verified" ||
    !evidence.commitment
  ) {
    throw new StoreConflictError(
      "무결성이 검증된 rollback plan 증거가 필요합니다.",
    );
  }
  const commitSha = input.expectedCommitSha.toLowerCase();
  if (!COMMIT.test(commitSha)) {
    throw new TypeError("The deployment commit is invalid.");
  }
  const argumentsValue = {
    schemaVersion: 1,
    profileId: DEPLOYMENT_HEALTH_PROFILE,
    phase: input.phase,
    expectedCommitSha: commitSha,
  } as const;
  const identity = payloadHash({
    domain: "ari-deployment-health-invocation-v1",
    runId: input.run.id,
    taskId: deployer.id,
    phase: input.phase,
    expectedCommitSha: commitSha,
    evidenceCommitment: evidence.commitment,
  });
  return {
    invocationId: `deployment-health:${identity.slice(0, 48)}`,
    arguments: argumentsValue,
    provenance: {
      projectId: input.run.projectId,
      threadId: input.run.threadId,
      runId: input.run.id,
      taskId: deployer.id,
      attemptId: `health-attempt:${identity.slice(0, 48)}`,
      attemptGeneration: 1,
      packageDigestSha256: payloadHash({
        domain: "ari-deployment-health-controller-v1",
        toolId: DEPLOYMENT_HEALTH_TOOL_ID,
        operation: DEPLOYMENT_HEALTH_OPERATION,
      }),
      policyHashSha256: payloadHash({
        domain: "ari-deployment-health-policy-v1",
        phase: input.phase,
        runId: input.run.id,
        taskId: deployer.id,
        expectedCommitSha: commitSha,
        evidenceCommitment: evidence.commitment,
      }),
    },
  };
}

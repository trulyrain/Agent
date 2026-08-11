import type { AriStoreData, JsonValue } from "@/core/types";

export interface DeploymentReadinessSnapshot {
  schemaVersion: 1;
  scope: "project";
  capturedAt: string;
  status: "ready-for-review" | "blocked";
  project: {
    status: "active" | "archived";
    sensitivity: "public" | "internal" | "confidential";
  };
  workspace: {
    bindings: number;
    ready: number;
    writable: number;
    gitWorktrees: number;
  };
  forge: {
    connections: number;
    ready: number;
    credentialReady: number;
    kinds: Array<"github" | "gitlab">;
  };
  runEvidence: {
    completedRuns: number;
    verifiedCompletedRuns: number;
    failedRuns: number;
    activeRuns: number;
    completedTasks: number;
    failedTasks: number;
    worktreeResultTasks: number;
  };
  executionPolicy: {
    externalMutation: "disabled";
    allowedProposalKinds: [
      "release-readiness",
      "forge-push",
      "draft-change-request",
    ];
    blockedActionKinds: ["deploy", "merge", "delete"];
    requiredEvidence: [
      "completed-and-verified-work",
      "rollback-plan",
      "health-check-plan",
      "exact-payload-approval",
    ];
  };
  blockers: Array<
    | "project_not_active"
    | "workspace_not_ready"
    | "forge_connection_not_ready"
    | "completed_work_unavailable"
  >;
}

/**
 * Creates a path-, prompt-, credential- and identifier-free deployment
 * readiness projection. This is evidence for a planning Agent, never an
 * authorization or an executable deployment payload.
 */
export function createDeploymentReadinessSnapshot(
  data: Pick<
    AriStoreData,
    "projects" | "runs" | "runTasks" | "workspaceBindings" | "forgeConnections"
  >,
  projectId: string,
  capturedAt: string,
): DeploymentReadinessSnapshot | undefined {
  const project = data.projects.find((entry) => entry.id === projectId);
  if (!project) return undefined;
  const workspaces = data.workspaceBindings.filter(
    (entry) => entry.projectId === projectId && entry.enabled && !entry.userDisabled,
  );
  const runs = data.runs.filter((entry) => entry.projectId === projectId);
  const runIds = new Set(runs.map((entry) => entry.id));
  const tasks = data.runTasks.filter((entry) => runIds.has(entry.runId));
  const forgeConnections = data.forgeConnections.filter(
    (entry) => entry.enabled && !entry.userDisabled,
  );
  const blockers: DeploymentReadinessSnapshot["blockers"] = [];
  if (project.status !== "active") blockers.push("project_not_active");
  if (!workspaces.some((entry) => entry.status === "ready")) {
    blockers.push("workspace_not_ready");
  }
  if (!forgeConnections.some((entry) =>
    entry.health === "ready" && entry.secretConfigured)) {
    blockers.push("forge_connection_not_ready");
  }
  if (!runs.some((entry) =>
    entry.status === "completed" && hasPassedCompletionAssessment(entry.metadata))) {
    blockers.push("completed_work_unavailable");
  }
  return {
    schemaVersion: 1,
    scope: "project",
    capturedAt,
    status: blockers.length ? "blocked" : "ready-for-review",
    project: {
      status: project.status,
      sensitivity: project.sensitivity,
    },
    workspace: {
      bindings: workspaces.length,
      ready: workspaces.filter((entry) => entry.status === "ready").length,
      writable: workspaces.filter((entry) => entry.access === "write").length,
      gitWorktrees: workspaces.filter((entry) => entry.kind === "git-worktree").length,
    },
    forge: {
      connections: forgeConnections.length,
      ready: forgeConnections.filter((entry) => entry.health === "ready").length,
      credentialReady: forgeConnections.filter((entry) =>
        entry.health === "ready" && entry.secretConfigured).length,
      kinds: [...new Set(forgeConnections.map((entry) => entry.kind))].sort(),
    },
    runEvidence: {
      completedRuns: runs.filter((entry) => entry.status === "completed").length,
      verifiedCompletedRuns: runs.filter((entry) =>
        entry.status === "completed" && hasPassedCompletionAssessment(entry.metadata)).length,
      failedRuns: runs.filter((entry) => entry.status === "failed").length,
      activeRuns: runs.filter((entry) => ![
        "completed", "failed", "cancelled", "interrupted",
      ].includes(entry.status)).length,
      completedTasks: tasks.filter((entry) => entry.status === "completed").length,
      failedTasks: tasks.filter((entry) => entry.status === "failed").length,
      worktreeResultTasks: tasks.filter((entry) =>
        hasWorktreeResult(entry.metadata)).length,
    },
    executionPolicy: {
      externalMutation: "disabled",
      allowedProposalKinds: [
        "release-readiness",
        "forge-push",
        "draft-change-request",
      ],
      blockedActionKinds: ["deploy", "merge", "delete"],
      requiredEvidence: [
        "completed-and-verified-work",
        "rollback-plan",
        "health-check-plan",
        "exact-payload-approval",
      ],
    },
    blockers,
  };
}

function hasWorktreeResult(metadata: Record<string, JsonValue> | undefined) {
  return Boolean(
    metadata &&
      typeof metadata.worktreeResult === "object" &&
      metadata.worktreeResult !== null &&
      !Array.isArray(metadata.worktreeResult),
  );
}

function hasPassedCompletionAssessment(
  metadata: Record<string, JsonValue> | undefined,
) {
  const assessment = metadata?.completionAssessment;
  if (!isRecord(assessment) || assessment.outcome !== "completed") return false;
  const verification = assessment.verification;
  return isRecord(verification) && verification.status === "passed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

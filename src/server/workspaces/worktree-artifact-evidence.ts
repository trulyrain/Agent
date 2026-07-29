import { createHash } from "node:crypto";

import type { ModelResponse } from "@/core/types";
import type { WorktreeArtifactEvidence } from "../orchestrator";
import {
  validateRelativePath,
  type WorkspaceBackend,
} from "./backend";

const MAX_EVIDENCE_ARTIFACTS = 32;
const MAX_EVIDENCE_BYTES = 256 * 1024;
const ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;

type WorktreeResult = NonNullable<ModelResponse["worktreeResult"]>;

export async function loadVerifiedWorktreeArtifactEvidence(input: {
  backend: WorkspaceBackend;
  projectId: string;
  worktreeResult: WorktreeResult;
}): Promise<WorktreeArtifactEvidence> {
  const unavailable = () => unavailableEvidence(input.worktreeResult);
  if (
    !ATTEMPT_ID.test(input.worktreeResult.attemptId) ||
    input.worktreeResult.artifacts.length > MAX_EVIDENCE_ARTIFACTS
  ) {
    return unavailable();
  }

  const workspaces = await input.backend.list(input.projectId);
  const workspace = workspaces.find(
    (candidate) =>
      candidate.projectId === input.projectId &&
      candidate.kind === "managed" &&
      candidate.managedBy === "system" &&
      candidate.access === "write" &&
      candidate.status === "ready" &&
      candidate.enabled,
  );
  if (!workspace) return unavailable();

  let totalBytes = 0;
  const artifacts: WorktreeArtifactEvidence["artifacts"] = [];
  for (const artifact of input.worktreeResult.artifacts) {
    const fallback = {
      path: artifact.path,
      contentSha256: artifact.contentSha256,
      byteCount: artifact.byteCount,
      integrity: "unavailable" as const,
    };
    try {
      const artifactPath = validateRelativePath(artifact.path);
      if (!artifactPath) {
        artifacts.push(fallback);
        continue;
      }
      const relativePath = validateRelativePath(
        `worktrees/attempts/${input.worktreeResult.attemptId}/${artifactPath}`,
      );
      const loaded = await input.backend.textContent(workspace.id, relativePath);
      const bytes = Buffer.byteLength(loaded.content, "utf8");
      totalBytes += bytes;
      if (totalBytes > MAX_EVIDENCE_BYTES) {
        artifacts.push(fallback);
        continue;
      }
      const contentSha256 = createHash("sha256")
        .update(loaded.content, "utf8")
        .digest("hex");
      const verified =
        bytes === artifact.byteCount &&
        contentSha256 === artifact.contentSha256;
      artifacts.push({
        path: artifact.path,
        contentSha256: artifact.contentSha256,
        byteCount: artifact.byteCount,
        integrity: verified ? "verified" : "mismatch",
        ...(verified ? { content: loaded.content } : {}),
      });
    } catch {
      artifacts.push(fallback);
    }
  }

  return {
    status:
      artifacts.length === input.worktreeResult.artifacts.length &&
      artifacts.every((artifact) => artifact.integrity === "verified")
        ? "verified"
        : "unavailable",
    attemptId: input.worktreeResult.attemptId,
    commitSha: input.worktreeResult.commitSha,
    artifacts,
  };
}

function unavailableEvidence(
  worktreeResult: WorktreeResult,
): WorktreeArtifactEvidence {
  return {
    status: "unavailable",
    attemptId: worktreeResult.attemptId,
    commitSha: worktreeResult.commitSha,
    artifacts: worktreeResult.artifacts.map((artifact) => ({
      path: artifact.path,
      contentSha256: artifact.contentSha256,
      byteCount: artifact.byteCount,
      integrity: "unavailable",
    })),
  };
}

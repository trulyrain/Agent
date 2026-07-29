import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import type { ModelResponse } from "@/core/types";
import type { WorkspaceBackend } from "./backend";
import { loadVerifiedWorktreeArtifactEvidence } from "./worktree-artifact-evidence";

const CONTENT = "# Verified result\n";
const SHA256 = createHash("sha256").update(CONTENT, "utf8").digest("hex");

function worktreeResult(
  overrides: Partial<NonNullable<ModelResponse["worktreeResult"]>> = {},
): NonNullable<ModelResponse["worktreeResult"]> {
  return {
    attemptId: "attempt-safe",
    branchName: "ari/project/run/task/attempt-safe",
    baseSha: "b".repeat(40),
    commitSha: "c".repeat(40),
    artifacts: [{
      artifactId: "artifact-safe",
      path: "docs/result.md",
      contentSha256: SHA256,
      byteCount: Buffer.byteLength(CONTENT, "utf8"),
      mediaType: "text/markdown; charset=utf-8",
    }],
    ...overrides,
  };
}

function backend(content = CONTENT): WorkspaceBackend {
  return {
    list: vi.fn(async () => [{
      id: "workspace:managed:test",
      projectId: "project-safe",
      displayName: "Managed workspace",
      kind: "managed",
      access: "write",
      status: "ready",
      enabled: true,
      managedBy: "system",
      revision: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }]),
    textContent: vi.fn(async () => ({
      metadata: {
        workspaceId: "workspace:managed:test",
        name: "result.md",
        path: "worktrees/attempts/attempt-safe/docs/result.md",
        type: "file",
        size: Buffer.byteLength(content, "utf8"),
        modifiedAt: "2026-01-01T00:00:00.000Z",
        mime: "text/markdown; charset=utf-8",
        previewKind: "markdown",
        readOnly: true,
      },
      content,
    })),
  } as unknown as WorkspaceBackend;
}

describe("loadVerifiedWorktreeArtifactEvidence", () => {
  it("loads exact managed-workspace content through the relative-path backend", async () => {
    const workspaceBackend = backend();
    const result = await loadVerifiedWorktreeArtifactEvidence({
      backend: workspaceBackend,
      projectId: "project-safe",
      worktreeResult: worktreeResult(),
    });

    expect(workspaceBackend.textContent).toHaveBeenCalledWith(
      "workspace:managed:test",
      "worktrees/attempts/attempt-safe/docs/result.md",
    );
    expect(result).toMatchObject({
      status: "verified",
      attemptId: "attempt-safe",
      commitSha: "c".repeat(40),
      artifacts: [{
        path: "docs/result.md",
        integrity: "verified",
        content: CONTENT,
      }],
    });
    expect(JSON.stringify(result)).not.toMatch(/[A-Z]:\\/i);
  });

  it("omits content and fails closed when the readback hash does not match", async () => {
    const result = await loadVerifiedWorktreeArtifactEvidence({
      backend: backend("# Tampered\n"),
      projectId: "project-safe",
      worktreeResult: worktreeResult(),
    });

    expect(result.status).toBe("unavailable");
    expect(result.artifacts[0]).toMatchObject({ integrity: "mismatch" });
    expect(result.artifacts[0]).not.toHaveProperty("content");
  });

  it("does not read an unsafe artifact path", async () => {
    const workspaceBackend = backend();
    const result = await loadVerifiedWorktreeArtifactEvidence({
      backend: workspaceBackend,
      projectId: "project-safe",
      worktreeResult: worktreeResult({
        artifacts: [{
          ...worktreeResult().artifacts[0]!,
          path: "../secret.txt",
        }],
      }),
    });

    expect(result.status).toBe("unavailable");
    expect(workspaceBackend.textContent).not.toHaveBeenCalled();
    expect(result.artifacts[0]).not.toHaveProperty("content");
  });
});

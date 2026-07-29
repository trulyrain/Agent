import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  GitPushStageRegistry,
  type GitPushStageParams,
} from "./git-push-stage";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("GitPushStageRegistry", () => {
  it("returns only a path hash and consumes one exact private path", async () => {
    const repositoryPath = await temporaryRepository();
    const registry = new GitPushStageRegistry(() => 1_000, 5_000);
    const input = params(repositoryPath);
    const staged = await registry.stage(input);
    expect(staged).toMatchObject({
      schemaVersion: 1,
      actionId: input.actionId,
      replayed: false,
      expiresAtMs: 6_000,
    });
    expect(staged).not.toHaveProperty("repositoryPath");
    expect(JSON.stringify(staged)).not.toContain(repositoryPath);

    const replay = await registry.stage(input);
    expect(replay.replayed).toBe(true);
    expect(
      registry.take({
        actionId: input.actionId,
        projectId: input.projectId,
        runId: input.runId,
        connectionId: input.connectionId,
        connectionRevision: input.connectionRevision,
        forgeKind: input.forgeKind,
        action: input.action,
      }).canonicalRepository,
    ).toBe(repositoryPath);
    expect(() =>
      registry.take({
        actionId: input.actionId,
        projectId: input.projectId,
        runId: input.runId,
        connectionId: input.connectionId,
        connectionRevision: input.connectionRevision,
        forgeKind: input.forgeKind,
        action: input.action,
      }),
    ).toThrowError(expect.objectContaining({
      code: "forge_git_push_stage_unavailable",
    }));
  });

  it("rejects identity changes and clears expired or shutdown stages", async () => {
    let now = 1_000;
    const repositoryPath = await temporaryRepository();
    const registry = new GitPushStageRegistry(() => now, 100);
    const input = params(repositoryPath);
    await registry.stage(input);
    await expect(
      registry.stage({
        ...input,
        runId: "run-other",
      }),
    ).rejects.toMatchObject({
      code: "forge_git_push_stage_mismatch",
    });

    now = 1_101;
    expect(() =>
      registry.take({
        actionId: input.actionId,
        projectId: input.projectId,
        runId: input.runId,
        connectionId: input.connectionId,
        connectionRevision: input.connectionRevision,
        forgeKind: input.forgeKind,
        action: input.action,
      }),
    ).toThrowError(expect.objectContaining({
      code: "forge_git_push_stage_unavailable",
    }));

    now = 2_000;
    await registry.stage(input);
    registry.clear();
    expect(() =>
      registry.take({
        actionId: input.actionId,
        projectId: input.projectId,
        runId: input.runId,
        connectionId: input.connectionId,
        connectionRevision: input.connectionRevision,
        forgeKind: input.forgeKind,
        action: input.action,
      }),
    ).toThrowError(expect.objectContaining({
      code: "forge_git_push_stage_unavailable",
    }));
  });
});

async function temporaryRepository(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-push-stage-"));
  roots.push(root);
  return root;
}

function params(repositoryPath: string): GitPushStageParams {
  return {
    protocolVersion: 1,
    actionId: "action-one",
    projectId: "project-one",
    runId: "run-one",
    connectionId: "forge-one",
    connectionRevision: 1,
    forgeKind: "github",
    action: {
      kind: "push",
      repositoryExternalId: "trulyrain/Agent",
      branch: "ari/run-one",
      sourceSha: "a".repeat(40),
      protectedBranch: false,
    },
    repositoryPath,
  };
}

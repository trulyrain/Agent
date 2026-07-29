import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ForgeConnection } from "../../core/registry";
import { CredentialIsolatedGitPush } from "./credential-isolated-git-push";
import {
  GitPushStageRegistry,
  type ForgePushAction,
} from "./git-push-stage";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("CredentialIsolatedGitPush", () => {
  it("consumes an exact private stage and sends credential only to the push executor", async () => {
    const repositoryPath = await temporaryRepository();
    const action = pushAction();
    const staging = new GitPushStageRegistry();
    await staging.stage({
      protocolVersion: 1,
      actionId: "action-one",
      projectId: "project-one",
      runId: "run-one",
      connectionId: "forge-one",
      connectionRevision: 2,
      forgeKind: "github",
      action,
      repositoryPath,
    });
    const run = vi.fn(async () => ({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    }));
    const push = vi.fn(async () => undefined);
    const transport = new CredentialIsolatedGitPush({
      executor: { run, push },
      staging,
      resolveCredential: async () => "test-only-token",
    });

    await expect(
      transport.push({
        identity: {
          actionId: "action-one",
          projectId: "project-one",
          runId: "run-one",
          connectionId: "forge-one",
          connectionRevision: 2,
          forgeKind: "github",
          action,
        },
        connection: connection(),
      }),
    ).resolves.toEqual({
      externalObjectId: action.branch,
      alreadyApplied: false,
    });
    expect(run).toHaveBeenCalledWith({
      cwd: repositoryPath,
      args: ["cat-file", "-e", `${action.sourceSha}^{commit}`],
    });
    expect(push).toHaveBeenCalledWith({
      cwd: repositoryPath,
      remoteUrl: "https://github.com/trulyrain/Agent.git",
      branch: action.branch,
      sourceSha: action.sourceSha,
      expectedRemoteSha: action.expectedRemoteSha,
      username: "x-access-token",
      credential: "test-only-token",
    });
    expect(JSON.stringify(run.mock.calls)).not.toContain("test-only-token");
  });

  it("rejects connection identity changes before resolving a credential", async () => {
    const resolveCredential = vi.fn(async () => "test-only-token");
    const transport = new CredentialIsolatedGitPush({
      executor: {
        run: vi.fn(),
        push: vi.fn(),
      },
      staging: new GitPushStageRegistry(),
      resolveCredential,
    });
    await expect(
      transport.push({
        identity: {
          actionId: "action-one",
          projectId: "project-one",
          runId: "run-one",
          connectionId: "forge-one",
          connectionRevision: 1,
          forgeKind: "github",
          action: pushAction(),
        },
        connection: connection(),
      }),
    ).rejects.toMatchObject({
      code: "forge_git_push_connection_mismatch",
    });
    expect(resolveCredential).not.toHaveBeenCalled();
  });
});

async function temporaryRepository(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-git-push-"));
  roots.push(root);
  return root;
}

function pushAction(): ForgePushAction {
  return {
    kind: "push",
    repositoryExternalId: "trulyrain/Agent",
    branch: "ari/run-one",
    expectedRemoteSha: "a".repeat(40),
    sourceSha: "b".repeat(40),
    protectedBranch: false,
  };
}

function connection(): ForgeConnection {
  return {
    schemaVersion: 1,
    id: "forge-one",
    revision: 2,
    displayName: "GitHub",
    enabled: true,
    managedBy: "user",
    kind: "github",
    baseUrl: "https://github.com",
    secretConfigured: true,
    health: "ready",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
  };
}

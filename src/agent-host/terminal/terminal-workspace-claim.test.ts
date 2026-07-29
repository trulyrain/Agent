import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TerminalWorkspaceClaimRegistry,
  TerminalWorkspaceClaimingSupervisor,
  type TerminalWorkspaceClaimRegistryOptions,
} from "./terminal-workspace-claim";
import type { SafeTerminalLaunchSpec } from "./terminal-supervisor";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  while (temporaryDirectories.length) {
    const directory = temporaryDirectories.pop();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

describe("TerminalWorkspaceClaimRegistry", () => {
  it("issues a safe receipt and transfers the canonical path exactly once", async () => {
    const fixture = await createFixture();
    const receipt = await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });

    expect(receipt).toMatchObject({
      schemaVersion: 1,
      terminalSessionId: fixture.launch.terminalSessionId,
      generation: 1,
      workspaceBindingId: fixture.launch.workspaceBindingId,
      workspaceBindingRevision: 7,
    });
    expect(JSON.stringify(receipt)).not.toContain(fixture.workspace);

    const claim = await fixture.registry.consume(fixture.launch);
    expect(JSON.stringify(claim)).toBe("{}");
    expect(inspect(claim)).not.toContain(fixture.workspace);
    const proof = claim.takeCanonicalWorkspace();
    expect(proof).toMatchObject({
      canonicalWorkspace: fixture.workspace,
      canonicalWorkspaceHash: receipt.canonicalWorkspaceHash,
      workspaceBindingRevision: 7,
    });
    expect(JSON.stringify(proof)).toBe("{}");
    expect(() => claim.takeCanonicalWorkspace()).toThrow(
      "already been consumed",
    );
  });

  it("rejects workspace revision drift and leaves the exact claim usable", async () => {
    const fixture = await createFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });

    await expect(
      fixture.registry.consume({
        ...fixture.launch,
        workspaceBindingRevision: 8,
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_mismatch",
      status: 409,
    });
    await expect(
      fixture.registry.consume(fixture.launch),
    ).resolves.toBeDefined();
  });

  it("replays only an exact unconsumed workspace claim", async () => {
    const fixture = await createFixture();
    const first = await fixture.registry.issueWithResult({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });
    const replay = await fixture.registry.issueWithResult({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });
    expect(first.replayed).toBe(false);
    expect(replay).toEqual({
      receipt: first.receipt,
      replayed: true,
    });
    await expect(
      fixture.registry.issueWithResult({
        launch: {
          ...fixture.launch,
          workspaceBindingRevision: 8,
        },
        workspacePath: fixture.workspace,
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_mismatch",
      status: 409,
    });
  });

  it("binds shell profile, relative cwd, dimensions and project identity", async () => {
    for (const change of [
      { shellProfileId: "powershell-other" },
      { relativeCwd: "src" },
      { dimensions: { columns: 121, rows: 36 } },
      { projectId: "project-other" },
    ] satisfies Partial<SafeTerminalLaunchSpec>[]) {
      const fixture = await createFixture();
      await fixture.registry.issue({
        launch: fixture.launch,
        workspacePath: fixture.workspace,
      });
      await expect(
        fixture.registry.consume({ ...fixture.launch, ...change }),
      ).rejects.toMatchObject({
        code: "terminal_workspace_claim_mismatch",
      });
    }
  });

  it("burns a claim when the workspace canonical path changes", async () => {
    let replacement: string | undefined;
    const fixture = await createFixture({
      realpath: async (candidate) =>
        candidate === fixtureWorkspacePlaceholder
          ? (replacement ?? candidate)
          : candidate,
    });
    await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });

    replacement = path.join(fixture.root, "projects", "project-one-moved");
    await mkdir(replacement, { recursive: true });
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "terminal_workspace_project_mismatch",
    });
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_consumed",
    });
  });

  it("rejects paths outside the managed root and non-project managed paths", async () => {
    const fixture = await createFixture();
    const outside = await mkdtemp(
      path.join(os.tmpdir(), "ari-terminal-claim-outside-"),
    );
    temporaryDirectories.push(outside);
    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        workspacePath: outside,
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_outside_root",
    });
    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        workspacePath: fixture.root,
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_project_mismatch",
    });
  });

  it("expires, bounds and discards claims without exposing paths", async () => {
    let now = 1_000;
    const fixture = await createFixture({
      clock: () => now,
      ttlMs: 10,
      maxEntries: 1,
    });
    await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });
    expect(fixture.registry.toJSON()).toEqual({
      kind: "terminal-workspace-claim-registry",
      size: 1,
    });
    await expect(
      fixture.registry.issue({
        launch: { ...fixture.launch, terminalSessionId: "terminal-two" },
        workspacePath: fixture.workspace,
      }),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_capacity",
    });
    now = 1_010;
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "terminal_workspace_claim_expired",
    });

    now = 2_000;
    await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });
    expect(fixture.registry.discard(fixture.launch)).toBe(true);
    expect(fixture.registry.discard(fixture.launch)).toBe(false);
  });

  it("gates a process-capable supervisor behind the exact one-shot claim", async () => {
    const fixture = await createFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      workspacePath: fixture.workspace,
    });
    const completion = Promise.resolve({
      kind: "exited" as const,
      exitCode: 0,
      treeEmpty: true as const,
    });
    const start = vi.fn(async (_launch, claim) => {
      const proof = claim.takeCanonicalWorkspace();
      expect(proof.canonicalWorkspace).toBe(fixture.workspace);
      expect(proof.workspaceBindingRevision).toBe(7);
      return {
        controllerId: "controller_capability_12345678901234567890",
        processId: 42,
        processCreationTime: "134100000000000000",
        completion,
        input: vi.fn(),
        resize: vi.fn(),
        signal: vi.fn(),
        terminate: vi.fn(),
      };
    });
    const supervisor = new TerminalWorkspaceClaimingSupervisor(
      fixture.registry,
      { available: () => true, start },
    );
    const sink = {
      write: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };

    await expect(
      supervisor.start(fixture.launch, sink),
    ).resolves.toMatchObject({ processId: 42 });
    expect(start).toHaveBeenCalledOnce();
    await expect(supervisor.start(fixture.launch, sink)).rejects.toMatchObject(
      { code: "terminal_workspace_claim_consumed" },
    );
  });
});

const fixtureWorkspacePlaceholder = "__fixture_workspace__";

async function createFixture(
  overrides: Partial<TerminalWorkspaceClaimRegistryOptions> = {},
) {
  const root = await mkdtemp(
    path.join(os.tmpdir(), "ari-terminal-workspace-claim-"),
  );
  temporaryDirectories.push(root);
  const workspace = path.join(root, "projects", "project-one");
  await mkdir(workspace, { recursive: true });
  const customRealpath = overrides.realpath;
  const registry = new TerminalWorkspaceClaimRegistry({
    canonicalWorkspaceRoot: root,
    realpath: async (candidate) => {
      if (customRealpath) {
        const mapped = await customRealpath(
          candidate === workspace ? fixtureWorkspacePlaceholder : candidate,
        );
        return mapped === fixtureWorkspacePlaceholder ? workspace : mapped;
      }
      return candidate;
    },
    ...overrides,
    ...(customRealpath
      ? {
          realpath: async (candidate: string) => {
            const mapped = await customRealpath(
              candidate === workspace
                ? fixtureWorkspacePlaceholder
                : candidate,
            );
            return mapped === fixtureWorkspacePlaceholder
              ? workspace
              : mapped;
          },
        }
      : {}),
  });
  return {
    root,
    workspace,
    registry,
    launch: launch(),
  };
}

function launch(): SafeTerminalLaunchSpec {
  return {
    terminalSessionId: "terminal-one",
    generation: 1,
    projectId: "project-one",
    workspaceBindingId: "workspace-one",
    workspaceBindingRevision: 7,
    shellProfileId: "powershell-default",
    relativeCwd: ".",
    dimensions: { columns: 120, rows: 36 },
  };
}

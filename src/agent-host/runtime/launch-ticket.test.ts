import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import {
  RuntimeLaunchTicketRegistry,
  type RuntimeLaunchTicketRegistryOptions,
} from "./launch-ticket";
import type {
  RuntimeCanonicalWorkspaceProof,
  SafeRuntimeLaunchSpec,
} from "./supervisor";

describe("RuntimeLaunchTicketRegistry", () => {
  it("hands an exact launch its canonical workspace once without serializing paths or prompt metadata", async () => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    expect(fixture.registry.size).toBe(1);
    expect(JSON.stringify(fixture.registry)).not.toContain(fixture.workspace);
    expect(JSON.stringify(fixture.registry)).not.toContain(fixture.projectId);
    expect(JSON.stringify(fixture.registry)).not.toContain(
      fixture.launch.promptHash,
    );

    const claim = await fixture.registry.consume(fixture.launch);
    expect(JSON.stringify(claim)).toBe("{}");
    expect(JSON.stringify(claim)).not.toContain(fixture.workspace);
    const proof = claim.takeCanonicalWorkspace();
    expect(proofProjection(proof)).toEqual({
      sessionId: fixture.launch.sessionId,
      generation: fixture.launch.generation,
      canonicalWorkspace: fixture.workspace,
      canonicalWorkspaceHash: sha256(fixture.workspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        fixture.workspace,
        "utf8",
      ),
    });
    expect(JSON.stringify(proof)).toBe("{}");
    expect({ ...proof }).toEqual({});
    expect(inspect(proof)).not.toContain(fixture.workspace);
    expect(() => claim.takeCanonicalWorkspace()).toThrow(
      expect.objectContaining({
        code: "runtime_launch_ticket_consumed",
        status: 409,
      }),
    );
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
  });

  it("returns a safe expiry receipt and discards only an exact issued launch", async () => {
    const fixture = ticketFixture({
      clock: () => 10_000,
      ttlMs: 1_000,
    });
    const receipt = await fixture.registry.issueWithReceipt({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    expect(receipt).toEqual({
      schemaVersion: 2,
      sessionId: fixture.launch.sessionId,
      generation: fixture.launch.generation,
      canonicalWorkspaceHash: sha256(fixture.workspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        fixture.workspace,
        "utf8",
      ),
      expiresAtMs: 11_000,
    });
    expect(JSON.stringify(receipt)).not.toContain(fixture.workspace);
    expect(Object.hasOwn(receipt, "projectId")).toBe(false);
    expect(() =>
      fixture.registry.discard({
        ...fixture.launch,
        modelProfileRevision:
          fixture.launch.modelProfileRevision + 1,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_launch_ticket_mismatch",
        status: 409,
      }),
    );
    expect(fixture.registry.size).toBe(1);
    expect(fixture.registry.discard(fixture.launch)).toBe(true);
    expect(fixture.registry.discard(fixture.launch)).toBe(false);
    expect(fixture.registry.size).toBe(0);
  });

  it("binds multibyte canonical paths by UTF-8 bytes rather than code units", async () => {
    const root = path.join(
      path.parse(process.cwd()).root,
      "에이리-작업공간",
    );
    const projectId = "project-a";
    const workspace = path.join(root, "projects", projectId);
    const registry = new RuntimeLaunchTicketRegistry({
      canonicalWorkspaceRoot: root,
      realpath: async (candidate) => candidate,
    });
    const launch = launchSpec();

    const receipt = await registry.issueWithReceipt({
      launch,
      projectId,
      workspacePath: workspace,
    });
    const proof = (
      await registry.consume(launch)
    ).takeCanonicalWorkspace();

    expect(receipt.canonicalWorkspaceHash).toBe(sha256(workspace));
    expect(receipt.canonicalWorkspaceByteCount).toBe(
      Buffer.byteLength(workspace, "utf8"),
    );
    expect(receipt.canonicalWorkspaceByteCount).toBeGreaterThan(
      workspace.length,
    );
    expect(proof.canonicalWorkspaceHash).toBe(
      receipt.canonicalWorkspaceHash,
    );
    expect(proof.canonicalWorkspaceByteCount).toBe(
      receipt.canonicalWorkspaceByteCount,
    );
  });

  it.each([
    ["generation", () => ({ generation: 2 })],
    ["runtimeKind", () => ({ runtimeKind: "not-codex" as "codex-cli" })],
    ["runtimeProfileId", () => ({ runtimeProfileId: "runtime-profile-2" })],
    ["runtimeProfileRevision", () => ({ runtimeProfileRevision: 3 })],
    ["modelProfileId", () => ({ modelProfileId: "model-profile-2" })],
    ["modelProfileRevision", () => ({ modelProfileRevision: 5 })],
    ["workspaceBindingId", () => ({ workspaceBindingId: "workspace-2" })],
    ["permissionPolicyId", () => ({ permissionPolicyId: "policy-2" })],
    [
      "permissionPolicyHash",
      () => ({ permissionPolicyHash: sha256("different-policy") }),
    ],
    ["effectiveSandbox", () => ({ effectiveSandbox: "other" as "read-only" })],
    ["requestedModel", () => ({ requestedModel: "gpt-5.6-luna" })],
    ["resolvedModel", () => ({ resolvedModel: "gpt-5.6-sol" })],
    ["requestedReasoning", () => ({ requestedReasoning: "low" as const })],
    ["resolvedReasoning", () => ({ resolvedReasoning: "medium" as const })],
    ["promptHash", () => ({ promptHash: sha256("different-prompt") })],
    ["promptByteCount", () => ({ promptByteCount: 999 })],
  ])("rejects a %s mismatch without consuming the valid ticket", async (_, change) => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    await expect(
      fixture.registry.consume({ ...fixture.launch, ...change() }),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_mismatch",
      status: 409,
    });

    const validClaim = await fixture.registry.consume(fixture.launch);
    expect(
      proofProjection(validClaim.takeCanonicalWorkspace()),
    ).toEqual({
      sessionId: fixture.launch.sessionId,
      generation: fixture.launch.generation,
      canonicalWorkspace: fixture.workspace,
      canonicalWorkspaceHash: sha256(fixture.workspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        fixture.workspace,
        "utf8",
      ),
    });
  });

  it("uses session identity for lookup and does not disclose another ticket", async () => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    await expect(
      fixture.registry.consume({
        ...fixture.launch,
        sessionId: "runtime-session-other",
      }),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_missing",
      status: 404,
    });
    await expect(fixture.registry.consume(fixture.launch)).resolves.toBeDefined();
  });

  it("expires tickets using the injected clock and releases capacity", async () => {
    let now = 10_000;
    const fixture = ticketFixture({
      clock: () => now,
      ttlMs: 1_000,
      maxEntries: 1,
    });
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    now = 11_000;
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_expired",
      status: 410,
    });
    expect(fixture.registry.size).toBe(0);

    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects canonical workspaces outside the configured root after realpath resolution", async () => {
    const fixture = ticketFixture();
    const apparentWorkspace = fixture.workspace;
    const outsideWorkspace = path.join(
      path.dirname(fixture.root),
      "outside-workspace",
    );
    fixture.resolutions.set(apparentWorkspace, outsideWorkspace);

    const result = fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: apparentWorkspace,
    });
    await expect(result).rejects.toMatchObject({
      code: "runtime_workspace_outside_root",
      status: 403,
    });
    await expect(result).rejects.not.toThrow(fixture.root);
    await expect(result).rejects.not.toThrow(outsideWorkspace);
    expect(fixture.registry.size).toBe(0);
  });

  it("rejects an apparent project root whose realpath resolves to a sibling project", async () => {
    const fixture = ticketFixture();
    const siblingWorkspace = path.join(
      fixture.root,
      "projects",
      "project-b",
    );
    fixture.resolutions.set(fixture.workspace, siblingWorkspace);

    const result = fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });
    await expect(result).rejects.toMatchObject({
      code: "runtime_workspace_project_mismatch",
      status: 403,
    });
    await expect(result).rejects.not.toThrow(fixture.workspace);
    await expect(result).rejects.not.toThrow(siblingWorkspace);
    expect(fixture.registry.size).toBe(0);
  });

  it("rejects managed-root paths that are not the exact project root without echoing them", async () => {
    const fixture = ticketFixture();
    const candidates = [
      path.join(fixture.root, "projects", "project-b"),
      path.join(fixture.root, "cache"),
      path.join(fixture.workspace, "files"),
    ];

    for (const workspacePath of candidates) {
      const result = fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath,
      });
      await expect(result).rejects.toMatchObject({
        code: "runtime_workspace_project_mismatch",
        status: 403,
      });
      await expect(result).rejects.not.toThrow(workspacePath);
      expect(fixture.registry.size).toBe(0);
    }
  });

  it("accepts only the exact Host-journal-authorized Git worktree and reauthorizes it on consumption", async () => {
    const authorized: string[] = [];
    const fixture = ticketFixture({
      authorizeGitWorktree: (binding) => {
        authorized.push(JSON.stringify(binding));
        return (
          binding.projectId === "project-a" &&
          binding.runId === "run-work-1" &&
          binding.taskId === "task-coder-1" &&
          binding.attemptId === "attempt-safe-1"
        );
      },
    });
    const gitWorktree = {
      runId: "run-work-1",
      taskId: "task-coder-1",
      attemptId: "attempt-safe-1",
    };
    const workspacePath = path.join(
      fixture.workspace,
      "worktrees",
      "attempts",
      gitWorktree.attemptId,
    );

    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath,
      gitWorktree,
    });
    const proof = (
      await fixture.registry.consume(fixture.launch)
    ).takeCanonicalWorkspace();

    expect(proof.canonicalWorkspace).toBe(workspacePath);
    expect(authorized).toHaveLength(2);
    expect(authorized.every((value) => !value.includes(workspacePath))).toBe(
      true,
    );
  });

  it.each([
    ["no journal authorization", undefined],
    ["mismatched attempt", "attempt-other"],
    ["unsafe attempt id", "attempt:windows-invalid"],
  ])("rejects a Git worktree with %s", async (_, attemptOverride) => {
    const fixture = ticketFixture({
      authorizeGitWorktree: () => true,
    });
    const gitWorktree = {
      runId: "run-work-1",
      taskId: "task-coder-1",
      attemptId: attemptOverride ?? "attempt-safe-1",
    };
    const workspacePath = path.join(
      fixture.workspace,
      "worktrees",
      "attempts",
      attemptOverride === "attempt-other"
        ? "attempt-safe-1"
        : gitWorktree.attemptId,
    );
    const registry =
      attemptOverride === undefined
        ? ticketFixture().registry
        : fixture.registry;

    await expect(
      registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath,
        gitWorktree,
      }),
    ).rejects.toMatchObject({
      code: "runtime_workspace_project_mismatch",
      status: 403,
    });
  });

  it("burns a Git worktree ticket when its Host journal authorization is revoked before consumption", async () => {
    let authorized = true;
    const fixture = ticketFixture({
      authorizeGitWorktree: () => authorized,
    });
    const gitWorktree = {
      runId: "run-work-1",
      taskId: "task-coder-1",
      attemptId: "attempt-safe-1",
    };
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: path.join(
        fixture.workspace,
        "worktrees",
        "attempts",
        gitWorktree.attemptId,
      ),
      gitWorktree,
    });
    authorized = false;

    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_workspace_project_mismatch",
      status: 403,
    });
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
  });

  it("burns a ticket when the canonical workspace changes before consumption", async () => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });
    fixture.resolutions.set(
      fixture.workspace,
      path.join(fixture.root, "replacement"),
    );

    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_workspace_changed",
      status: 409,
    });
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
  });

  it("burns a ticket when the canonical root no longer yields the exact managed project layout", async () => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });
    fixture.resolutions.set(
      fixture.root,
      path.join(fixture.root, "projects"),
    );

    const result = fixture.registry.consume(fixture.launch);
    await expect(result).rejects.toMatchObject({
      code: "runtime_workspace_project_mismatch",
      status: 403,
    });
    await expect(result).rejects.not.toThrow(fixture.root);
    await expect(result).rejects.not.toThrow(fixture.workspace);
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
  });

  it("rejects duplicate sessions before and after consumption until expiry", async () => {
    const fixture = ticketFixture();
    const issue = () =>
      fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      });
    await issue();

    await expect(issue()).rejects.toMatchObject({
      code: "runtime_launch_ticket_duplicate",
      status: 409,
    });
    await fixture.registry.consume(fixture.launch);
    await expect(issue()).rejects.toMatchObject({
      code: "runtime_launch_ticket_duplicate",
      status: 409,
    });
  });

  it("enforces bounded capacity even when consumed tombstones remain", async () => {
    const fixture = ticketFixture({ maxEntries: 1 });
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });
    await fixture.registry.consume(fixture.launch);

    await expect(
      fixture.registry.issue({
        launch: {
          ...fixture.launch,
          sessionId: "runtime-session-2",
        },
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      }),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_capacity",
      status: 503,
    });
  });

  it("permits only one concurrent consumer", async () => {
    let releaseResolution: (() => void) | undefined;
    let resolutionCount = 0;
    const gate = new Promise<void>((resolve) => {
      releaseResolution = resolve;
    });
    const fixture = ticketFixture({
      realpath: async (candidate) => {
        resolutionCount += 1;
        if (resolutionCount > 2) await gate;
        return candidate;
      },
    });
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });

    const first = fixture.registry.consume(fixture.launch);
    await Promise.resolve();
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_consumed",
      status: 409,
    });
    releaseResolution?.();
    await expect(first).resolves.toBeDefined();
  });

  it("clear removes active tickets and permits a fresh ticket for the session", async () => {
    const fixture = ticketFixture();
    await fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath: fixture.workspace,
    });
    fixture.registry.clear();

    expect(fixture.registry.size).toBe(0);
    await expect(
      fixture.registry.consume(fixture.launch),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_missing",
      status: 404,
    });
    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ["relative path", "relative-secret-segment", "relative-secret-segment"],
    [
      "NUL path",
      `${path.parse(process.cwd()).root}workspace\0nul-secret-segment`,
      "nul-secret-segment",
    ],
    [
      "CRLF path",
      `${path.parse(process.cwd()).root}workspace\r\ncrlf-secret-segment`,
      "crlf-secret-segment",
    ],
    [
      "non UTF-8-round-trippable path",
      `${path.parse(process.cwd()).root}workspace\uD800utf8-secret-segment`,
      "utf8-secret-segment",
    ],
  ])("rejects an unsafe %s without echoing it", async (_, workspacePath, marker) => {
    const fixture = ticketFixture();
    const result = fixture.registry.issue({
      launch: fixture.launch,
      projectId: fixture.projectId,
      workspacePath,
    });
    await expect(result).rejects.toMatchObject({
      code: "runtime_workspace_invalid",
      status: 400,
    });
    await expect(result).rejects.not.toThrow(marker);
  });

  it("rejects an unsafe project identifier without echoing it", async () => {
    const fixture = ticketFixture();
    const marker = "project-id-secret-marker";
    const result = fixture.registry.issue({
      launch: fixture.launch,
      projectId: `../${marker}`,
      workspacePath: fixture.workspace,
    });

    await expect(result).rejects.toMatchObject({
      code: "runtime_workspace_invalid",
      status: 400,
    });
    await expect(result).rejects.not.toThrow(marker);
    await expect(result).rejects.not.toThrow(fixture.workspace);
    expect(fixture.registry.size).toBe(0);
  });

  it("rejects unbounded configuration", () => {
    const root = path.join(path.parse(process.cwd()).root, "ari-root");
    expect(
      () =>
        new RuntimeLaunchTicketRegistry({
          canonicalWorkspaceRoot: root,
          realpath: async (candidate) => candidate,
          maxEntries: 1_025,
        }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_launch_ticket_config_invalid",
        status: 500,
      }),
    );
    expect(
      () =>
        new RuntimeLaunchTicketRegistry({
          canonicalWorkspaceRoot: root,
          realpath: async (candidate) => candidate,
          ttlMs: 60_001,
        }),
    ).toThrow(
      expect.objectContaining({
        code: "runtime_launch_ticket_config_invalid",
        status: 500,
      }),
    );
  });

  it.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ])("fails closed for a %s injected clock", async (_, now) => {
    const fixture = ticketFixture({ clock: () => now });
    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      }),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_config_invalid",
      status: 500,
    });
  });

  it("fails closed when the ticket expiration would overflow", async () => {
    const fixture = ticketFixture({
      clock: () => Number.MAX_SAFE_INTEGER,
      ttlMs: 1,
    });
    await expect(
      fixture.registry.issue({
        launch: fixture.launch,
        projectId: fixture.projectId,
        workspacePath: fixture.workspace,
      }),
    ).rejects.toMatchObject({
      code: "runtime_launch_ticket_config_invalid",
      status: 500,
    });
    expect(fixture.registry.size).toBe(0);
  });
});

function ticketFixture(
  overrides: Partial<RuntimeLaunchTicketRegistryOptions> = {},
) {
  const base = path.join(
    path.parse(process.cwd()).root,
    "ari-launch-ticket-tests",
    path.basename(os.tmpdir()),
  );
  const root = path.join(base, "workspace-root");
  const projectId = "project-a";
  const workspace = path.join(root, "projects", projectId);
  const resolutions = new Map<string, string>();
  const realpath =
    overrides.realpath ??
    (async (candidate: string) => resolutions.get(candidate) ?? candidate);
  const registry = new RuntimeLaunchTicketRegistry({
    canonicalWorkspaceRoot: root,
    realpath,
    ...overrides,
  });
  return {
    root,
    projectId,
    workspace,
    resolutions,
    registry,
    launch: launchSpec(),
  };
}

function launchSpec(): SafeRuntimeLaunchSpec {
  return {
    sessionId: "runtime-session-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 2,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 4,
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("read-only-policy"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "high",
    resolvedReasoning: "high",
    promptHash: sha256("prompt metadata is deliberately not retained"),
    promptByteCount: 46,
  };
}

function proofProjection(
  proof: RuntimeCanonicalWorkspaceProof,
) {
  return {
    sessionId: proof.sessionId,
    generation: proof.generation,
    canonicalWorkspace: proof.canonicalWorkspace,
    canonicalWorkspaceHash: proof.canonicalWorkspaceHash,
    canonicalWorkspaceByteCount:
      proof.canonicalWorkspaceByteCount,
  };
}

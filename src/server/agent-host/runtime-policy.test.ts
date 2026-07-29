import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { PermissionPolicySnapshot } from "@/core/registry";

import {
  createReadOnlyChatRuntimePolicy,
  createReadOnlyWorkRuntimePolicy,
  hashReadOnlyChatRuntimePolicy,
  verifyReadOnlyChatRuntimePolicy,
  verifyReadOnlyChatRuntimePolicyHash,
  type ReadOnlyChatRuntimeAgentPolicySource,
} from "./runtime-policy";

const AGENT: ReadOnlyChatRuntimeAgentPolicySource = {
  id: "agent:system:main:v1",
  revision: 1,
  permissionPolicyId: "policy:default:ask",
  workspaceAccess: "read",
  toolAllowlist: [],
};

describe("read-only Chat Runtime permission policy", () => {
  it.each([
    ["policy:default:ask", "ask"],
    ["policy:default:auto-safe", "auto-safe"],
    ["policy:default:full", "full"],
  ] as const)(
    "maps %s to an explicit approval mode while retaining the read-only sandbox",
    (permissionPolicyId, approvalMode) => {
      const proof = createReadOnlyChatRuntimePolicy({
        ...AGENT,
        permissionPolicyId,
      });

      expect(proof.snapshot).toEqual({
        schemaVersion: 1,
        scope: "chat-runtime",
        agentDefinitionId: AGENT.id,
        agentDefinitionRevision: AGENT.revision,
        permissionPolicyId,
        approvalMode,
        workspaceAccess: "read",
        toolAllowlist: [],
        effectiveSandbox: "read-only",
      });
      expect(proof.permissionPolicyHash).toMatch(/^[a-f0-9]{64}$/);
      expect(Object.isFrozen(proof)).toBe(true);
      expect(Object.isFrozen(proof.snapshot)).toBe(true);
      expect(Object.isFrozen(proof.snapshot.toolAllowlist)).toBe(true);
    },
  );

  it("hashes the fixed canonical policy representation", () => {
    const proof = createReadOnlyChatRuntimePolicy(AGENT);
    const canonical =
      '{"schemaVersion":1,"scope":"chat-runtime","agentDefinitionId":"agent:system:main:v1","agentDefinitionRevision":1,"permissionPolicyId":"policy:default:ask","approvalMode":"ask","workspaceAccess":"read","toolAllowlist":[],"effectiveSandbox":"read-only"}';
    const expected = createHash("sha256")
      .update(canonical, "utf8")
      .digest("hex");

    expect(proof.permissionPolicyHash).toBe(expected);
    expect(
      hashReadOnlyChatRuntimePolicy({
        effectiveSandbox: "read-only",
        toolAllowlist: [],
        workspaceAccess: "read",
        approvalMode: "ask",
        permissionPolicyId: "policy:default:ask",
        agentDefinitionRevision: 1,
        agentDefinitionId: "agent:system:main:v1",
        scope: "chat-runtime",
        schemaVersion: 1,
      }),
    ).toBe(expected);
  });

  it("verifies the hash and the exact captured AgentDefinition revision", () => {
    const proof = createReadOnlyChatRuntimePolicy(AGENT);

    expect(verifyReadOnlyChatRuntimePolicy(proof, AGENT)).toBe(true);
    expect(
      verifyReadOnlyChatRuntimePolicyHash(
        proof.permissionPolicyHash,
        AGENT,
      ),
    ).toBe(true);
    expect(
      verifyReadOnlyChatRuntimePolicy(proof, {
        ...AGENT,
        revision: 2,
      }),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicy(proof, {
        ...AGENT,
        permissionPolicyId: "policy:default:auto-safe",
      }),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicy(proof, {
        ...AGENT,
        workspaceAccess: "none",
      }),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicyHash(
        proof.permissionPolicyHash,
        {
          ...AGENT,
          revision: 2,
        },
      ),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicyHash(
        proof.permissionPolicyHash.toUpperCase(),
        AGENT,
      ),
    ).toBe(false);
  });

  it("fails closed for unknown policies, write access and unclassified tools", () => {
    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        permissionPolicyId: "policy:custom:unreviewed",
      } as never),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        workspaceAccess: "write",
      } as never),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        workspaceAccess: "git-worktree",
      } as never),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        toolAllowlist: ["workspace.read"],
      }),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
  });

  it("rejects malformed identity, mismatched modes, mutations and unknown proof fields", () => {
    const proof = createReadOnlyChatRuntimePolicy(AGENT);
    const changedSnapshot: PermissionPolicySnapshot = {
      ...proof.snapshot,
      workspaceAccess: "none",
    };

    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        id: "../outside-workspace",
      }),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
    expect(() =>
      createReadOnlyChatRuntimePolicy({
        ...AGENT,
        revision: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toThrow("read-only Chat Runtime permission policy is invalid");
    expect(
      verifyReadOnlyChatRuntimePolicy(
        { ...proof, permissionPolicyHash: proof.permissionPolicyHash.toUpperCase() },
        AGENT,
      ),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicy(
        { ...proof, snapshot: changedSnapshot },
        AGENT,
      ),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicy(
        {
          ...proof,
          snapshot: {
            ...proof.snapshot,
            approvalMode: "full",
          },
        },
        AGENT,
      ),
    ).toBe(false);
    expect(
      verifyReadOnlyChatRuntimePolicy(
        { ...proof, prompt: "must-not-cross-policy-boundary" },
        AGENT,
      ),
    ).toBe(false);
  });

  it("projects only safe policy fields from a passthrough AgentDefinition", () => {
    const canary = "must-not-cross-policy-boundary";
    const source = {
      ...AGENT,
      prompt: canary,
      workspacePath: `C:\\${canary}`,
      credential: canary,
      instructionsRef: canary,
    };
    const serialized = JSON.stringify(
      createReadOnlyChatRuntimePolicy(source),
    );

    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain("workspacePath");
    expect(serialized).not.toContain("credential");
    expect(serialized).not.toContain("prompt");
  });
});

describe("read-only Work Runtime permission policy", () => {
  it("grants only classified live web search and hashes the exact Agent revision", () => {
    const proof = createReadOnlyWorkRuntimePolicy({
      ...AGENT,
      toolAllowlist: ["web-search"],
    });

    expect(proof.snapshot).toMatchObject({
      scope: "work-runtime",
      agentDefinitionId: AGENT.id,
      agentDefinitionRevision: 1,
      workspaceAccess: "read",
      toolAllowlist: ["web-search"],
      effectiveSandbox: "read-only",
    });
    expect(proof.permissionPolicyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(proof.snapshot.toolAllowlist)).toBe(true);
  });

  it("authorizes Host materialization for a Coder while keeping the LLM sandbox read-only", () => {
    const proof = createReadOnlyWorkRuntimePolicy({
      ...AGENT,
      workspaceAccess: "git-worktree",
      toolAllowlist: [],
    });
    expect(proof.snapshot).toMatchObject({
      workspaceAccess: "git-worktree",
      effectiveSandbox: "read-only",
      toolAllowlist: [],
    });
    expect(proof.permissionPolicyHash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("fails closed for write access, shell and mixed tool grants", () => {
    expect(() => createReadOnlyWorkRuntimePolicy({
      ...AGENT,
      workspaceAccess: "write",
      toolAllowlist: ["web-search"],
    } as never)).toThrow("read-only Work Runtime permission policy is invalid");
    expect(() => createReadOnlyWorkRuntimePolicy({
      ...AGENT,
      toolAllowlist: ["shell"],
    })).toThrow("read-only Work Runtime permission policy is invalid");
    expect(() => createReadOnlyWorkRuntimePolicy({
      ...AGENT,
      toolAllowlist: ["web-search", "shell"],
    })).toThrow("read-only Work Runtime permission policy is invalid");
  });
});

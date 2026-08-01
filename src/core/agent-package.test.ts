import { describe, expect, it, vi } from "vitest";

import {
  AgentPackagePolicyError,
  LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
  agentPackageManifestSchema,
  assertAgentPackageCanStage,
  reviewAgentPackage,
  type AgentPackageManifest,
} from "./agent-package";

const HASH = "a".repeat(64);

describe("AC-08 Agent package manifest and policy review", () => {
  it("accepts a bounded local package for canary review without authorizing dispatch", () => {
    const review = reviewAgentPackage(manifest(), LOCAL_AGENT_PACKAGE_REVIEW_POLICY);
    expect(review).toMatchObject({
      decision: "staging-eligible",
      dispatchAuthorized: false,
      package: { packageId: "ari.research", version: "1.0.0", fileCount: 1 },
      agent: { requestedTools: ["web-search"], secretRequirementIds: [] },
      issues: [],
    });
    expect(JSON.stringify(review)).not.toContain("purpose");
  });

  it("blocks unapproved tool, Runtime, secret, network, workspace and risk before dispatch", () => {
    const dispatch = vi.fn();
    const candidate = manifest({
      requestedTools: ["web-search", "private-browser"],
      requestedRuntimeCapabilities: ["shell"],
      secretRequirements: [{ id: "secret:production-api", purpose: "deployment" }],
      networkOrigins: ["https://internal.example"],
      workspaceAccess: "git-worktree",
      declaredRisk: "R3",
      roles: ["coder"],
    });

    expect(() => {
      assertAgentPackageCanStage(candidate, LOCAL_AGENT_PACKAGE_REVIEW_POLICY);
      dispatch();
    }).toThrow(AgentPackagePolicyError);
    expect(dispatch).not.toHaveBeenCalled();

    const review = reviewAgentPackage(candidate, LOCAL_AGENT_PACKAGE_REVIEW_POLICY);
    expect(review.issues.map((issue) => issue.code)).toEqual([
      "tool_not_registered",
      "runtime_capability_not_granted",
      "secret_not_granted",
      "network_origin_not_granted",
      "workspace_access_not_granted",
      "risk_exceeds_policy",
    ]);
    expect(JSON.stringify(review)).not.toContain("deployment");
  });

  it("requires verified signing metadata before a signed archive can enter canary", () => {
    const candidate = manifest();
    candidate.source = {
      kind: "signed-archive",
      digestSha256: HASH,
      signature: {
        algorithm: "ed25519",
        keyId: "publisher:key:one",
        valueBase64: `${"A".repeat(86)}==`,
      },
    };
    const blocked = reviewAgentPackage(candidate, LOCAL_AGENT_PACKAGE_REVIEW_POLICY);
    expect(blocked).toMatchObject({
      decision: "blocked",
      issues: [{ code: "signature_unverified", target: "publisher:key:one" }],
    });
    const verified = reviewAgentPackage(candidate, {
      ...LOCAL_AGENT_PACKAGE_REVIEW_POLICY,
      verifiedSigningKeyIds: ["publisher:key:one"],
    });
    expect(verified.decision).toBe("staging-eligible");
  });

  it("rejects traversal, duplicate inventory and instruction hash drift", () => {
    const traversal = manifest();
    traversal.files[0]!.path = "skills/../../outside.md";
    expect(() => agentPackageManifestSchema.parse(traversal)).toThrow(
      "safe package-relative paths",
    );

    const duplicate = manifest();
    duplicate.files.push({ ...duplicate.files[0]! });
    expect(() => agentPackageManifestSchema.parse(duplicate)).toThrow(
      "must not contain duplicate values",
    );

    const drift = manifest();
    drift.agent.instructions.sha256 = "b".repeat(64);
    expect(() => agentPackageManifestSchema.parse(drift)).toThrow(
      "immutable file inventory entry",
    );
  });

  it("rejects credential-shaped and malformed origin fields at the schema boundary", () => {
    const credential = {
      ...manifest(),
      apiKey: "must-not-enter-the-manifest",
    };
    expect(() => agentPackageManifestSchema.parse(credential)).toThrow();

    const origin = manifest({ networkOrigins: ["https://example.com/path"] });
    expect(() => agentPackageManifestSchema.parse(origin)).toThrow(
      "exact HTTPS origin",
    );
  });

  it("rejects a declared risk lower than the package's requested authority", () => {
    const understated = manifest({
      networkOrigins: ["https://internal.example"],
      declaredRisk: "R1",
    });
    expect(() => agentPackageManifestSchema.parse(understated)).toThrow(
      "minimum R2",
    );
  });
});

function manifest(
  overrides: Partial<AgentPackageManifest["agent"]> = {},
): AgentPackageManifest {
  return {
    schemaVersion: 1,
    packageId: "ari.research",
    version: "1.0.0",
    displayName: "Ari Research Agent",
    publisher: { id: "publisher:local", displayName: "Local user" },
    source: { kind: "local-folder", digestSha256: HASH },
    agent: {
      roles: ["researcher"],
      instructions: { path: "instructions.md", sha256: HASH, byteCount: 120 },
      requiredModelCapabilities: ["chat", "tools"],
      requestedRuntimeCapabilities: ["chat", "tools", "workspace-read"],
      requestedTools: ["web-search"],
      secretRequirements: [],
      networkOrigins: [],
      workspaceAccess: "read",
      declaredRisk: "R1",
      concurrency: 1,
      timeoutMs: 600_000,
      retryLimit: 1,
      ...overrides,
    },
    files: [{ path: "instructions.md", sha256: HASH, byteCount: 120 }],
  };
}

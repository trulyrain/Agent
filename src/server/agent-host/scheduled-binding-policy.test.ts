import { describe, expect, it } from "vitest";

import { scheduledBindingPermissionPolicyHash } from "./scheduled-binding-policy";

describe("scheduled binding permission commitment", () => {
  it("separates the aggregate commitment from nested Tool and Runtime policies", () => {
    const direct = fixture();
    const directHash = scheduledBindingPermissionPolicyHash(direct);
    const runtimeHash = scheduledBindingPermissionPolicyHash({
      ...direct,
      runtimeExecution: {
        runtimeKind: "codex-cli",
        runtimeProfileId: "runtime:codex",
        runtimeProfileRevision: 2,
        modelProfileId: "model:terra",
        modelProfileRevision: 3,
        workspaceBindingId: "workspace:managed",
        workspaceBindingRevision: 4,
        permissionPolicyId: "policy:default:ask",
        permissionPolicyHash: "d".repeat(64),
        agentDefinitionId: direct.agentDefinitionId,
        agentDefinitionRevision: direct.agentDefinitionRevision,
        providerId: "runtime:codex",
        requestedModel: "gpt-5.6-terra",
        resolvedModel: "gpt-5.6-terra",
        requestedReasoning: "medium",
        resolvedReasoning: "medium",
        toolGrant: ["web-search"],
      },
    });

    expect(directHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(runtimeHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(runtimeHash).not.toBe(directHash);
  });

  it("changes when a managed Tool or immutable package changes", () => {
    const selection = fixture();
    const baseline = scheduledBindingPermissionPolicyHash(selection);
    expect(scheduledBindingPermissionPolicyHash({
      ...selection,
      managedToolIds: ["tool:other"],
    })).not.toBe(baseline);
    expect(scheduledBindingPermissionPolicyHash({
      ...selection,
      packageBinding: {
        ...selection.packageBinding,
        digestSha256: "e".repeat(64),
      },
    })).not.toBe(baseline);
  });
});

function fixture() {
  return {
    agentDefinitionId: "agent:researcher",
    agentDefinitionRevision: 1,
    permissionPolicyId: "policy:default:ask",
    managedToolIds: ["tool:web"],
    toolAllowlist: ["web-search"],
    packageBinding: {
      packageId: "package:researcher",
      version: "1.0.0",
      digestSha256: "a".repeat(64),
      publisherId: "publisher:local",
    },
  };
}

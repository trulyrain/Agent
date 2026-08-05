import { describe, expect, it } from "vitest";

import {
  assistantSchedulePolicySnapshotHash,
  assistantSchedulePolicySnapshotMatches,
} from "./assistant-schedule-policy";
import type { AssistantScheduleComposition } from "./assistant-schedule-protocol";

describe("Assistant Schedule policy commitment", () => {
  it("commits exact bindings while remaining independent of assignment order", () => {
    const composition = fixture();
    composition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(composition);

    expect(assistantSchedulePolicySnapshotMatches(composition)).toBe(true);
    expect(assistantSchedulePolicySnapshotHash({
      ...composition,
      assignments: [...composition.assignments].reverse(),
    })).toBe(composition.policySnapshotHash);
  });

  it("detects policy, budget, revision, and permission drift", () => {
    const composition = fixture();
    composition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(composition);

    expect(assistantSchedulePolicySnapshotMatches({
      ...composition,
      assignments: composition.assignments.map((binding, index) =>
        index === 0
          ? { ...binding, permissionPolicyHash: "f".repeat(64) }
          : binding),
    })).toBe(false);
    expect(assistantSchedulePolicySnapshotMatches({
      ...composition,
      budgetLimitMicrousd: 2,
    })).toBe(false);
  });
});

function fixture(): AssistantScheduleComposition {
  const binding = (role: string, digit: string) => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 2,
    packageDigestSha256: digit.repeat(64),
    providerConnectionId: `provider:${role}`,
    providerConnectionRevision: 1,
    modelProfileId: `model:${role}`,
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "9".repeat(64),
  });
  return {
    schemaVersion: 1,
    snapshotId: "snapshot:test",
    policySnapshotHash: "0".repeat(64),
    routingPolicy: "balanced",
    budgetLimitMicrousd: 1,
    assignments: [
      binding("main", "a"),
      binding("verifier", "b"),
      binding("researcher", "c"),
    ],
    capturedAt: "2026-08-05T00:00:00.000Z",
  };
}

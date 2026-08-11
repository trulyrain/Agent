import { describe, expect, it } from "vitest";

import {
  assistantSchedulePolicySnapshotHash,
  assistantSchedulePolicySnapshotMatches,
} from "./assistant-schedule-policy";
import {
  assistantScheduleCompositionSchema,
  type AssistantScheduleComposition,
} from "./assistant-schedule-protocol";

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

  it("preserves the v1 parse bytes and policy hash contract", () => {
    const composition = fixture();
    const serialized = JSON.stringify(composition);

    expect(JSON.stringify(assistantScheduleCompositionSchema.parse(composition)))
      .toBe(serialized);
    expect(assistantSchedulePolicySnapshotHash(composition))
      .toBe("3722b2d3ecbf3cb3d20d80b8d88e58dfba2888e0e659f25964e306c0d6220d3b");
  });

  it("uses a separate v2 authority domain and excludes display identities", () => {
    const composition = fixtureV2();
    composition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(composition);
    const renamed = {
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity) => ({
            ...identity,
            agentDisplayName: `${identity.agentDisplayName} renamed`,
            ownerDisplayName: `${identity.ownerDisplayName} renamed`,
            modelDisplayName: `${identity.modelDisplayName} renamed`,
          }),
        ),
      },
    };

    expect(assistantSchedulePolicySnapshotHash(renamed))
      .toBe(composition.policySnapshotHash);
    expect(assistantSchedulePolicySnapshotMatches(renamed)).toBe(true);
    expect(assistantSchedulePolicySnapshotHash({
      ...fixture(),
      assignments: composition.assignments,
    })).not.toBe(composition.policySnapshotHash);
  });

  it("commits the exact v3 sensitivity while excluding display identities", () => {
    const composition = fixtureV3();
    composition.policySnapshotHash =
      assistantSchedulePolicySnapshotHash(composition);
    expect(assistantSchedulePolicySnapshotMatches(composition)).toBe(true);
    expect(assistantSchedulePolicySnapshotMatches({
      ...composition,
      sensitivity: "public",
    })).toBe(false);
    const renamed: AssistantScheduleComposition = {
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity) => ({ ...identity, modelDisplayName: "renamed" }),
        ),
      },
    };
    expect(assistantSchedulePolicySnapshotHash(renamed))
      .toBe(composition.policySnapshotHash);
  });

  it("rejects duplicate or mismatched roles and unsafe v2 labels", () => {
    const legacy = fixture();
    expect(assistantScheduleCompositionSchema.safeParse({
      ...legacy,
      assignments: legacy.assignments.map((binding) => ({
        ...binding,
        role: "main",
      })),
    }).success).toBe(false);

    const composition = fixtureV2();
    expect(assistantScheduleCompositionSchema.safeParse({
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: [...composition.publicIdentitySnapshot.assignments]
          .reverse(),
      },
    }).success).toBe(false);
    expect(assistantScheduleCompositionSchema.safeParse({
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity, index) => index === 0
            ? { ...identity, agentDisplayName: "Unsafe\nAgent" }
            : identity,
        ),
      },
    }).success).toBe(false);
    expect(assistantScheduleCompositionSchema.safeParse({
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity, index) => index === 0
            ? { ...identity, modelDisplayName: "safe\u202Egpj.exe" }
            : identity,
        ),
      },
    }).success).toBe(false);
    expect(assistantScheduleCompositionSchema.safeParse({
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity, index) => index === 0
            ? { ...identity, ownerDisplayName: "unsafe\u0085name" }
            : identity,
        ),
      },
    }).success).toBe(false);
    expect(assistantScheduleCompositionSchema.safeParse({
      ...composition,
      publicIdentitySnapshot: {
        ...composition.publicIdentitySnapshot,
        assignments: composition.publicIdentitySnapshot.assignments.map(
          (identity, index) => index === 0
            ? { ...identity, ownerKind: "runtime" as const }
            : identity,
        ),
      },
    }).success).toBe(false);
  });
});

function fixture(): Extract<AssistantScheduleComposition, { schemaVersion: 1 }> {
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

function fixtureV2(): Extract<AssistantScheduleComposition, { schemaVersion: 2 }> {
  const legacy = fixture();
  return {
    ...legacy,
    schemaVersion: 2,
    publicIdentitySnapshot: {
      schemaVersion: 1,
      assignments: legacy.assignments.map((binding) => ({
        role: binding.role,
        agentDisplayName: `${binding.role} Agent`,
        ownerKind: "provider",
        ownerDisplayName: `${binding.role} Provider`,
        modelDisplayName: `${binding.role} Model`,
      })),
    },
  };
}

function fixtureV3(): Extract<AssistantScheduleComposition, { schemaVersion: 3 }> {
  return {
    ...fixtureV2(),
    schemaVersion: 3,
    sensitivity: "confidential",
  };
}

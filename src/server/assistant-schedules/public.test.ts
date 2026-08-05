import { describe, expect, it } from "vitest";

import {
  publicAssistantSchedule,
  publicAssistantScheduleDetail,
} from "./public";

describe("AC-10F-S4 Schedule public composition projection", () => {
  it("keeps list and mutation rows compact while detail exposes only safe frozen labels", () => {
    const source = scheduleWithSummary() as never;
    const compact = publicAssistantSchedule(source);
    const detail = publicAssistantScheduleDetail(source);

    expect(compact).not.toHaveProperty("compositionSummaryStatus");
    expect(compact).not.toHaveProperty("compositionSummary");
    expect(Object.keys(detail)).toEqual([
      ...Object.keys(compact),
      "compositionSummaryStatus",
      "compositionSummary",
    ]);
    expect(detail.compositionSummary).toEqual({
      schemaVersion: 1,
      capturedAt: "2026-08-05T00:00:00.000Z",
      routingPolicy: "balanced",
      assignments: [{
        role: "main",
        agentDisplayName: "Ari Main",
        agentDefinitionRevision: 7,
        ownerKind: "runtime",
        ownerDisplayName: "Codex CLI",
        ownerRevision: 4,
        modelDisplayName: "GPT-5.6 Terra",
        modelProfileRevision: 9,
        reasoningEffort: "medium",
      }],
    });
    expect(Object.keys(detail.compositionSummary!.assignments[0]!)).toEqual([
      "role",
      "agentDisplayName",
      "agentDefinitionRevision",
      "ownerKind",
      "ownerDisplayName",
      "ownerRevision",
      "modelDisplayName",
      "modelProfileRevision",
      "reasoningEffort",
    ]);
    const serialized = JSON.stringify(detail);
    for (const forbidden of [
      "agent:internal",
      "runtime:internal",
      "model:internal",
      "package:internal",
      "catalog-internal",
      "digest-internal",
      "policy:internal",
      "policy-hash-internal",
      "snapshot:internal",
      "request-secret",
      "C:\\\\private-workspace",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it.each([
    { status: "legacy" as const, compositionStatus: "captured" as const },
    { status: "missing" as const, compositionStatus: "missing" as const },
  ])("does not synthesize a summary for $status compositions", ({
    status,
    compositionStatus,
  }) => {
    const detail = publicAssistantScheduleDetail({
      ...scheduleWithSummary(),
      compositionStatus,
      compositionSummaryStatus: status,
      compositionSummary: undefined,
    } as never);
    expect(detail.compositionSummaryStatus).toBe(status);
    expect(detail).not.toHaveProperty("compositionSummary");
  });
});

function scheduleWithSummary() {
  return {
    schemaVersion: 1 as const,
    scheduleId: "schedule:test",
    version: 3,
    displayName: "매일 리서치",
    projectId: "11111111-1111-4111-8111-111111111111",
    threadId: "22222222-2222-4222-8222-222222222222",
    mode: "work" as const,
    trigger: {
      kind: "once" as const,
      at: "2026-08-06T00:00:00.000Z",
    },
    state: "paused" as const,
    misfirePolicy: "skip" as const,
    overlapPolicy: "skip" as const,
    compositionStatus: "captured" as const,
    compositionSummaryStatus: "available" as const,
    compositionSummary: {
      schemaVersion: 1 as const,
      capturedAt: "2026-08-05T00:00:00.000Z",
      routingPolicy: "balanced" as const,
      assignments: [{
        role: "main",
        agentDisplayName: "Ari Main",
        agentDefinitionRevision: 7,
        ownerKind: "runtime" as const,
        ownerDisplayName: "Codex CLI",
        ownerRevision: 4,
        modelDisplayName: "GPT-5.6 Terra",
        modelProfileRevision: 9,
        reasoningEffort: "medium" as const,
        agentDefinitionId: "agent:internal",
        runtimeProfileId: "runtime:internal",
        modelProfileId: "model:internal",
      }],
    },
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
    composition: {
      snapshotId: "snapshot:internal",
      packageId: "package:internal",
      packageCatalogVersion: "catalog-internal",
      packageDigestSha256: "digest-internal",
      permissionPolicyId: "policy:internal",
      permissionPolicyHash: "policy-hash-internal",
    },
    request: { blobRef: "request-secret" },
    workspacePath: "C:\\private-workspace",
  };
}

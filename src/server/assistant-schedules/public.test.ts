import { describe, expect, it } from "vitest";

import {
  publicAssistantSchedule,
  publicAssistantScheduleDetail,
  publicAssistantScheduleHistoryEntry,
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

describe("AC-10F-S6 Schedule activation history projection", () => {
  it.each([
    {
      activation: {
        schemaVersion: 1 as const,
        kind: "initial" as const,
        activationOrdinal: 1,
        startedFromVersion: 3,
        privateBinding: "agent:internal",
      },
      expected: {
        schemaVersion: 1,
        kind: "initial",
        activationOrdinal: 1,
        startedFromVersion: 3,
      },
    },
    {
      activation: {
        schemaVersion: 1 as const,
        kind: "resume" as const,
        activationOrdinal: 2,
        resumedFromVersion: 7,
        pauseVersion: 5,
        pausedAt: "2026-08-05T01:00:00.000Z",
        pauseCause: "manual" as const,
        privateRequestRef: "blobs/sha256/private",
      },
      expected: {
        schemaVersion: 1,
        kind: "resume",
        activationOrdinal: 2,
        resumedFromVersion: 7,
        pauseVersion: 5,
        pausedAt: "2026-08-05T01:00:00.000Z",
        pauseCause: "manual",
      },
    },
    {
      historySchemaVersion: 3 as const,
      activation: {
        schemaVersion: 2 as const,
        kind: "archive-restore" as const,
        activationOrdinal: 3,
        activatedFromVersion: 7,
        archiveVersion: 4,
        archivedAt: "2026-08-05T00:30:00.000Z",
        restoreVersion: 5,
        restoredAt: "2026-08-05T01:30:00.000Z",
        privateScopeHash: "private-scope-hash",
      },
      expected: {
        schemaVersion: 2,
        kind: "archive-restore",
        activationOrdinal: 3,
        activatedFromVersion: 7,
        archiveVersion: 4,
        archivedAt: "2026-08-05T00:30:00.000Z",
        restoreVersion: 5,
        restoredAt: "2026-08-05T01:30:00.000Z",
      },
    },
  ])("whitelists $activation.kind provenance without internal fields", ({
    activation,
    expected,
    historySchemaVersion = 2,
  }) => {
    const projected = publicAssistantScheduleHistoryEntry({
      schemaVersion: historySchemaVersion,
      scheduleId: "schedule:test",
      scheduleVersion: 8,
      action: "activated",
      occurredAt: "2026-08-05T02:00:00.000Z",
      nextRunAt: "2026-08-06T00:00:00.000Z",
      activation,
      privatePath: "C:\\private-workspace",
    } as never);
    expect(projected).toMatchObject({ activation: expected });
    expect(JSON.stringify(projected)).not.toMatch(
      /agent:internal|blobs\/sha256|private-workspace|private-scope/u,
    );
  });

  it("does not add activation metadata to non-activation history", () => {
    const projected = publicAssistantScheduleHistoryEntry({
      schemaVersion: 2,
      scheduleId: "schedule:test",
      scheduleVersion: 2,
      action: "paused",
      occurredAt: "2026-08-05T01:00:00.000Z",
    } as never);
    expect(projected).not.toHaveProperty("activation");
  });

  it("projects restored history without internal archive metadata", () => {
    const projected = publicAssistantScheduleHistoryEntry({
      schemaVersion: 3,
      scheduleId: "schedule:test",
      scheduleVersion: 5,
      action: "restored",
      occurredAt: "2026-08-05T01:30:00.000Z",
      internalScopeHash: "private-scope-hash",
    } as never);
    expect(projected).toEqual({
      schemaVersion: 3,
      scheduleId: "schedule:test",
      scheduleVersion: 5,
      action: "restored",
      occurredAt: "2026-08-05T01:30:00.000Z",
    });
    expect(JSON.stringify(projected)).not.toContain("private-scope");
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

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { AgentHostDatabase } from "./database";
import { AgentHostServer } from "./server";
import { assistantSchedulePolicySnapshotHash } from "./schedules/assistant-schedule-policy";

const roots: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const REQUEST = {
  blobRef: `blobs/sha256/ee/${"e".repeat(64)}`,
  sha256: "e".repeat(64),
  byteCount: 64,
};
const COMPOSITION_CORE = {
  schemaVersion: 1 as const,
  snapshotId: "snapshot:rpc-read",
  routingPolicy: "balanced" as const,
  assignments: ["main", "verifier", "researcher"].map((role) => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 1,
    packageDigestSha256: "c".repeat(64),
    providerConnectionId: "provider:codex",
    providerConnectionRevision: 1,
    modelProfileId: "model:gpt",
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "d".repeat(64),
  })),
  capturedAt: "2026-08-05T00:00:00.000Z",
};
const COMPOSITION = {
  ...COMPOSITION_CORE,
  policySnapshotHash: assistantSchedulePolicySnapshotHash(COMPOSITION_CORE),
};
const SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "a".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "b".repeat(64),
    projectId: PROJECT_ID,
  },
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("AC-10F Schedule read-only Host RPC", () => {
  it("serves exact safe get, cursor list and durable history", async () => {
    const fixture = await hostFixture();
    try {
      const created = fixture.server.service.assistantSchedules.create({
        idempotencyKey: "schedule:create:rpc-read",
        scheduleId: "schedule:rpc-read",
        displayName: "RPC scheduled report",
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        request: REQUEST,
        scopeCommitment: SCOPE_COMMITMENT,
        composition: COMPOSITION,
        trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
        misfirePolicy: "skip",
        timestamp: "2026-08-05T00:00:00.000Z",
      });
      fixture.server.service.assistantSchedules.activate({
        idempotencyKey: "schedule:activate:rpc-read",
        scheduleId: created.schedule.scheduleId,
        expectedVersion: created.schedule.version,
        timestamp: "2026-08-05T00:01:00.000Z",
      });
      fixture.server.service.assistantSchedules.create({
        idempotencyKey: "schedule:create:rpc-second",
        scheduleId: "schedule:rpc-second",
        displayName: "Second scheduled report",
        projectId: PROJECT_ID,
        request: REQUEST,
        scopeCommitment: { project: SCOPE_COMMITMENT.project },
        trigger: { kind: "once", at: "2099-01-02T00:00:00.000Z" },
        misfirePolicy: "skip",
        timestamp: "2026-08-06T00:00:00.000Z",
      });

      const exact = await fixture.client.getAssistantSchedule(
        "schedule:rpc-read",
      );
      expect(exact.schedule).toMatchObject({
        scheduleId: "schedule:rpc-read",
        state: "active",
        version: 2,
        compositionStatus: "captured",
        compositionSummaryStatus: "legacy",
      });
      const exactJson = JSON.stringify(exact);
      expect(exactJson).not.toContain(REQUEST.blobRef);
      expect(exactJson).not.toContain(REQUEST.sha256);
      expect(exactJson).not.toContain("request");

      const first = await fixture.client.listAssistantSchedules({
        projectId: PROJECT_ID,
        limit: 1,
      });
      expect(first.schedules.map((schedule) => schedule.scheduleId)).toEqual([
        "schedule:rpc-second",
      ]);
      expect(first.nextCursor).toBeDefined();
      const second = await fixture.client.listAssistantSchedules({
        projectId: PROJECT_ID,
        limit: 1,
        cursor: first.nextCursor,
      });
      expect(second.schedules.map((schedule) => schedule.scheduleId)).toEqual([
        "schedule:rpc-read",
      ]);

      const firstHistory = await fixture.client.listAssistantScheduleHistory({
        scheduleId: "schedule:rpc-read",
        limit: 1,
      });
      expect(firstHistory.entries).toMatchObject([
        {
          schemaVersion: 2,
          scheduleVersion: 2,
          action: "activated",
          activation: {
            schemaVersion: 1,
            kind: "initial",
            activationOrdinal: 1,
            startedFromVersion: 1,
          },
        },
      ]);
      const secondHistory = await fixture.client.listAssistantScheduleHistory({
        scheduleId: "schedule:rpc-read",
        limit: 1,
        cursor: firstHistory.nextCursor,
      });
      expect(secondHistory.entries).toMatchObject([
        { schemaVersion: 2, scheduleVersion: 1, action: "created" },
      ]);
      expect(JSON.stringify([firstHistory, secondHistory]))
        .not.toContain(REQUEST.sha256);

      await expect(fixture.client.listAssistantSchedules({
        projectId: PROJECT_ID,
        states: ["archived"],
        cursor: first.nextCursor,
      })).rejects.toMatchObject({ code: "invalid_request", status: 400 });
      await expect(fixture.client.listAssistantScheduleHistory({
        scheduleId: "schedule:missing",
        limit: 10,
      })).rejects.toMatchObject({ code: "not_found", status: 404 });
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });
});

async function hostFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-read-rpc-"));
  roots.push(root);
  const database = new AgentHostDatabase(path.join(root, "host.sqlite"));
  const token = "r".repeat(48);
  const server = new AgentHostServer({
    database,
    token,
    hostId: "host-schedule-read",
    port: 0,
    now: () => Date.parse("2026-08-05T12:00:00.000Z"),
  });
  await server.start();
  return {
    database,
    server,
    client: new AgentHostClient({ baseUrl: server.url, token }),
  };
}

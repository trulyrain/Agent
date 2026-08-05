import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostClient } from "../server/agent-host/client";
import { AgentHostDatabase } from "./database";
import { AgentHostServer } from "./server";
import {
  ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
  ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT,
} from "./schedules/assistant-schedule-protocol";
import { assistantSchedulePolicySnapshotHash } from "./schedules/assistant-schedule-policy";

const roots: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "e".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "f".repeat(64),
    projectId: PROJECT_ID,
  },
};
const PROJECT_SCOPE_COMMITMENT = {
  project: SCOPE_COMMITMENT.project,
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) =>
    rm(root, { recursive: true, force: true })));
});

describe("AC-10F Schedule mutation Host boundary", () => {
  it("stages an immutable request and serves safe paused-first mutations with exact replay", async () => {
    const fixture = await hostFixture();
    const requestCanary = Buffer.from("private scheduled mutation request canary", "utf8");
    try {
      expect(await fixture.client.replayAssistantScheduleMutation({
        action: "created",
        idempotencyKey: "schedule:create:rpc-mutation",
        scheduleId: "schedule:rpc-mutation",
        operationIntentHash: "1".repeat(64),
      })).toEqual({ found: false });
      expect(fixture.database.listOutbox()).toEqual([]);
      const staged = await fixture.client.stageAssistantScheduleRequest(
        requestCanary,
      );
      expect(staged.request).toMatchObject({
        byteCount: requestCanary.byteLength,
      });
      const createInput = {
        idempotencyKey: "schedule:create:rpc-mutation",
        operationIntentHash: "1".repeat(64),
        scheduleId: "schedule:rpc-mutation",
        displayName: "RPC mutation",
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        request: staged.request,
        requestStageId: staged.stageId,
        scopeCommitment: SCOPE_COMMITMENT,
        composition: composition("2026-08-05T12:00:00.000Z"),
        trigger: {
          kind: "once" as const,
          at: "2099-01-01T00:00:00.000Z",
        },
        misfirePolicy: "skip" as const,
      };
      await expect(fixture.client.createAssistantSchedule({
        ...createInput,
        idempotencyKey: "schedule:create:missing-stage",
        operationIntentHash: "f".repeat(64),
        scheduleId: "schedule:missing-stage",
        requestStageId: undefined,
      })).rejects.toMatchObject({
        code: "schedule_request_stage_required",
        status: 409,
      });
      await expect(fixture.client.createAssistantSchedule({
        ...createInput,
        idempotencyKey: "schedule:create:invalid-policy",
        operationIntentHash: "0".repeat(64),
        scheduleId: "schedule:invalid-policy",
        composition: {
          ...createInput.composition,
          policySnapshotHash: "0".repeat(64),
        },
      })).rejects.toMatchObject({ status: 409 });
      const created = await fixture.client.createAssistantSchedule(createInput);
      expect(created).toMatchObject({
        replayed: false,
        schedule: {
          scheduleId: createInput.scheduleId,
          state: "paused",
          version: 1,
          compositionStatus: "captured",
          compositionSummaryStatus: "legacy",
          createdAt: "2026-08-05T12:00:00.000Z",
        },
      });
      expect(JSON.stringify(created)).not.toMatch(
        /(?:blobRef|sha256|provider:codex|package:main)/u,
      );
      await expect(access(path.join(
        fixture.requestDirectory,
        "leases",
        `${staged.stageId}.json`,
      ))).rejects.toThrow();

      fixture.nowMs = Date.parse("2026-08-05T12:01:00.000Z");
      await expect(fixture.client.updateAssistantSchedule({
        idempotencyKey: "schedule:update:unsupported-role",
        operationIntentHash: "0".repeat(64),
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        composition: unsupportedComposition(),
      })).rejects.toMatchObject({ status: 409 });
      const updated = await fixture.client.updateAssistantSchedule({
        idempotencyKey: "schedule:update:rpc-mutation",
        operationIntentHash: "2".repeat(64),
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        displayName: "RPC mutation updated",
      });
      expect(updated).toMatchObject({
        replayed: false,
        schedule: { version: 2, displayName: "RPC mutation updated" },
      });
      expect(
        fixture.server.service.assistantSchedules.get(createInput.scheduleId)
          ?.request,
      ).toEqual(staged.request);

      fixture.nowMs = Date.parse("2026-08-05T12:02:00.000Z");
      const activated = await fixture.client.activateAssistantSchedule({
        idempotencyKey: "schedule:activate:rpc-mutation",
        scheduleId: createInput.scheduleId,
        expectedVersion: 2,
      });
      expect(activated.schedule).toMatchObject({
        state: "active",
        version: 3,
        updatedAt: "2026-08-05T12:02:00.000Z",
      });
      await expect(fixture.client.archiveAssistantSchedule({
        idempotencyKey: "schedule:archive:active-rejected",
        scheduleId: createInput.scheduleId,
        expectedVersion: 3,
      })).rejects.toMatchObject({ status: 409 });
      await expect(fixture.client.updateAssistantSchedule({
        idempotencyKey: "schedule:update:active-rejected",
        operationIntentHash: "3".repeat(64),
        scheduleId: createInput.scheduleId,
        expectedVersion: 3,
        displayName: "must not change",
      })).rejects.toMatchObject({ status: 409 });

      fixture.nowMs = Date.parse("2026-08-05T12:03:00.000Z");
      const paused = await fixture.client.pauseAssistantSchedule({
        idempotencyKey: "schedule:pause:rpc-mutation",
        scheduleId: createInput.scheduleId,
        expectedVersion: 3,
      });
      fixture.nowMs = Date.parse("2026-08-05T12:04:00.000Z");
      const resumed = await fixture.client.activateAssistantSchedule({
        idempotencyKey: "schedule:activate:rpc-mutation-resume",
        scheduleId: createInput.scheduleId,
        expectedVersion: paused.schedule.version,
      });
      expect(resumed.schedule).toMatchObject({
        state: "active",
        version: 5,
        updatedAt: "2026-08-05T12:04:00.000Z",
      });
      const durableAfterResume =
        fixture.server.service.assistantSchedules.get(createInput.scheduleId)!;
      expect(durableAfterResume.request).toEqual(staged.request);
      expect(durableAfterResume.composition).toEqual(createInput.composition);

      const history = await fixture.client.listAssistantScheduleHistory({
        scheduleId: createInput.scheduleId,
        limit: 100,
      });
      const activatedHistory = history.entries.filter(
        (entry) => entry.action === "activated",
      );
      const pauseHistory = history.entries.find(
        (entry) => entry.scheduleVersion === paused.schedule.version,
      );
      expect(pauseHistory).toMatchObject({
        schemaVersion: 2,
        action: "paused",
      });
      expect(activatedHistory).toMatchObject([
        {
          schemaVersion: 2,
          scheduleVersion: 5,
          occurredAt: expect.any(String),
          activation: {
            schemaVersion: 1,
            kind: "resume",
            activationOrdinal: 2,
            resumedFromVersion: 4,
            pauseVersion: 4,
            pausedAt: pauseHistory?.occurredAt,
            pauseCause: "manual",
          },
        },
        {
          schemaVersion: 2,
          scheduleVersion: 3,
          occurredAt: expect.any(String),
          activation: {
            schemaVersion: 1,
            kind: "initial",
            activationOrdinal: 1,
            startedFromVersion: 2,
          },
        },
      ]);
      expect(JSON.stringify(history)).not.toMatch(
        /(?:blobRef|sha256|provider:codex|package:main)/u,
      );

      fixture.nowMs = Date.parse("2026-08-05T12:05:00.000Z");
      const pausedAgain = await fixture.client.pauseAssistantSchedule({
        idempotencyKey: "schedule:pause:rpc-mutation-after-resume",
        scheduleId: createInput.scheduleId,
        expectedVersion: resumed.schedule.version,
      });
      fixture.nowMs = Date.parse("2026-08-05T12:06:00.000Z");
      const archived = await fixture.client.archiveAssistantSchedule({
        idempotencyKey: "schedule:archive:rpc-mutation",
        scheduleId: createInput.scheduleId,
        expectedVersion: pausedAgain.schedule.version,
      });
      expect(archived.schedule).toMatchObject({ state: "archived", version: 7 });
      const replayProbe = await fixture.client.replayAssistantScheduleMutation({
        action: "updated",
        idempotencyKey: "schedule:update:rpc-mutation",
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        operationIntentHash: "2".repeat(64),
      });
      expect(replayProbe).toMatchObject({
        found: true,
        replayed: true,
        schedule: { version: 2, displayName: "RPC mutation updated" },
      });
      expect(JSON.stringify(replayProbe)).not.toMatch(
        /(?:blobRef|sha256|provider:codex|package:main)/u,
      );
      await expect(fixture.client.replayAssistantScheduleMutation({
        action: "updated",
        idempotencyKey: "schedule:update:rpc-mutation",
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        operationIntentHash: "9".repeat(64),
      })).rejects.toMatchObject({ status: 409 });

      fixture.nowMs = Date.parse("2026-08-05T13:00:00.000Z");
      const replayedCreate = await fixture.client.createAssistantSchedule({
        ...createInput,
        requestStageId: undefined,
        composition: composition("2026-08-05T13:00:00.000Z"),
      });
      expect(replayedCreate).toMatchObject({
        replayed: true,
        schedule: { state: "paused", version: 1 },
      });
      const replayedUpdate = await fixture.client.updateAssistantSchedule({
        idempotencyKey: "schedule:update:rpc-mutation",
        operationIntentHash: "2".repeat(64),
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        composition: composition("2026-08-05T13:00:00.000Z"),
      });
      expect(replayedUpdate).toMatchObject({
        replayed: true,
        schedule: { version: 2, displayName: "RPC mutation updated" },
      });
      expect(await fixture.client.getAssistantSchedule(createInput.scheduleId))
        .toMatchObject({ schedule: { state: "archived", version: 7 } });
      await expect(fixture.client.updateAssistantSchedule({
        idempotencyKey: "schedule:update:rpc-mutation",
        operationIntentHash: "9".repeat(64),
        scheduleId: createInput.scheduleId,
        expectedVersion: 1,
        displayName: "different intent",
      })).rejects.toMatchObject({ status: 409 });

      const durableBytes = await Promise.all([
        fixture.databasePath,
        `${fixture.databasePath}-wal`,
      ].map((file) => readFile(file).catch(() => Buffer.alloc(0))));
      expect(Buffer.concat(durableBytes).toString("utf8"))
        .not.toContain(requestCanary.toString("utf8"));
      expect(Buffer.concat(durableBytes).toString("utf8"))
        .not.toContain(staged.stageId);
    } finally {
      requestCanary.fill(0);
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("rejects unsafe binary staging and incomplete activation without leaking content", async () => {
    const fixture = await hostFixture();
    try {
      await expect(fixture.client.stageAssistantScheduleRequest(
        Uint8Array.from([0xff]),
      )).rejects.toMatchObject({
        code: "schedule_request_stage_failed",
        status: 409,
      });
      const unauthorized = await fetch(
        `${fixture.server.url}${ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            "Content-Type": ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
          },
          body: Uint8Array.from([1]),
        },
      );
      expect(unauthorized.status).toBe(401);
      const wrongContentType = await fetch(
        `${fixture.server.url}${ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fixture.token}`,
            "Content-Type": "application/octet-stream",
          },
          body: Uint8Array.from([1]),
        },
      );
      expect(wrongContentType.status).toBe(415);
      const missingLength = await fetch(
        `${fixture.server.url}${ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fixture.token}`,
            "Content-Type": ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
          },
          body: null,
        },
      );
      expect(missingLength.status).toBe(411);
      const encoded = await fetch(
        `${fixture.server.url}${ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${fixture.token}`,
            "Content-Type": ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
            "Content-Encoding": "gzip",
          },
          body: Uint8Array.from([1]),
        },
      );
      expect(encoded.status).toBe(415);
      expect(await rawStageStatus(fixture.server.url, fixture.token, {
        "Transfer-Encoding": "chunked",
      }, Buffer.from("chunked", "utf8"))).toBe(415);
      expect(await rawStageStatus(fixture.server.url, fixture.token, {
        "Content-Length": "1048577",
      }, Buffer.alloc(0))).toBe(413);
      const maximum = Buffer.alloc(1_048_576, 0x61);
      try {
        await expect(fixture.client.stageAssistantScheduleRequest(maximum))
          .resolves.toMatchObject({ request: { byteCount: maximum.byteLength } });
      } finally {
        maximum.fill(0);
      }
      await expect(fixture.client.stageAssistantScheduleRequest(
        new Uint8Array(1_048_577),
      )).rejects.toMatchObject({ code: "invalid_request", status: 400 });

      const staged = await fixture.client.stageAssistantScheduleRequest(
        Buffer.from("draft request", "utf8"),
      );
      const draft = fixture.server.service.assistantSchedules.create({
        idempotencyKey: "schedule:create:incomplete-draft",
        scheduleId: "schedule:incomplete-draft",
        displayName: "Incomplete draft",
        projectId: PROJECT_ID,
        request: staged.request,
        scopeCommitment: PROJECT_SCOPE_COMMITMENT,
        trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
        misfirePolicy: "skip",
        timestamp: "2026-08-05T12:00:00.000Z",
      });
      expect(() => fixture.server.service.assistantSchedules.activate({
        idempotencyKey: "schedule:activate:incomplete-draft",
        scheduleId: draft.schedule.scheduleId,
        expectedVersion: draft.schedule.version,
        timestamp: "2026-08-05T12:01:00.000Z",
      })).toThrow(/thread and frozen composition/iu);
    } finally {
      await fixture.server.close();
      fixture.database.close();
    }
  });

  it("reclaims an expired unreferenced stage during a clean Host restart", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-stage-restart-"));
    roots.push(root);
    const databasePath = path.join(root, "host.sqlite");
    const requestDirectory = path.join(root, "requests");
    const token = "r".repeat(48);
    const clock = { nowMs: Date.now() };
    const firstDatabase = new AgentHostDatabase(databasePath);
    const namespacedRequestDirectory = path.join(
      requestDirectory,
      "databases",
      firstDatabase.assistantScheduleRequestNamespaceId(),
    );
    const firstServer = new AgentHostServer({
      database: firstDatabase,
      token,
      hostId: "host-schedule-stage-restart-first",
      port: 0,
      now: () => clock.nowMs,
      assistantScheduleRequestDirectory: requestDirectory,
    });
    const bytes = Buffer.from("restart orphan", "utf8");
    let staged: Awaited<
      ReturnType<AgentHostClient["stageAssistantScheduleRequest"]>
    >;
    try {
      await firstServer.start();
      staged = await new AgentHostClient({
        baseUrl: firstServer.url,
        token,
      }).stageAssistantScheduleRequest(bytes);
    } finally {
      await firstServer.close();
      firstDatabase.close();
      bytes.fill(0);
    }

    const leasePath = path.join(
      namespacedRequestDirectory,
      "leases",
      `${staged.stageId}.json`,
    );
    const blobPath = path.join(
      namespacedRequestDirectory,
      ...staged.request.blobRef.split("/"),
    );
    await expect(access(leasePath)).resolves.toBeUndefined();
    await expect(access(blobPath)).resolves.toBeUndefined();

    clock.nowMs += 2 * 60 * 60 * 1_000;
    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restartedServer = new AgentHostServer({
      database: restartedDatabase,
      token,
      hostId: "host-schedule-stage-restart-second",
      port: 0,
      now: () => clock.nowMs,
      assistantScheduleRequestDirectory: requestDirectory,
    });
    try {
      await restartedServer.start();
      await expect(access(leasePath)).rejects.toThrow();
      await expect(access(blobPath)).rejects.toThrow();
    } finally {
      await restartedServer.close();
      restartedDatabase.close();
    }
  });
});

function composition(capturedAt: string) {
  const core = {
    schemaVersion: 1 as const,
    snapshotId: "snapshot:rpc-mutation",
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
    capturedAt,
  };
  return {
    ...core,
    policySnapshotHash: assistantSchedulePolicySnapshotHash(core),
  };
}

function unsupportedComposition() {
  const valid = composition("2026-08-05T12:01:00.000Z");
  const core = {
    ...valid,
    assignments: valid.assignments.map((binding, index) =>
      index === 2 ? { ...binding, role: "legacy-research" } : binding),
  };
  return {
    ...core,
    policySnapshotHash: assistantSchedulePolicySnapshotHash(core),
  };
}

async function hostFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-mutation-rpc-"));
  roots.push(root);
  const databasePath = path.join(root, "host.sqlite");
  const database = new AgentHostDatabase(databasePath);
  const requestDirectory = path.join(root, "requests");
  const namespacedRequestDirectory = path.join(
    requestDirectory,
    "databases",
    database.assistantScheduleRequestNamespaceId(),
  );
  const token = "m".repeat(48);
  const clock = { nowMs: Date.parse("2026-08-05T12:00:00.000Z") };
  const server = new AgentHostServer({
    database,
    token,
    hostId: "host-schedule-mutation",
    port: 0,
    now: () => clock.nowMs,
    assistantScheduleRequestDirectory: requestDirectory,
  });
  await server.start();
  return {
    database,
    databasePath,
    requestDirectory: namespacedRequestDirectory,
    server,
    token,
    client: new AgentHostClient({ baseUrl: server.url, token }),
    get nowMs() {
      return clock.nowMs;
    },
    set nowMs(value: number) {
      clock.nowMs = value;
    },
  };
}

async function rawStageStatus(
  baseUrl: string,
  token: string,
  extraHeaders: Record<string, string>,
  body: Buffer,
): Promise<number> {
  const url = new URL(ASSISTANT_SCHEDULE_REQUEST_STAGE_ENDPOINT, baseUrl);
  return new Promise<number>((resolve, reject) => {
    const request = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": ASSISTANT_SCHEDULE_REQUEST_CONTENT_TYPE,
        ...extraHeaders,
      },
    }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    request.once("error", reject);
    request.end(body);
  });
}

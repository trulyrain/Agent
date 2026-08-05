import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import RawDatabase from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { AssistantScheduleScopeJournal } from "./assistant-schedule-scope-journal";
import { assistantSchedulePolicySnapshotHash } from "./assistant-schedule-policy";

const directories: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const THREAD_ID = "33333333-3333-4333-8333-333333333333";
const SOURCE_UPDATED_AT = "2026-08-05T00:00:00.000Z";
const COMMITTED_AT = "2026-08-05T00:01:00.000Z";
const PREPARED_AT = "2026-08-05T00:00:30.000Z";
const SOURCE_HASH = "a".repeat(64);
const TARGET_HASH = "b".repeat(64);
const THIRD_HASH = "c".repeat(64);
const REQUEST = {
  blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
  sha256: "a".repeat(64),
  byteCount: 64,
};
const COMPOSITION_CORE = {
  schemaVersion: 1 as const,
  snapshotId: "snapshot:scope-guard",
  routingPolicy: "balanced" as const,
  assignments: ["main", "verifier", "researcher"].map((role) => ({
    role,
    agentDefinitionId: `agent:${role}`,
    agentDefinitionRevision: 1,
    packageId: `package:${role}`,
    packageCatalogVersion: 1,
    packageDigestSha256: "c".repeat(64),
    providerConnectionId: "provider:test",
    providerConnectionRevision: 1,
    modelProfileId: "model:test",
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "d".repeat(64),
  })),
  capturedAt: SOURCE_UPDATED_AT,
};
const COMPOSITION = {
  ...COMPOSITION_CORE,
  policySnapshotHash: assistantSchedulePolicySnapshotHash(COMPOSITION_CORE),
};

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    ),
  );
});

describe("AC-10G assistant Schedule lifecycle scope journal", () => {
  it("persists target recovery evidence and exactly replays prepare, commit and abort across restart", async () => {
    const { database, databasePath, scopes } = await fixture("restart");
    const prepare = projectPrepare({
      idempotencyKey: "scope:prepare:archive",
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      operationIntentHash: "1".repeat(64),
      action: "archive",
      targetEligible: false,
    });
    const prepared = scopes.prepare(prepare);
    expect(prepared).toMatchObject({
      replayed: false,
      scope: {
        state: "preparing",
        version: 1,
        pending: {
          targetEligibilityHash: TARGET_HASH,
          targetEligible: false,
          previous: {
            state: "active",
            eligibilityHash: SOURCE_HASH,
            eligible: true,
          },
        },
      },
    });
    expect(scopes.pending()).toMatchObject({
      scopes: [{ scopeId: PROJECT_ID, state: "preparing" }],
    });
    expect(scopes.status({ operationId: prepare.operationId })).toMatchObject({
      operation: {
        resolution: "preparing",
        operationIntentHash: prepare.operationIntentHash,
        preparedScope: {
          pending: {
            targetEligibilityHash: TARGET_HASH,
            targetEligible: false,
          },
        },
      },
    });
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleScopeJournal(restartedDatabase);
    expect(restarted.prepare({
      ...prepare,
      timestamp: "2026-08-05T00:05:00.000Z",
    })).toEqual({ ...prepared, replayed: true });

    const commit = {
      idempotencyKey: "scope:commit:archive",
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
      operationId: prepare.operationId,
      operationIntentHash: prepare.operationIntentHash,
      expectedVersion: 1,
      committedStoreUpdatedAt: COMMITTED_AT,
      committedEligibilityHash: TARGET_HASH,
      committedEligible: false,
      timestamp: "2026-08-05T00:01:05.000Z",
    };
    const committed = restarted.commit(commit);
    expect(committed).toMatchObject({
      replayed: false,
      scope: {
        state: "archived",
        version: 2,
        eligibilityHash: TARGET_HASH,
        eligible: false,
      },
    });
    expect(restarted.commit({
      ...commit,
      timestamp: "2026-08-05T00:06:00.000Z",
    })).toEqual({ ...committed, replayed: true });
    expect(restarted.status({ operationId: prepare.operationId }))
      .toMatchObject({
        operation: {
          resolution: "committed",
          preparedScope: { version: 1, state: "preparing" },
          resultingScope: { version: 2, state: "archived" },
        },
      });
    expect(() => restarted.commit({
      ...commit,
      committedEligibilityHash: THIRD_HASH,
    })).toThrow(/different payload/iu);

    const restore = projectPrepare({
      idempotencyKey: "scope:prepare:restore",
      operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      operationIntentHash: "2".repeat(64),
      action: "restore",
      expectedStoreUpdatedAt: COMMITTED_AT,
      sourceEligibilityHash: TARGET_HASH,
      sourceEligible: false,
      sourceState: "archived",
      targetEligibilityHash: THIRD_HASH,
      targetEligible: true,
      timestamp: "2026-08-05T00:02:00.000Z",
    });
    const restoring = restarted.prepare(restore);
    const abort = {
      idempotencyKey: "scope:abort:restore",
      scopeKind: "project" as const,
      projectId: PROJECT_ID,
      operationId: restore.operationId,
      operationIntentHash: restore.operationIntentHash,
      expectedVersion: restoring.scope.version,
      timestamp: "2026-08-05T00:02:05.000Z",
    };
    const aborted = restarted.abort(abort);
    expect(aborted).toMatchObject({
      scope: {
        state: "archived",
        version: 4,
        eligibilityHash: TARGET_HASH,
        eligible: false,
      },
    });
    expect(restarted.abort({
      ...abort,
      timestamp: "2026-08-05T00:07:00.000Z",
    })).toEqual({ ...aborted, replayed: true });
    expect(restarted.status({ operationId: restore.operationId }))
      .toMatchObject({
        operation: {
          resolution: "aborted",
          preparedScope: { version: 3, state: "preparing" },
          resultingScope: { version: 4, state: "archived" },
        },
      });
    expect(restarted.pending()).toEqual({ scopes: [] });
    expect(() => restarted.prepare({
      ...restore,
      idempotencyKey: "scope:prepare:operation-reuse",
      timestamp: "2026-08-05T00:08:00.000Z",
    })).toThrow(/operation ID was already used/iu);
    restartedDatabase.close();
  });

  it("keeps a target mismatch pending and rejects overlapping Project and Thread fences", async () => {
    const { database, scopes } = await fixture("hierarchy");
    const thread = scopes.prepare(threadPrepare({
      idempotencyKey: "scope:prepare:thread-move",
      operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      operationIntentHash: "3".repeat(64),
      action: "move",
      targetProjectId: OTHER_PROJECT_ID,
    }));
    expect(() => scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:overlapping-project",
      operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      operationIntentHash: "4".repeat(64),
    }))).toThrow(/overlapping/iu);
    expect(() => scopes.commit({
      idempotencyKey: "scope:commit:wrong-target",
      scopeKind: "thread",
      threadId: THREAD_ID,
      operationId: thread.scope.pending!.operationId,
      operationIntentHash: thread.scope.pending!.operationIntentHash,
      expectedVersion: thread.scope.version,
      committedProjectId: OTHER_PROJECT_ID,
      committedStoreUpdatedAt: COMMITTED_AT,
      committedEligibilityHash: THIRD_HASH,
      committedEligible: true,
      timestamp: COMMITTED_AT,
    })).toThrow(/target commitment changed/iu);
    expect(scopes.get({ scopeKind: "thread", threadId: THREAD_ID }))
      .toMatchObject({ state: "preparing", version: 1 });
    scopes.abort({
      idempotencyKey: "scope:abort:thread-move",
      scopeKind: "thread",
      threadId: THREAD_ID,
      operationId: thread.scope.pending!.operationId,
      operationIntentHash: thread.scope.pending!.operationIntentHash,
      expectedVersion: thread.scope.version,
      timestamp: COMMITTED_AT,
    });
    const nonMove = scopes.prepare(threadPrepare({
      idempotencyKey: "scope:prepare:thread-non-move",
      operationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      operationIntentHash: "e".repeat(64),
      action: "eligibility-update",
      timestamp: "2026-08-05T00:02:00.000Z",
    }));
    expect(() => scopes.commit({
      idempotencyKey: "scope:commit:thread-non-move-wrong-project",
      scopeKind: "thread",
      threadId: THREAD_ID,
      operationId: nonMove.scope.pending!.operationId,
      operationIntentHash: nonMove.scope.pending!.operationIntentHash,
      expectedVersion: nonMove.scope.version,
      committedProjectId: OTHER_PROJECT_ID,
      committedStoreUpdatedAt: "2026-08-05T00:02:05.000Z",
      committedEligibilityHash: TARGET_HASH,
      committedEligible: true,
      timestamp: "2026-08-05T00:02:05.000Z",
    })).toThrow(/prepared relationship/iu);
    scopes.abort({
      idempotencyKey: "scope:abort:thread-non-move",
      scopeKind: "thread",
      threadId: THREAD_ID,
      operationId: nonMove.scope.pending!.operationId,
      operationIntentHash: nonMove.scope.pending!.operationIntentHash,
      expectedVersion: nonMove.scope.version,
      timestamp: "2026-08-05T00:02:10.000Z",
    });
    database.close();
  });

  it("uses Store revision for recovery without coupling eligibility to unrelated metadata touches", async () => {
    const { database, scopes } = await fixture("metadata-touch");
    const initial = scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:initial-sync",
      operationId: "10101010-1010-4010-8010-101010101010",
      operationIntentHash: "a".repeat(64),
    }));
    scopes.commit({
      idempotencyKey: "scope:commit:initial-sync",
      scopeKind: "project",
      projectId: PROJECT_ID,
      operationId: initial.scope.pending!.operationId,
      operationIntentHash: initial.scope.pending!.operationIntentHash,
      expectedVersion: initial.scope.version,
      committedStoreUpdatedAt: COMMITTED_AT,
      committedEligibilityHash: TARGET_HASH,
      committedEligible: true,
      timestamp: COMMITTED_AT,
    });

    const metadataUpdatedAt = "2026-08-05T00:03:00.000Z";
    const changed = scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:after-metadata-touch",
      operationId: "20202020-2020-4020-8020-202020202020",
      operationIntentHash: "b".repeat(64),
      expectedStoreUpdatedAt: metadataUpdatedAt,
      sourceEligibilityHash: TARGET_HASH,
      targetEligibilityHash: THIRD_HASH,
      timestamp: "2026-08-05T00:03:05.000Z",
    }));
    expect(changed.scope.pending?.previous).toMatchObject({
      eligibilityHash: TARGET_HASH,
      storeUpdatedAt: metadataUpdatedAt,
    });
    const aborted = scopes.abort({
      idempotencyKey: "scope:abort:after-metadata-touch",
      scopeKind: "project",
      projectId: PROJECT_ID,
      operationId: changed.scope.pending!.operationId,
      operationIntentHash: changed.scope.pending!.operationIntentHash,
      expectedVersion: changed.scope.version,
      timestamp: "2026-08-05T00:03:10.000Z",
    });
    expect(aborted.scope).toMatchObject({
      state: "active",
      eligibilityHash: TARGET_HASH,
      storeUpdatedAt: metadataUpdatedAt,
    });
    database.close();
  });

  it("restores an archived source when a first-seen delete is aborted after restart", async () => {
    const { database, databasePath, scopes } = await fixture(
      "archived-delete-abort",
    );
    const prepare = projectPrepare({
      idempotencyKey: "scope:prepare:archived-delete",
      operationId: "edededed-eded-4ded-8ded-edededededed",
      operationIntentHash: "f".repeat(64),
      action: "delete",
      sourceState: "archived",
      sourceEligible: false,
      targetEligible: false,
    });
    const prepared = scopes.prepare(prepare);
    expect(prepared.scope.pending?.previous).toMatchObject({
      state: "archived",
      eligible: false,
    });
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleScopeJournal(restartedDatabase);
    const aborted = restarted.abort({
      idempotencyKey: "scope:abort:archived-delete",
      scopeKind: "project",
      projectId: PROJECT_ID,
      operationId: prepare.operationId,
      operationIntentHash: prepare.operationIntentHash,
      expectedVersion: prepared.scope.version,
      timestamp: COMMITTED_AT,
    });
    expect(aborted.scope).toMatchObject({
      state: "archived",
      eligible: false,
      eligibilityHash: SOURCE_HASH,
    });
    restartedDatabase.close();
  });

  it("paginates pending recovery work without starving later scope keys", async () => {
    const { database, databasePath, scopes } = await fixture("pending-page");
    const projectIds = Array.from({ length: 501 }, (_, index) =>
      `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`);
    projectIds.forEach((projectId, index) => {
      scopes.prepare(projectPrepare({
        projectId,
        idempotencyKey: `scope:prepare:page-${index}`,
        operationId: `${index.toString(16).padStart(8, "0")}-2222-4222-8222-222222222222`,
        operationIntentHash: index.toString(16).padStart(64, "0"),
      }));
    });
    const first = scopes.pending({ limit: 500 });
    expect(first.scopes).toHaveLength(500);
    expect(first.nextCursor).toBeDefined();
    database.close();

    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restarted = new AssistantScheduleScopeJournal(restartedDatabase);
    const second = restarted.pending({
      limit: 500,
      afterScopeKey: first.nextCursor,
    });
    expect(second.scopes).toHaveLength(1);
    expect(second).not.toHaveProperty("nextCursor");
    expect([
      ...first.scopes.map((scope) => scope.scopeId),
      ...second.scopes.map((scope) => scope.scopeId),
    ].sort()).toEqual([...projectIds].sort());
    restartedDatabase.close();
  });

  it("checks all active or paused Schedules and rolls a rejected prepare back cleanly", async () => {
    const { database, scopes } = await fixture("exhaustive");
    const schedules = new AssistantScheduleJournal(database);
    for (let index = 0; index <= 500; index += 1) {
      const projectId = index === 500 ? PROJECT_ID : OTHER_PROJECT_ID;
      schedules.create({
        idempotencyKey: `schedule:create:scope-${index}`,
        scheduleId: `schedule:scope-${String(index).padStart(3, "0")}`,
        displayName: `Scope ${index}`,
        projectId,
        threadId: THREAD_ID,
        request: REQUEST,
        scopeCommitment: legacyCommitment(projectId),
        trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
        misfirePolicy: "skip",
        timestamp: SOURCE_UPDATED_AT,
      });
    }
    const prepare = projectPrepare({
      idempotencyKey: "scope:prepare:after-five-hundred",
      operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      operationIntentHash: "5".repeat(64),
    });
    expect(() => scopes.prepare(prepare)).toThrow(/active or paused/iu);
    expect(scopes.get({ scopeKind: "project", projectId: PROJECT_ID }))
      .toBeUndefined();

    const blocker = schedules.get("schedule:scope-500")!;
    schedules.archive({
      idempotencyKey: "schedule:archive:scope-500",
      scheduleId: blocker.scheduleId,
      expectedVersion: blocker.version,
      timestamp: PREPARED_AT,
    });
    expect(scopes.prepare(prepare)).toMatchObject({
      scope: { state: "preparing", version: 1 },
    });
    database.close();
  });

  it("treats queued Schedule work as a blocker after its Schedule is archived", async () => {
    const { database, scopes } = await fixture("job-blocker");
    const schedules = new AssistantScheduleJournal(database);
    const created = schedules.create({
      idempotencyKey: "schedule:create:archived-job",
      scheduleId: "schedule:archived-job",
      displayName: "Archived job",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: legacyCommitment(PROJECT_ID),
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    schedules.archive({
      idempotencyKey: "schedule:archive:archived-job",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: PREPARED_AT,
    });
    database.enqueueJob({
      jobId: "job:archived-schedule-work",
      jobType: "assistant.schedule.execute",
      payload: {
        schemaVersion: 1,
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
      },
      availableAtMs: Date.parse(SOURCE_UPDATED_AT),
    });
    expect(() => scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:queued-job",
      operationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      operationIntentHash: "6".repeat(64),
    }))).toThrow(/queued or running/iu);
    expect(scopes.get({ scopeKind: "project", projectId: PROJECT_ID }))
      .toBeUndefined();
    const lease = database.acquireLease(
      "scheduler",
      "host-running-blocker",
      60_000,
      Date.parse(SOURCE_UPDATED_AT),
    );
    expect(database.claimJob({
      jobId: "job:archived-schedule-work",
      schedulerLeaseName: "scheduler",
      ownerId: "host-running-blocker",
      epoch: lease.epoch!,
      nowMs: Date.parse(SOURCE_UPDATED_AT),
    })).toMatchObject({ state: "running" });
    expect(() => scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:running-job",
      operationId: "abababab-abab-4bab-8bab-abababababab",
      operationIntentHash: "d".repeat(64),
    }))).toThrow(/queued or running/iu);
    database.close();
  });
});

describe("AC-10G assistant Schedule scope guard", () => {
  it("does not dispatch a persisted legacy active Schedule without a commitment", async () => {
    const { database, databasePath } = await fixture("legacy-due");
    const schedules = new AssistantScheduleJournal(database);
    const created = schedules.create({
      idempotencyKey: "schedule:create:legacy-due",
      scheduleId: "schedule:legacy-due",
      displayName: "Legacy due",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      composition: COMPOSITION,
      scopeCommitment: legacyCommitment(PROJECT_ID),
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    const active = schedules.activate({
      idempotencyKey: "schedule:activate:legacy-due",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: SOURCE_UPDATED_AT,
    });
    const healthyCreated = schedules.create({
      idempotencyKey: "schedule:create:zz-healthy-due",
      scheduleId: "schedule:zz-healthy-due",
      displayName: "Healthy due",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      composition: COMPOSITION,
      scopeCommitment: legacyCommitment(PROJECT_ID),
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    const healthy = schedules.activate({
      idempotencyKey: "schedule:activate:zz-healthy-due",
      scheduleId: healthyCreated.schedule.scheduleId,
      expectedVersion: healthyCreated.schedule.version,
      timestamp: SOURCE_UPDATED_AT,
    });
    const legacy = { ...active.schedule };
    delete legacy.scopeCommitment;
    database.close();
    const raw = new RawDatabase(databasePath);
    raw.prepare(
      `UPDATE aggregate_states
       SET payload_json = ?
       WHERE aggregate_type = 'assistant-schedule' AND aggregate_id = ?`,
    ).run(JSON.stringify(legacy), legacy.scheduleId);
    raw.close();
    const restartedDatabase = new AgentHostDatabase(databasePath);
    const restartedSchedules = new AssistantScheduleJournal(
      restartedDatabase,
    );
    const lease = restartedDatabase.acquireLease(
      "scheduler",
      "host-legacy-due",
      60_000,
      Date.parse("2026-08-06T00:00:01.000Z"),
    );
    const blocked = restartedSchedules.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-legacy-due",
      schedulerEpoch: lease.epoch!,
      now: "2026-08-06T00:00:01.000Z",
    });
    expect(blocked).toMatchObject([
      {
        outcome: "scope-blocked",
        schedule: {
          state: "paused",
          version: active.schedule.version + 1,
          lastOutcome: "scope-blocked",
        },
      },
      {
        outcome: "dispatched",
        schedule: {
          scheduleId: healthy.schedule.scheduleId,
          version: healthy.schedule.version + 1,
        },
        job: { state: "queued" },
      },
    ]);
    expect(restartedSchedules.get(active.schedule.scheduleId)).toMatchObject({
      state: "paused",
      version: active.schedule.version + 1,
    });
    restartedDatabase.close();
  });

  it("fails closed for missing or stale commitments on every executable Schedule transition", async () => {
    const { database, scopes } = await fixture("transition-guards");
    const schedules = new AssistantScheduleJournal(database);
    expect(() => schedules.create({
      idempotencyKey: "schedule:create:missing-commitment",
      scheduleId: "schedule:missing-commitment",
      displayName: "Missing commitment",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    })).toThrow(/commitment is missing/iu);

    const commitment = installOpenScopes(scopes);
    const created = schedules.create({
      idempotencyKey: "schedule:create:guarded",
      scheduleId: "schedule:guarded",
      displayName: "Guarded",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      composition: COMPOSITION,
      scopeCommitment: commitment,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    const updated = schedules.update({
      idempotencyKey: "schedule:update:guarded",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      displayName: "Guarded updated",
      timestamp: "2026-08-05T00:02:00.000Z",
    });
    const active = schedules.activate({
      idempotencyKey: "schedule:activate:guarded",
      scheduleId: updated.schedule.scheduleId,
      expectedVersion: updated.schedule.version,
      timestamp: "2026-08-05T00:02:10.000Z",
    });
    forceProjectScopeGeneration(database, scopes);

    expect(() => schedules.recordDispatch({
      idempotencyKey: "schedule:dispatch:stale-scope",
      scheduleId: active.schedule.scheduleId,
      expectedVersion: active.schedule.version,
      scheduledFor: active.schedule.nextRunAt!,
      timestamp: "2026-08-06T00:00:01.000Z",
    })).toThrow(/scope is unavailable or changed/iu);
    const lease = database.acquireLease(
      "scheduler",
      "host-scope-guard",
      60_000,
      Date.parse("2026-08-06T00:00:01.000Z"),
    );
    const blocked = schedules.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-scope-guard",
      schedulerEpoch: lease.epoch!,
      now: "2026-08-06T00:00:01.000Z",
    });
    expect(blocked).toMatchObject([{
      outcome: "scope-blocked",
      schedule: { state: "paused", lastOutcome: "scope-blocked" },
    }]);
    expect(schedules.get(active.schedule.scheduleId)).toMatchObject({
      state: "paused",
      version: active.schedule.version + 1,
    });

    const paused = blocked[0];
    expect(() => schedules.update({
      idempotencyKey: "schedule:update:stale-scope",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: paused.schedule.version,
      displayName: "Must not update",
      timestamp: "2026-08-06T00:00:03.000Z",
    })).toThrow(/scope is unavailable or changed/iu);
    expect(() => schedules.activate({
      idempotencyKey: "schedule:activate:stale-scope",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-06T00:00:04.000Z",
    })).toThrow(/scope is unavailable or changed/iu);
    expect(schedules.archive({
      idempotencyKey: "schedule:archive:stale-scope",
      scheduleId: paused.schedule.scheduleId,
      expectedVersion: paused.schedule.version,
      timestamp: "2026-08-06T00:00:05.000Z",
    })).toMatchObject({ schedule: { state: "archived" } });
    database.close();
  });

  it("attributes a resumed activation to the exact scope-blocked pause boundary", async () => {
    const { database, scopes } = await fixture("resume-provenance");
    const schedules = new AssistantScheduleJournal(database);
    const commitment = installOpenScopes(scopes);
    const created = schedules.create({
      idempotencyKey: "schedule:create:scope-resume-provenance",
      scheduleId: "schedule:scope-resume-provenance",
      displayName: "Scope resume provenance",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      composition: COMPOSITION,
      scopeCommitment: commitment,
      trigger: {
        kind: "daily",
        localTime: "09:00",
        timeZone: "Asia/Seoul",
      },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    const active = schedules.activate({
      idempotencyKey: "schedule:activate:scope-resume-provenance:first",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: SOURCE_UPDATED_AT,
    });
    forceProjectScopeGeneration(database, scopes);
    const lease = database.acquireLease(
      "scheduler",
      "host-scope-resume-provenance",
      60_000,
      Date.parse("2026-08-06T00:00:01.000Z"),
    );
    const blocked = schedules.dispatchDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-scope-resume-provenance",
      schedulerEpoch: lease.epoch!,
      now: "2026-08-06T00:00:01.000Z",
    })[0]!;
    expect(blocked).toMatchObject({
      outcome: "scope-blocked",
      schedule: { state: "paused", version: active.schedule.version + 1 },
    });

    const projectScope = scopes.get({
      scopeKind: "project",
      projectId: PROJECT_ID,
    })!;
    const threadScope = scopes.get({
      scopeKind: "thread",
      threadId: THREAD_ID,
    })!;
    const resumed = schedules.activate({
      idempotencyKey: "schedule:activate:scope-resume-provenance:second",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: blocked.schedule.version,
      scopeCommitment: {
        project: {
          version: projectScope.version,
          eligibilityHash: projectScope.eligibilityHash,
        },
        thread: {
          version: threadScope.version,
          eligibilityHash: threadScope.eligibilityHash,
          projectId: PROJECT_ID,
        },
      },
      timestamp: "2026-08-06T00:00:02.000Z",
    });
    const history = schedules.historyPage({
      scheduleId: created.schedule.scheduleId,
      limit: 10,
    }).entries;
    const blockedEntry = history.find(
      (entry) => entry.scheduleVersion === blocked.schedule.version,
    )!;
    expect(history.find(
      (entry) => entry.scheduleVersion === resumed.schedule.version,
    )).toMatchObject({
      action: "activated",
      activation: {
        kind: "resume",
        activationOrdinal: 2,
        resumedFromVersion: blocked.schedule.version,
        pauseVersion: blocked.schedule.version,
        pausedAt: blockedEntry.occurredAt,
        pauseCause: "scope-blocked",
      },
    });
    database.close();
  });

  it("orders lifecycle prepare and Schedule create without a race escape", async () => {
    const first = await fixture("create-first");
    const firstSchedules = new AssistantScheduleJournal(first.database);
    firstSchedules.create({
      idempotencyKey: "schedule:create:wins-first",
      scheduleId: "schedule:wins-first",
      displayName: "Schedule wins first",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: legacyCommitment(PROJECT_ID),
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    expect(() => first.scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:loses-second",
      operationId: "12345678-1234-4234-8234-1234567890ab",
      operationIntentHash: "7".repeat(64),
    }))).toThrow(/active or paused/iu);
    first.database.close();

    const second = await fixture("fence-first");
    const secondSchedules = new AssistantScheduleJournal(second.database);
    second.scopes.prepare(projectPrepare({
      idempotencyKey: "scope:prepare:wins-first",
      operationId: "12345678-1234-4234-8234-1234567890ac",
      operationIntentHash: "8".repeat(64),
    }));
    expect(() => secondSchedules.create({
      idempotencyKey: "schedule:create:loses-second",
      scheduleId: "schedule:loses-second",
      displayName: "Fence wins first",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: {
        project: { version: 1, eligibilityHash: SOURCE_HASH },
        thread: {
          version: 0,
          eligibilityHash: SOURCE_HASH,
          projectId: PROJECT_ID,
        },
      },
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    })).toThrow(/unavailable or changed/iu);
    second.database.close();
  });

  it("rejects generic Schedule namespace writes while retaining pause/archive release paths", async () => {
    const { database } = await fixture("namespace");
    expect(() => database.transitionState({
      aggregateType: "assistant-schedule",
      aggregateId: "schedule:bypass",
      expectedVersion: 0,
      nextState: "paused",
      statePayload: {},
      eventType: "assistant.schedule.created",
      eventPayload: {},
      idempotencyKey: "schedule:bypass:generic",
      commandPayload: {},
    })).toThrow(/namespace is reserved/iu);
    expect(() => database.transitionState({
      aggregateType: "assistant-schedule-scope",
      aggregateId: `project:${PROJECT_ID}`,
      expectedVersion: 0,
      nextState: "preparing",
      statePayload: {},
      eventType: "assistant.schedule.scope.prepared",
      eventPayload: {},
      idempotencyKey: "scope:bypass:generic",
      commandPayload: {},
    })).toThrow(/namespace is reserved/iu);

    const schedules = new AssistantScheduleJournal(database);
    const created = schedules.create({
      idempotencyKey: "schedule:create:release-path",
      scheduleId: "schedule:release-path",
      displayName: "Release path",
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      request: REQUEST,
      scopeCommitment: legacyCommitment(PROJECT_ID),
      trigger: { kind: "once", at: "2099-01-01T00:00:00.000Z" },
      misfirePolicy: "skip",
      timestamp: SOURCE_UPDATED_AT,
    });
    expect(() => database.transitionAssistantScheduleReleaseState({
      aggregateType: "assistant-schedule",
      aggregateId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      nextState: "archived",
      statePayload: {
        ...created.schedule,
        version: created.schedule.version + 1,
        state: "archived",
        projectId: OTHER_PROJECT_ID,
        updatedAt: PREPARED_AT,
      },
      eventType: "assistant.schedule.archived",
      eventPayload: {},
      idempotencyKey: "schedule:archive:binding-bypass",
      commandPayload: { action: "binding-bypass" },
    })).toThrow(/execution bindings/iu);
    expect(() => database.transitionAssistantScheduleScopeBlockedState({
      schedulerLeaseName: "scheduler",
      ownerId: "host-scope-blocked-bypass",
      schedulerEpoch: 1,
      nowMs: Date.parse(PREPARED_AT),
      transition: {
        aggregateType: "assistant-schedule",
        aggregateId: created.schedule.scheduleId,
        expectedVersion: created.schedule.version,
        nextState: "paused",
        statePayload: created.schedule,
        eventType: "assistant.schedule.scope-blocked",
        eventPayload: {},
        idempotencyKey: "schedule:scope-blocked:queue-bypass",
        commandPayload: {},
      },
      queueJob: {
        jobId: "job:scope-blocked-bypass",
        jobType: "assistant.schedule.dispatch",
        payload: { projectId: PROJECT_ID, threadId: THREAD_ID },
      },
    })).toThrow(/without enqueueing/iu);
    expect(schedules.archive({
      idempotencyKey: "schedule:archive:release-path",
      scheduleId: created.schedule.scheduleId,
      expectedVersion: created.schedule.version,
      timestamp: PREPARED_AT,
    })).toMatchObject({ schedule: { state: "archived" } });
    database.close();
  });
});

async function fixture(suffix: string) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), `ari-schedule-scope-${suffix}-`),
  );
  directories.push(directory);
  const databasePath = path.join(directory, "host.sqlite");
  const database = new AgentHostDatabase(databasePath);
  return {
    database,
    databasePath,
    scopes: new AssistantScheduleScopeJournal(database),
  };
}

function projectPrepare(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "scope:prepare:project",
    scopeKind: "project" as const,
    projectId: PROJECT_ID,
    operationId: "99999999-9999-4999-8999-999999999999",
    operationIntentHash: "9".repeat(64),
    action: "eligibility-update" as const,
    expectedStoreUpdatedAt: SOURCE_UPDATED_AT,
    sourceEligibilityHash: SOURCE_HASH,
    sourceEligible: true,
    sourceState: "active" as const,
    targetEligibilityHash: TARGET_HASH,
    targetEligible: true,
    timestamp: PREPARED_AT,
    ...overrides,
  };
}

function threadPrepare(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "scope:prepare:thread",
    scopeKind: "thread" as const,
    threadId: THREAD_ID,
    sourceProjectId: PROJECT_ID,
    operationId: "88888888-8888-4888-8888-888888888888",
    operationIntentHash: "8".repeat(64),
    action: "eligibility-update" as const,
    expectedStoreUpdatedAt: SOURCE_UPDATED_AT,
    sourceEligibilityHash: SOURCE_HASH,
    sourceEligible: true,
    sourceState: "active" as const,
    targetEligibilityHash: TARGET_HASH,
    targetEligible: true,
    timestamp: PREPARED_AT,
    ...overrides,
  };
}

function legacyCommitment(projectId: string) {
  return {
    project: { version: 0, eligibilityHash: SOURCE_HASH },
    thread: {
      version: 0,
      eligibilityHash: SOURCE_HASH,
      projectId,
    },
  };
}

function installOpenScopes(scopes: AssistantScheduleScopeJournal) {
  const project = scopes.prepare(projectPrepare({
    idempotencyKey: "scope:prepare:open-project",
    operationId: "60606060-6060-4060-8060-606060606060",
    operationIntentHash: "6".repeat(64),
  }));
  const openProject = scopes.commit({
    idempotencyKey: "scope:commit:open-project",
    scopeKind: "project",
    projectId: PROJECT_ID,
    operationId: project.scope.pending!.operationId,
    operationIntentHash: project.scope.pending!.operationIntentHash,
    expectedVersion: project.scope.version,
    committedStoreUpdatedAt: COMMITTED_AT,
    committedEligibilityHash: TARGET_HASH,
    committedEligible: true,
    timestamp: COMMITTED_AT,
  });
  const thread = scopes.prepare(threadPrepare({
    idempotencyKey: "scope:prepare:open-thread",
    operationId: "70707070-7070-4070-8070-707070707070",
    operationIntentHash: "7".repeat(64),
    expectedStoreUpdatedAt: COMMITTED_AT,
    targetEligibilityHash: THIRD_HASH,
  }));
  const openThread = scopes.commit({
    idempotencyKey: "scope:commit:open-thread",
    scopeKind: "thread",
    threadId: THREAD_ID,
    operationId: thread.scope.pending!.operationId,
    operationIntentHash: thread.scope.pending!.operationIntentHash,
    expectedVersion: thread.scope.version,
    committedProjectId: PROJECT_ID,
    committedStoreUpdatedAt: COMMITTED_AT,
    committedEligibilityHash: THIRD_HASH,
    committedEligible: true,
    timestamp: COMMITTED_AT,
  });
  return {
    project: {
      version: openProject.scope.version,
      eligibilityHash: openProject.scope.eligibilityHash,
    },
    thread: {
      version: openThread.scope.version,
      eligibilityHash: openThread.scope.eligibilityHash,
      projectId: PROJECT_ID,
    },
  };
}

function forceProjectScopeGeneration(
  database: AgentHostDatabase,
  scopes: AssistantScheduleScopeJournal,
) {
  const current = scopes.get({
    scopeKind: "project",
    projectId: PROJECT_ID,
  })!;
  database.transitionAssistantScheduleScopeState({
    aggregateType: "assistant-schedule-scope",
    aggregateId: `project:${PROJECT_ID}`,
    expectedVersion: current.version,
    nextState: "active",
    statePayload: {
      ...current,
      version: current.version + 1,
      eligibilityHash: THIRD_HASH,
      updatedAt: "2026-08-05T00:03:00.000Z",
    },
    eventType: "assistant.schedule.scope.test-generation-changed",
    eventPayload: { scopeKind: "project", scopeId: PROJECT_ID },
    idempotencyKey: "scope:test:generation-change",
    commandPayload: { action: "test-generation-change", projectId: PROJECT_ID },
  });
}

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { AgentPackageCatalogJournal } from "../custom-agent/package-catalog-journal";
import {
  DURABLE_SYNTHESIS_TASK_ID,
  DURABLE_VERIFICATION_TASK_ID,
  durableTaskId,
} from "../orchestration/durable-work-graph";
import { scheduledWorkPlanTaskId } from "../orchestration/scheduled-work-contract";
import { AssistantScheduleJournal } from "./assistant-schedule-journal";
import { AssistantScheduleWorkComposer } from "./assistant-schedule-work-composer";
import { assistantSchedulePolicySnapshotHash } from "./assistant-schedule-policy";
import {
  ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
  assistantScheduleExecutionJobSchema,
} from "./assistant-schedule-protocol";

const directories: string[] = [];
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const THREAD_ID = "22222222-2222-4222-8222-222222222222";
const REQUEST = {
  blobRef: `blobs/sha256/aa/${"a".repeat(64)}`,
  sha256: "a".repeat(64),
  byteCount: 128,
};
const SCOPE_COMMITMENT = {
  project: { version: 0, eligibilityHash: "6".repeat(64) },
  thread: {
    version: 0,
    eligibilityHash: "7".repeat(64),
    projectId: PROJECT_ID,
  },
};

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("AC-10D scheduled Work composition", () => {
  it("pins evaluated Agent/model/policy/budget snapshots into one approved durable Run", async () => {
    const { database, schedules, composer } = await fixture();
    const research = publishPackage(database, "ari.research", "agent:research", "b".repeat(64));
    const tester = publishPackage(database, "ari.test", "agent:test", "f".repeat(64));
    const architect = publishPackage(database, "ari.architecture", "agent:architecture", "9".repeat(64));
    const usageMonitor = publishPackage(database, "ari.usage", "agent:usage", "8".repeat(64));
    const deployer = publishPackage(database, "ari.deployment", "agent:deployment", "7".repeat(64));
    const verifier = publishPackage(database, "ari.verifier", "agent:verifier", "e".repeat(64));
    const main = publishPackage(database, "ari.main", "agent:main", "c".repeat(64));
    const composition = {
      schemaVersion: 3 as const,
      snapshotId: "snapshot:scheduled:one",
      policySnapshotHash: "d".repeat(64),
      routingPolicy: "balanced" as const,
      sensitivity: "confidential" as const,
      budgetLimitMicrousd: 50_000,
      assignments: [
        binding("researcher", research),
        binding("tester", tester),
        binding("architect", architect),
        binding("usage-monitor", usageMonitor),
        binding("deployer", deployer),
        binding("verifier", verifier),
        binding("main", main),
      ],
      publicIdentitySnapshot: {
        schemaVersion: 1 as const,
        assignments: [
          "researcher",
          "tester",
          "architect",
          "usage-monitor",
          "deployer",
          "verifier",
          "main",
        ].map((role) => ({
          role,
          agentDisplayName: `${role} Agent`,
          ownerKind: "provider" as const,
          ownerDisplayName: "Test Provider",
          modelDisplayName: "Test Model",
        })),
      },
      capturedAt: "2026-08-04T00:30:00.000Z",
    };
    const job = queueOccurrence(database, schedules, composition);
    database.enqueueJob({
      jobId: "unrelated:runtime-job",
      jobType: "runtime.session.start",
      payload: { sessionId: "runtime:unrelated" },
      recoveryPolicy: "interrupt",
      availableAtMs: Date.parse("2026-08-05T00:00:02.000Z"),
    });
    const lease = database.currentLease("scheduler", Date.parse("2026-08-05T00:00:02.000Z"));

    const result = composer.composeDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T00:00:02.000Z"),
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ jobId: job.jobId, state: "completed" });
    expect(database.getJob(job.jobId)).toMatchObject({ state: "completed", attemptCount: 1 });
    const snapshot = database.orchestrationJournalV8().snapshot(result[0].runId!);
    expect(snapshot?.run).toMatchObject({
      project_id: PROJECT_ID,
      thread_id: THREAD_ID,
      request_hash: REQUEST.sha256,
      policy_snapshot_hash: composition.policySnapshotHash,
      budget_limit_microusd: 50_000,
      state: "queued",
    });
    expect(snapshot?.plans).toHaveLength(1);
    expect(snapshot?.tasks).toHaveLength(7);
    expect(snapshot?.dependencies).toHaveLength(6);
    const specialistTaskId = durableTaskId(
      result[0].runId!,
      scheduledWorkPlanTaskId("researcher"),
    );
    const verificationTaskId = durableTaskId(
      result[0].runId!,
      DURABLE_VERIFICATION_TASK_ID,
    );
    const synthesisTaskId = durableTaskId(
      result[0].runId!,
      DURABLE_SYNTHESIS_TASK_ID,
    );
    expect(snapshot?.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ task_id: specialistTaskId, role: "researcher", privacy_class: "confidential" }),
      expect.objectContaining({ role: "tester", privacy_class: "confidential" }),
      expect.objectContaining({ role: "architect", privacy_class: "confidential" }),
      expect.objectContaining({ role: "usage-monitor", privacy_class: "confidential" }),
      expect.objectContaining({ role: "deployer", privacy_class: "confidential" }),
      expect.objectContaining({ task_id: verificationTaskId, role: "verifier", privacy_class: "confidential" }),
      expect.objectContaining({ task_id: synthesisTaskId, role: "synthesizer", privacy_class: "confidential" }),
    ]));
    expect(snapshot?.dependencies).toEqual(expect.arrayContaining([
      expect.objectContaining({
        task_id: verificationTaskId,
        depends_on_task_id: specialistTaskId,
      }),
      expect.objectContaining({
        task_id: synthesisTaskId,
        depends_on_task_id: verificationTaskId,
      }),
    ]));
    expect(snapshot?.tasks.map((task) => (task as { state: string }).state).sort())
      .toEqual(["blocked", "blocked", "ready", "ready", "ready", "ready", "ready"]);
    const executionJob = database.getJob(result[0].executionJobId!);
    expect(executionJob).toMatchObject({
      jobType: ASSISTANT_SCHEDULE_EXECUTION_JOB_TYPE,
      state: "queued",
      attemptCount: 0,
    });
    expect(assistantScheduleExecutionJobSchema.parse(executionJob?.payload))
      .toMatchObject({
        sourceJobId: job.jobId,
        runId: result[0].runId,
        projectId: PROJECT_ID,
        threadId: THREAD_ID,
        request: REQUEST,
        composition,
      });
    expect(JSON.stringify(executionJob)).not.toContain("scheduled request canary");
    expect(database.getJob("unrelated:runtime-job")).toMatchObject({
      state: "queued",
      attemptCount: 0,
    });
    expect(composer.composeDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T00:00:02.000Z"),
    })).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("scheduled request canary");
    database.close();
  });

  it("fails closed before Run creation when a pinned package is not evaluation-passed", async () => {
    const { database, schedules, composer } = await fixture();
    const invalid = publishCandidate(
      database,
      "ari.invalid",
      "agent:invalid",
      "4".repeat(64),
    );
    const verifier = publishPackage(
      database,
      "ari.verifier.invalid-case",
      "agent:verifier-invalid-case",
      "5".repeat(64),
    );
    const main = publishPackage(
      database,
      "ari.main.invalid-case",
      "agent:main-invalid-case",
      "6".repeat(64),
    );
    const job = queueOccurrence(database, schedules, {
      schemaVersion: 1,
      snapshotId: "snapshot:scheduled:invalid",
      policySnapshotHash: "f".repeat(64),
      routingPolicy: "quality",
      assignments: [
        binding("researcher", invalid),
        binding("verifier", verifier),
        binding("main", main),
      ],
      capturedAt: "2026-08-04T00:30:00.000Z",
    });
    const lease = database.currentLease("scheduler", Date.parse("2026-08-05T00:00:02.000Z"));

    expect(composer.composeDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T00:00:02.000Z"),
    })).toEqual([{ jobId: job.jobId, state: "failed" }]);
    expect(database.getJob(job.jobId)).toMatchObject({ state: "failed" });
    expect(database.orchestrationJournalV8().threadHistory(THREAD_ID)).toEqual([]);
    database.close();
  });

  it("rejects legacy role aliases before creating a durable Run", async () => {
    const { database, schedules } = await fixture();
    const research = publishPackage(database, "ari.legacy.research", "agent:legacy-research", "1".repeat(64));
    const verifier = publishPackage(database, "ari.legacy.verifier", "agent:legacy-verifier", "2".repeat(64));
    const main = publishPackage(database, "ari.legacy.main", "agent:legacy-main", "3".repeat(64));
    expect(() => queueOccurrence(database, schedules, {
      schemaVersion: 1,
      snapshotId: "snapshot:scheduled:legacy-role",
      policySnapshotHash: "7".repeat(64),
      routingPolicy: "balanced",
      assignments: [
        binding("research", research),
        binding("verifier", verifier),
        binding("main", main),
      ],
      capturedAt: "2026-08-04T00:30:00.000Z",
    })).toThrow(/unsupported or legacy Agent role/iu);
    expect(database.orchestrationJournalV8().threadHistory(THREAD_ID)).toEqual([]);
    database.close();
  });

  it("rejects a stale catalog revision even when the pinned digest remains published", async () => {
    const { database, schedules, composer } = await fixture();
    const research = publishPackage(database, "ari.stale.research", "agent:stale-research", "a".repeat(64));
    const verifier = publishPackage(database, "ari.stale.verifier", "agent:stale-verifier", "b".repeat(64));
    const main = publishPackage(database, "ari.stale.main", "agent:stale-main", "c".repeat(64));
    publishCandidateVersion(database, research.packageId, "agent:stale-research-next", "d".repeat(64), research.catalogVersion);
    const job = queueOccurrence(database, schedules, {
      schemaVersion: 1,
      snapshotId: "snapshot:scheduled:stale-catalog",
      policySnapshotHash: "e".repeat(64),
      routingPolicy: "balanced",
      assignments: [
        binding("researcher", research),
        binding("verifier", verifier),
        binding("main", main),
      ],
      capturedAt: "2026-08-04T00:30:00.000Z",
    });
    const lease = database.currentLease("scheduler", Date.parse("2026-08-05T00:00:02.000Z"));

    expect(composer.composeDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T00:00:02.000Z"),
    })).toEqual([{ jobId: job.jobId, state: "failed" }]);
    expect(database.orchestrationJournalV8().threadHistory(THREAD_ID)).toEqual([]);
    database.close();
  });

  it("rejects an evaluation-passed package after that exact digest is retired", async () => {
    const { database, schedules, composer } = await fixture();
    const original = publishPackage(database, "ari.retired.research", "agent:retired-research", "0".repeat(64));
    const retired = {
      ...original,
      catalogVersion: promoteReplacement(
        database,
        original,
        "agent:replacement-research",
        "1".repeat(64),
      ),
    };
    const verifier = publishPackage(database, "ari.retired.verifier", "agent:retired-verifier", "2".repeat(64));
    const main = publishPackage(database, "ari.retired.main", "agent:retired-main", "3".repeat(64));
    const job = queueOccurrence(database, schedules, {
      schemaVersion: 1,
      snapshotId: "snapshot:scheduled:retired-package",
      policySnapshotHash: "4".repeat(64),
      routingPolicy: "balanced",
      assignments: [
        binding("researcher", retired),
        binding("verifier", verifier),
        binding("main", main),
      ],
      capturedAt: "2026-08-04T00:30:00.000Z",
    });
    const lease = database.currentLease("scheduler", Date.parse("2026-08-05T00:00:02.000Z"));

    expect(composer.composeDue({
      schedulerLeaseName: "scheduler",
      ownerId: "host-a",
      schedulerEpoch: lease.epoch!,
      nowMs: Date.parse("2026-08-05T00:00:02.000Z"),
    })).toEqual([{ jobId: job.jobId, state: "failed" }]);
    expect(database.orchestrationJournalV8().threadHistory(THREAD_ID)).toEqual([]);
    database.close();
  });
});

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ari-schedule-work-"));
  directories.push(directory);
  const database = new AgentHostDatabase(path.join(directory, "host.sqlite"));
  return {
    database,
    schedules: new AssistantScheduleJournal(database),
    composer: new AssistantScheduleWorkComposer(database),
  };
}

function publishPackage(
  database: AgentHostDatabase,
  packageId: string,
  agentDefinitionId: string,
  digest: string,
) {
  const packages = new AgentPackageCatalogJournal(database);
  packages.publish({
    idempotencyKey: `package:publish:${packageId}`,
    expectedCatalogVersion: 0,
    package: {
      schemaVersion: 1,
      packageId,
      version: "1.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      sourceKind: "local-folder",
      agentDefinitionId,
      agentDefinitionRevision: 1,
      instructionsSha256: digest,
      instructionsBlobRef: `blobs/sha256/${digest.slice(0, 2)}/${digest}`,
      declaredRisk: "R1",
      workspaceAccess: "read",
      requestedTools: [],
      requestedRuntimeCapabilities: ["chat"],
      approvalId: randomUUID(),
      publishedAt: "2026-08-04T00:00:00.000Z",
    },
  });
  packages.recordEvaluation({
    idempotencyKey: `package:evaluate:${packageId}`,
    packageId,
    digestSha256: digest,
    expectedCatalogVersion: 1,
    evaluation: {
      status: "passed",
      evaluationId: `evaluation:${packageId}`,
      resultDigestSha256: "9".repeat(64),
      evaluatedAt: "2026-08-04T00:05:00.000Z",
    },
  });
  const promoted = packages.setDefault({
    idempotencyKey: `package:promote:${packageId}`,
    packageId,
    digestSha256: digest,
    expectedCatalogVersion: 2,
    action: "promote",
    approvalId: randomUUID(),
  });
  return {
    packageId,
    catalogVersion: promoted.catalog.catalogVersion,
    digest,
    agentDefinitionId,
    agentDefinitionRevision: 1,
  };
}

function publishCandidate(
  database: AgentHostDatabase,
  packageId: string,
  agentDefinitionId: string,
  digest: string,
) {
  publishCandidateVersion(database, packageId, agentDefinitionId, digest, 0);
  return {
    packageId,
    catalogVersion: 1,
    digest,
    agentDefinitionId,
    agentDefinitionRevision: 1,
  };
}

function publishCandidateVersion(
  database: AgentHostDatabase,
  packageId: string,
  agentDefinitionId: string,
  digest: string,
  expectedCatalogVersion: number,
) {
  const packages = new AgentPackageCatalogJournal(database);
  packages.publish({
    idempotencyKey: `package:publish:${packageId}:${digest.slice(0, 8)}`,
    expectedCatalogVersion,
    package: {
      schemaVersion: 1,
      packageId,
      version: expectedCatalogVersion === 0 ? "1.0.0" : "2.0.0",
      digestSha256: digest,
      publisherId: "publisher:local",
      sourceKind: "local-folder",
      agentDefinitionId,
      agentDefinitionRevision: 1,
      instructionsSha256: digest,
      instructionsBlobRef: `blobs/sha256/${digest.slice(0, 2)}/${digest}`,
      declaredRisk: "R1",
      workspaceAccess: "read",
      requestedTools: [],
      requestedRuntimeCapabilities: ["chat"],
      approvalId: randomUUID(),
      publishedAt: "2026-08-04T00:10:00.000Z",
    },
  });
}

function promoteReplacement(
  database: AgentHostDatabase,
  original: ReturnType<typeof publishPackage>,
  agentDefinitionId: string,
  digest: string,
): number {
  publishCandidateVersion(
    database,
    original.packageId,
    agentDefinitionId,
    digest,
    original.catalogVersion,
  );
  const packages = new AgentPackageCatalogJournal(database);
  packages.recordEvaluation({
    idempotencyKey: `package:evaluate:${original.packageId}:${digest.slice(0, 8)}`,
    packageId: original.packageId,
    digestSha256: digest,
    expectedCatalogVersion: original.catalogVersion + 1,
    evaluation: {
      status: "passed",
      evaluationId: `evaluation:${original.packageId}:replacement`,
      resultDigestSha256: "f".repeat(64),
      evaluatedAt: "2026-08-04T00:15:00.000Z",
    },
  });
  return packages.setDefault({
    idempotencyKey: `package:promote:${original.packageId}:${digest.slice(0, 8)}`,
    packageId: original.packageId,
    digestSha256: digest,
    expectedCatalogVersion: original.catalogVersion + 2,
    action: "promote",
    approvalId: randomUUID(),
  }).catalog.catalogVersion;
}

function binding(
  role: string,
  agent: {
    packageId: string;
    catalogVersion: number;
    digest: string;
    agentDefinitionId: string;
    agentDefinitionRevision: number;
  },
) {
  return {
    role,
    agentDefinitionId: agent.agentDefinitionId,
    agentDefinitionRevision: agent.agentDefinitionRevision,
    packageId: agent.packageId,
    packageCatalogVersion: agent.catalogVersion,
    packageDigestSha256: agent.digest,
    providerConnectionId: `provider:${role}`,
    providerConnectionRevision: 1,
    modelProfileId: `model:${role}`,
    modelProfileRevision: 1,
    reasoningEffort: "medium" as const,
    permissionPolicyId: `policy:${role}`,
    permissionPolicyHash: "8".repeat(64),
  };
}

function queueOccurrence(
  database: AgentHostDatabase,
  schedules: AssistantScheduleJournal,
  composition: Parameters<AssistantScheduleJournal["create"]>[0]["composition"],
) {
  composition!.policySnapshotHash =
    assistantSchedulePolicySnapshotHash(composition!);
  const created = schedules.create({
    idempotencyKey: `schedule:create:${composition!.snapshotId}`,
    scheduleId: `schedule:${composition!.snapshotId.replaceAll(":", "-")}`,
    displayName: "Scheduled Work",
    projectId: PROJECT_ID,
    threadId: THREAD_ID,
    request: REQUEST,
    scopeCommitment: SCOPE_COMMITMENT,
    composition,
    trigger: { kind: "daily", localTime: "09:00", timeZone: "Asia/Seoul" },
    misfirePolicy: "run-once",
    timestamp: "2026-08-04T00:30:00.000Z",
  });
  schedules.activate({
    idempotencyKey: `schedule:activate:${composition!.snapshotId}`,
    scheduleId: created.schedule.scheduleId,
    expectedVersion: 1,
    timestamp: "2026-08-04T00:30:00.000Z",
  });
  const now = "2026-08-05T00:00:02.000Z";
  const lease = database.acquireLease("scheduler", "host-a", 60_000, Date.parse(now));
  return schedules.dispatchDue({
    schedulerLeaseName: "scheduler",
    ownerId: "host-a",
    schedulerEpoch: lease.epoch!,
    now,
  })[0].job!;
}

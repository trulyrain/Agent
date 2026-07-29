import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AgentHostDatabase } from "../database";
import { sha256 } from "../canonical";

const resources: Array<{ directory: string; database: AgentHostDatabase }> = [];

afterEach(async () => {
  for (const resource of resources.splice(0)) {
    resource.database.close();
    await rm(resource.directory, { recursive: true, force: true });
  }
});

describe("AgentHostDatabase schema-v5 controller journal binding", () => {
  it("uses the sole-writer connection for durable controller transitions", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "ari-controller-live-"));
    const database = new AgentHostDatabase(path.join(directory, "host.db"));
    resources.push({ directory, database });
    const nowMs = Date.parse("2026-07-23T00:00:00.000Z");
    database.registerHost(
      "host-controller",
      4241,
      "2026-07-23T00:00:00.000Z",
    );
    const lease = database.acquireLease(
      "scheduler",
      "host-controller",
      60_000,
      nowMs,
    );
    const start = database.createRuntimeSession({
      sessionId: "controller-session-1",
      runtimeKind: "codex-cli",
      resultConsumer: "none",
      runtimeProfileId: "runtime-profile-1",
      runtimeProfileRevision: 1,
      modelProfileId: "model-profile-1",
      modelProfileRevision: 1,
      projectId: "project-1",
      threadId: "thread-1",
      workspaceBindingId: "workspace-1",
      permissionPolicyId: "permission-1",
      permissionPolicyHash: sha256("read-only-policy"),
      toolGrant: [],
      effectiveSandbox: "read-only",
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "low",
      resolvedReasoning: "low",
      promptHash: sha256("synthetic prompt"),
      promptByteCount: Buffer.byteLength("synthetic prompt"),
      generation: 1,
      schedulerLeaseName: "scheduler",
      ownerId: "host-controller",
      schedulerEpoch: lease.epoch!,
      idempotencyKey: "controller-session-start",
      nowMs,
    });
    database.claimJob({
      jobId: start.jobId,
      schedulerLeaseName: "scheduler",
      ownerId: "host-controller",
      epoch: lease.epoch!,
      jobLeaseMs: 60_000,
      nowMs,
    });
    database.transitionRuntimeSession({
      sessionId: "controller-session-1",
      expectedState: "queued",
      nextState: "starting",
      schedulerLeaseName: "scheduler",
      ownerId: "host-controller",
      schedulerEpoch: lease.epoch!,
      generation: 1,
      idempotencyKey: "controller-session-starting",
      nowMs,
    });

    const journal = database.runtimeControllerJournalV5();
    expect(database.runtimeControllerJournalV5()).toBe(journal);
    expect(
      journal.arm({
        sessionId: "controller-session-1",
        generation: 1,
        controllerId: "controller_".padEnd(43, "c"),
        brokerInstanceId: "broker_".padEnd(43, "b"),
        brokerProtocolVersion: 1,
        brokerAbi: "ari.windows-runtime-broker.v1",
        brokerBuildHash: "a".repeat(64),
        channelBindingHash: "b".repeat(64),
        brokerAttestationHash: "c".repeat(64),
        entrypointBundleId: "codex-bundle-1",
        entrypointBundleHash: "d".repeat(64),
        launchIdentityHash: "e".repeat(64),
        hostId: "host-controller",
        hostCreationTime: "2026-07-23T00:00:00.000Z",
        schedulerLeaseName: "scheduler",
        schedulerEpoch: lease.epoch!,
        nowMs,
        rootPid: 4242,
        rootCreationTime: "133987654321000000",
        armNonceHash: "f".repeat(64),
        durableArmProofHash: "0".repeat(64),
        timestamp: "2026-07-23T00:00:01.000Z",
      }),
    ).toMatchObject({
      sessionId: "controller-session-1",
      state: "armed-suspended",
      controllerVersion: 1,
    });
  });
});

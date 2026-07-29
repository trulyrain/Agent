import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { payloadHash, sha256 } from "../canonical";
import type { RuntimeControllerRecord } from "./controller-journal-v5";
import { RuntimeInputBroker } from "./input-broker";
import { RuntimeLaunchTicketRegistry } from "./launch-ticket";
import { RuntimeStageCoordinator } from "./stage-coordinator";
import type {
  RuntimeOutputSink,
  SafeRuntimeLaunchSpec,
} from "./supervisor";
import { WindowsBrokerCodexRuntimeSupervisor } from "./windows-broker-supervisor";
import type { WindowsBrokerControllerJournalPort } from "./windows-broker-supervisor";
import {
  WindowsBrokerRuntimeChannelError,
  type runWindowsBrokerRuntime,
} from "./windows-broker-runtime-channel";

describe("WindowsBrokerCodexRuntimeSupervisor", () => {
  it("hands raw input directly to the Broker channel and returns completion", async () => {
    const fixture = await stagedFixture();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const run = vi.fn<typeof runWindowsBrokerRuntime>(async (input) => {
      await input.transfer.writeAndDispose(() => undefined);
      await input.onStarted({
        processId: 4242,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
        armNonce: Buffer.alloc(32, 1),
      });
      await input.onResumed({
        processId: 4242,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
      });
      await input.onStdout(Buffer.from('{"type":"turn.completed"}\n'));
      await input.onStderr(Buffer.from("diagnostic\n"));
      return {
        processId: 4242,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
        exitCode: 0,
        terminatedByBroker: false,
      };
    });
    const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: fixture.runtimeStaging,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash: "a".repeat(64),
      run,
      controllerJournal: journalPort(),
      brokerInstanceId: "b".repeat(64),
      brokerBuildHash: "c".repeat(64),
      brokerAttestationHash: "d".repeat(64),
    });

    const handle = await supervisor.start(
      fixture.launch,
      sink(stdout, stderr),
      fence(),
    );
    expect(handle.processId).toBe(4242);
    await expect(handle.completion).resolves.toEqual({ exitCode: 0 });
    expect(stdout).toEqual(['{"type":"turn.completed"}\n']);
    expect(stderr).toEqual(["diagnostic\n"]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([1, 6])(
    "classifies authenticated Broker stage %i rejection as pre-spawn",
    async (failureStage) => {
      const fixture = await stagedFixture();
      const run = vi.fn<typeof runWindowsBrokerRuntime>(async () => {
        throw new WindowsBrokerRuntimeChannelError(
          "runtime_channel_rejected",
          failureStage,
          0,
        );
      });
      const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
        runtimeStaging: fixture.runtimeStaging,
        bundleId: "codex-0.144.4-win32-x64",
        bundleManifestHash: "a".repeat(64),
        run,
        controllerJournal: journalPort(),
        brokerInstanceId: "b".repeat(64),
        brokerBuildHash: "c".repeat(64),
        brokerAttestationHash: "d".repeat(64),
      });

      await expect(
        supervisor.start(fixture.launch, sink([], []), fence()),
      ).rejects.toMatchObject({
        name: "RuntimePreSpawnError",
        code: "runtime_process_start_rejected",
        status: 503,
      });
    },
  );

  it("does not classify a post-spawn Broker stage as pre-spawn", async () => {
    const fixture = await stagedFixture();
    const failure = new WindowsBrokerRuntimeChannelError(
      "runtime_channel_rejected",
      7,
      0,
    );
    const run = vi.fn<typeof runWindowsBrokerRuntime>(async () => {
      throw failure;
    });
    const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: fixture.runtimeStaging,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash: "a".repeat(64),
      run,
      controllerJournal: journalPort(),
      brokerInstanceId: "b".repeat(64),
      brokerBuildHash: "c".repeat(64),
      brokerAttestationHash: "d".repeat(64),
    });

    await expect(
      supervisor.start(fixture.launch, sink([], []), fence()),
    ).rejects.toBe(failure);
  });

  it("waits for the Broker-confirmed tree-empty exit during cancellation", async () => {
    const fixture = await stagedFixture();
    let release!: () => void;
    const run = vi.fn<typeof runWindowsBrokerRuntime>(async (input) => {
      await input.transfer.writeAndDispose(() => undefined);
      await input.onStarted({
        processId: 4343,
        processCreationFileTime: "987654321",
        controllerId: "e".repeat(64),
        armNonce: Buffer.alloc(32, 1),
      });
      await input.onResumed({
        processId: 4343,
        processCreationFileTime: "987654321",
        controllerId: "e".repeat(64),
      });
      await new Promise<void>((resolve) => {
        release = resolve;
        input.signal.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      return {
        processId: 4343,
        processCreationFileTime: "987654321",
        controllerId: "e".repeat(64),
        exitCode: 0x41524932,
        terminatedByBroker: true,
      };
    });
    const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: fixture.runtimeStaging,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash: "a".repeat(64),
      run,
      controllerJournal: journalPort(),
      brokerInstanceId: "b".repeat(64),
      brokerBuildHash: "c".repeat(64),
      brokerAttestationHash: "d".repeat(64),
    });
    const handle = await supervisor.start(
      fixture.launch,
      sink([], []),
      fence(),
    );
    const cancelling = handle.cancel();
    expect(release).toBeTypeOf("function");
    await cancelling;
    await expect(handle.completion).resolves.toMatchObject({
      failureCode: "runtime_cancelled",
    });
  });

  it("retries empty-proof settlement without replaying the durable terminating transition", async () => {
    const fixture = await stagedFixture();
    const run = vi.fn<typeof runWindowsBrokerRuntime>(async (input) => {
      await input.transfer.writeAndDispose(() => undefined);
      await input.onStarted({
        processId: 4545,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
        armNonce: Buffer.alloc(32, 1),
      });
      await input.onResumed({
        processId: 4545,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
      });
      return {
        processId: 4545,
        processCreationFileTime: "123456789",
        controllerId: "e".repeat(64),
        exitCode: 0,
        terminatedByBroker: false,
      };
    });
    const journal = journalPort();
    const beginTermination = vi.fn(journal.beginTermination);
    const finalizeRuntimeAfterEmptyProof = vi
      .fn(journal.finalizeRuntimeAfterEmptyProof)
      .mockImplementationOnce(() => {
        throw new Error("transient settlement failure");
      })
      .mockImplementation(() => undefined);
    journal.beginTermination = beginTermination;
    journal.finalizeRuntimeAfterEmptyProof =
      finalizeRuntimeAfterEmptyProof;
    const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: fixture.runtimeStaging,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash: "a".repeat(64),
      run,
      controllerJournal: journal,
      brokerInstanceId: "b".repeat(64),
      brokerBuildHash: "c".repeat(64),
      brokerAttestationHash: "d".repeat(64),
    });
    const handle = await supervisor.start(
      fixture.launch,
      sink([], []),
      fence(),
    );
    await expect(handle.completion).resolves.toEqual({ exitCode: 0 });
    const finalize = handle.finalizeTerminalController!;
    const input = {
      timestamp: "2026-07-23T00:00:02.000Z",
      nowMs: Date.parse("2026-07-23T00:00:02.000Z"),
    };
    await expect(finalize(input)).rejects.toThrow(
      "transient settlement failure",
    );
    await expect(finalize(input)).resolves.toBeUndefined();

    expect(beginTermination).toHaveBeenCalledTimes(1);
    expect(finalizeRuntimeAfterEmptyProof).toHaveBeenCalledTimes(2);
    expect(
      finalizeRuntimeAfterEmptyProof.mock.calls.map(
        ([value]) => value.expectedVersion,
      ),
    ).toEqual([3, 3]);
  });

  it("durably claims a stale controller before accepting the sequential Broker empty barrier", async () => {
    const fixture = await stagedFixture();
    const prior = controllerRecord({
      state: "running",
      controllerVersion: 2,
      brokerInstanceId: "b".repeat(64),
    });
    let candidate = prior;
    const events: string[] = [];
    const receipt = Object.freeze({
      schemaVersion: 1 as const,
      serviceBoundaryReady: true as const,
      explicitDacl: true as const,
      remoteClientsRejected: true as const,
      clientSidVerified: true as const,
      clientProcessVerified: true as const,
      restrictedServiceSid: true as const,
      restrictedClientToken: true as const,
      restrictedClientLaunch: true as const,
      brokerProcessId: 777,
      clientProcessId: process.pid,
      brokerCreationFileTime: "134140000000000000",
      clientCreationFileTime: "999",
      failureStage: 0 as const,
      runtimeLaunchEnabled: false as const,
      productionReady: false as const,
    });
    const currentInstance = payloadHash({
      schemaVersion: 1,
      brokerProcessId: receipt.brokerProcessId,
      brokerCreationFileTime: receipt.brokerCreationFileTime,
    });
    candidate = {
      ...candidate,
      brokerInstanceId: currentInstance,
    };
    const journal: WindowsBrokerControllerJournalPort = {
      ...journalPort(),
      listRecoveryCandidates: () =>
        candidate.state === "empty" ? [] : [candidate],
      claimRecovery: (input) => {
        events.push("claim");
        candidate = {
          ...candidate,
          recoveryOwnerId: input.hostId,
          recoveryOwnerCreationTime: input.hostCreationTime,
          recoveryEpoch: input.schedulerEpoch,
          recoveryNonceHash: input.recoveryNonceHash,
          recoveryClaimHash: input.recoveryClaimHash,
          recoveryClaimedAt: input.timestamp,
          controllerVersion: input.expectedVersion + 1,
          updatedAt: input.timestamp,
        };
        return candidate;
      },
      finalizeRuntimeAfterEmptyProof: (input) => {
        events.push("finalize");
        candidate = {
          ...candidate,
          state: "empty",
          controllerVersion: input.expectedVersion + 1,
          proofKind: input.proofKind,
          proofPayloadHash: input.proofPayloadHash,
          brokerProofHash: input.brokerProofHash,
          emptiedAt: input.timestamp,
          updatedAt: input.timestamp,
        };
      },
    };
    const supervisor = new WindowsBrokerCodexRuntimeSupervisor({
      runtimeStaging: fixture.runtimeStaging,
      bundleId: "codex-0.144.4-win32-x64",
      bundleManifestHash: "a".repeat(64),
      controllerJournal: journal,
      brokerInstanceId: currentInstance,
      brokerBuildHash: "c".repeat(64),
      brokerAttestationHash: payloadHash(receipt),
      probe: async () => {
        events.push("probe");
        return receipt;
      },
      now: () => fence().nowMs,
    });

    const barrier = await supervisor.recoverStaleControllers({
      ...fence(),
      schedulerEpoch: 2,
    });

    expect(events).toEqual(["probe", "claim", "finalize"]);
    expect(candidate.state).toBe("empty");
    expect(candidate.recoveryEpoch).toBe(2);
    expect(candidate.proofKind).toBe("windows-job-empty-v1");
    expect(barrier).toMatchObject({
      kind: "windows-runtime-broker-replacement-v1",
      observedAtMs: fence().nowMs,
    });
    expect(barrier.brokerStartedAtMs).toBeGreaterThan(0);
  });
});

function sink(stdout: string[], stderr: string[]): RuntimeOutputSink {
  return {
    registerSensitiveInput: () => undefined,
    stdout: async (chunk) => {
      stdout.push(Buffer.from(chunk).toString("utf8"));
    },
    stderr: async (chunk) => {
      stderr.push(Buffer.from(chunk).toString("utf8"));
    },
  };
}

function fence() {
  return {
    hostId: "host-broker-supervisor",
    hostCreationTime: "2026-07-23T00:00:00.000Z",
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 1,
    nowMs: Date.parse("2026-07-23T00:00:01.000Z"),
  };
}

function journalPort(): WindowsBrokerControllerJournalPort {
  let record: RuntimeControllerRecord | undefined;
  return {
    arm: (input) => {
      record = {
        recordSchemaVersion: 1,
        sessionId: input.sessionId,
        generation: input.generation,
        controllerId: input.controllerId,
        brokerInstanceId: input.brokerInstanceId,
        brokerProtocolVersion: 1,
        brokerAbi: "ari.windows-runtime-broker.v1",
        brokerBuildHash: input.brokerBuildHash,
        channelBindingHash: input.channelBindingHash,
        brokerAttestationHash: input.brokerAttestationHash,
        entrypointBundleId: input.entrypointBundleId,
        entrypointBundleHash: input.entrypointBundleHash,
        launchIdentityHash: input.launchIdentityHash,
        ownerHostId: input.hostId,
        ownerHostCreationTime: input.hostCreationTime,
        schedulerLeaseName: input.schedulerLeaseName,
        schedulerEpoch: input.schedulerEpoch,
        rootPid: input.rootPid,
        rootCreationTime: input.rootCreationTime,
        state: "armed-suspended",
        armNonceHash: input.armNonceHash,
        durableArmProofHash: input.durableArmProofHash,
        controllerVersion: 1,
        createdAt: input.timestamp,
        updatedAt: input.timestamp,
        armedAt: input.timestamp,
      };
      return record;
    },
    resume: (input) => {
      if (!record) throw new Error("controller not armed");
      record = {
        ...record,
        state: "running",
        controllerVersion: input.expectedVersion + 1,
        updatedAt: input.timestamp,
        resumedAt: input.timestamp,
      };
      return record;
    },
    beginTermination: (input) => {
      if (!record) throw new Error("controller not running");
      record = {
        ...record,
        state: "terminating",
        controllerVersion: input.expectedVersion + 1,
        updatedAt: input.timestamp,
        terminatingAt: input.timestamp,
      };
      return record;
    },
    claimRecovery: () => {
      throw new Error("no recovery candidate");
    },
    listRecoveryCandidates: () => [],
    finalizeRuntimeAfterEmptyProof: () => undefined,
  };
}

function controllerRecord(
  overrides: Partial<RuntimeControllerRecord> = {},
): RuntimeControllerRecord {
  const timestamp = "2026-07-23T00:00:00.000Z";
  return {
    recordSchemaVersion: 1,
    sessionId: "stale-runtime-session",
    generation: 1,
    controllerId: "e".repeat(64),
    brokerInstanceId: "b".repeat(64),
    brokerProtocolVersion: 1,
    brokerAbi: "ari.windows-runtime-broker.v1",
    brokerBuildHash: "c".repeat(64),
    channelBindingHash: "d".repeat(64),
    brokerAttestationHash: "f".repeat(64),
    entrypointBundleId: "codex-0.144.4-win32-x64",
    entrypointBundleHash: "a".repeat(64),
    launchIdentityHash: "1".repeat(64),
    ownerHostId: "old-host",
    ownerHostCreationTime: timestamp,
    schedulerLeaseName: "scheduler",
    schedulerEpoch: 1,
    rootPid: 4242,
    rootCreationTime: "123456789",
    state: "running",
    armNonceHash: "2".repeat(64),
    durableArmProofHash: "3".repeat(64),
    controllerVersion: 2,
    createdAt: timestamp,
    updatedAt: timestamp,
    armedAt: timestamp,
    resumedAt: timestamp,
    ...overrides,
  };
}

async function stagedFixture(): Promise<{
  runtimeStaging: RuntimeStageCoordinator;
  launch: SafeRuntimeLaunchSpec;
}> {
  const root = path.join(path.parse(process.cwd()).root, "ari-broker-test-root");
  const projectId = "project-broker-supervisor";
  const workspace = path.join(root, "projects", projectId);
  const prompt = "prompt only on authenticated Broker stdin";
  const launch: SafeRuntimeLaunchSpec = {
    sessionId: "broker-runtime-session-1",
    generation: 1,
    runtimeKind: "codex-cli",
    runtimeProfileId: "runtime-profile-1",
    runtimeProfileRevision: 1,
    modelProfileId: "model-profile-1",
    modelProfileRevision: 1,
    workspaceBindingId: "workspace-binding-1",
    permissionPolicyId: "permission-policy-1",
    permissionPolicyHash: sha256("read-only"),
    effectiveSandbox: "read-only",
    requestedModel: "gpt-5.6-terra",
    resolvedModel: "gpt-5.6-terra",
    requestedReasoning: "low",
    resolvedReasoning: "low",
    promptHash: sha256(prompt),
    promptByteCount: Buffer.byteLength(prompt),
  };
  const runtimeStaging = new RuntimeStageCoordinator({
    inputBroker: new RuntimeInputBroker(),
    launchTickets: new RuntimeLaunchTicketRegistry({
      canonicalWorkspaceRoot: root,
      realpath: async (candidate) => candidate,
    }),
  });
  await runtimeStaging.stage(
    {
      schemaVersion: 1,
      start: {
        sessionId: launch.sessionId,
        runtimeKind: launch.runtimeKind,
        resultConsumer: "none",
        projectId,
        threadId: "thread-broker-supervisor",
        attemptId: "response-broker-supervisor",
        agentSessionId: "agent-session-broker-supervisor",
        runtimeProfileId: launch.runtimeProfileId,
        runtimeProfileRevision: launch.runtimeProfileRevision,
        modelProfileId: launch.modelProfileId,
        modelProfileRevision: launch.modelProfileRevision,
        requestedModel: launch.requestedModel,
        resolvedModel: launch.resolvedModel,
        requestedReasoning: launch.requestedReasoning,
        resolvedReasoning: launch.resolvedReasoning,
        workspaceBindingId: launch.workspaceBindingId,
        permissionPolicyId: launch.permissionPolicyId,
        permissionPolicyHash: launch.permissionPolicyHash,
        effectiveSandbox: launch.effectiveSandbox,
        promptHash: launch.promptHash,
        promptByteCount: launch.promptByteCount,
      },
      generation: 1,
      responseId: "response-broker-supervisor",
      agentDefinitionId: "agent-definition-broker-supervisor",
      agentDefinitionRevision: 1,
      workspaceBindingRevision: 1,
      workspacePath: workspace,
    },
    Buffer.from(prompt),
  );
  return { runtimeStaging, launch };
}

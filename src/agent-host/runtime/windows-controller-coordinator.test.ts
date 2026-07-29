import { describe, expect, it } from "vitest";

import { payloadHash } from "../canonical";
import {
  type ArmRuntimeControllerInput,
  type ClaimRuntimeControllerRecoveryInput,
  type EmptyRuntimeControllerInput,
  type RuntimeControllerRecord,
  type RuntimeControllerTransitionInput,
} from "./controller-journal-v5";
import {
  FakeWindowsRuntimeBroker,
  WindowsBrokerProtocolClient,
  issueWindowsBrokerTestRuntimeGate,
} from "./windows-broker-protocol";
import {
  WindowsControllerCoordinator,
  WindowsControllerRecoveryCoordinator,
  type RuntimeControllerJournalPort,
} from "./windows-controller-coordinator";

const BUILD_ID = "a".repeat(64);
const BUNDLE_HASH = "b".repeat(64);
const LAUNCH_HASH = "c".repeat(64);
const CHANNEL_HASH = "d".repeat(64);
const ATTESTATION_HASH = "e".repeat(64);
const BROKER_ID = "broker_".padEnd(43, "b");
const CONTROLLER_ID = "controller_".padEnd(43, "c");
const ARM_NONCE = "arm_".padEnd(43, "n");
const RECOVERY_NONCE = "recovery_".padEnd(43, "r");
const T0 = "2026-07-23T00:00:00.000Z";
const T1 = "2026-07-23T00:00:01.000Z";
const T2 = "2026-07-23T00:00:02.000Z";
const TEST_GATE = issueWindowsBrokerTestRuntimeGate();

describe("Windows controller durable arm coordinator", () => {
  it("commits the exact arm proof before one Broker resume", async () => {
    const journal = new RecordingJournal();
    const fixture = brokerFixture(journal);
    const coordinator = new WindowsControllerCoordinator(
      fixture.client,
      journal,
    );

    const result = await coordinator.prepareArmAndResume(coordinatorInput());

    expect(result.brokerController.state).toBe("running");
    expect(result.journalController).toMatchObject({
      state: "running",
      controllerVersion: 2,
    });
    expect(journal.operations).toEqual(["arm", "resume"]);
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
    expect(fixture.broker.syntheticResumeCount).toBe(1);
    expect(fixture.broker.syntheticTerminationCount).toBe(0);
    const stored = JSON.stringify(journal.armInputs);
    expect(stored).not.toContain(ARM_NONCE);
    expect(stored).not.toContain('"armNonce":');
    expect(journal.armInputs[0]?.durableArmProofHash).toBe(
      result.durableArmProofHash,
    );
  });

  it("terminates the suspended controller when the arm transaction fails", async () => {
    const journal = new RecordingJournal({ failArm: true });
    const fixture = brokerFixture(journal);
    const coordinator = new WindowsControllerCoordinator(
      fixture.client,
      journal,
    );

    await expect(
      coordinator.prepareArmAndResume(coordinatorInput()),
    ).rejects.toMatchObject({ code: "arm_commit_invalid" });
    expect(fixture.broker.syntheticSpawnCount).toBe(1);
    expect(fixture.broker.syntheticResumeCount).toBe(0);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
    expect(journal.operations).toEqual(["arm"]);
  });

  it("terminates and finalizes empty when the running journal CAS fails", async () => {
    const journal = new RecordingJournal({ failResume: true });
    const fixture = brokerFixture(journal);
    const coordinator = new WindowsControllerCoordinator(
      fixture.client,
      journal,
    );

    await expect(
      coordinator.prepareArmAndResume(coordinatorInput()),
    ).rejects.toMatchObject({ code: "resume_commit_invalid" });
    expect(fixture.broker.syntheticResumeCount).toBe(1);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
    expect(journal.operations).toEqual([
      "arm",
      "resume",
      "begin-termination",
      "finalize-empty",
    ]);
    expect(journal.emptyInputs).toHaveLength(1);
  });

  it("reports cleanup_unconfirmed if an arm failure cannot prove empty", async () => {
    const journal = new RecordingJournal({ failArm: true });
    const fixture = brokerFixture(journal, { rejectEmptyProof: true });
    const coordinator = new WindowsControllerCoordinator(
      fixture.client,
      journal,
    );

    await expect(
      coordinator.prepareArmAndResume(coordinatorInput()),
    ).rejects.toMatchObject({ code: "cleanup_unconfirmed" });
  });

  it("durably claims a higher restart epoch before revoke and empty finalization", async () => {
    const journal = new RecordingJournal();
    const fixture = brokerFixture(journal);
    const running = await new WindowsControllerCoordinator(
      fixture.client,
      journal,
    ).prepareArmAndResume(coordinatorInput());
    const recovery = new WindowsControllerRecoveryCoordinator(
      fixture.client,
      journal,
      () => RECOVERY_NONCE,
    );

    const recovered = await recovery.recoverToInterrupted({
      controller: running.journalController,
      fence: {
        hostId: "host-recovery-1",
        hostCreationTime: T2,
        schedulerLeaseName: "scheduler",
        schedulerEpoch: 8,
        nowMs: Date.parse(T2),
      },
      claimedAt: T2,
      operationId: "recover-operation",
    });

    expect(recovered.emptyProof.activeProcessCount).toBe(0);
    expect(journal.operations).toEqual([
      "arm",
      "resume",
      "claim-recovery",
      "finalize-empty",
    ]);
    expect(fixture.broker.syntheticTerminationCount).toBe(1);
    const stored = JSON.stringify(journal.recoveryInputs);
    expect(stored).not.toContain(RECOVERY_NONCE);
    expect(stored).not.toContain('"recoveryNonce":');
    expect(journal.emptyInputs[0]?.expectedVersion).toBe(3);
  });
});

class RecordingJournal implements RuntimeControllerJournalPort {
  readonly operations: string[] = [];
  readonly armInputs: ArmRuntimeControllerInput[] = [];
  readonly emptyInputs: EmptyRuntimeControllerInput[] = [];
  readonly recoveryInputs: ClaimRuntimeControllerRecoveryInput[] = [];
  #record?: RuntimeControllerRecord;

  constructor(
    private readonly failures: {
      failArm?: boolean;
      failResume?: boolean;
    } = {},
  ) {}

  arm(input: ArmRuntimeControllerInput): RuntimeControllerRecord {
    this.operations.push("arm");
    this.armInputs.push(structuredClone(input));
    if (this.failures.failArm) throw new Error("synthetic arm failure");
    this.#record = recordFromArm(input);
    return structuredClone(this.#record);
  }

  resume(input: RuntimeControllerTransitionInput): RuntimeControllerRecord {
    this.operations.push("resume");
    if (this.failures.failResume) throw new Error("synthetic resume failure");
    return this.transition(input, "running", input.timestamp);
  }

  beginTermination(
    input: RuntimeControllerTransitionInput,
  ): RuntimeControllerRecord {
    this.operations.push("begin-termination");
    return this.transition(input, "terminating", input.timestamp);
  }

  claimRecovery(
    input: ClaimRuntimeControllerRecoveryInput,
  ): RuntimeControllerRecord {
    this.operations.push("claim-recovery");
    this.recoveryInputs.push(structuredClone(input));
    if (!this.#record || this.#record.controllerVersion !== input.expectedVersion) {
      throw new Error("synthetic recovery CAS failure");
    }
    this.#record = {
      ...this.#record,
      recoveryOwnerId: input.hostId,
      recoveryOwnerCreationTime: input.hostCreationTime,
      recoveryEpoch: input.schedulerEpoch,
      recoveryNonceHash: input.recoveryNonceHash,
      recoveryClaimHash: input.recoveryClaimHash,
      recoveryClaimedAt: input.timestamp,
      controllerVersion: this.#record.controllerVersion + 1,
      updatedAt: input.timestamp,
    };
    return structuredClone(this.#record);
  }

  finalizeRuntimeAfterEmptyProof(
    input: EmptyRuntimeControllerInput,
  ): unknown {
    this.operations.push("finalize-empty");
    this.emptyInputs.push(structuredClone(input));
    if (!this.#record || this.#record.controllerVersion !== input.expectedVersion) {
      throw new Error("synthetic empty CAS failure");
    }
    this.#record = {
      ...this.#record,
      state: "empty",
      controllerVersion: this.#record.controllerVersion + 1,
      proofKind: input.proofKind,
      proofPayloadHash: input.proofPayloadHash,
      brokerProofHash: input.brokerProofHash,
      updatedAt: input.timestamp,
      emptiedAt: input.timestamp,
    };
    return { terminalState: "interrupted" };
  }

  private transition(
    input: RuntimeControllerTransitionInput,
    state: "running" | "terminating",
    timestamp: string,
  ): RuntimeControllerRecord {
    if (!this.#record || this.#record.controllerVersion !== input.expectedVersion) {
      throw new Error("synthetic transition CAS failure");
    }
    this.#record = {
      ...this.#record,
      state,
      controllerVersion: this.#record.controllerVersion + 1,
      updatedAt: timestamp,
      ...(state === "running"
        ? { resumedAt: timestamp }
        : { terminatingAt: timestamp }),
    };
    return structuredClone(this.#record);
  }
}

function brokerFixture(
  journal: RecordingJournal,
  options: { rejectEmptyProof?: boolean } = {},
) {
  const harness = FakeWindowsRuntimeBroker.createTestHarness(
    {
      buildId: BUILD_ID,
      brokerInstanceId: BROKER_ID,
      enabled: true,
      clock: sequenceClock(T0, T2, T2),
      nextProcessId: () => 4242,
      controllerId: () => CONTROLLER_ID,
      nonce: () => ARM_NONCE,
      verifyDurableArmProof: (proof) =>
        journal.armInputs.length === 1 &&
        journal.armInputs[0]?.durableArmProofHash === payloadHash(proof),
      verifyRecoveryClaim: (claim) =>
        journal.recoveryInputs.length === 1 &&
        journal.recoveryInputs[0]?.recoveryClaimHash === payloadHash(claim),
      signEmptyProof: () => "proof_".padEnd(43, "p"),
    },
    TEST_GATE,
  );
  let request = 0;
  const client = new WindowsBrokerProtocolClient({
    transport: harness.transport,
    expectedBuildId: BUILD_ID,
    syntheticTestAuthority: harness.authority,
    verifyEmptyProof: () => !options.rejectEmptyProof,
    requestId: () => `coordinator-request-${++request}`,
  });
  return { ...harness, client };
}

function coordinatorInput() {
  return {
    prepare: {
      operationId: "prepare-operation",
      sessionId: "runtime-session-1",
      generation: 1,
      bundleId: "codex-bundle-1",
      bundleHash: BUNDLE_HASH,
      launchIdentityHash: LAUNCH_HASH,
      ownerHostId: "host-owner-1",
      ownerHostCreationTime: T0,
      schedulerLeaseName: "scheduler",
      schedulerEpoch: 7,
      effectiveSandbox: "read-only" as const,
    },
    fence: {
      hostId: "host-owner-1",
      hostCreationTime: T0,
      schedulerLeaseName: "scheduler",
      schedulerEpoch: 7,
      nowMs: Date.parse(T0),
    },
    channelBindingHash: CHANNEL_HASH,
    brokerAttestationHash: ATTESTATION_HASH,
    committedAt: T1,
    armTimestamp: T1,
    resumeTimestamp: T2,
    resumeOperationId: "resume-operation",
    cleanupOperationId: "cleanup-operation",
  };
}

function recordFromArm(input: ArmRuntimeControllerInput): RuntimeControllerRecord {
  return {
    recordSchemaVersion: 1,
    sessionId: input.sessionId,
    generation: input.generation,
    controllerId: input.controllerId,
    brokerInstanceId: input.brokerInstanceId,
    brokerProtocolVersion: input.brokerProtocolVersion,
    brokerAbi: input.brokerAbi,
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
}

function sequenceClock(...values: string[]): () => string {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)]!;
}

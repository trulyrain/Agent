import { randomBytes } from "node:crypto";

import { payloadHash, sha256 } from "../canonical";
import { AgentHostIntegrityError } from "../errors";
import {
  type ArmRuntimeControllerInput,
  type ClaimRuntimeControllerRecoveryInput,
  type EmptyRuntimeControllerInput,
  type RuntimeControllerFence,
  type RuntimeControllerRecord,
  type RuntimeControllerTransitionInput,
} from "./controller-journal-v5";
import {
  type WindowsBrokerController,
  type WindowsBrokerDurableArmProof,
  type WindowsBrokerEmptyProof,
  type WindowsBrokerPrepareInput,
  type WindowsBrokerRecoveryClaim,
  WindowsBrokerProtocolClient,
  type WindowsBrokerTerminateParams,
} from "./windows-broker-protocol";

export interface RuntimeControllerJournalPort {
  arm(input: ArmRuntimeControllerInput): RuntimeControllerRecord;
  resume(input: RuntimeControllerTransitionInput): RuntimeControllerRecord;
  beginTermination(
    input: RuntimeControllerTransitionInput,
  ): RuntimeControllerRecord;
  finalizeRuntimeAfterEmptyProof(
    input: EmptyRuntimeControllerInput,
  ): unknown;
}

export interface RuntimeControllerRecoveryJournalPort {
  claimRecovery(
    input: ClaimRuntimeControllerRecoveryInput,
  ): RuntimeControllerRecord;
  finalizeRuntimeAfterEmptyProof(
    input: EmptyRuntimeControllerInput,
  ): unknown;
}

export interface PrepareArmResumeInput {
  prepare: WindowsBrokerPrepareInput;
  fence: RuntimeControllerFence;
  channelBindingHash: string;
  brokerAttestationHash: string;
  committedAt: string;
  armTimestamp: string;
  resumeTimestamp: string;
  resumeOperationId: string;
  cleanupOperationId: string;
}

export interface PreparedRunningWindowsController {
  brokerController: WindowsBrokerController & { state: "running" };
  journalController: RuntimeControllerRecord & { state: "running" };
  durableArmProofHash: string;
  durableReceiptHash: string;
}

export class WindowsControllerCoordinationError extends Error {
  constructor(
    readonly code:
      | "arm_commit_invalid"
      | "resume_commit_invalid"
      | "cleanup_unconfirmed",
    options?: ErrorOptions,
  ) {
    super("The Windows Runtime controller coordination failed safely.", options);
    this.name = "WindowsControllerCoordinationError";
  }
}

/**
 * Coordinates the existing strict Broker protocol with the schema-v5 journal.
 * It never stores the raw arm nonce. A process can resume only after the exact
 * armed-suspended projection and durable proof hash have committed.
 */
export class WindowsControllerCoordinator {
  constructor(
    private readonly broker: WindowsBrokerProtocolClient,
    private readonly journal: RuntimeControllerJournalPort,
  ) {
    if (
      !(broker instanceof WindowsBrokerProtocolClient) ||
      !journal ||
      typeof journal.arm !== "function" ||
      typeof journal.resume !== "function" ||
      typeof journal.beginTermination !== "function" ||
      typeof journal.finalizeRuntimeAfterEmptyProof !== "function"
    ) {
      throw new TypeError("A valid Broker client and controller journal are required.");
    }
  }

  async prepareArmAndResume(
    input: PrepareArmResumeInput,
  ): Promise<PreparedRunningWindowsController> {
    const prepared = await this.broker.prepareAndBind(input.prepare);
    const controller = prepared.controller;
    const armNonceHash = sha256(prepared.armNonce);
    const durableReceiptHash = payloadHash({
      schemaVersion: 1,
      receiptKind: "runtime-controller-armed-v1",
      controllerId: controller.controllerId,
      brokerInstanceId: controller.brokerInstanceId,
      buildId: controller.buildId,
      sessionId: controller.sessionId,
      generation: controller.generation,
      bundleId: controller.bundleId,
      bundleHash: controller.bundleHash,
      launchIdentityHash: controller.launchIdentityHash,
      rootPid: controller.rootPid,
      rootCreationTime: controller.rootCreationTime,
      ownerHostId: controller.ownerHostId,
      ownerHostCreationTime: controller.ownerHostCreationTime,
      schedulerLeaseName: controller.schedulerLeaseName,
      schedulerEpoch: controller.schedulerEpoch,
      preparedControllerVersion: controller.controllerVersion,
      armNonceHash,
      committedAt: input.committedAt,
    });
    const proof: WindowsBrokerDurableArmProof = {
      schemaVersion: 1,
      controllerId: controller.controllerId,
      brokerInstanceId: controller.brokerInstanceId,
      buildId: controller.buildId,
      sessionId: controller.sessionId,
      generation: controller.generation,
      bundleId: controller.bundleId,
      bundleHash: controller.bundleHash,
      launchIdentityHash: controller.launchIdentityHash,
      rootPid: controller.rootPid,
      rootCreationTime: controller.rootCreationTime,
      ownerHostId: controller.ownerHostId,
      ownerHostCreationTime: controller.ownerHostCreationTime,
      schedulerLeaseName: controller.schedulerLeaseName,
      schedulerEpoch: controller.schedulerEpoch,
      preparedControllerVersion: controller.controllerVersion,
      armNonceHash,
      durableReceiptHash,
      committedAt: input.committedAt,
    };
    const durableArmProofHash = payloadHash(proof);
    let armed: RuntimeControllerRecord;
    try {
      armed = this.journal.arm({
        ...input.fence,
        sessionId: controller.sessionId,
        generation: controller.generation,
        controllerId: controller.controllerId,
        brokerInstanceId: controller.brokerInstanceId,
        brokerProtocolVersion: 1,
        brokerAbi: "ari.windows-runtime-broker.v1",
        brokerBuildHash: controller.buildId,
        channelBindingHash: input.channelBindingHash,
        brokerAttestationHash: input.brokerAttestationHash,
        entrypointBundleId: controller.bundleId,
        entrypointBundleHash: controller.bundleHash,
        launchIdentityHash: controller.launchIdentityHash,
        rootPid: controller.rootPid,
        rootCreationTime: controller.rootCreationTime,
        armNonceHash,
        durableArmProofHash,
        timestamp: input.armTimestamp,
      });
      assertArmedProjection(armed, controller, armNonceHash, durableArmProofHash);
    } catch (error) {
      await this.cleanupWithoutJournal(
        controller,
        input.cleanupOperationId,
        error,
      );
      throw new WindowsControllerCoordinationError("arm_commit_invalid", {
        cause: error,
      });
    }

    let runningBroker: WindowsBrokerController & { state: "running" };
    try {
      const resumed = await this.broker.resume({
        operationId: input.resumeOperationId,
        controllerId: controller.controllerId,
        armNonce: prepared.armNonce,
        durableArmProof: proof,
      });
      if (resumed.controller.state !== "running") {
        throw new AgentHostIntegrityError(
          "The Broker did not return a running controller after resume.",
        );
      }
      runningBroker = resumed.controller as WindowsBrokerController & {
        state: "running";
      };
    } catch (error) {
      await this.cleanupWithJournal(
        controller,
        armed,
        input,
        error,
      );
      throw error;
    }

    let runningJournal: RuntimeControllerRecord;
    try {
      runningJournal = this.journal.resume({
        ...input.fence,
        sessionId: controller.sessionId,
        generation: controller.generation,
        expectedVersion: armed.controllerVersion,
        timestamp: input.resumeTimestamp,
      });
      if (
        runningJournal.state !== "running" ||
        runningJournal.controllerVersion !==
          runningBroker.controllerVersion
      ) {
        throw new AgentHostIntegrityError(
          "The durable controller projection diverged after resume.",
        );
      }
    } catch (error) {
      await this.cleanupWithJournal(
        runningBroker,
        armed,
        input,
        error,
      );
      throw new WindowsControllerCoordinationError("resume_commit_invalid", {
        cause: error,
      });
    }

    return {
      brokerController: runningBroker,
      journalController: runningJournal as RuntimeControllerRecord & {
        state: "running";
      },
      durableArmProofHash,
      durableReceiptHash,
    };
  }

  private async cleanupWithoutJournal(
    controller: WindowsBrokerController,
    operationId: string,
    cause: unknown,
  ): Promise<void> {
    try {
      const result = await this.broker.terminate(
        terminateParams(controller, operationId),
      );
      if (
        result.controller.state !== "empty" ||
        result.activeProcessCount !== 0 ||
        result.processIds.length !== 0 ||
        !result.emptyProof
      ) {
        throw new Error("The Broker did not prove an empty controller.");
      }
    } catch (cleanupError) {
      throw new WindowsControllerCoordinationError("cleanup_unconfirmed", {
        cause: new AggregateError([cause, cleanupError]),
      });
    }
  }

  private async cleanupWithJournal(
    brokerController: WindowsBrokerController,
    journalController: RuntimeControllerRecord,
    input: PrepareArmResumeInput,
    cause: unknown,
  ): Promise<void> {
    let terminating = journalController;
    const errors: unknown[] = [cause];
    try {
      if (
        journalController.state === "armed-suspended" ||
        journalController.state === "running"
      ) {
        terminating = this.journal.beginTermination({
          ...input.fence,
          sessionId: journalController.sessionId,
          generation: journalController.generation,
          expectedVersion: journalController.controllerVersion,
          timestamp: input.resumeTimestamp,
        });
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      const empty = await this.broker.terminate(
        terminateParams(brokerController, input.cleanupOperationId),
      );
      if (
        empty.controller.state !== "empty" ||
        empty.activeProcessCount !== 0 ||
        empty.processIds.length !== 0 ||
        !empty.emptyProof
      ) {
        throw new Error("The Broker did not prove an empty controller.");
      }
      if (terminating.state !== "terminating") {
        throw new Error("The durable controller did not enter termination.");
      }
      this.journal.finalizeRuntimeAfterEmptyProof({
        ...input.fence,
        sessionId: terminating.sessionId,
        generation: terminating.generation,
        expectedVersion: terminating.controllerVersion,
        timestamp: input.resumeTimestamp,
        ...journalProof(empty.emptyProof),
      });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 1) {
      throw new WindowsControllerCoordinationError("cleanup_unconfirmed", {
        cause: new AggregateError(errors),
      });
    }
  }
}

export interface RecoverWindowsControllerInput {
  controller: RuntimeControllerRecord;
  fence: RuntimeControllerFence;
  claimedAt: string;
  operationId: string;
}

export interface RecoveredWindowsController {
  claimedController: RuntimeControllerRecord;
  emptyProof: WindowsBrokerEmptyProof;
  recoveryClaimHash: string;
  durableClaimHash: string;
}

/**
 * Restart recovery is deliberately destructive: it never resumes or respawns.
 * The new Host durably claims a higher scheduler epoch before presenting the
 * single-use raw nonce to the Broker. Only an exact Broker empty proof may
 * finalize the RuntimeSession transaction.
 */
export class WindowsControllerRecoveryCoordinator {
  constructor(
    private readonly broker: WindowsBrokerProtocolClient,
    private readonly journal: RuntimeControllerRecoveryJournalPort,
    private readonly nonce: () => string = () =>
      randomBytes(32).toString("base64url"),
  ) {
    if (
      !(broker instanceof WindowsBrokerProtocolClient) ||
      !journal ||
      typeof journal.claimRecovery !== "function" ||
      typeof journal.finalizeRuntimeAfterEmptyProof !== "function" ||
      typeof nonce !== "function"
    ) {
      throw new TypeError(
        "A valid Broker client, recovery journal, and nonce source are required.",
      );
    }
  }

  async recoverToInterrupted(
    input: RecoverWindowsControllerInput,
  ): Promise<RecoveredWindowsController> {
    const prior = input.controller;
    if (
      prior.state === "empty" ||
      input.fence.schedulerLeaseName !== prior.schedulerLeaseName ||
      input.fence.schedulerEpoch <=
        (prior.recoveryEpoch ?? prior.schedulerEpoch)
    ) {
      throw new WindowsControllerCoordinationError("arm_commit_invalid");
    }
    const recoveryNonce = this.nonce();
    const recoveryNonceHash = sha256(recoveryNonce);
    const durableClaimHash = payloadHash({
      schemaVersion: 1,
      receiptKind: "runtime-controller-recovery-claim-v1",
      controllerId: prior.controllerId,
      brokerInstanceId: prior.brokerInstanceId,
      buildId: prior.brokerBuildHash,
      sessionId: prior.sessionId,
      generation: prior.generation,
      bundleId: prior.entrypointBundleId,
      bundleHash: prior.entrypointBundleHash,
      launchIdentityHash: prior.launchIdentityHash,
      rootPid: prior.rootPid,
      rootCreationTime: prior.rootCreationTime,
      priorOwnerHostId: prior.ownerHostId,
      priorOwnerHostCreationTime: prior.ownerHostCreationTime,
      priorSchedulerLeaseName: prior.schedulerLeaseName,
      priorSchedulerEpoch: prior.schedulerEpoch,
      priorControllerVersion: prior.controllerVersion,
      recoveryOwnerId: input.fence.hostId,
      recoveryOwnerCreationTime: input.fence.hostCreationTime,
      recoveryEpoch: input.fence.schedulerEpoch,
      recoveryNonceHash,
      claimedAt: input.claimedAt,
    });
    const claim: WindowsBrokerRecoveryClaim = {
      schemaVersion: 1,
      controllerId: prior.controllerId,
      brokerInstanceId: prior.brokerInstanceId,
      buildId: prior.brokerBuildHash,
      sessionId: prior.sessionId,
      generation: prior.generation,
      bundleId: prior.entrypointBundleId,
      bundleHash: prior.entrypointBundleHash,
      launchIdentityHash: prior.launchIdentityHash,
      rootPid: prior.rootPid,
      rootCreationTime: prior.rootCreationTime,
      priorOwnerHostId: prior.ownerHostId,
      priorOwnerHostCreationTime: prior.ownerHostCreationTime,
      priorSchedulerLeaseName: prior.schedulerLeaseName,
      priorSchedulerEpoch: prior.schedulerEpoch,
      priorControllerVersion: prior.controllerVersion,
      recoveryOwnerId: input.fence.hostId,
      recoveryOwnerCreationTime: input.fence.hostCreationTime,
      recoveryEpoch: input.fence.schedulerEpoch,
      recoveryNonce,
      durableClaimHash,
      claimedAt: input.claimedAt,
    };
    const recoveryClaimHash = payloadHash(claim);
    const claimed = this.journal.claimRecovery({
      ...input.fence,
      sessionId: prior.sessionId,
      generation: prior.generation,
      expectedVersion: prior.controllerVersion,
      timestamp: input.claimedAt,
      recoveryNonceHash,
      recoveryClaimHash,
    });
    assertRecoveryProjection(
      prior,
      claimed,
      input.fence,
      recoveryNonceHash,
      recoveryClaimHash,
    );

    const empty = await this.broker.recoverRevoke({
      operationId: input.operationId,
      controllerId: prior.controllerId,
      recoveryClaim: claim,
    });
    if (
      empty.controller.state !== "empty" ||
      empty.activeProcessCount !== 0 ||
      empty.processIds.length !== 0 ||
      !empty.emptyProof ||
      empty.emptyProof.recoveryClaimHash !== recoveryClaimHash
    ) {
      throw new WindowsControllerCoordinationError("cleanup_unconfirmed");
    }
    this.journal.finalizeRuntimeAfterEmptyProof({
      ...input.fence,
      sessionId: claimed.sessionId,
      generation: claimed.generation,
      expectedVersion: claimed.controllerVersion,
      timestamp: input.claimedAt,
      ...journalProof(empty.emptyProof),
    });
    return {
      claimedController: claimed,
      emptyProof: empty.emptyProof,
      recoveryClaimHash,
      durableClaimHash,
    };
  }
}

function assertRecoveryProjection(
  prior: RuntimeControllerRecord,
  claimed: RuntimeControllerRecord,
  fence: RuntimeControllerFence,
  recoveryNonceHash: string,
  recoveryClaimHash: string,
): void {
  if (
    claimed.sessionId !== prior.sessionId ||
    claimed.generation !== prior.generation ||
    claimed.controllerId !== prior.controllerId ||
    claimed.state !== prior.state ||
    claimed.controllerVersion !== prior.controllerVersion + 1 ||
    claimed.recoveryOwnerId !== fence.hostId ||
    claimed.recoveryOwnerCreationTime !== fence.hostCreationTime ||
    claimed.recoveryEpoch !== fence.schedulerEpoch ||
    claimed.recoveryNonceHash !== recoveryNonceHash ||
    claimed.recoveryClaimHash !== recoveryClaimHash
  ) {
    throw new WindowsControllerCoordinationError("arm_commit_invalid");
  }
}

function assertArmedProjection(
  record: RuntimeControllerRecord,
  controller: WindowsBrokerController,
  armNonceHash: string,
  durableArmProofHash: string,
): void {
  if (
    record.state !== "armed-suspended" ||
    record.controllerVersion !== controller.controllerVersion ||
    record.controllerId !== controller.controllerId ||
    record.brokerInstanceId !== controller.brokerInstanceId ||
    record.brokerBuildHash !== controller.buildId ||
    record.sessionId !== controller.sessionId ||
    record.generation !== controller.generation ||
    record.entrypointBundleId !== controller.bundleId ||
    record.entrypointBundleHash !== controller.bundleHash ||
    record.launchIdentityHash !== controller.launchIdentityHash ||
    record.rootPid !== controller.rootPid ||
    record.rootCreationTime !== controller.rootCreationTime ||
    record.armNonceHash !== armNonceHash ||
    record.durableArmProofHash !== durableArmProofHash
  ) {
    throw new AgentHostIntegrityError(
      "The durable armed controller projection does not match the Broker.",
    );
  }
}

function terminateParams(
  controller: WindowsBrokerController,
  operationId: string,
): WindowsBrokerTerminateParams {
  return {
    operationId,
    controllerId: controller.controllerId,
    brokerInstanceId: controller.brokerInstanceId,
    buildId: controller.buildId,
    sessionId: controller.sessionId,
    generation: controller.generation,
    bundleId: controller.bundleId,
    bundleHash: controller.bundleHash,
    launchIdentityHash: controller.launchIdentityHash,
    rootPid: controller.rootPid,
    rootCreationTime: controller.rootCreationTime,
    ownerHostId: controller.ownerHostId,
    ownerHostCreationTime: controller.ownerHostCreationTime,
    schedulerLeaseName: controller.schedulerLeaseName,
    schedulerEpoch: controller.schedulerEpoch,
    expectedControllerVersion: controller.controllerVersion,
    reason: "startup-failure",
  };
}

function journalProof(proof: WindowsBrokerEmptyProof): Pick<
  EmptyRuntimeControllerInput,
  "proofKind" | "proofPayloadHash" | "brokerProofHash"
> {
  return {
    proofKind: proof.proofKind,
    proofPayloadHash: proof.proofPayloadHash,
    brokerProofHash: sha256(proof.brokerProof),
  };
}

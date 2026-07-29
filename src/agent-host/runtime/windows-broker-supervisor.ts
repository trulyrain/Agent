import { createHash, randomBytes } from "node:crypto";

import { payloadHash } from "../canonical";
import { AgentHostError } from "../errors";
import {
  type ArmRuntimeControllerInput,
  type ClaimRuntimeControllerRecoveryInput,
  type EmptyRuntimeControllerInput,
  type RuntimeControllerRecord,
  type RuntimeControllerTransitionInput,
} from "./controller-journal-v5";
import { RuntimeStageCoordinator } from "./stage-coordinator";
import {
  RuntimePreSpawnError,
  type RuntimeControllerRecoveryBarrier,
  type RuntimeExecutionFence,
  type RuntimeOutputSink,
  type RuntimeProcessExit,
  type RuntimeProcessHandle,
  type RuntimeProcessSupervisor,
  type SafeRuntimeLaunchSpec,
} from "./supervisor";
import {
  runWindowsBrokerRuntime,
  WindowsBrokerRuntimeChannelError,
  type WindowsBrokerRuntimeIdentity,
  type WindowsBrokerRuntimeResult,
} from "./windows-broker-runtime-channel";
import { WindowsBrokerRuntimeTransfer } from "./windows-broker-runtime-transfer";
import {
  probeInstalledWindowsRuntimeBroker,
  type WindowsRuntimeBrokerBoundaryReceipt,
} from "./windows-runtime-broker-probe";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export interface WindowsBrokerCodexRuntimeSupervisorOptions {
  runtimeStaging: RuntimeStageCoordinator;
  bundleId: string;
  bundleManifestHash: string;
  runtimeTimeoutMs?: number;
  run?: typeof runWindowsBrokerRuntime;
  controllerJournal: WindowsBrokerControllerJournalPort;
  brokerInstanceId: string;
  brokerBuildHash: string;
  brokerAttestationHash: string;
  probe?: typeof probeInstalledWindowsRuntimeBroker;
  now?: () => number;
}

export interface WindowsBrokerControllerJournalPort {
  arm(input: ArmRuntimeControllerInput): RuntimeControllerRecord;
  resume(input: RuntimeControllerTransitionInput): RuntimeControllerRecord;
  beginTermination(
    input: RuntimeControllerTransitionInput,
  ): RuntimeControllerRecord;
  claimRecovery(
    input: ClaimRuntimeControllerRecoveryInput,
  ): RuntimeControllerRecord;
  listRecoveryCandidates(
    nowMs: number,
    limit?: number,
  ): RuntimeControllerRecord[];
  finalizeRuntimeAfterEmptyProof(
    input: EmptyRuntimeControllerInput,
  ): unknown;
}

/**
 * Host-owned Codex supervisor over the authenticated LocalService Broker
 * channel. Raw prompt/workspace values never enter this object's inspectable
 * state and are transferred only while RuntimeStageCoordinator owns them.
 */
export class WindowsBrokerCodexRuntimeSupervisor
  implements RuntimeProcessSupervisor
{
  readonly runtimeStaging: RuntimeStageCoordinator;
  readonly #bundleId: string;
  readonly #bundleManifestHash: string;
  readonly #runtimeTimeoutMs: number | undefined;
  readonly #run: typeof runWindowsBrokerRuntime;
  readonly #controllerJournal: WindowsBrokerControllerJournalPort;
  readonly #brokerInstanceId: string;
  readonly #brokerBuildHash: string;
  readonly #brokerAttestationHash: string;
  readonly #probe: typeof probeInstalledWindowsRuntimeBroker;
  readonly #now: () => number;

  constructor(options: WindowsBrokerCodexRuntimeSupervisorOptions) {
    if (
      !(options.runtimeStaging instanceof RuntimeStageCoordinator) ||
      !IDENTIFIER.test(options.bundleId) ||
      !SHA256.test(options.bundleManifestHash) ||
      (options.runtimeTimeoutMs !== undefined &&
        (!Number.isSafeInteger(options.runtimeTimeoutMs) ||
          options.runtimeTimeoutMs < 1 ||
          options.runtimeTimeoutMs > 60 * 60_000)) ||
      (options.run !== undefined && typeof options.run !== "function")
      || !options.controllerJournal
      || typeof options.controllerJournal.arm !== "function"
      || typeof options.controllerJournal.resume !== "function"
      || typeof options.controllerJournal.beginTermination !== "function"
      || typeof options.controllerJournal.claimRecovery !== "function"
      || typeof options.controllerJournal.listRecoveryCandidates !==
        "function"
      || typeof options.controllerJournal.finalizeRuntimeAfterEmptyProof !==
        "function"
      || !SHA256.test(options.brokerInstanceId)
      || !SHA256.test(options.brokerBuildHash)
      || !SHA256.test(options.brokerAttestationHash)
      || (options.probe !== undefined && typeof options.probe !== "function")
      || (options.now !== undefined && typeof options.now !== "function")
    ) {
      throw new AgentHostError(
        "runtime_supervisor_config_invalid",
        "The Windows Broker runtime supervisor is not configured correctly.",
        500,
      );
    }
    this.runtimeStaging = options.runtimeStaging;
    this.#bundleId = options.bundleId;
    this.#bundleManifestHash = options.bundleManifestHash;
    this.#runtimeTimeoutMs = options.runtimeTimeoutMs;
    this.#run = options.run ?? runWindowsBrokerRuntime;
    this.#controllerJournal = options.controllerJournal;
    this.#brokerInstanceId = options.brokerInstanceId;
    this.#brokerBuildHash = options.brokerBuildHash;
    this.#brokerAttestationHash = options.brokerAttestationHash;
    this.#probe = options.probe ?? probeInstalledWindowsRuntimeBroker;
    this.#now = options.now ?? Date.now;
  }

  available(): boolean {
    return process.platform === "win32";
  }

  async recoverStaleControllers(
    fence: RuntimeExecutionFence,
  ): Promise<RuntimeControllerRecoveryBarrier> {
    const receipt = await this.#probe();
    if (payloadHash(receipt) !== this.#brokerAttestationHash) {
      throw new AgentHostError(
        "runtime_broker_recovery_attestation_invalid",
        "The Runtime Broker recovery barrier did not match startup attestation.",
        503,
      );
    }
    const observedAtMs = this.#now();
    const barrier = Object.freeze({
      kind: "windows-runtime-broker-replacement-v1" as const,
      brokerStartedAtMs: windowsFileTimeToUnixMs(
        receipt.brokerCreationFileTime,
      ),
      observedAtMs,
    });
    const currentBrokerInstanceId = brokerInstanceId(receipt);
    let recovered = 0;
    while (true) {
      const candidates =
        this.#controllerJournal.listRecoveryCandidates(
          fence.nowMs,
          25,
        );
      if (candidates.length === 0) return barrier;
      for (const prior of candidates) {
        if (recovered >= 1_000) {
          throw new AgentHostError(
            "runtime_controller_recovery_limit",
            "The Runtime controller recovery limit was exceeded.",
            503,
          );
        }
        const nowMs = this.#now();
        const timestamp = new Date(nowMs).toISOString();
        const recoveryNonceHash = randomBytes(32).toString("hex");
        const recoveryClaimHash = payloadHash({
          schemaVersion: 1,
          proofKind: "runtime-controller-recovery-claim-v2",
          sessionId: prior.sessionId,
          generation: prior.generation,
          controllerId: prior.controllerId,
          priorBrokerInstanceId: prior.brokerInstanceId,
          priorRootPid: prior.rootPid,
          priorRootCreationTime: prior.rootCreationTime,
          priorControllerVersion: prior.controllerVersion,
          recoveryHostId: fence.hostId,
          recoveryHostCreationTime: fence.hostCreationTime,
          recoverySchedulerLeaseName: fence.schedulerLeaseName,
          recoverySchedulerEpoch: fence.schedulerEpoch,
          recoveryNonceHash,
          timestamp,
        });
        const claimed = this.#controllerJournal.claimRecovery({
          ...fence,
          nowMs,
          sessionId: prior.sessionId,
          generation: prior.generation,
          expectedVersion: prior.controllerVersion,
          recoveryNonceHash,
          recoveryClaimHash,
          timestamp,
        });
        const barrierKind =
          currentBrokerInstanceId === prior.brokerInstanceId
            ? "same-instance-sequential-accept-after-empty-v1"
            : "replacement-instance-job-handle-close-v1";
        const proofPayloadHash = payloadHash({
          schemaVersion: 1,
          proofKind: "windows-job-empty-v1",
          barrierKind,
          controllerId: prior.controllerId,
          rootPid: prior.rootPid,
          rootCreationTime: prior.rootCreationTime,
          priorBrokerInstanceId: prior.brokerInstanceId,
          currentBrokerInstanceId,
          activeProcessCount: 0,
          recoveryClaimHash,
        });
        const brokerProofHash = payloadHash({
          schemaVersion: 1,
          brokerBuildHash: this.#brokerBuildHash,
          brokerAttestationHash: this.#brokerAttestationHash,
          proofPayloadHash,
        });
        this.#controllerJournal.finalizeRuntimeAfterEmptyProof({
          ...fence,
          nowMs,
          sessionId: claimed.sessionId,
          generation: claimed.generation,
          expectedVersion: claimed.controllerVersion,
          timestamp,
          proofKind: "windows-job-empty-v1",
          proofPayloadHash,
          brokerProofHash,
        });
        recovered += 1;
      }
    }
  }

  async start(
    launch: SafeRuntimeLaunchSpec,
    sink: RuntimeOutputSink,
    fence: RuntimeExecutionFence,
  ): Promise<RuntimeProcessHandle> {
    if (!this.available()) {
      throw new AgentHostError(
        "runtime_unavailable",
        "The Windows Runtime Broker is unavailable.",
        503,
      );
    }
    return this.runtimeStaging.consume(launch, async (prompt, claim) => {
      const workspace = claim.takeCanonicalWorkspace();
      sink.registerSensitiveInput({ promptBytes: prompt, workspace });
      const transfer = WindowsBrokerRuntimeTransfer.create({
        launch,
        workspace,
        promptBytes: prompt,
        bundleId: this.#bundleId,
        bundleManifestHash: this.#bundleManifestHash,
        launchNonceHash: randomBytes(32).toString("hex"),
      });
      const abort = new AbortController();
      const started = deferred<WindowsBrokerRuntimeIdentity>();
      let preparedIdentity: WindowsBrokerRuntimeIdentity | undefined;
      let controller: RuntimeControllerRecord | undefined;
      let observedResult: WindowsBrokerRuntimeResult | undefined;
      const completion = this.#run({
        transfer,
        signal: abort.signal,
        ...(this.#runtimeTimeoutMs === undefined
          ? {}
          : { timeoutMs: this.#runtimeTimeoutMs }),
        onStarted: (identity) => {
          preparedIdentity = {
            processId: identity.processId,
            processCreationFileTime:
              identity.processCreationFileTime,
            controllerId: identity.controllerId,
          };
          const timestamp = new Date(this.#now()).toISOString();
          const armNonceHash = createHash("sha256")
            .update(identity.armNonce)
            .digest("hex");
          const durableArmProofHash = payloadHash({
            schemaVersion: 1,
            proofKind: "runtime-controller-armed-v2",
            sessionId: launch.sessionId,
            generation: launch.generation,
            controllerId: identity.controllerId,
            brokerInstanceId: this.#brokerInstanceId,
            brokerBuildHash: this.#brokerBuildHash,
            launchBindingHash: transfer.binding.launchBindingHash,
            rootPid: identity.processId,
            rootCreationTime: identity.processCreationFileTime,
            armNonceHash,
            hostId: fence.hostId,
            hostCreationTime: fence.hostCreationTime,
            schedulerLeaseName: fence.schedulerLeaseName,
            schedulerEpoch: fence.schedulerEpoch,
          });
          controller = this.#controllerJournal.arm({
            ...fence,
            nowMs: this.#now(),
            sessionId: launch.sessionId,
            generation: launch.generation,
            controllerId: identity.controllerId,
            brokerInstanceId: this.#brokerInstanceId,
            brokerProtocolVersion: 1,
            brokerAbi: "ari.windows-runtime-broker.v1",
            brokerBuildHash: this.#brokerBuildHash,
            channelBindingHash:
              transfer.binding.launchBindingHash,
            brokerAttestationHash: this.#brokerAttestationHash,
            entrypointBundleId: this.#bundleId,
            entrypointBundleHash: this.#bundleManifestHash,
            launchIdentityHash: payloadHash(transfer.binding),
            rootPid: identity.processId,
            rootCreationTime: identity.processCreationFileTime,
            armNonceHash,
            durableArmProofHash,
            timestamp,
          });
          return durableArmProofHash;
        },
        onResumed: (identity) => {
          if (
            !preparedIdentity ||
            preparedIdentity.controllerId !== identity.controllerId
          ) {
            throw new AgentHostError(
              "runtime_controller_invalid",
              "The Runtime Broker controller identity changed before resume.",
              503,
            );
          }
          if (!controller) {
            throw new AgentHostError(
              "runtime_controller_invalid",
              "The Runtime Broker controller was not durably armed.",
              503,
            );
          }
          const nowMs = this.#now();
          controller = this.#controllerJournal.resume({
            hostId: fence.hostId,
            hostCreationTime: fence.hostCreationTime,
            schedulerLeaseName: fence.schedulerLeaseName,
            schedulerEpoch: fence.schedulerEpoch,
            nowMs,
            sessionId: launch.sessionId,
            generation: launch.generation,
            expectedVersion: controller.controllerVersion,
            timestamp: new Date(nowMs).toISOString(),
          });
          started.resolve(identity);
        },
        onStdout: (chunk) => sink.stdout(chunk),
        onStderr: (chunk) => sink.stderr(chunk),
      })
        .then((result) => {
          observedResult = result;
          started.resolve(result);
          return runtimeExit(result);
        })
        .catch((error: unknown) => {
          started.reject(
            authenticatedPreSpawnFailure(error, preparedIdentity) ??
              error,
          );
          return channelFailure(error);
        });
      const identity = await Promise.race([
        started.promise,
        completion.then((exit) => {
          if (!observedResult) {
            throw new AgentHostError(
              exit.failureCode ?? "runtime_process_start_failed",
              "The Runtime Broker did not establish process ownership.",
              503,
            );
          }
          return observedResult;
        }),
      ]);
      return {
        processId: identity.processId,
        completion,
        cancel: async () => {
          abort.abort();
          await completion;
        },
        finalizeTerminalController: async (input) => {
          const result = observedResult;
          if (!result || !controller) {
            throw new AgentHostError(
              "runtime_controller_empty_unconfirmed",
              "The Runtime Broker did not provide an empty process-tree proof.",
              503,
            );
          }
          if (controller.state !== "terminating") {
            controller =
              this.#controllerJournal.beginTermination({
                hostId: fence.hostId,
                hostCreationTime: fence.hostCreationTime,
                schedulerLeaseName: fence.schedulerLeaseName,
                schedulerEpoch: fence.schedulerEpoch,
                nowMs: input.nowMs,
                sessionId: launch.sessionId,
                generation: launch.generation,
                expectedVersion: controller.controllerVersion,
                timestamp: input.timestamp,
              });
          }
          const proofPayloadHash = payloadHash({
            schemaVersion: 1,
            proofKind: "windows-job-empty-v1",
            controllerId: controller.controllerId,
            rootPid: result.processId,
            rootCreationTime:
              result.processCreationFileTime,
            activeProcessCount: 0,
            exitCode: result.exitCode,
            terminatedByBroker: result.terminatedByBroker,
          });
          const brokerProofHash = payloadHash({
            schemaVersion: 1,
            brokerInstanceId: this.#brokerInstanceId,
            brokerBuildHash: this.#brokerBuildHash,
            channelBindingHash:
              transfer.binding.launchBindingHash,
            proofPayloadHash,
          });
          this.#controllerJournal.finalizeRuntimeAfterEmptyProof({
            hostId: fence.hostId,
            hostCreationTime: fence.hostCreationTime,
            schedulerLeaseName: fence.schedulerLeaseName,
            schedulerEpoch: fence.schedulerEpoch,
            nowMs: input.nowMs,
            sessionId: launch.sessionId,
            generation: launch.generation,
            expectedVersion: controller.controllerVersion,
            timestamp: input.timestamp,
            proofKind: "windows-job-empty-v1",
            proofPayloadHash,
            brokerProofHash,
          });
        },
      };
    });
  }
}

function authenticatedPreSpawnFailure(
  error: unknown,
  identity: WindowsBrokerRuntimeIdentity | undefined,
): RuntimePreSpawnError | undefined {
  if (
    identity ||
    !(error instanceof WindowsBrokerRuntimeChannelError) ||
    error.code !== "runtime_channel_rejected" ||
    !Number.isSafeInteger(error.failureStage) ||
    error.failureStage! < 1 ||
    error.failureStage! > 6
  ) {
    return undefined;
  }
  return new RuntimePreSpawnError(
    "runtime_process_start_rejected",
    "The authenticated Runtime Broker rejected the launch before process creation.",
    503,
    { cause: error },
  );
}

function runtimeExit(result: WindowsBrokerRuntimeResult): RuntimeProcessExit {
  if (result.terminatedByBroker) {
    return {
      exitCode: result.exitCode,
      failureCode: "runtime_cancelled",
      sanitizedFailureDetail:
        "The Runtime Broker terminated the complete process tree.",
    };
  }
  return result.exitCode === 0
    ? { exitCode: 0 }
    : {
        exitCode: result.exitCode,
        failureCode: "runtime_process_failed",
        sanitizedFailureDetail:
          "The Codex runtime exited without a successful terminal status.",
      };
}

function channelFailure(error: unknown): RuntimeProcessExit {
  const code =
    error instanceof Error &&
    "code" in error &&
    typeof (error as Error & { code?: unknown }).code === "string"
      ? (error as Error & { code: string }).code
      : "runtime_channel_unavailable";
  return {
    exitCode: 1,
    failureCode: code,
    sanitizedFailureDetail:
      "The Runtime Broker channel closed without a complete process-tree proof.",
  };
}

function brokerInstanceId(
  receipt: WindowsRuntimeBrokerBoundaryReceipt,
): string {
  return payloadHash({
    schemaVersion: 1,
    brokerProcessId: receipt.brokerProcessId,
    brokerCreationFileTime: receipt.brokerCreationFileTime,
  });
}

function windowsFileTimeToUnixMs(value: string): number {
  try {
    const ticks = BigInt(value);
    const unixTicks = ticks - 116_444_736_000_000_000n;
    const milliseconds = Number(unixTicks / 10_000n);
    if (
      unixTicks < 0n ||
      !Number.isSafeInteger(milliseconds) ||
      milliseconds < 0 ||
      milliseconds > 8_640_000_000_000_000
    ) {
      throw new Error("invalid file time");
    }
    return milliseconds;
  } catch {
    throw new AgentHostError(
      "runtime_broker_recovery_attestation_invalid",
      "The Runtime Broker recovery barrier did not contain a valid creation time.",
      503,
    );
  }
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

import { createHash, randomBytes } from "node:crypto";

import { payloadHash } from "../canonical";
import { AgentHostUnavailableError } from "../errors";
import type {
  TerminalProcessExit,
  TerminalProcessHandle,
  TerminalProcessOutputSink,
} from "./terminal-supervisor";
import type {
  ClaimedTerminalProcessSupervisor,
  TerminalWorkspaceClaim,
} from "./terminal-workspace-claim";
import {
  startWindowsBrokerTerminal,
  type WindowsBrokerTerminalChannelHandle,
  type WindowsBrokerTerminalResult,
} from "./windows-broker-terminal-channel";
import {
  type TerminalControllerFence,
  type TerminalControllerRecord,
  WindowsBrokerTerminalControllerJournal,
} from "./windows-broker-terminal-controller-journal";
import { WindowsBrokerTerminalLaunchTransfer } from "./windows-broker-terminal-transfer";
import type { SafeTerminalLaunchSpec } from "./terminal-supervisor";

const CAPABILITY = /^[A-Za-z0-9_-]{32,256}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export interface WindowsBrokerConPtyTerminalSupervisorOptions {
  controllerJournal: WindowsBrokerTerminalControllerJournal;
  fence: () => TerminalControllerFence | undefined;
  brokerInstanceId: string;
  brokerBuildHash: string;
  start?: typeof startWindowsBrokerTerminal;
  now?: () => number;
  platform?: NodeJS.Platform;
}

/**
 * Process-capable terminal supervisor. It can only be reached through
 * TerminalWorkspaceClaimingSupervisor, and the Broker receives the absolute
 * workspace path through a one-shot owned binary transfer.
 */
export class WindowsBrokerConPtyTerminalSupervisor
  implements ClaimedTerminalProcessSupervisor
{
  readonly #controllerJournal: WindowsBrokerTerminalControllerJournal;
  readonly #fence: () => TerminalControllerFence | undefined;
  readonly #brokerInstanceId: string;
  readonly #brokerBuildHash: string;
  readonly #start: typeof startWindowsBrokerTerminal;
  readonly #now: () => number;
  readonly #platform: NodeJS.Platform;
  #lastTimestampMs = 0;

  constructor(
    options: WindowsBrokerConPtyTerminalSupervisorOptions,
  ) {
    if (
      !(options.controllerJournal instanceof
        WindowsBrokerTerminalControllerJournal) ||
      typeof options.fence !== "function" ||
      !CAPABILITY.test(options.brokerInstanceId) ||
      !SHA256.test(options.brokerBuildHash) ||
      (options.start !== undefined &&
        typeof options.start !== "function") ||
      (options.now !== undefined && typeof options.now !== "function")
    ) {
      throw new TypeError(
        "The Windows Broker terminal supervisor is not configured correctly.",
      );
    }
    this.#controllerJournal = options.controllerJournal;
    this.#fence = options.fence;
    this.#brokerInstanceId = options.brokerInstanceId;
    this.#brokerBuildHash = options.brokerBuildHash;
    this.#start = options.start ?? startWindowsBrokerTerminal;
    this.#now = options.now ?? Date.now;
    this.#platform = options.platform ?? process.platform;
  }

  available(): boolean {
    return this.#platform === "win32";
  }

  async start(
    launch: SafeTerminalLaunchSpec,
    claim: TerminalWorkspaceClaim,
    sink: TerminalProcessOutputSink,
  ): Promise<TerminalProcessHandle> {
    if (!this.available()) throw unavailable();
    const workspace = claim.takeCanonicalWorkspace();
    const transfer = WindowsBrokerTerminalLaunchTransfer.create({
      launch,
      workspace,
      launchNonceHash: randomBytes(32).toString("hex"),
    });
    let controller: TerminalControllerRecord | undefined;
    let channel: WindowsBrokerTerminalChannelHandle;
    try {
      channel = await this.#start({
        transfer,
        onOutput: (chunk) => sink.write(chunk),
        onStarted: (identity) => {
          const armNonceHash = createHash("sha256")
            .update(identity.armNonce)
            .digest("hex");
          const armed = this.#controllerJournal.arm({
            ...this.requiredFence(),
            launch,
            controllerId: identity.controllerId,
            launchBindingHash:
              transfer.binding.launchBindingHash,
            armNonceHash,
            brokerInstanceId: this.#brokerInstanceId,
            brokerBuildHash: this.#brokerBuildHash,
            rootPid: identity.processId,
            rootCreationTime:
              identity.processCreationFileTime,
            timestamp: this.nextTimestamp(),
          });
          controller = armed.controller;
          return armed.durableArmProofHash;
        },
        onResumed: (identity) => {
          if (
            !controller ||
            controller.controllerId !== identity.controllerId ||
            controller.state !== "armed-suspended"
          ) {
            throw unavailable();
          }
          controller = this.#controllerJournal.resume({
            ...this.requiredFence(),
            terminalSessionId: launch.terminalSessionId,
            generation: launch.generation,
            expectedVersion: controller.controllerVersion,
            timestamp: this.nextTimestamp(),
          });
        },
      });
    } catch (error) {
      transfer.dispose();
      throw new AgentHostUnavailableError(
        "The authenticated Windows Broker terminal could not start.",
        { cause: error },
      );
    }

    const completion = channel.completion
      .then(async (result) => {
        await sink.close();
        await this.finalizeController(launch, result, controller);
        return terminalExit(result);
      })
      .catch(async (error: unknown) => {
        try {
          await sink.close();
        } catch {
          // Preserve the channel failure; output recovery owns any torn tail.
        }
        throw error;
      });
    return {
      controllerId: channel.controllerId,
      processId: channel.processId,
      processCreationTime: channel.processCreationFileTime,
      completion,
      input: (data) => channel.input(data),
      resize: (dimensions) => channel.resize(dimensions),
      signal: (signal) => channel.signal(signal),
      terminate: async () => {
        if (
          controller &&
          ["armed-suspended", "running"].includes(controller.state)
        ) {
          controller = this.#controllerJournal.beginTermination({
            ...this.requiredFence(),
            terminalSessionId: launch.terminalSessionId,
            generation: launch.generation,
            expectedVersion: controller.controllerVersion,
            timestamp: this.nextTimestamp(),
          });
        }
        await channel.terminate();
      },
    };
  }

  private async finalizeController(
    launch: SafeTerminalLaunchSpec,
    result: WindowsBrokerTerminalResult,
    current: TerminalControllerRecord | undefined,
  ): Promise<void> {
    let controller = current;
    if (!controller) throw unavailable();
    if (["armed-suspended", "running"].includes(controller.state)) {
      controller = this.#controllerJournal.beginTermination({
        ...this.requiredFence(),
        terminalSessionId: launch.terminalSessionId,
        generation: launch.generation,
        expectedVersion: controller.controllerVersion,
        timestamp: this.nextTimestamp(),
      });
    }
    if (controller.state !== "terminating") throw unavailable();
    const emptyProofHash = payloadHash({
      schemaVersion: 1,
      proofKind: "windows-job-empty-v1",
      terminalSessionId: launch.terminalSessionId,
      generation: launch.generation,
      controllerId: result.controllerId,
      rootPid: result.processId,
      rootCreationTime: result.processCreationFileTime,
      exitCode: result.exitCode,
      terminatedByBroker: result.terminatedByBroker,
      activeProcessCount: 0,
      treeEmpty: result.treeEmpty,
      brokerInstanceId: this.#brokerInstanceId,
      brokerBuildHash: this.#brokerBuildHash,
    });
    this.#controllerJournal.finalizeEmpty({
      ...this.requiredFence(),
      terminalSessionId: launch.terminalSessionId,
      generation: launch.generation,
      expectedVersion: controller.controllerVersion,
      emptyProofHash,
      timestamp: this.nextTimestamp(),
    });
  }

  private requiredFence(): TerminalControllerFence {
    const fence = this.#fence();
    if (!fence) throw unavailable();
    return fence;
  }

  private nextTimestamp(): string {
    const observed = this.#now();
    const next = Math.max(observed, this.#lastTimestampMs + 1);
    this.#lastTimestampMs = next;
    return new Date(next).toISOString();
  }
}

function terminalExit(
  result: WindowsBrokerTerminalResult,
): TerminalProcessExit {
  if (result.terminatedByBroker) {
    return {
      kind: "interrupted",
      failureCode: "terminal_terminated",
      treeEmpty: true,
    };
  }
  return result.exitCode === 0
    ? { kind: "exited", exitCode: 0, treeEmpty: true }
    : {
        kind: "failed",
        exitCode: result.exitCode,
        failureCode: "terminal_process_failed",
        treeEmpty: true,
      };
}

function unavailable(): AgentHostUnavailableError {
  return new AgentHostUnavailableError(
    "The authenticated Windows Broker terminal is unavailable.",
  );
}

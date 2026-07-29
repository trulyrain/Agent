import { createHash } from "node:crypto";
import { inspect } from "node:util";

import { sha256 } from "../canonical";
import type { RuntimeCanonicalWorkspaceProof, SafeRuntimeLaunchSpec } from "./supervisor";
import {
  encodeOwnedWindowsBrokerDataFrame,
  sealWindowsBrokerLaunchBinding,
  WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES,
  type OwnedWindowsBrokerDataFrame,
  type WindowsBrokerLaunchBinding,
} from "./windows-broker-launch-v2";

export interface WindowsBrokerRuntimeTransferInput {
  launch: SafeRuntimeLaunchSpec;
  workspace: RuntimeCanonicalWorkspaceProof;
  promptBytes: Uint8Array;
  bundleId: string;
  bundleManifestHash: string;
  launchNonceHash: string;
}

/**
 * One-shot owner for raw workspace/prompt frames. Durable and inspectable state
 * receives only `binding`; every frame is zeroized after write or disposal.
 */
export class WindowsBrokerRuntimeTransfer {
  readonly binding: WindowsBrokerLaunchBinding;
  #frames: OwnedWindowsBrokerDataFrame[] | undefined;

  private constructor(
    binding: WindowsBrokerLaunchBinding,
    frames: OwnedWindowsBrokerDataFrame[],
  ) {
    this.binding = binding;
    this.#frames = frames;
  }

  static create(input: WindowsBrokerRuntimeTransferInput): WindowsBrokerRuntimeTransfer {
    assertInput(input);
    const workspaceBytes = Buffer.from(input.workspace.canonicalWorkspace, "utf8");
    const frames: OwnedWindowsBrokerDataFrame[] = [];
    try {
      const binding = sealWindowsBrokerLaunchBinding({
        schemaVersion: 1,
        protocolVersion: 2,
        sessionId: input.launch.sessionId,
        generation: input.launch.generation,
        bundleId: input.bundleId,
        bundleManifestHash: input.bundleManifestHash,
        model: input.launch.resolvedModel,
        reasoning: input.launch.resolvedReasoning,
        toolGrant: [...(input.launch.toolGrant ?? [])],
        effectiveSandbox: input.launch.effectiveSandbox,
        workspacePathHash: input.workspace.canonicalWorkspaceHash,
        workspacePathByteCount: input.workspace.canonicalWorkspaceByteCount,
        promptHash: input.launch.promptHash,
        promptByteCount: input.launch.promptByteCount,
        launchNonceHash: input.launchNonceHash,
      });
      frames.push(
        encodeOwnedWindowsBrokerDataFrame({
          kind: "workspace-path",
          sequence: 0,
          launchBindingHash: binding.launchBindingHash,
          payload: workspaceBytes,
        }),
      );
      let sequence = 0;
      for (
        let offset = 0;
        offset < input.promptBytes.byteLength;
        offset += WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES
      ) {
        frames.push(
          encodeOwnedWindowsBrokerDataFrame({
            kind: "stdin",
            sequence,
            launchBindingHash: binding.launchBindingHash,
            payload: input.promptBytes.subarray(
              offset,
              Math.min(
                input.promptBytes.byteLength,
                offset + WINDOWS_BROKER_MAX_DATA_PAYLOAD_BYTES,
              ),
            ),
          }),
        );
        sequence += 1;
      }
      frames.push(
        encodeOwnedWindowsBrokerDataFrame({
          kind: "stdin-close",
          sequence,
          launchBindingHash: binding.launchBindingHash,
        }),
      );
      return new WindowsBrokerRuntimeTransfer(binding, frames);
    } catch (error) {
      for (const frame of frames) frame.dispose();
      throw error;
    } finally {
      workspaceBytes.fill(0);
    }
  }

  async writeAndDispose(
    write: (frame: Buffer) => Promise<void> | void,
  ): Promise<void> {
    const frames = this.takeFrames();
    try {
      for (const frame of frames) await frame.writeAndDispose(write);
    } finally {
      for (const frame of frames) frame.dispose();
    }
  }

  dispose(): void {
    const frames = this.#frames;
    this.#frames = undefined;
    for (const frame of frames ?? []) frame.dispose();
  }

  toJSON(): { binding: WindowsBrokerLaunchBinding } {
    return { binding: this.binding };
  }

  [inspect.custom](): string {
    return `WindowsBrokerRuntimeTransfer ${inspect(this.toJSON())}`;
  }

  private takeFrames(): OwnedWindowsBrokerDataFrame[] {
    const frames = this.#frames;
    if (!frames) throw new Error("windows_broker_transfer_consumed");
    this.#frames = undefined;
    return frames;
  }
}

function assertInput(input: WindowsBrokerRuntimeTransferInput): void {
  if (
    !input ||
    input.launch.sessionId !== input.workspace.sessionId ||
    input.launch.generation !== input.workspace.generation ||
    input.launch.promptByteCount !== input.promptBytes.byteLength ||
    createHash("sha256").update(input.promptBytes).digest("hex") !==
      input.launch.promptHash ||
    Buffer.byteLength(input.workspace.canonicalWorkspace, "utf8") !==
      input.workspace.canonicalWorkspaceByteCount ||
    sha256(input.workspace.canonicalWorkspace) !==
      input.workspace.canonicalWorkspaceHash
  ) {
    throw new Error("windows_broker_transfer_invalid");
  }
}

import { createHash } from "node:crypto";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { sha256 } from "../canonical";
import type { RuntimeCanonicalWorkspaceProof, SafeRuntimeLaunchSpec } from "./supervisor";
import {
  decodeOwnedWindowsBrokerDataFrame,
  WindowsBrokerDataSequenceGate,
} from "./windows-broker-launch-v2";
import { WindowsBrokerRuntimeTransfer } from "./windows-broker-runtime-transfer";

describe("WindowsBrokerRuntimeTransfer", () => {
  it("binds workspace and prompt, writes ordered frames, and hides raw input", async () => {
    const prompt = Buffer.from("private broker prompt", "utf8");
    const workspace = "E:\\managed\\workspace";
    const transfer = WindowsBrokerRuntimeTransfer.create(
      fixture(prompt, workspace),
    );
    const serialized = JSON.stringify(transfer);
    expect(serialized).not.toContain(prompt.toString("utf8"));
    expect(serialized).not.toContain(workspace);
    expect(inspect(transfer)).not.toContain(prompt.toString("utf8"));
    expect(inspect(transfer)).not.toContain(workspace);

    const captured: Buffer[] = [];
    await transfer.writeAndDispose((frame) => {
      captured.push(Buffer.from(frame));
    });

    const gate = new WindowsBrokerDataSequenceGate("host-to-broker");
    const payloads: string[] = [];
    for (const frame of captured) {
      const owned = decodeOwnedWindowsBrokerDataFrame(frame, {
        direction: "host-to-broker",
        launchBindingHash: transfer.binding.launchBindingHash,
      });
      gate.accept(owned);
      payloads.push(
        await owned.consumeAndDispose((payload) => payload.toString("utf8")),
      );
    }
    expect(payloads).toEqual([workspace, prompt.toString("utf8"), ""]);
    await expect(transfer.writeAndDispose(() => undefined)).rejects.toThrow(
      "windows_broker_transfer_consumed",
    );
    prompt.fill(0);
  });

  it("rejects hash/count drift before creating transferable frames", () => {
    const prompt = Buffer.from("private broker prompt", "utf8");
    const input = fixture(prompt, "E:\\managed\\workspace");
    input.launch = { ...input.launch, promptByteCount: prompt.byteLength + 1 };
    expect(() => WindowsBrokerRuntimeTransfer.create(input)).toThrow(
      "windows_broker_transfer_invalid",
    );
    prompt.fill(0);
  });
});

function fixture(
  prompt: Buffer,
  canonicalWorkspace: string,
): {
  launch: SafeRuntimeLaunchSpec;
  workspace: RuntimeCanonicalWorkspaceProof;
  promptBytes: Buffer;
  bundleId: string;
  bundleManifestHash: string;
  launchNonceHash: string;
} {
  const sessionId = "runtime-transfer-1";
  const generation = 1;
  return {
    launch: {
      sessionId,
      generation,
      runtimeKind: "codex-cli",
      runtimeProfileId: "runtime-codex",
      runtimeProfileRevision: 1,
      modelProfileId: "model-terra",
      modelProfileRevision: 1,
      workspaceBindingId: "workspace-binding",
      permissionPolicyId: "permission-read-only",
      permissionPolicyHash: "a".repeat(64),
      effectiveSandbox: "read-only",
      requestedModel: "gpt-5.6-terra",
      resolvedModel: "gpt-5.6-terra",
      requestedReasoning: "low",
      resolvedReasoning: "low",
      promptHash: createHash("sha256").update(prompt).digest("hex"),
      promptByteCount: prompt.byteLength,
    },
    workspace: {
      sessionId,
      generation,
      canonicalWorkspace,
      canonicalWorkspaceHash: sha256(canonicalWorkspace),
      canonicalWorkspaceByteCount: Buffer.byteLength(
        canonicalWorkspace,
        "utf8",
      ),
    },
    promptBytes: prompt,
    bundleId: "codex-0.144.4-win32-x64",
    bundleManifestHash: "b".repeat(64),
    launchNonceHash: "c".repeat(64),
  };
}
